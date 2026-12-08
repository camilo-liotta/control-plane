import { scrubSecrets } from "./clis.ts"
import type { Action } from "./claude/normalize.ts"
import type { BackgroundTask } from "./shared/types.ts"

/** Cuánto de lo que ya terminó se sigue mostrando. */
export const HISTORY_MS = 24 * 60 * 60 * 1000
const MAX_TASKS = 40
const COMMAND_MAX = 400
const SUMMARY_MAX = 300

/** Una tarea como se guarda: lo que se muestra más lo que solo sabe el server. */
export interface BackgroundRecord extends BackgroundTask {
  runId: string | null
  /**
   * Los ids de conversación que pueden estar en la ruta de su salida: Claude Code la deja en la carpeta del id con el que
   * arrancó el proceso (no cambia con /clear, aunque el stream pase a otro id) y, por las dudas, el del stream al arrancar la tarea.
   */
  claudeSessionIds: string[]
  /** Cuándo arrancó el proceso de la sesión que la lanzó: si hoy es otro, la tarea murió con aquel. */
  runtimeStartedAt: number
  /** La ruta de la salida que informó Claude Code. No se manda a la web. */
  outputFile: string | null
  /** Escucha: hasta dónde se contaron las líneas de su salida (null: todavía no se leyó). */
  scanOffset: number | null
  /** Escucha: cuándo se miró la salida por última vez (para no mirar más de una vez por segundo). */
  scanAt: number
}

export interface BackgroundStore {
  load(sessionId: string): BackgroundRecord[]
  save(sessionId: string, rec: BackgroundRecord): void
  /** Las que siguen "running" de una sesión (o de todas, sin id) pasan a "lost". */
  markLost(sessionId: string | null, at: number): void
  /** Borra las terminadas antes de `before`. */
  prune(before: number): void
}

type BgAction<T extends Action["type"]> = Extract<Action, { type: T }>

/** Lo que se sabe de la llamada que la lanzó (el tool_use de Bash o Monitor). */
export interface BackgroundCall {
  name: string
  input: Record<string, unknown>
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const oneLine = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + "…" : s)

/** El código de salida que Claude Code cuenta en el resumen ("… completed (exit code 0)", "… failed with exit code 3"). */
export function exitCodeOf(summary: string | null): number | null {
  const m = summary ? /\bexit code (-?\d+)/i.exec(summary) : null
  return m ? Number(m[1]) : null
}

const kindOf = (taskType: string, call?: BackgroundCall): BackgroundTask["kind"] =>
  call?.name === "Monitor" ? "monitor" : call?.name === "Bash" || taskType === "local_bash" ? "shell" : "other"

/**
 * Lleva la cuenta de lo que cada sesión dejó corriendo en segundo plano sin ser un subagente (que ya se
 * ven aparte), a partir de los avisos de estado del stream de Claude Code (`task_started`, `task_updated`,
 * `task_notification`, `background_tasks_changed`) y de los eventos que un Monitor le pasa a la sesión.
 * Se guarda en la base: después de reiniciar el server se arma de ahí.
 */
export class BackgroundTasks {
  private cache = new Map<string, Map<string, BackgroundRecord>>()
  /** Las que arrancaron en primer plano: no cuentan hasta que pasen a segundo plano. */
  private foreground = new Map<string, Map<string, BgAction<"bg_started"> & { runtimeStartedAt: number; taskSessionId: string | null; call?: BackgroundCall }>>()
  private store: BackgroundStore
  private clock: () => number

  constructor({ store, now = Date.now }: { store: BackgroundStore; now?: () => number }) {
    this.store = store
    this.clock = now
  }

  private tasks(sessionId: string) {
    let m = this.cache.get(sessionId)
    if (!m) {
      m = new Map(this.store.load(sessionId).map((r) => [r.id, r]))
      this.cache.set(sessionId, m)
    }
    return m
  }

  private put(sessionId: string, rec: BackgroundRecord) {
    this.tasks(sessionId).set(rec.id, rec)
    this.store.save(sessionId, rec)
  }

  forget(sessionId: string) {
    this.cache.delete(sessionId)
    this.foreground.delete(sessionId)
  }

  get(sessionId: string, taskId: string): BackgroundRecord | undefined {
    return this.tasks(sessionId).get(taskId)
  }

  private fresh(a: { taskId: string; taskType: string; description: string }, runtimeStartedAt: number, call?: BackgroundCall): BackgroundRecord {
    return {
      id: a.taskId,
      kind: kindOf(a.taskType, call),
      description: oneLine(a.description, 200),
      command: call ? scrubSecrets(oneLine(str(call.input.command), COMMAND_MAX)) || null : null,
      toolUseId: null,
      startedAt: this.clock(),
      endedAt: null,
      status: "running",
      exitCode: null,
      summary: null,
      eventCount: 0,
      lastEventAt: null,
      stopRequestedAt: null,
      hasOutput: true,
      runId: null,
      claudeSessionIds: [],
      runtimeStartedAt,
      outputFile: null,
      scanOffset: null,
      scanAt: 0,
    }
  }

