import type { Accounts } from "./accounts.ts"
import type { Clis } from "./clis.ts"
import type { Db, SessionRecord } from "./db.ts"
import type { Hub } from "./hub.ts"
import type { Orchestration } from "./orchestration.ts"
import type { SessionManager } from "./sessions.ts"
import type { CliAuthState, CliJob, Draft, LoginNeed, LoginNeedState, LoginRequest } from "./shared/types.ts"
import type { UserTasks } from "./user-tasks.ts"
import { now, oneLine, shortId } from "./util.ts"

/**
 * Logins que hay que hacer para seguir: los que pide una sesión desde el chat (request_login) y los que
 * frenan una propuesta (needsLogin). Un "login" es un CLI del catálogo o, con cli "claude", la cuenta de
 * Claude Code del proyecto.
 *
 * Acá vive el estado de cada login (en memoria, lo mantienen las consultas), el sondeo que lo renueva
 * mientras haya algo esperando (propuestas frenadas, pedidos pendientes, tareas abiertas con `cli`) y lo que
 * pasa cuando un login queda en "ok": el pedido se cierra y avisa, la tarea se cierra sola, y las propuestas
 * se re-emiten (en AFK, las que estaban frenadas salen solas).
 */

const DAY = 24 * 60 * 60 * 1000
export const POLL_MS = 30_000
/** Cuántos logins puede pedir una propuesta. */
const MAX_NEEDS = 4

export const BLOCKED_BY_LOGIN = "blocked_by_login"

/** Enviar una propuesta frenada por un login, sin force. */
export class LoginBlockedError extends Error {
  readonly code = BLOCKED_BY_LOGIN
  readonly blockedBy: LoginNeedState[]
  constructor(blockedBy: LoginNeedState[]) {
    super(`Falta loguear ${blockedBy.map(describeBlock).join(", ")}. Esperá a que se loguee o enviala igual.`)
    this.blockedBy = blockedBy
  }
}

const STATE_ES: Record<CliAuthState, string> = { ok: "logueado", expired: "con la sesión vencida", logged_out: "sin login", unknown: "sin saber si tiene login" }

/** "GitHub CLI (sin login)". */
export function describeBlock(b: LoginNeedState): string {
  return `${b.name}${b.label ? ` · ${b.label}` : ""} (${STATE_ES[b.state]})`
}

interface Entry {
  installed: boolean
  state: CliAuthState
  account: string | null
  at: number
}

/** Lo que Orchestration y UserTasks usan de acá (para no depender de la clase entera). */
export interface LoginHook {
  poke(): void
  refresh(projectId: string, needs: LoginNeed[]): Promise<void>
}

export interface LoginsDeps {
  db: Db
  hub: Hub
  sessions: SessionManager
  clis: Clis
  accounts: Accounts
  tasks: UserTasks
  orchestration: Orchestration
  /** Cada cuánto se vuelven a consultar los logins que esperan (30 s). Solo lo cambian las pruebas. */
  pollMs?: number
}

export class Logins implements LoginHook {
  private deps: LoginsDeps
  private states = new Map<string, Entry>()
  /** Lo que se está consultando ahora, por login: nunca dos consultas del mismo a la vez. */
  private inflight = new Map<string, Promise<Entry>>()
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private off: () => void
  private offInstall: () => void
  private disposed = false
  /** Cuándo arrancó esto: una tarea de antes se da por vista aunque no hayamos visto el login caído. */
  private startedAt = now()
  /** Tareas de login que vimos con el login sin hacer: solo esas se cierran solas al quedar en ok (no una creada con el login ya hecho). */
  private seenPending = new Set<string>()

  constructor(deps: LoginsDeps) {
    this.deps = deps
    deps.db.setDraftEnricher((d) => this.enrich(d))
    deps.orchestration.setLogins(this)
    deps.tasks.setLogins(this)
    // Apenas termina un login (de la tarjeta, de una tarea o de Herramientas) se vuelve a mirar lo que esperaba.
    this.off = deps.clis.onLoginDone((job) => void this.afterLogin(job))
    // Instalaron un CLI (un job o el escaneo de la vista de CLIs): lo que lo esperaba se vuelve a mirar.
    this.offInstall = deps.clis.onInstalled((ids) => void this.afterInstall(ids))
    this.poke()
  }

