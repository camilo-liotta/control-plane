import fs from "node:fs"

import type { Accounts } from "./accounts.ts"
import { claudeEnv } from "./claude/env.ts"
import { ClaudeProcess } from "./claude/process.ts"
import type { ModelOption } from "./shared/types.ts"
import { errorMessage } from "./util.ts"

/**
 * El catálogo de modelos de cada cuenta. Sale del `initialize` de Claude Code (lo que ofrece depende de la
 * cuenta y del CLI), así que un modelo nuevo aparece solo. Se refresca al arrancar el server, después de un
 * login y con cada sesión que arranca; se guarda en meta.json para tenerlo apenas levanta.
 */

/** Cómo se guarda en meta.json. */
export type Catalogs = Record<string, ModelOption[]>

interface CliModel {
  value?: unknown
  displayName?: string
  description?: string
  supportsEffort?: boolean
  supportedEffortLevels?: string[]
  resolvedModel?: string
}

/** `models` de la respuesta a `initialize`. null si no trae ninguno. */
export function parseCatalog(raw: unknown): ModelOption[] | null {
  if (!Array.isArray(raw)) return null
  const list = (raw as (CliModel | null)[]).filter((m): m is CliModel & { value: string } => typeof m?.value === "string" && m.value !== "")
  if (!list.length) return null
  // Si el CLI informa esfuerzos, un modelo que no los trae no tiene (Haiku 4.5); si no informa ninguno, no se sabe.
  const reportsEffort = list.some((m) => m.supportsEffort || m.supportedEffortLevels)
  return list.map((m) => ({
    value: m.value,
    label: m.displayName ?? m.value,
    description: m.description,
    efforts: m.supportedEffortLevels ?? (reportsEffort ? [] : undefined),
    resolved: m.resolvedModel,
  }))
}

/**
 * Lo guardado en meta.json. El formato viejo (una sola lista) se descarta: era la de la última sesión que
 * arrancó, de cualquier cuenta, y atribuírsela a una mostraría modelos que quizás no tiene.
 */
export function readCatalogs(file: string): Catalogs {
  let models: unknown
  try {
    models = (JSON.parse(fs.readFileSync(file, "utf8")) as { models?: unknown } | null)?.models
  } catch {
    return {}
  }
  if (!models || typeof models !== "object" || Array.isArray(models)) return {}
  return Object.fromEntries(Object.entries(models).filter((e): e is [string, ModelOption[]] => Array.isArray(e[1]) && e[1].length > 0))
}

export function writeCatalogs(file: string, catalogs: Catalogs) {
  fs.writeFileSync(file, JSON.stringify({ models: catalogs }, null, 2))
}

/** Solo el handshake: sin mensajes (no gasta tokens), sin MCP, sin hooks y sin dejar una conversación guardada. */
const PROBE_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
]

const PROBE_TIMEOUT_MS = 60_000

/** Le pide el catálogo a un Claude Code y lo cierra. */
export async function fetchCatalog(opts: { bin: string; env: Record<string, string>; cwd: string; timeoutMs?: number }): Promise<ModelOption[] | null> {
  const proc = new ClaudeProcess(opts.bin, PROBE_ARGS, opts.cwd, claudeEnv(opts.env))
  proc.start()
  try {
    const resp = await proc.request("initialize", {}, opts.timeoutMs ?? PROBE_TIMEOUT_MS)
    return parseCatalog(resp.models)
  } finally {
    await proc.close(2000)
  }
}

export interface ModelCatalogDeps {
  accounts: Accounts
  sessions: { setModels(accountId: string, models: ModelOption[] | null): void }
  /** Carpeta neutra donde corre la consulta (sin settings ni CLAUDE.md de ningún proyecto). */
  cwd: string
  timeoutMs?: number
}

/** Refresca el catálogo de una cuenta sin abrir una sesión. */
export class ModelCatalog {
  private deps: ModelCatalogDeps
  private running = new Map<string, Promise<void>>()
  /** Cuentas que pidieron otro refresco mientras había uno en curso (ej. un login que terminó en el medio). */
  private again = new Set<string>()

  constructor(deps: ModelCatalogDeps) {
    this.deps = deps
  }

  /** Nunca falla: si no se puede (sin login, timeout, CLI roto), queda el catálogo guardado. */
  refresh(accountId: string): Promise<void> {
    const current = this.running.get(accountId)
    if (current) {
      this.again.add(accountId)
      return current
    }
    const job = (async () => {
      do {
        this.again.delete(accountId)
        await this.probe(accountId)
      } while (this.again.has(accountId))
    })().finally(() => this.running.delete(accountId))
    this.running.set(accountId, job)
    return job
  }

  private async probe(accountId: string) {
    const { accounts, sessions, cwd, timeoutMs } = this.deps
    const account = accounts.get(accountId)
    if (!account) return
    try {
      let auth = await accounts.authStatus(account)
      // Lo cacheado puede ser de antes de loguearse.
      if (!auth.loggedIn) auth = await accounts.authStatus(account, true)
      if (!auth.loggedIn) return
      const models = await fetchCatalog({ bin: accounts.bin(account), env: accounts.env(account), cwd, timeoutMs })
      // Si mientras tanto quitaron la cuenta, su catálogo no vuelve.
      if (accounts.get(accountId)) sessions.setModels(accountId, models)
    } catch (err) {
      console.warn(`No pude actualizar los modelos de la cuenta ${account.name}: ${errorMessage(err)}`)
    }
  }
}
