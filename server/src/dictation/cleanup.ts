// La limpieza de lo dictado: un `claude -p` por dictado, con la cuenta del proyecto. Se abre al empezar a
// grabar (para que al frenar ya esté listo), recibe un solo mensaje y se tira. No tiene herramientas, ni
// configuración del usuario, ni historial: no es una sesión y no toca ninguna.
//
// Nada de lo dictado se loguea ni se guarda: ni el pedido, ni la respuesta, ni los errores de claude.
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"

import { parseAuthError } from "../claude/auth-text.ts"
import { claudeEnv } from "../claude/env.ts"
import { parseLimitError } from "../claude/limit-text.ts"
import type { Accounts } from "../accounts.ts"
import type { SessionRecord } from "../db.ts"
import type { DictationRawReason } from "../shared/types.ts"
import { INSTRUCTIONS } from "./prompt.ts"

export type CleanupResult = { ok: true; text: string } | { ok: false; reason: DictationRawReason }

export interface Cleanup {
  /** Una sola vez. Nunca rechaza. */
  run(message: string): Promise<CleanupResult>
  kill(): void
}

/** Cuánto se espera: lo que tarda una respuesta crece con lo dictado. */
export const cleanupTimeout = (message: string) => Math.min(60_000, 5_000 + message.length * 5)

export const cleanupArgs = () => [
  "-p",
  "--name", "control-plane-dictado",
  "--model", "sonnet",
  "--effort", "low",
  "--max-thinking-tokens", "0",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--system-prompt", INSTRUCTIONS,
  "--tools", "",
  "--setting-sources", "",
  // Lo que otra sesión le mande queda retenido: no puede meterse en la limpieza.
  "--settings", JSON.stringify({ crossSessionInbound: "hold" }),
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--no-session-persistence",
]

const OFFLINE = /ENOTFOUND|ECONN|EAI_AGAIN|ETIMEDOUT|network|fetch failed|connection error|unable to connect|could not resolve/i
const LIMIT = /rate.?limit|usage limit|\b429\b|quota|you['’]ve (?:hit|reached) your/i

export function reasonOf(text: string): DictationRawReason {
  if (parseAuthError(text)) return "login"
  if (parseLimitError(text) || LIMIT.test(text)) return "limit"
  if (OFFLINE.test(text)) return "offline"
  return "error"
}

/** Claude Code reintenta solo: no se lo espera. */
export function reasonOfRetry(status: unknown, error: unknown): DictationRawReason {
  if (status === 429) return "limit"
  if (status === 401 || status === 403) return "login"
  if (typeof status === "number") return "error"
  const text = String(error ?? "")
  if (/auth/i.test(text)) return "login"
  if (/rate/i.test(text)) return "limit"
  return "offline"
}

export interface CleanupProcessOptions {
  bin: string
  env: NodeJS.ProcessEnv
  cwd: string
  timeoutMs?: (message: string) => number
}

export function startCleanup(opts: CleanupProcessOptions): Cleanup {
  let child: ChildProcess | null = null
  let settle: ((result: CleanupResult) => void) | null = null
  let result: CleanupResult | null = null
  let stderr = ""
  let buffer = ""
  let timer: NodeJS.Timeout | undefined

  const kill = () => {
    clearTimeout(timer)
    const dying = child
    child = null
    if (!dying) return
    dying.stdin?.end()
    if (dying.exitCode !== null || dying.signalCode !== null) return
    dying.kill("SIGTERM")
    const hard = setTimeout(() => dying.kill("SIGKILL"), 2000)
    hard.unref()
    dying.once("exit", () => clearTimeout(hard))
  }

  const done = (r: CleanupResult) => {
    if (result) return
    result = r
    settle?.(r)
    settle = null
    kill()
  }

  const onLine = (line: string) => {
    let m: { type?: string; subtype?: string; is_error?: boolean; result?: unknown; error?: unknown; error_status?: unknown }
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (m.type === "system" && m.subtype === "api_retry") done({ ok: false, reason: reasonOfRetry(m.error_status, m.error) })
    else if (m.type === "result") {
      const text = typeof m.result === "string" ? m.result.trim() : ""
      // `is_error` manda: sin login, por ejemplo, llega con subtype "success".
      if (m.is_error) done({ ok: false, reason: reasonOf(text) })
      else done({ ok: true, text })
    }
  }

  try {
    fs.mkdirSync(opts.cwd, { recursive: true, mode: 0o700 })
    child = spawn(opts.bin, cleanupArgs(), { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] })
    child.stdout!.setEncoding("utf8")
    child.stdout!.on("data", (chunk: string) => {
      buffer += chunk
      let at: number
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        if (line.trim()) onLine(line)
      }
    })
    child.stderr!.on("data", (d) => (stderr = (stderr + d).slice(-2000)))
    child.stdin!.on("error", () => {})
    child.on("error", () => done({ ok: false, reason: "error" }))
    child.on("close", () => done({ ok: false, reason: reasonOf(stderr) }))
  } catch {
    result = { ok: false, reason: "error" }
  }

  return {
    run(message) {
      if (result) return Promise.resolve(result)
      return new Promise((resolve) => {
        settle = resolve
        timer = setTimeout(() => done({ ok: false, reason: "timeout" }), (opts.timeoutMs ?? cleanupTimeout)(message))
        child?.stdin?.write(JSON.stringify({ type: "user", message: { role: "user", content: message } }) + "\n")
      })
    },
    kill() {
      done({ ok: false, reason: "error" })
    },
  }
}

export interface CleanupDeps {
  accounts: Pick<Accounts, "forProject" | "bin" | "env" | "cachedAuth">
  /** Lo que frena a la sesión (UsageLimits.blocking): sin uso o sin login. */
  blocking: (session: SessionRecord) => { kind: string } | null
  cwd: string
  timeoutMs?: (message: string) => number
}

/** La limpieza para un dictado en esa sesión, ya abierta. Sin login o sin uso ni se intenta. */
export type StartCleanup = (session: SessionRecord) => Cleanup

export function cleanupWith(deps: CleanupDeps): StartCleanup {
  const refused = (reason: DictationRawReason): Cleanup => ({ run: () => Promise.resolve({ ok: false, reason }), kill: () => {} })
  return (session) => {
    const account = deps.accounts.forProject(session.projectId)
    const blocked = deps.blocking(session)
    if (blocked) return refused(blocked.kind === "login" ? "login" : "limit")
    const auth = deps.accounts.cachedAuth(account.id)
    if (auth && !auth.loggedIn && !auth.error) return refused("login")
    return startCleanup({
      bin: deps.accounts.bin(account),
      env: claudeEnv({ ...deps.accounts.env(account), CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: "1" }),
      cwd: deps.cwd,
      timeoutMs: deps.timeoutMs,
    })
  }
}
