import { spawn } from "node:child_process"
import fs from "node:fs"
import vm from "node:vm"

import { childEnv } from "./claude/env.ts"
import { scrubSecrets } from "./clis.ts"
import type { Db, SessionRecord } from "./db.ts"
import { checkEnvTarget, EnvFileError, isTemplateName, isTracked, parseEnvPath, upsertEnvValue } from "./env-files.ts"
import type { Hub } from "./hub.ts"
import type { SessionManager } from "./sessions.ts"
import type { SecretField, SecretRequest, SecretTarget, SecretTargetResult } from "./shared/types.ts"
import { now, oneLine, shortId } from "./util.ts"

/**
 * Pedir secretos al usuario sin que pasen por la conversación (request_secrets). Una sesión describe qué
 * valores necesita y adónde van (un `.env` o un comando que los guarda, por ejemplo, en el secret manager);
 * el usuario los escribe en una tarjeta del chat y el server los lleva a sus destinos por atrás.
 *
 * Lo que no se negocia: los valores viven solo en memoria, dentro de `submit`. Nunca van a la base, al snapshot,
 * a WS, a los eventos de la sesión, a logs ni a mensajes de error; lo que imprime un comando se recorta y se
 * le tapa cada valor antes de guardarse o de avisarle a la sesión. Ni el aviso a la sesión dice el largo o un
 * hash de un valor. Los comandos reciben el valor por stdin o en CP_SECRET, jamás en su texto ni en sus argumentos.
 */

export const MAX_FIELDS = 10
const MAX_TARGETS = 5
export const MAX_COMMAND = 2000
/** Un valor más largo que esto no es un secreto razonable (un PEM de 4096 bits ronda los 3 KB). */
export const MAX_VALUE = 32 * 1024
const MAX_PATTERN = 200
/** Cuánto de la salida de un comando se guarda y se le cuenta a la sesión. */
export const OUTPUT_KEEP = 2000
/** Cuánta salida se junta en memoria como máximo (el resto se descarta). */
const OUTPUT_CAP = 64 * 1024
export const COMMAND_TIMEOUT_MS = 60_000
const DAY = 24 * 60 * 60 * 1000
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

const MASK = "***"
/** Cuánto se deja correr la regex de un campo contra el valor: una mal hecha no cuelga el server. */
const PATTERN_MS = 200

/** ¿El valor cumple el pattern? Corre con un tope de tiempo; si se pasa, no cumple. */
function matches(pattern: string, value: string): boolean {
  try {
    return vm.runInNewContext("re.test(v)", { re: new RegExp(pattern), v: value }, { timeout: PATTERN_MS }) === true
  } catch {
    return false
  }
}

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? oneLine(v, max) : null)