  dispose() {
    this.disposed = true
    this.off()
    this.offInstall()
    this.stop()
  }

  // ------------------------------------------------------------------ qué es un login

  /** El login que identifica un pedido: para "claude", la cuenta del proyecto. */
  private keyOf(projectId: string, need: LoginNeed): string {
    return need.cli === "claude" ? `claude:${this.deps.accounts.forProject(projectId).id}` : `${need.cli}:${need.credential}`
  }

  private describe(projectId: string, need: LoginNeed): { name: string; label: string | null; accountId: string | null } {
    if (need.cli === "claude") {
      const a = this.deps.accounts.forProject(projectId)
      return { name: `Claude Code (${a.name})`, label: null, accountId: a.id }
    }
    const spec = this.deps.clis.specs().find((c) => c.id === need.cli)
    const auth = spec?.auth ?? []
    return { name: spec?.name ?? need.cli, label: auth.length > 1 ? (auth[need.credential]?.label ?? null) : null, accountId: null }
  }

  /** El login con su estado ahora (el último que se consultó; sin consulta, "unknown"). */
  stateOf(projectId: string, need: LoginNeed): LoginNeedState {
    const e = this.states.get(this.keyOf(projectId, need))
    return { cli: need.cli, credential: need.credential, ...this.describe(projectId, need), state: e?.state ?? "unknown", installed: e?.installed ?? true }
  }

  /** Lo que frena a una propuesta: los logins que no están en "ok". */
  blockedBy(projectId: string, needs: LoginNeed[]): LoginNeedState[] {
    return needs.map((n) => this.stateOf(projectId, n)).filter((s) => s.state !== "ok")
  }

  /** Completa `blockedBy` al leer una propuesta (una propuesta ya enviada o descartada no está frenada). */
  private enrich(d: Draft): Draft {
    if (!d.needsLogin.length || (d.state !== "staged" && d.state !== "ready")) return d
    return { ...d, blockedBy: this.blockedBy(d.projectId, d.needsLogin) }
  }

  /**
   * Valida lo que pide una sesión: el CLI tiene que estar en el catálogo, tener esa credencial y tener login
   * (`login` o `terminalLogin`). "claude" siempre vale.
   */
  resolveNeed(input: { cli: string; credential?: number | null }): LoginNeed {
    const cli = String(input.cli ?? "").trim()
    if (!cli) throw new Error('Falta el CLI: un id del catálogo (mirá list_clis) o "claude"')
    if (cli === "claude") return { cli, credential: 0 }
    const credential = Math.max(0, Math.round(Number(input.credential ?? 0)) || 0)
    const spec = this.deps.clis.specs().find((c) => c.id === cli)
    if (!spec) throw new Error(`"${cli}" no está en el catálogo de CLIs: mirá los ids con list_clis (o usá "claude" para la cuenta de Claude Code)`)
    const auth = spec.auth?.[credential]
    if (!auth) throw new Error(`${spec.name} no tiene la credencial ${credential}`)
    if (!auth.login && !auth.terminalLogin) throw new Error(`${spec.name} no tiene un login que el usuario pueda hacer desde acá`)
    return { cli, credential }
  }

  /** Las `needsLogin` de una propuesta: validadas, sin repetidas, y con su estado ya consultado (así `blockedBy` sale bien). */
  async needs(projectId: string, input: { cli: string; credential?: number | null }[] | undefined): Promise<LoginNeed[]> {
    if (!input?.length) return []
    if (input.length > MAX_NEEDS) throw new Error(`needsLogin admite hasta ${MAX_NEEDS} logins`)
    const seen = new Set<string>()
    const out: LoginNeed[] = []
    for (const raw of input) {
      const need = this.resolveNeed(raw)
      const key = this.keyOf(projectId, need)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(need)
    }
    await this.refresh(projectId, out)
    return out
  }

  // ------------------------------------------------------------------ consultas

