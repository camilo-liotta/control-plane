import type { AuthHit } from "./claude/auth-text.ts"
import type { Clis } from "./clis.ts"
import type { AccountRecord, Db, SessionRecord, StoredLoginLost } from "./db.ts"
import type { Hub } from "./hub.ts"
import type { Orchestration } from "./orchestration.ts"
import type { Accounts } from "./accounts.ts"
import type { SessionManager } from "./sessions.ts"
import type { CliJob, SessionLoginLost } from "./shared/types.ts"
import { errorMessage, now, oneLine } from "./util.ts"
import { LimitedError } from "./limit.ts"

/**
 * Cuando Claude Code pierde el login de una cuenta (la sesión de OAuth venció y no se pudo renovar, o se revocó), cada turno
 * de sus sesiones termina con un error de autenticación. Acá:
 *
 * - Se reconoce por el error del fin de turno (ver claude/auth-text.ts): la cuenta queda marcada como vencida (Accounts.markExpired)
 *   y la sesión, frenada por el login (`loginLost`, guardada en la base: si se reinicia el server, sigue marcada).
 * - Se avisa una vez por cuenta (un toast, que llega también como aviso nativo). No se reintenta nada: un turno más solo
 *   fallaría igual.
 * - Mientras la cuenta está vencida, cada 30 s se consulta `claude auth status` (forzado). Ojo: con un token vencido o revocado
 *   `auth status` puede seguir diciendo loggedIn: true, así que "volvió" exige además un login nuevo: o el job de login de acá
 *   termina bien, o el archivo de credenciales cambió desde que se perdió. Donde no hay archivo (el llavero de macOS) se prueba
 *   una vez; si la sesión retomada vuelve a fallar, de ahí en adelante solo vale el login nuevo.
 * - Al volver el login, las sesiones que se cortaron por el error reciben el mismo «seguí» que con el límite de uso, de a una
 *   y respetando el ajuste «Retomar solas» (resumeOnRenewal).
 */

/** Cada cuánto se mira si volvió el login de una cuenta vencida. */
export const POLL_MS = 30_000
/** Entre una sesión que sigue y la próxima. */
export const CONTINUE_GAP_MS = 4_000
/** Sin archivo de credenciales (el llavero de macOS), tras un "volvió" falso: cuánto se espera para volver a probar. */
export const STRICT_COOLDOWN_MS = 10 * 60_000
/** Una sesión retomada que vuelve a perder el login dentro de este tiempo dice que el "volvió" era falso. */
export const FALSE_RESTORE_MS = 90_000
const MAX_ATTEMPTS = 3

/** Lo que se le pide a una sesión cuyo turno se cortó por el login. Va como mensaje del sistema, no del usuario. */
export const loginContinuePrompt = () =>
  "Volvió el login de Claude Code y se había cortado tu turno por un error de autenticación. Revisá si quedó algo a medias y seguí con lo que estabas haciendo."

/**
 * Arranca (o devuelve el que ya corre) el login de una cuenta de Claude Code: `<claude de la cuenta> auth login` con el entorno de
 * esa cuenta. Lo usan la ruta de Cuentas y, desde el server, las tareas para vos y los pedidos de login con `cli: "claude"`.
 */