/** Una regex con forma de explotar el motor (grupo con cuantificador adentro y afuera): no se admite. */
const RISKY_PATTERN = /\([^)]*[+*][^)]*\)[+*{]/

export interface SecretRequestsDeps {
  db: Db
  hub: Hub
  sessions: SessionManager
  /** Cuánto se espera a cada comando (60 s). Solo lo cambian las pruebas. */
  timeoutMs?: number
}

/** Lo que llega de afuera para crear un pedido (la herramienta MCP ya lo pasó por su esquema, pero se valida de nuevo). */
export interface SecretRequestInput {
  title: string
  why?: string | null
  fields: unknown[]
}

export class SecretRequests {
  private deps: SecretRequestsDeps
  /** Los pedidos que se están cargando ahora: un segundo submit del mismo no entra. */
  private busy = new Set<string>()

  constructor(deps: SecretRequestsDeps) {
    this.deps = deps
    // Un pedido que quedó "en curso" cuando se cortó el server no se sabe cómo terminó: se puede reintentar.
    for (const r of deps.db.listSecretRequests({ closedSince: 0 }).filter((x) => x.status === "running")) deps.db.updateSecretRequest(r.id, { status: "failed" })
  }

  // ------------------------------------------------------------------ ver

  /** Los pendientes (o por reintentar) y los cerrados en las últimas 24 h, para el snapshot. */
  list(): SecretRequest[] {
    return this.deps.db.listSecretRequests({ closedSince: now() - DAY })
  }

  private emit(id: string) {
    const r = this.deps.db.getSecretRequest(id)
    if (r) this.deps.hub.broadcast({ type: "secret_request", request: r })
  }

  // ------------------------------------------------------------------ crear (request_secrets)

  /** La carpeta de la que cuelga un destino. */
  private root(projectId: string, session: SessionRecord | null, base: "project" | "session"): string {
    if (base === "session") {
      if (!session?.cwd) throw new Error("La sesión no tiene carpeta propia")
      return session.cwd
    }
    const p = this.deps.db.getProject(projectId)
    if (!p || p.archivedAt) throw new Error("El proyecto no existe")
    return p.repoPath
  }

  /** Un `.env` donde guardar un secreto: válido, y que no sea una plantilla ni un archivo en git (se commitearía). */
  private async checkDestination(root: string, rel: string): Promise<void> {
    await checkEnvTarget(root, rel)
    const segs = parseEnvPath(rel)
    if (isTemplateName(segs[segs.length - 1]!)) throw new EnvFileError(400, "es una plantilla (suele ir en git): no es para secretos")
    if (await isTracked(root, rel)) throw new EnvFileError(400, "está en git: lo que se guarde se commitea")
  }

  private async validateTarget(t: unknown, from: SessionRecord, where: string): Promise<SecretTarget> {
    if (!t || typeof t !== "object") throw new Error(`${where}: destino inválido`)
    const o = t as Record<string, unknown>
    if (o.kind === "env") {
      const base = o.base === "session" ? "session" : "project"
      const key = o.key === null || o.key === undefined || o.key === "" ? null : String(o.key)
      if (key !== null && !KEY.test(key)) throw new Error(`${where}: la clave "${key}" no es válida (letras, números y _, sin empezar con número)`)
      const rel = typeof o.path === "string" ? o.path : ""
      try {
        await this.checkDestination(this.root(from.projectId, from, base), rel)
      } catch (err) {
        throw new Error(`${where}: el .env "${oneLine(rel, 120)}" no sirve (${err instanceof EnvFileError ? err.message : "no se pudo comprobar"})`)
      }
      return { kind: "env", path: rel, key, base }
    }
    if (o.kind === "command") {
      const command = typeof o.command === "string" ? o.command.trim() : ""
      if (!command) throw new Error(`${where}: falta el comando`)
      if (command.length > MAX_COMMAND) throw new Error(`${where}: el comando pasa de ${MAX_COMMAND} caracteres`)
      if (command.includes("\0")) throw new Error(`${where}: el comando no es válido`)
      return { kind: "command", command, input: o.input === "env" ? "env" : "stdin", cwd: o.cwd === "session" ? "session" : "project" }
    }
    throw new Error(`${where}: el destino tiene que ser "env" o "command"`)
  }

  async request(from: SessionRecord, input: SecretRequestInput): Promise<string> {
    const title = text(input.title, 200)
    if (!title) throw new Error("Falta el título")
    const rawFields = Array.isArray(input.fields) ? input.fields : []
    if (!rawFields.length) throw new Error("Falta al menos un campo")
    if (rawFields.length > MAX_FIELDS) throw new Error(`Hasta ${MAX_FIELDS} campos por pedido`)
    const fields: SecretField[] = []
    const seen = new Set<string>()
    for (const f of rawFields) {
      const o = (f && typeof f === "object" ? f : {}) as Record<string, unknown>
      const key = typeof o.key === "string" ? o.key : ""
      if (!KEY.test(key)) throw new Error(`La clave "${oneLine(key, 60)}" no es válida: letras, números y _, sin empezar con número`)
      if (seen.has(key)) throw new Error(`La clave ${key} está repetida`)
      seen.add(key)
      const pattern = text(o.pattern, MAX_PATTERN + 1)
      if (pattern !== null) {
        if (pattern.length > MAX_PATTERN) throw new Error(`${key}: el pattern pasa de ${MAX_PATTERN} caracteres`)
        if (RISKY_PATTERN.test(pattern)) throw new Error(`${key}: el pattern tiene cuantificadores anidados; usá uno más simple`)
        try {
          new RegExp(pattern)
        } catch {
          throw new Error(`${key}: el pattern no es una expresión regular válida`)
        }
      }
      const rawTargets = Array.isArray(o.targets) ? o.targets : []
      if (!rawTargets.length) throw new Error(`${key}: falta al menos un destino`)
      if (rawTargets.length > MAX_TARGETS) throw new Error(`${key}: hasta ${MAX_TARGETS} destinos por campo`)
      const targets: SecretTarget[] = []
      for (let i = 0; i < rawTargets.length; i++) targets.push(await this.validateTarget(rawTargets[i], from, `${key} (destino ${i + 1})`))
      fields.push({ key, label: text(o.label, 200), hint: text(o.hint, 500), pattern, generate: o.generate === true, optional: o.optional === true, targets })
    }
    const r: SecretRequest = {
      id: shortId("sr_"),
      projectId: from.projectId,
      sessionId: from.id,
      title,
      why: text(input.why, 500),
      fields,
      status: "pending",
      results: null,
      createdAt: now(),
      doneAt: null,
    }
    this.deps.db.insertSecretRequest(r)
    // Avisa como una tarea nueva (toast, sonido y aviso nativo), sin claves ni valores: el "Ver" lleva al chat de quien pidió, donde está la tarjeta.
    this.deps.hub.broadcast({ type: "toast", level: "info", event: "task", title: `${from.name} te pide datos`, body: r.title, projectId: from.projectId, sessionId: from.id })
    this.emit(r.id)
    return `Pedido ${r.id}: el usuario carga los valores en la tarjeta de tu mensaje y se guardan sin pasar por la conversación. Cuando termine te aviso dónde quedó cada uno. No le pidas los valores en el chat.`
  }

  // ------------------------------------------------------------------ cargar

  /**
   * Valida los valores y los lleva a sus destinos, uno por uno y en orden. Si algo falla queda "failed" con el
   * resultado de cada destino; volver a mandar reintenta solo los que fallaron.
   */
  async submit(id: string, values: unknown): Promise<SecretRequest> {
    const req = this.deps.db.getSecretRequest(id)
    if (!req) throw new Error("No existe ese pedido")
    if (req.status === "done") throw new Error("Ese pedido ya está cargado")
    if (req.status === "dismissed") throw new Error("Ese pedido se descartó")
    if (req.status === "running" || this.busy.has(id)) throw new Error("Ese pedido se está cargando ahora")
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("Faltan los valores")
    const given = values as Record<string, unknown>

    // Lo que falta hacer: los destinos que todavía no salieron bien (en un reintento, solo los que fallaron).
    const prev = req.results ?? []
    const okBefore = (field: string, target: number) => prev.some((x) => x.field === field && x.target === target && x.ok)
    const pending = req.fields.map((f) => ({ f, todo: f.targets.map((_, i) => i).filter((i) => !okBefore(f.key, i)) })).filter((x) => x.todo.length)

    // Validación completa antes de tocar nada. Los mensajes hablan de claves, nunca de valores.
    const bad: string[] = []
    const use = new Map<string, string>()
    for (const { f } of pending) {
      const v = Object.hasOwn(given, f.key) ? given[f.key] : undefined
      if (v === undefined || v === null || v === "") {
        if (!f.optional) bad.push(`${f.key}: falta el valor`)
        continue
      }
      if (typeof v !== "string") bad.push(`${f.key}: el valor tiene que ser texto`)
      else if (v.includes("\0")) bad.push(`${f.key}: el valor tiene un carácter inválido`)
      else if (v.length > MAX_VALUE) bad.push(`${f.key}: el valor es demasiado largo`)
      else if (f.pattern && !matches(f.pattern, v)) bad.push(`${f.key}: el valor no tiene el formato esperado${f.hint ? ` (${oneLine(f.hint, 120)})` : ""}`)
      else use.set(f.key, v)
    }
    if (bad.length) throw new Error(bad.join("; "))

    const session = this.deps.db.getSession(req.sessionId)
    this.busy.add(id)
    this.deps.db.updateSecretRequest(id, { status: "running" })
    this.emit(id)
    const attempted: SecretTargetResult[] = []
    const skipped: string[] = []
    try {
      const everyValue = [...use.values()]
      for (const { f, todo } of pending) {
        const value = use.get(f.key)
        if (value === undefined) {
          skipped.push(f.key)
          continue
        }
        for (const i of todo) {
          const t = f.targets[i]!
          const r = await this.deliver(req, session, f, t, value).catch((err: unknown) => ({ ok: false, output: err instanceof Error ? err.message : "falló" }))
          attempted.push({ field: f.key, target: i, ok: r.ok, output: r.output === null ? null : cleanOutput(r.output, everyValue) })
        }
      }
    } finally {
      this.busy.delete(id)
    }
    // Los resultados: lo anterior que salió bien, más lo de ahora.
    const merged = [...prev.filter((x) => x.ok && !attempted.some((a) => a.field === x.field && a.target === x.target)), ...attempted]
    const failed = attempted.some((a) => !a.ok)
    const stillMissing = req.fields.some((f) => f.targets.some((_, i) => !merged.some((x) => x.field === f.key && x.target === i && x.ok)) && !f.optional)
    const done = !failed && !stillMissing
    this.deps.db.updateSecretRequest(id, { status: done ? "done" : "failed", results: merged, doneAt: done ? now() : null })
    this.emit(id)
    const after = this.deps.db.getSecretRequest(id)!
    void this.tell(after, this.summary(after, attempted, skipped, done), done ? `Se cargaron los valores del pedido «${after.title}».` : `Falló la carga de algún valor del pedido «${after.title}».`)
    return after
  }

  /** Lleva un valor a un destino. Devuelve si salió bien y, de un comando, lo que imprimió (sin tapar todavía). */
  private async deliver(req: SecretRequest, session: SessionRecord | null, f: SecretField, t: SecretTarget, value: string): Promise<{ ok: boolean; output: string | null }> {
    if (t.kind === "env") {
      const root = this.root(req.projectId, session, t.base)
      await this.checkDestination(root, t.path)
      await upsertEnvValue(root, t.path, t.key ?? f.key, value)
      return { ok: true, output: null }
    }
    const cwd = this.root(req.projectId, session, t.cwd)
    if (!fs.existsSync(cwd)) throw new Error("La carpeta donde correr el comando no existe")
    return runCommand(t.command, t.input, cwd, value, this.deps.timeoutMs ?? COMMAND_TIMEOUT_MS)
  }

  // ------------------------------------------------------------------ avisar a la sesión

  /** Qué quedó dónde y qué falló. Nunca un valor, ni su largo, ni un hash. */
  private summary(r: SecretRequest, attempted: SecretTargetResult[], skipped: string[], done: boolean): string {
    const lines = attempted.map((a) => {
      const f = r.fields.find((x) => x.key === a.field)!
      const t = f.targets[a.target]!
      const where = t.kind === "env" ? `${t.base === "session" ? "tu carpeta" : "el proyecto"}: ${t.path}${t.key && t.key !== f.key ? ` (como ${t.key})` : ""}` : `comando «${oneLine(t.command, 80)}»`
      return `- ${a.field} → ${where}: ${a.ok ? "listo" : "FALLÓ"}${!a.ok && a.output ? ` — ${oneLine(a.output, 400)}` : ""}`
    })
    const head = done ? `El usuario cargó el pedido ${r.id} «${r.title}»` : `El usuario intentó cargar el pedido ${r.id} «${r.title}» y algo falló`
    const tail = [
      skipped.length ? `Los opcionales sin valor (${skipped.join(", ")}) quedaron sin cargar.` : null,
      done ? "Si estabas esperando esto, seguí; leé los valores del .env o del secret manager, no del chat." : "El usuario puede reintentar desde la tarjeta (se reintenta solo lo que falló).",
    ].filter(Boolean)
    return `[control-plane] ${head}:\n${lines.join("\n")}\n${tail.join(" ")}`
  }

  private async tell(r: SecretRequest, body: string, notice: string) {
    const s = this.deps.db.getSession(r.sessionId)
    if (!s || s.archivedAt) return
    await this.deps.sessions.send(s.id, body, { origin: "control", event: { kind: "notice", level: "info", text: notice } }).catch(() => {})
  }

  /** El usuario dice "ya no hace falta". */
  dismiss(id: string): SecretRequest {
    const r = this.deps.db.getSecretRequest(id)
    if (!r) throw new Error("No existe ese pedido")
    if (r.status === "done" || r.status === "dismissed" || r.status === "running" || this.busy.has(id)) return r
    this.deps.db.updateSecretRequest(id, { status: "dismissed", doneAt: now() })
    this.emit(id)
    const after = this.deps.db.getSecretRequest(id)!
    const partial = (r.results ?? []).some((x) => x.ok)
    void this.tell(
      after,
      `[control-plane] El usuario descartó el pedido de secretos ${r.id} «${r.title}»${partial ? " (algunos valores ya se habían cargado)" : ""}: no los va a cargar.`,
      `Se descartó el pedido de secretos «${r.title}».`
    )
    return after
  }
}

// ---------------------------------------------------------------------- comandos

/**
 * Corre `command` con `/bin/sh -c`, sin TTY y con el entorno de siempre de los CLIs. El valor va por stdin
 * (sin salto de línea final, y se cierra) o en CP_SECRET: nunca en el comando ni en sus argumentos (que
 * cualquier usuario de la máquina ve en /proc). A los 60 s se mata todo el grupo de procesos.
 */
export function runCommand(command: string, input: "stdin" | "env", cwd: string, value: string, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const env = childEnv({ NO_COLOR: "1", CI: "1" })
    delete env.CP_SECRET
    if (input === "env") env.CP_SECRET = value
    const sh = fs.existsSync("/bin/sh") ? "/bin/sh" : "sh"
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(sh, ["-c", command], { cwd, env, detached: process.platform !== "win32", stdio: [input === "stdin" ? "pipe" : "ignore", "pipe", "pipe"] })
    } catch {
      return resolve({ ok: false, output: "No se pudo lanzar el comando" })
    }
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    let settled = false
    let timedOut = false
    // Se juntan los bytes y se decodifican al final: un carácter UTF-8 partido entre dos pedazos no esconde el valor.
    const take = (b: Buffer) => {
      if (size >= OUTPUT_CAP) return void (truncated = true)
      const room = OUTPUT_CAP - size
      chunks.push(b.length > room ? b.subarray(0, room) : b)
      size += Math.min(b.length, room)
      if (b.length > room) truncated = true
    }
    child.stdout?.on("data", take)
    child.stderr?.on("data", take)
    const finish = (ok: boolean, extra: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Si se cortó la salida, puede haber quedado un pedazo del valor al final: se descarta ese tramo.
      const all = Buffer.concat(chunks)
      const body = truncated ? all.subarray(0, Math.max(0, all.length - Buffer.byteLength(value))).toString("utf8") + "…" : all.toString("utf8")
      resolve({ ok, output: [body.trim(), extra].filter(Boolean).join("\n") })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (child.pid) process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
      finish(false, `Tardó más de ${Math.round(timeoutMs / 1000)} s y se cortó.`)
    }, timeoutMs)
    child.on("error", () => finish(false, "No se pudo lanzar el comando"))
    child.on("close", (code, signal) => {
      if (timedOut) return
      finish(code === 0, code === 0 ? null : signal ? `Terminó por la señal ${signal}.` : `Salió con el código ${code}.`)
    })
    if (input === "stdin" && child.stdin) {
      child.stdin.on("error", () => {}) // el comando puede cerrar stdin sin leerlo
      child.stdin.end(value)
    }
  })
}