  /** Consulta el login de nuevo (nunca dos a la vez del mismo) y, si cambió algo, lo propaga. */
  check(projectId: string, need: LoginNeed): Promise<Entry> {
    const key = this.keyOf(projectId, need)
    const running = this.inflight.get(key)
    if (running) return running
    const p = this.query(projectId, need)
      .then((entry) => {
        const before = this.states.get(key)
        this.states.set(key, entry)
        this.reconcile(before?.state !== entry.state ? new Set([key]) : new Set())
        return entry
      })
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key)
      })
    this.inflight.set(key, p)
    return p
  }

  private async query(projectId: string, need: LoginNeed): Promise<Entry> {
    try {
      if (need.cli === "claude") {
        const a = this.deps.accounts.forProject(projectId)
        const state = await this.deps.accounts.loginState(a, true)
        return { state, account: this.deps.accounts.cachedAuth(a.id)?.email ?? null, installed: true, at: now() }
      }
      const r = await this.deps.clis.credential(need.cli, need.credential, true)
      return { state: r?.credential?.state ?? "unknown", account: r?.credential?.account ?? null, installed: r?.cli.installed ?? true, at: now() }
    } catch {
      return { state: "unknown", account: null, installed: true, at: now() }
    }
  }

  async refresh(projectId: string, needs: LoginNeed[]): Promise<void> {
    await Promise.all(needs.map((n) => this.check(projectId, n)))
  }

  /** Lo que ven las sesiones con list_clis: la cuenta de Claude Code del proyecto. */
  async claudeLine(projectId: string): Promise<string> {
    const a = this.deps.accounts.forProject(projectId)
    const state = await this.deps.accounts.loginState(a).catch((): CliAuthState => "unknown")
    const email = this.deps.accounts.cachedAuth(a.id)?.email
    const text: Record<CliAuthState, string> = { ok: "logueado", expired: "VENCIDO", logged_out: "sin login", unknown: "no se sabe" }
    return `- claude (Claude Code, cuenta «${a.name}», la del proyecto) · ${text[state]}${email && state === "ok" ? ` (${email})` : ""}`
  }

  // ------------------------------------------------------------------ pedidos desde el chat

  private view(r: Omit<LoginRequest, "state">): LoginRequest {
    return { ...r, state: this.stateOf(r.projectId, r.need) }
  }

  /** Los pendientes y los cerrados en las últimas 24 h (para el snapshot). */
  list(): LoginRequest[] {
    return this.deps.db.listLoginRequests({ closedSince: now() - DAY }).map((r) => this.view(r))
  }

  private emit(id: string) {
    const r = this.deps.db.getLoginRequest(id)
    if (r) this.deps.hub.broadcast({ type: "login_request", request: this.view(r) })
  }

  private extraAsking = new Map<string, Set<string>>()

  /**
   * request_login: el botón para loguearse aparece en el mensaje de quien pide. Si ya está logueado no crea
   * nada; si el proyecto ya tiene un pedido pendiente para lo mismo, lo reusa.
   */
  async request(from: SessionRecord, input: { cli: string; credential?: number | null; why?: string | null }): Promise<string> {
    const need = this.resolveNeed(input)
    if (need.cli !== "claude") {
      const installed = (await this.deps.clis.view().catch(() => null))?.clis.find((c) => c.id === need.cli)?.installed
      if (installed === false) throw new Error(`${this.describe(from.projectId, need).name} no está instalado en esta máquina: no hay a qué loguearse todavía`)
    }
    const entry = await this.check(from.projectId, need)
    const info = this.describe(from.projectId, need)
    if (entry.state === "ok") return `${info.name} ya está logueado${entry.account ? ` como ${entry.account}` : ""}: no hace falta pedir nada.`
    const key = this.keyOf(from.projectId, need)
    const twin = this.deps.db.listLoginRequests({ projectId: from.projectId }).find((r) => r.status === "pending" && this.keyOf(r.projectId, r.need) === key)
    if (twin) {
      if (twin.sessionId !== from.id) {
        const also = this.extraAsking.get(twin.id) ?? new Set<string>()
        also.add(from.id)
        this.extraAsking.set(twin.id, also)
      }
      this.poke()
      return `Ya hay un pedido de login para eso: ${twin.id}. Cuando el usuario quede logueado en ${info.name} te aviso. Seguí con lo que no dependa de esto.`
    }
    const r: Omit<LoginRequest, "state"> = {
      id: shortId("lr_"),
      projectId: from.projectId,
      sessionId: from.id,
      need,
      why: input.why?.trim() ? oneLine(input.why, 300) : null,
      status: "pending",
      createdAt: now(),
      doneAt: null,
    }
    this.deps.db.insertLoginRequest(r)
    this.emit(r.id)
    // Avisa como una tarea nueva (toast, sonido y aviso nativo): el "Ver" lleva al chat de quien lo pidió, donde está el botón.
    this.deps.hub.broadcast({
      type: "toast",
      level: "info",
      event: "task",
      title: `${from.name} te pide un login`,
      body: info.name,
      projectId: from.projectId,
      sessionId: from.id,
    })
    this.poke()
    return `Pedido ${r.id}: en tu mensaje aparece el botón para que el usuario se loguee en ${info.name}. Cuando quede logueado te aviso. Seguí con lo que no dependa de esto.`
  }

  /** El usuario dice "ya no hace falta". */
  dismiss(id: string): LoginRequest {
    const r = this.deps.db.getLoginRequest(id)
    if (!r) throw new Error("No existe ese pedido de login")
    if (r.status !== "pending") return this.view(r)
    this.deps.db.updateLoginRequest(id, { status: "dismissed", doneAt: now() })
    this.emit(id)
    const name = this.describe(r.projectId, r.need).name
    void this.tell(r, `[control-plane] El usuario descartó el pedido de login ${r.id}: ya no hace falta que se loguee en ${name}.`, `Se descartó el pedido de login en ${name}.`)
    this.extraAsking.delete(id)
    return this.view(this.deps.db.getLoginRequest(id)!)
  }

  /** El login de un pedido quedó en "ok". */
  private resolve(r: Omit<LoginRequest, "state">, account: string | null) {
    this.deps.db.updateLoginRequest(r.id, { status: "done", doneAt: now() })
    this.emit(r.id)
    const name = this.describe(r.projectId, r.need).name
    void this.tell(
      r,
      `[control-plane] El usuario ya se logueó en ${name}${account ? ` (${account})` : ""}: el pedido ${r.id} está listo. Si estabas esperando esto, seguí.`,
      `Quedó logueado ${name}: el pedido de login está listo.`
    )
  }

  private async tell(r: Omit<LoginRequest, "state">, text: string, notice: string) {
    const ids = new Set([r.sessionId, ...(this.extraAsking.get(r.id) ?? [])])
    this.extraAsking.delete(r.id)
    for (const id of ids) {
      const s = this.deps.db.getSession(id)
      if (!s || s.archivedAt) continue
      await this.deps.sessions.send(s.id, text, { origin: "control", event: { kind: "notice", level: "info", text: notice } }).catch(() => {})
    }
  }

  // ------------------------------------------------------------------ qué pasa cuando cambia un login

  /**
   * Con los estados que hay: cierra los pedidos y las tareas de logins que quedaron en "ok" y re-emite lo que
   * cambió (pedidos y propuestas). Un login solo cierra algo pedido antes de la consulta que lo vio logueado.
   */
  private reconcile(changed: Set<string>) {
    if (this.disposed) return
    const { db, tasks, orchestration } = this.deps
    for (const r of db.listLoginRequests().filter((x) => x.status === "pending")) {
      const key = this.keyOf(r.projectId, r.need)
      const e = this.states.get(key)
      if (e?.state === "ok" && e.at >= r.createdAt) this.resolve(r, e.account)
      else if (changed.has(key)) this.emit(r.id)
    }
    for (const t of tasks.list().filter((x) => x.status === "open" && x.cli)) {
      const e = this.states.get(this.keyOf(t.projectId, { cli: t.cli!.id, credential: t.cli!.credential }))
      if (!e) continue
      if (e.state !== "ok") this.seenPending.add(t.id)
      else if (e.at >= t.createdAt && (this.seenPending.has(t.id) || t.createdAt < this.startedAt)) tasks.closeLogin(t.id)
    }
    if (changed.size) {
      const projects = new Set(
        db
          .listDrafts({ states: ["staged", "ready"] })
          .filter((d) => d.needsLogin.some((n) => changed.has(this.keyOf(d.projectId, n))))
          .map((d) => d.projectId)
      )
      for (const p of projects) orchestration.loginsChanged(p)
    }
  }

  // ------------------------------------------------------------------ sondeo

  /** Lo que está esperando un login (sin repetir): propuestas frenadas, pedidos pendientes y tareas abiertas con `cli`. */
  watched(): Map<string, { projectId: string; need: LoginNeed }> {
    const { db, tasks } = this.deps
    const out = new Map<string, { projectId: string; need: LoginNeed }>()
    const add = (projectId: string, need: LoginNeed) => {
      const key = this.keyOf(projectId, need)
      // Un CLI que no está instalado no se consulta: se vuelve a mirar cuando se instale (afterInstall).
      if (this.states.get(key)?.installed === false) return
      if (!out.has(key)) out.set(key, { projectId, need })
    }
    for (const d of db.listDrafts({ states: ["staged", "ready"] })) for (const b of d.blockedBy) add(d.projectId, { cli: b.cli, credential: b.credential })
    for (const r of db.listLoginRequests().filter((x) => x.status === "pending")) {
      const s = db.getSession(r.sessionId)
      if (s && !s.archivedAt) add(r.projectId, r.need)
    }
    for (const t of tasks.list().filter((x) => x.status === "open" && x.cli)) add(t.projectId, { cli: t.cli!.id, credential: t.cli!.credential })
    return out
  }

  /** Prende el sondeo si hay algo esperando (y no estaba prendido). Se apaga solo cuando no queda nada. */
  poke() {
    if (this.disposed) return
    if (this.timer) {
      // Ya sondeando: lo que se suma y nunca se consultó se mira enseguida, sin esperar al próximo ciclo.
      for (const [key, w] of this.watched()) if (!this.states.has(key) && !this.inflight.has(key)) void this.check(w.projectId, w.need).catch(() => {})
      return
    }
    if (!this.watched().size) return
    this.timer = setInterval(() => void this.tick(), this.deps.pollMs ?? POLL_MS)
    this.timer.unref?.()
    void this.tick()
  }

  private stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  get polling(): boolean {
    return this.timer !== null
  }

  private async tick() {
    if (this.ticking || this.disposed) return
    this.ticking = true
    try {
      const w = this.watched()
      if (!w.size) return this.stop()
      await Promise.all([...w.values()].map(({ projectId, need }) => this.check(projectId, need).catch(() => {})))
      if (!this.disposed && !this.watched().size) this.stop()
    } finally {
      this.ticking = false
    }
  }

  /** Se instalaron CLIs: se olvida que no lo estaban y se consulta lo que los esperaba. */
  private async afterInstall(ids: string[]) {
    if (this.disposed) return
    const { db, tasks } = this.deps
    const need: { projectId: string; need: LoginNeed }[] = []
    for (const d of db.listDrafts({ states: ["staged", "ready"] })) for (const n of d.needsLogin) need.push({ projectId: d.projectId, need: n })
    for (const r of db.listLoginRequests().filter((x) => x.status === "pending")) need.push({ projectId: r.projectId, need: r.need })
    for (const t of tasks.list().filter((x) => x.status === "open" && x.cli)) need.push({ projectId: t.projectId, need: { cli: t.cli!.id, credential: t.cli!.credential } })
    const mine = need.filter((n) => ids.includes(n.need.cli))
    for (const n of mine) {
      const key = this.keyOf(n.projectId, n.need)
      if (this.states.get(key)?.installed === false) this.states.delete(key)
    }
    await Promise.all(mine.map((n) => this.check(n.projectId, n.need).catch(() => {})))
    this.poke()
  }

  /** Terminó un login: se mira enseguida lo que esperaba ese CLI (o la cuenta de Claude Code). */
  private async afterLogin(job: CliJob) {
    if (this.disposed) return
    const mine = [...this.watched().values()].filter((w) => w.need.cli === job.cliId)
    await Promise.all(mine.map(({ projectId, need }) => this.check(projectId, need).catch(() => {})))
  }
}