export function startAccountLogin(clis: Clis, accounts: Accounts, a: AccountRecord): CliJob {
  return clis.loginAccount({ id: a.id, name: a.name, bin: accounts.bin(a), env: accounts.env(a) })
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export interface LoginWatchDeps {
  db: Db
  hub: Hub
  sessions: SessionManager
  orchestration: Orchestration
  accounts: Accounts
  /** Para avisar a la web que cambió una cuenta. */
  broadcastAccount: (accountId: string) => void
  /** El ajuste «Retomar solas». */
  resumeEnabled: () => boolean
  /** Después de que siguieron las sesiones cortadas: sale lo que esperaba el login (mensajes retenidos, pasos de planes, lotes). */
  onRestored?: (accountId: string) => void
  clock?: () => number
  pollMs?: number
  gapMs?: number
}

export class LoginWatch {
  private db: Db
  private hub: Hub
  private sessions: SessionManager
  private o: Orchestration
  private accounts: Accounts
  private broadcastAccount: (accountId: string) => void
  private resumeEnabled: () => boolean
  private onRestored: (accountId: string) => void
  /** Cuentas cuyo login volvió y todavía no soltaron lo que esperaba (primero siguen las sesiones cortadas, después sale lo demás). */
  private releasing: string[] = []
  private clock: () => number
  private pollMs: number
  private gapMs: number
  private timer: NodeJS.Timeout | null = null
  /** Cuentas donde un "volvió" ya falló: solo vale un login nuevo. */
  private strict = new Map<string, number>()
  private restoredAt = new Map<string, number>()
  /** El archivo de credenciales de cada cuenta vencida cuando se perdió el login. */
  private stamps = new Map<string, string | null>()
  private queue: string[] = []
  private running: Promise<void> | null = null
  private polling = false
  private continuing = new Set<string>()
  private cancelled = new Set<string>()
  private attempts = new Map<string, number>()
  private disposed = false

  constructor(deps: LoginWatchDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.sessions = deps.sessions
    this.o = deps.orchestration
    this.accounts = deps.accounts
    this.broadcastAccount = deps.broadcastAccount
    this.resumeEnabled = deps.resumeEnabled
    this.onRestored = deps.onRestored ?? (() => {})
    this.clock = deps.clock ?? now
    this.pollMs = deps.pollMs ?? POLL_MS
    this.gapMs = deps.gapMs ?? CONTINUE_GAP_MS
    this.sessions.logins = this
  }

  /** Al levantar el server: las cuentas con sesiones frenadas por el login vuelven a quedar vencidas y se retoma lo que ya volvió. */
  start() {
    for (const rec of this.db.listLoginLostSessions()) {
      const l = rec.loginLost!
      // Una cuenta que ya no existe no se puede reautenticar: la marca de la sesión no vale.
      if (!this.accounts.get(l.accountId)) {
        this.db.updateSession(rec.id, { loginLost: null })
        continue
      }
      this.accounts.markExpired(l.accountId, l.message, l.since)
      if (!this.stamps.has(l.accountId)) this.stamps.set(l.accountId, l.credStamp)
    }
    this.arm()
    this.safePoll()
  }

  /** Cuando termina lo que estaba retomando (para cerrar ordenado, y para los tests). */
  async settled() {
    await this.running?.catch(() => {})
  }

  dispose() {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** El intervalo corre mientras haya una cuenta vencida o una sesión esperando. */
  private arm() {
    if (this.disposed || this.timer) return
    this.timer = setInterval(() => this.safePoll(), this.pollMs)
    this.timer.unref()
  }

  private safePoll() {
    this.poll().catch((err) => console.error(`No pude revisar el login de Claude Code: ${errorMessage(err)}`))
  }

  // ---------------------------------------------------------------- consultas

  sessionView(rec: SessionRecord): SessionLoginLost | null {
    const l = rec.loginLost
    if (!l) return null
    const { credStamp: _stamp, ...view } = l
    return { ...view, willResume: l.interrupted && this.resumeEnabled() }
  }

  /** Las sesiones de la cuenta que esperan a que vuelva el login. */
  private waitingOf(accountId: string): SessionRecord[] {
    return this.db.listLoginLostSessions().filter((r) => r.loginLost!.accountId === accountId)
  }

  // ---------------------------------------------------------------- detectar

  /** Un turno de la sesión terminó con un error de autenticación. */
  lost(rec: SessionRecord, accountId: string, hit: AuthHit) {
    if (this.disposed) return
    const a = this.accounts.get(accountId)
    const t = this.clock()
    const first = this.accounts.markExpired(accountId, hit.message, t)
    const info = this.accounts.expiredInfo(accountId)!
    if (first || !this.stamps.has(accountId)) this.stamps.set(accountId, a ? this.accounts.credentialsStamp(a) : null)
    const prev = this.db.getSession(rec.id)?.loginLost ?? null
    // Un "volvió" reciente que no era cierto (pasa con un token revocado: `auth status` lo ve bien): de ahora en más, solo un login nuevo.
    const restored = this.restoredAt.get(accountId)
    if (restored !== undefined && t - restored < FALSE_RESTORE_MS) this.strict.set(accountId, t)
    this.restoredAt.delete(accountId)
    const stored: StoredLoginLost = {
      accountId,
      since: prev?.accountId === accountId ? prev.since : info.since,
      interrupted: true,
      message: hit.message,
      credStamp: this.stamps.get(accountId) ?? null,
    }
    this.sessions.update(rec.id, { loginLost: stored })
    if (!prev || prev.accountId !== accountId) {
      this.sessions.addEvent(rec.id, {
        kind: "notice",
        level: "error",
        text: `Claude Code perdió el login de la cuenta ${this.accountName(accountId)}. ${this.resumeEnabled() ? "control-plane la retoma sola cuando se vuelva a loguear" : "Esperá a que se vuelva a loguear"}: reautenticá desde Cuentas (o con claude auth login).`,
      })
    }
    if (first) {
      this.hub.broadcast({
        type: "toast",
        level: "error",
        event: "error",
        title: `Claude Code perdió el login de ${this.accountName(accountId)}`,
        body: "Las sesiones de esa cuenta quedan frenadas. Reautenticá desde Cuentas.",
        projectId: rec.projectId,
        sessionId: rec.id,
      })
    }
    this.broadcastAccount(accountId)
    this.arm()
  }

  /**
   * Un turno terminó bien: el login anda. Esa sesión ya no está frenada (si alguien le escribió a mano después de loguear, no se le
   * manda otro «seguí» encima) y, si la cuenta figuraba vencida, vuelve y siguen las demás.
   */
  onTurnOk(rec: SessionRecord, accountId: string) {
    if (this.disposed) return
    const own = this.db.getSession(rec.id)?.loginLost
    if (own) this.sessions.update(rec.id, { loginLost: null })
    this.queue = this.queue.filter((id) => id !== rec.id)
    if (this.accounts.expiredInfo(accountId)) {
      this.strict.delete(accountId)
      this.restore(accountId)
    }
  }

  private accountName(accountId: string): string {
    return this.accounts.get(accountId)?.name ?? "de siempre"
  }

  // ---------------------------------------------------------------- volver

  /** Un job de login terminó: se consulta de nuevo el estado de la cuenta y, si salió bien, vuelve. */
  async onLoginJob(job: CliJob) {
    if (this.disposed || job.cliId !== "claude" || !job.accountId) return
    const a = this.accounts.get(job.accountId)
    if (!a) return
    const auth = await this.accounts.authStatus(a, true)
    if (job.status === "done" && auth.loggedIn) {
      this.strict.delete(a.id)
      this.restore(a.id)
    } else {
      this.broadcastAccount(a.id)
    }
  }

  /** Mira las cuentas vencidas y retoma las sesiones de las que ya volvieron. */
  async poll() {
    if (this.disposed || this.polling) return
    this.polling = true
    try {
      const waiting = this.db.listLoginLostSessions()
      // Las cuentas vencidas (con o sin sesiones esperando) y las de las sesiones que esperan un reintento.
      const ids = new Set([...this.accounts.expiredIds(), ...waiting.map((r) => r.loginLost!.accountId)])
      for (const id of ids) {
        const a = this.accounts.get(id)
        if (!a) continue
        if (this.accounts.expiredInfo(id)) {
          const auth = await this.accounts.authStatus(a, true)
          if (!auth.loggedIn) continue
          const stamp = this.accounts.credentialsStamp(a)
          const lostStamp = this.stamps.get(id) ?? null
          // Con archivo de credenciales: tiene que haber cambiado. Sin archivo (llavero): una prueba, salvo que ya haya fallado.
          const strictAt = this.strict.get(id)
          const back = stamp !== null ? stamp !== lostStamp : strictAt === undefined || this.clock() - strictAt > STRICT_COOLDOWN_MS
          if (back) this.restore(id)
        } else {
          // Ya volvió pero alguna sesión no se pudo retomar (falló el envío): se vuelve a intentar.
          for (const r of waiting) if (r.loginLost!.accountId === id) this.enqueue(r.id)
        }
      }
      // Las cuentas marcadas sin ninguna sesión esperando (se archivaron) siguen vencidas hasta un login, pero no hace falta mirar.
      this.kick()
      if (!ids.size && !this.queue.length && this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
    } finally {
      this.polling = false
    }
  }

  /** La cuenta volvió a tener login: las sesiones que se cortaron siguen. */
  private restore(accountId: string) {
    const was = this.accounts.clearExpired(accountId)
    this.stamps.delete(accountId)
    this.restoredAt.set(accountId, this.clock())
    const sessions = this.waitingOf(accountId)
    for (const r of sessions) this.enqueue(r.id)
    this.broadcastAccount(accountId)
    if (was) {
      const resume = this.resumeEnabled() ? sessions.filter((r) => r.loginLost!.interrupted).length : 0
      this.hub.broadcast({
        type: "toast",
        level: "info",
        title: `Volvió el login de ${this.accountName(accountId)}`,
        body: resume ? `Siguen ${resume} ${resume === 1 ? "sesión" : "sesiones"}.` : undefined,
      })
    }
    if (!this.releasing.includes(accountId)) this.releasing.push(accountId)
    this.kick()
  }

  /** Una sesión que estaba trabajando cuando la cuenta ya figuraba vencida (por ejemplo, tras un reinicio): queda marcada para seguir cuando vuelva. */
  adopt(sessionId: string): boolean {
    const rec = this.db.getSession(sessionId)
    if (!rec || rec.archivedAt || rec.loginLost) return false
    const accountId = this.sessions.accountOf(rec)
    const info = this.accounts.expiredInfo(accountId)
    if (!info) return false
    this.sessions.update(sessionId, { loginLost: { accountId, since: info.since, interrupted: true, message: info.message, credStamp: this.stamps.get(accountId) ?? null } })
    this.arm()
    return true
  }

  private enqueue(sessionId: string) {
    if (!this.queue.includes(sessionId)) this.queue.push(sessionId)
  }

  /** Procesa la cola de a una, con una pausa entre sesiones. */
  private kick() {
    if (this.running || this.disposed || (!this.queue.length && !this.releasing.length)) return
    this.running = (async () => {
      while (this.queue.length && !this.disposed) {
        const id = this.queue.shift()!
        const did = await this.continueSession(id)
        if (this.queue.length && did) await sleep(this.gapMs)
      }
      // Ya siguieron las cortadas: sale lo que esperaba (si el login se volvió a perder, queda para la próxima vez).
      while (this.releasing.length && !this.disposed) {
        const accountId = this.releasing.shift()!
        if (!this.accounts.expiredInfo(accountId)) this.onRestored(accountId)
      }
    })()
      .catch((err) => console.error(`No pude retomar lo que esperaba el login: ${errorMessage(err)}`))
      .finally(() => {
        this.running = null
        if (this.queue.length || this.releasing.length) this.kick()
      })
  }

  /** Le pide a una sesión frenada que siga. Devuelve si le mandó algo. */
  private async continueSession(id: string): Promise<boolean> {
    const rec = this.db.getSession(id)
    const lost = rec?.loginLost
    if (!rec || rec.archivedAt || !lost) return false
    // Otra vez vencida (el login se perdió de nuevo): sigue esperando.
    if (this.accounts.expiredInfo(lost.accountId)) return false
    // Ya está trabajando (le escribieron a mano después de loguear): el fin de ese turno decide; no se le manda otro «seguí» encima.
    if (this.sessions.statusOf(id) === "working") {
      this.sessions.update(id, { loginLost: null })
      return false
    }
    const resume = lost.interrupted && this.resumeEnabled()
    if (!resume) {
      this.sessions.update(id, { loginLost: null })
      if (lost.interrupted) this.o.onResumeSkipped(id, "Volvió el login, pero «Retomar solas» está apagado")
      this.o.onSessionLimitCleared(id)
      return false
    }
    // Se limpia antes de mandar: si el turno vuelve a fallar por el login, lost() la marca de nuevo.
    this.sessions.update(id, { loginLost: null })
    this.continuing.add(id)
    try {
      await this.sessions.start(id)
      if (this.cancelled.has(id) || this.db.getSession(id)?.archivedAt) return false
      await this.sessions.send(id, loginContinuePrompt(), {
        origin: "control",
        event: { kind: "notice", level: "info", text: "Volvió el login de Claude Code: se le pidió que revise lo que quedó a medias y siga." },
      })
      this.attempts.delete(id)
      this.o.onSessionLimitCleared(id)
      return true
    } catch (err) {
      if (this.cancelled.has(id) || this.db.getSession(id)?.archivedAt) return false
      // La cuenta está sin uso: sigue esperando (lo retoma el límite de uso o el próximo barrido), sin gastar intentos.
      if (err instanceof LimitedError) {
        this.sessions.update(id, { loginLost: lost })
        return false
      }
      const n = (this.attempts.get(id) ?? 0) + 1
      this.attempts.set(id, n)
      if (n < MAX_ATTEMPTS) {
        // Sigue marcada: el próximo barrido lo vuelve a intentar.
        this.sessions.update(id, { loginLost: lost })
        return false
      }
      this.attempts.delete(id)
      this.sessions.update(id, { loginLost: { ...lost, interrupted: false } })
      this.sessions.addEvent(id, {
        kind: "notice",
        level: "error",
        text: `Volvió el login, pero no se pudo retomar esta sesión: ${oneLine(errorMessage(err), 300)}. Pedile que siga desde acá.`,
      })
      this.o.onResumeSkipped(id, "Volvió el login, pero la sesión no se pudo retomar")
      return false
    } finally {
      this.continuing.delete(id)
      this.cancelled.delete(id)
    }
  }

  // ---------------------------------------------------------------- acciones del usuario

  /** La sesión se detuvo a mano: no se la vuelve a lanzar sola. */
  onStoppedByUser(sessionId: string) {
    const rec = this.db.getSession(sessionId)
    if (!rec) return
    if (this.continuing.has(sessionId)) this.cancelled.add(sessionId)
    this.queue = this.queue.filter((id) => id !== sessionId)
    if (rec.loginLost?.interrupted) {
      this.sessions.update(sessionId, { loginLost: { ...rec.loginLost, interrupted: false } })
      this.o.onResumeSkipped(sessionId, "Detuviste la sesión mientras esperaba que vuelva el login")
    }
  }

  onArchived(sessionId: string) {
    if (this.continuing.has(sessionId)) this.cancelled.add(sessionId)
    this.queue = this.queue.filter((id) => id !== sessionId)
    if (this.db.getSession(sessionId)?.loginLost) this.db.updateSession(sessionId, { loginLost: null })
  }
}