// ---------------------------------------------------------------------- salida

/** Cada forma en la que un valor podría aparecer en lo que imprime un comando. */
function variants(value: string): string[] {
  const out = new Set<string>([value])
  const json = JSON.stringify(value).slice(1, -1)
  out.add(json)
  const trimmed = value.trim()
  if (trimmed.length >= 3) out.add(trimmed)
  // Algunos CLIs devuelven el valor codificado (en base64 o como parte de una URL).
  out.add(Buffer.from(value).toString("base64"))
  out.add(Buffer.from(value).toString("base64url"))
  out.add(encodeURIComponent(value))
  if (/[\r\n]/.test(value)) for (const line of value.split(/\r?\n/)) if (line.trim().length >= 6) out.add(line.trim())
  return [...out].filter(Boolean)
}

/** Tapa cada aparición literal de cualquiera de los valores (los más largos primero) y recorta. */
export function maskValues(output: string, values: string[]): string {
  let s = output
  for (const v of [...new Set(values.flatMap(variants))].sort((a, b) => b.length - a.length)) s = s.split(v).join(MASK)
  return s
}

/** Lo que se guarda y se cuenta de la salida de un comando: sin los valores, sin tokens conocidos y recortada. */
export function cleanOutput(output: string, values: string[]): string {
  const s = scrubSecrets(maskValues(output, values)).trim()
  return s.length > OUTPUT_KEEP ? `…${s.slice(-OUTPUT_KEEP)}` : s
}