  /** `task_started`. Devuelve true si cambió lo que se muestra. */
  started(sessionId: string, a: BgAction<"bg_started">, ctx: { runtimeStartedAt: number; taskSessionId: string | null; call?: BackgroundCall }): boolean {
    if (a.ambient || a.taskType === "local_agent") return false
    if (!a.isBackgrounded && !this.tasks(sessionId).has(a.taskId)) {
      let fg = this.foreground.get(sessionId)
      if (!fg) this.foreground.set(sessionId, (fg = new Map()))
      fg.set(a.taskId, { ...a, ...ctx })
      return false
    }
    return this.register(sessionId, a, ctx.runtimeStartedAt, ctx.taskSessionId, ctx.call)
  }

  private register(sessionId: string, a: BgAction<"bg_started">, runtimeStartedAt: number, taskSessionId: string | null, call?: BackgroundCall): boolean {
    const known = this.tasks(sessionId).get(a.taskId)
    // El aviso de lista puede llegar antes que el task_started: este completa lo que aquel no sabía.
    const rec = known ?? this.fresh(a, runtimeStartedAt, call)
    if (known && known.status !== "running" && known.status !== "lost") return false
    rec.kind = kindOf(a.taskType, call)
    if (a.description) rec.description = oneLine(a.description, 200)
    if (call && !rec.command) rec.command = scrubSecrets(oneLine(str(call.input.command), COMMAND_MAX)) || null
    rec.toolUseId = a.toolUseId ?? rec.toolUseId
    rec.runId = a.runId ?? rec.runId
    for (const id of [taskSessionId, a.claudeSessionId]) if (id && !rec.claudeSessionIds.includes(id)) rec.claudeSessionIds.push(id)
    this.put(sessionId, rec)
    return true
  }

  /** `task_updated` con un estado final, o una tarea que pasó a segundo plano. */
  updated(sessionId: string, a: BgAction<"bg_updated">): boolean {
    let changed = false
    if (a.isBackgrounded) {
      const fg = this.foreground.get(sessionId)?.get(a.taskId)
      if (fg) {
        this.foreground.get(sessionId)!.delete(a.taskId)
        changed = this.register(sessionId, { ...fg, isBackgrounded: true }, fg.runtimeStartedAt, fg.taskSessionId, fg.call)
      }
    }
    this.foreground.get(sessionId)?.delete(a.taskId)
    if (a.status) changed = this.finish(sessionId, a.taskId, a.status, {}) || changed
    return changed
  }

  /** `task_notification`: el final de la tarea, con su resumen. */
  ended(sessionId: string, a: BgAction<"bg_ended">): boolean {
    this.foreground.get(sessionId)?.delete(a.taskId)
    return this.finish(sessionId, a.taskId, a.status, { summary: a.summary, outputFile: a.outputFile, toolUseId: a.toolUseId })
  }

  private finish(
    sessionId: string,
    taskId: string,
    status: "completed" | "failed" | "killed",
    extra: { summary?: string | null; outputFile?: string | null; toolUseId?: string | null }
  ): boolean {
    const rec = this.tasks(sessionId).get(taskId)
    if (!rec) return false
    const before = JSON.stringify(rec)
    // Un "lost" (la tarea desapareció de la lista sin aviso) se corrige con el aviso real, que puede llegar después.
    if (rec.status === "running" || rec.status === "lost") {
      rec.status = status
      rec.endedAt = this.clock()
    }
    if (extra.summary && !rec.summary) rec.summary = oneLine(scrubSecrets(extra.summary), SUMMARY_MAX)
    if (rec.exitCode === null) rec.exitCode = exitCodeOf(extra.summary ?? null)
    if (extra.outputFile) rec.outputFile = extra.outputFile
    if (extra.toolUseId && !rec.toolUseId) rec.toolUseId = extra.toolUseId
    if (JSON.stringify(rec) === before) return false
    this.put(sessionId, rec)
    return true
  }

  /** `background_tasks_changed`: lo que no está en la lista ya no corre; lo que está y no se conocía, sí. */
  list(sessionId: string, a: BgAction<"bg_list">, ctx: { runtimeStartedAt: number; taskSessionId?: string | null }): boolean {
    let changed = false
    const ids = new Set(a.tasks.map((t) => t.taskId))
    const known = this.tasks(sessionId)
    for (const t of a.tasks) {
      // Una que se dio por perdida pero Claude Code la sigue listando (este mismo proceso) vuelve a correr.
      const was = known.get(t.taskId)
      if (was?.status === "lost" && was.runtimeStartedAt === ctx.runtimeStartedAt) {
        was.status = "running"
        was.endedAt = null
        this.put(sessionId, was)
        changed = true
      }
      if (was) continue
      // Solo los comandos: los otros tipos (mantenimiento, etc.) se registran con su task_started, que dice si hay que mostrarlos.
      if (t.taskType !== "local_bash") continue
      const fg = this.foreground.get(sessionId)?.get(t.taskId)
      if (fg) continue // todavía en primer plano: el task_started que sigue la registra con su llamada
      const rec = this.fresh(t, ctx.runtimeStartedAt)
      if (ctx.taskSessionId) rec.claudeSessionIds.push(ctx.taskSessionId)
      this.put(sessionId, rec)
      changed = true
    }
    for (const rec of known.values()) {
      if (rec.status !== "running" || ids.has(rec.id) || rec.runtimeStartedAt !== ctx.runtimeStartedAt) continue
      rec.status = "lost"
      rec.endedAt = this.clock()
      this.put(sessionId, rec)
      changed = true
    }
    return changed
  }

  /** El archivo de salida que se encontró (ya validado por resolveOutputFile) para no volver a buscarlo. */
  rememberOutput(sessionId: string, taskId: string, file: string) {
    const rec = this.tasks(sessionId).get(taskId)
    if (!rec || rec.outputFile === file) return
    rec.outputFile = file
    this.store.save(sessionId, rec)
  }

  /**
   * Un evento de Monitor que Claude Code mostró en el stream. No todos se ven ahí (la mayoría solo abre un turno de la sesión sin
   * decir de qué tarea): por eso, mientras se pueda leer su salida, los eventos son las líneas de esa salida (ver `scanned`).
   */
  event(sessionId: string, taskId: string): boolean {
    const rec = this.tasks(sessionId).get(taskId)
    if (!rec || rec.status !== "running") return false
    if (rec.scanOffset === null) rec.eventCount++
    rec.lastEventAt = this.clock()
    this.put(sessionId, rec)
    return true
  }

  /** Las escuchas que corren y hay que volver a mirar (a lo sumo una vez por segundo cada una). */
  monitorsToScan(sessionId: string, everyMs = 1000): BackgroundRecord[] {
    const now = this.clock()
    return [...this.tasks(sessionId).values()].filter((r) => r.kind === "monitor" && r.status === "running" && now - r.scanAt >= everyMs)
  }

  /** Las líneas nuevas que se leyeron de la salida de una escucha: son eventos que le pasó a la sesión. */
  scanned(sessionId: string, taskId: string, scan: { lines: number; next: number; mtimeMs: number } | null): boolean {
    const rec = this.tasks(sessionId).get(taskId)
    if (!rec) return false
    rec.scanAt = this.clock()
    if (!scan) return false
    // Si empieza de cero (la primera vez), lo que había ya cuenta; después, solo lo nuevo.
    const before = rec.eventCount
    if (rec.scanOffset === null) rec.eventCount = scan.lines
    else rec.eventCount += scan.lines
    rec.scanOffset = scan.next
    if (rec.eventCount !== before) rec.lastEventAt = Math.round(scan.mtimeMs) || this.clock()
    this.put(sessionId, rec)
    return rec.eventCount !== before
  }

  /** Se le mandó a la sesión el pedido de cortarla (hasta que llegue el aviso final). */
  stopRequested(sessionId: string, taskId: string): boolean {
    const rec = this.tasks(sessionId).get(taskId)
    if (!rec || rec.status !== "running") return false
    rec.stopRequestedAt = this.clock()
    this.put(sessionId, rec)
    return true
  }

  /** El proceso de la sesión terminó: lo que seguía corriendo murió con él y no se sabe cómo terminó. */
  runtimeEnded(sessionId: string) {
    this.foreground.delete(sessionId)
    this.store.markLost(sessionId, this.clock())
    this.cache.delete(sessionId)
  }

  /** Para mostrar: lo que corre y lo que terminó en el último día. `live`: el proceso actual de la sesión (null si no corre). */
  view(sessionId: string, live: { runtimeStartedAt: number } | null): BackgroundTask[] {
    const now = this.clock()
    const out: BackgroundTask[] = []
    for (const rec of this.tasks(sessionId).values()) {
      const { runId: _r, claudeSessionIds: _c, runtimeStartedAt, outputFile: _o, ...pub } = rec
      let view: BackgroundTask = pub
      // Corría con un proceso que ya no es el de la sesión (o ya no hay): no hay quien la corte ni quien avise.
      if (rec.status === "running" && (!live || live.runtimeStartedAt !== runtimeStartedAt)) view = { ...pub, status: "lost", endedAt: pub.lastEventAt ?? pub.startedAt }
      if (view.status !== "running" && now - (view.endedAt ?? view.startedAt) > HISTORY_MS) continue
      out.push(view)
    }
    const rank = (t: BackgroundTask) => (t.status === "running" ? 0 : 1)
    return out.sort((a, b) => rank(a) - rank(b) || (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt) || b.startedAt - a.startedAt).slice(0, MAX_TASKS)
  }

  prune() {
    this.store.prune(this.clock() - HISTORY_MS)
  }
}
