import { EventEmitter } from "node:events"
import fs from "node:fs"
import path from "node:path"

import { toRef, VISION_TYPES, type AttachmentStore } from "./attachments.ts"
import { buildLaunch } from "./claude/args.ts"
import { removeSessionRunDir, sessionRunDir } from "./claude/run-files.ts"
import { lastCostState, transcriptDir, type RestoredSpend } from "./claude/local.ts"
import { isContextFull, parseCommands, RESET_NOTICE, StreamNormalizer, type RawImage, type RejectedWindow } from "./claude/normalize.ts"
import type { LimitHit } from "./claude/limit-text.ts"
import { LimitedError, type UsageLimits } from "./limit.ts"
import type { LoginWatch } from "./login-watch.ts"
import { findLostConversation } from "./claude/recover.ts"
import { displayName, pickProcessName } from "./names.ts"
import { HIDDEN_RESULT, hidesResult, redactInput } from "./secrets.ts"
import { ClaudeProcess, type CliMessage, type ExitInfo } from "./claude/process.ts"
import type { AttachmentRecord, Db, SessionRecord } from "./db.ts"
import type { Hub } from "./hub.ts"
import type {
  BackgroundOutput,
  BackgroundTask,
  ContextUsage,
  ExternalSession,
  Meta,
  ModelOption,
  PendingRequest,
  Question,
  LimitKind,
  Session,
  SessionKind,
  SessionStatus,
  SlashCommand,
  StoredEvent,
  SubagentBrief,
  SubagentSpec,
  SubagentStatus,
  TimelineEvent,
  TokenUsage,
  UsageInfo,
  UserOrigin,
} from "./shared/types.ts"
import { version } from "./config.ts"
import { fingerprintNotice, sectionHashes, type Fingerprint } from "./fingerprint.ts"
import { withSubagents } from "./prompts.ts"
import type { LiveSession } from "./restart.ts"
import { BackgroundTasks, type BackgroundCall } from "./background.ts"
import { readOutput, resolveOutputFile, scanLines } from "./background-output.ts"
import { parseCatalog } from "./model-catalog.ts"
import { Schedules, SCHEDULE_TOOLS } from "./schedule.ts"
import { cancelMessage, cancelState } from "./shared/cancel-scheduled.ts"
import { catalogOf } from "./shared/models.ts"
import { clampJson, errorMessage, now, oneLine, plainText, shortId, token, uuid } from "./util.ts"

interface PendingControl {
  kind: "question" | "permission"
  eventId: number
  input: Record<string, unknown>
}

interface Runtime {
  proc: ClaudeProcess
  normalizer: StreamNormalizer
  ready: Promise<void>
  cliState: "running" | "idle" | "requires_action"
  status: SessionStatus
  statusDetail: string | null
  pendingControl: Map<string, PendingControl>
  queued: Set<string>
  ownUuids: Set<string>
  startedAt: number
  retried: boolean
  mcpWarned: boolean
  currentModel: string | null
  accountId: string
  /** Subagentes lanzados por esta sesión, por id de la llamada Agent. */
  subagents: Map<string, { eventId: number; status: SubagentStatus }>
  taskToTool: Map<string, string>
  /** Llamadas Agent/Task vistas (para saber nombre, modelo y de quién dependen). */
  agentCalls: Map<string, { input: Record<string, unknown>; parent: string | null }>
  context: ContextUsage | null
  /** Si el turno en curso tuvo respuesta del modelo (los comandos locales, como /compact, no). */
  turnHadAssistant: boolean
  lastCompactEventId: number | null
  /** La sesión espera algo tuyo que no es una pregunta de Claude (ej. elegir qué conservar al compactar). */
  hold: string | null
  /** El turno en curso, para el indicador de "trabajando": cuándo empezó y cuántos tokens van. */
  turn: TurnCounter | null
  /** Lo que la sesión llevaba gastado cuando arrancó este proceso. */
  spentBefore: { usd: number; tokens: TokenUsage | null; byModel: Record<string, number> }
  /**
   * Lo que Claude Code restaura al reanudar (el último cost-state del transcript): sus totales siguen
   * desde ahí. applies se decide con el primer total que informa (si es menor, no restauró nada).
   */
  restored: RestoredSpend & { applies: boolean | null }
  /** Lo que se le mandó en el turno en curso, para reenviarlo si no entra. */
  turnInputs: TurnInput[]
  /** Lo que no entró en el último turno porque el contexto estaba lleno. */
  failedInputs: TurnInput[] | null
  /** El turno en curso es un reenvío: si vuelve a no entrar, no se insiste solo. */
  resending: boolean
  /** Los últimos totales que informó el proceso (para rebasar la cuenta si la conversación se reinicia). */
  lastTotals: { usd: number; tokens: TokenUsage | null; byModel: Record<string, number> }
  /** Lo gastado por modelo según el último total del proceso: la base para saber cuánto costó cada turno. */
  seenByModel: Record<string, number> | null
  /** Lo que costó el turno en curso por modelo (llega con el resultado, justo antes del fin de turno). */
  turnModels: Record<string, number> | null
  /** Hubo un /clear: el próximo fin de turno (el del propio /clear) dice si los totales volvieron a cero. */
  resetPending: boolean
  /**
   * Hubo un /clear y todavía no se sabe el id nuevo de la conversación: el new_conversation_id del
   * conversation_reset no es el del transcript (Claude Code 2.1.285 escribe bajo otro), el real llega en
   * el session_id de los mensajes que siguen. Acá queda el id de antes.
   */
  resetFrom: string | null
  /** Se relanzó de cero porque Claude Code no encontró la conversación: el id que no encontró. */
  lostConversation: string | null
  /** Lo que ve esta sesión desde que se lanzó (herramientas y protocolo): se compara con lo que vio antes en el primer mensaje. */
  fingerprint: Fingerprint
  /** Ya se le avisó (o no hacía falta) de lo que cambió desde la última vez. */
  noticed: boolean
  /** Lo que el CLI marcó como rechazado (sin uso) en el turno en curso: da el reloj del límite y es señal aunque el texto no se reconozca. */
  rejected: RejectedWindow | null
  /** Llamadas Bash y Monitor vistas (para saber qué comando lanzó cada tarea en segundo plano), por id del tool_use. */
  bgCalls: Map<string, BackgroundCall>
  /** El id de conversación con el que habló el proceso por primera vez: Claude Code deja la salida de sus tareas bajo ese id aunque un /clear cambie el del stream. */
  bootSessionId: string | null
}

interface TurnInput {
  text: string
  opts: SendOptions
}

/** Aviso que reemplaza al mensaje reenviado en el chat (el original ya se ve más arriba). */
const RESENT_NOTICE = "Mensaje reenviado: antes no había entrado."

interface TurnCounter {
  startedAt: number
  /** Tokens finales de cada mensaje ya completo. */
  final: Map<string, number>
  /** Caracteres que van llegando de los mensajes en curso (≈ 4 por token). */
  chars: Map<string, number>
  thinking: number
  timer: NodeJS.Timeout | null
}

const AGENT_TOOLS = new Set(["Agent", "Task"])

export interface TurnEndInfo {
  ok: boolean
  aborted: boolean
  result: string
  /** Turno de un comando local (/compact, /context…): el modelo no respondió nada. */
  local: boolean
  /** No salió porque el contexto estaba lleno ("Prompt is too long"). */
  contextFull: boolean
  /** Era un reenvío de algo que ya no había entrado. */
  retried: boolean
  /** No salió porque se acabó el uso: de qué límite (control-plane la retoma cuando se renueve, ver limit.ts). */
  limit: LimitKind | null
  /** No salió porque Claude Code perdió el login de la cuenta (control-plane la retoma cuando vuelva, ver login-watch.ts). */
  loginLost: boolean
}

export interface CreateSessionInput {
  projectId: string
  kind: SessionKind
  name: string
  role: string
  cwd: string
  model?: string | null
  effort?: string | null
  worktree?: boolean
  /** Conversación existente de Claude Code para retomar (importar). */
  claudeSessionId?: string
}

export interface SendOptions {
  origin: UserOrigin
  draftId?: string
  draftTitle?: string
  /** Evento a guardar en lugar del mensaje de usuario (ej. un lote de resultados). */
  event?: TimelineEvent
  attachments?: AttachmentRecord[]
  /** Lo que se muestra en el chat si es distinto de lo que se envía (ej. sin las instrucciones de subagentes). */
  display?: string
  subagents?: SubagentSpec[]
  /** Id del envío que puso la web: si llega dos veces (reintentó porque se cortó la respuesta), sale una sola. */
  clientId?: string
  /** Si es un paso de un plan. */
  plan?: { draftId: string; step: number; total: number; title: string }
  /** Mandarlo aunque la cuenta esté sin uso («Reintentar ahora»; ver limit.ts). */
  bypassLimit?: boolean
}

/** Cuántos envíos recientes se recuerdan para no duplicar un reintento. */
const CLIENT_IDS_KEPT = 200

/** Todo lo que hace falta para lanzar una sesión: protocolo, modelo y la cuenta con la que corre. */
export interface LaunchContext {
  protocol: string
  orchestratorCanEdit: boolean
  model: string | null
  effort: string | null
  env: Record<string, string>
  bin: string
  accountId: string
}

export interface SessionManagerOptions {
  db: Db
  hub: Hub
  attachments: AttachmentStore
  mcpUrlFor: (token: string) => string
  hookUrlFor: (token: string) => string
  /** Donde se escriben, en 0600, los archivos de cada lanzamiento (<home>/run, ver claude/run-files.ts). */
  runRoot: string
  launchFor: (session: SessionRecord) => LaunchContext
  accountIdFor: (session: SessionRecord) => string
  /** Si la conversación está viva fuera del dashboard (terminal o segundo plano). */
  liveElsewhere?: (session: SessionRecord) => Promise<ExternalSession | null>
  meta: Meta
}

/**
 * Dueño de los procesos `claude`: los lanza, les manda mensajes, traduce su stream
 * y mantiene el estado de cada sesión.
 */
export class SessionManager extends EventEmitter<{
  turnEnd: [SessionRecord, TurnEndInfo]
  status: [SessionRecord, SessionStatus]
  meta: [Meta]
  commands: [string, SlashCommand[]]
  account_info: [string, { email?: string; organization?: string; subscription?: string }]
  context: [string, ContextUsage]
  compacted: [string, number]
  compactFailed: [string, string]
  /** Se va a archivar una sesión (antes de detenerla). */
  archiving: [string]
}> {
  private runtimes = new Map<string, Runtime>()
  /** El hash del esquema de cada herramienta MCP de una sesión (lo pone registerMcp). Sin esto no se avisa de herramientas. */
  toolHashes: ((rec: SessionRecord) => Record<string, string>) | null = null
  private stoppedDetail = new Map<string, string>()
  private lastTexts = new Map<string, string | null>()
  /** Lo que programó cada sesión (crons, wakeups de /loop), armado de sus eventos. */
  private schedules: Schedules
  /** Lo que dejó corriendo cada sesión en segundo plano (comandos, Monitor), armado del stream y guardado en la base. */
  private background: BackgroundTasks
  private bgBroadcast = new Map<string, NodeJS.Timeout>()
  private monitorTimer: NodeJS.Timeout | null = null
  /** Últimos comandos conocidos por sesión (sirven aunque esté detenida) y los de cada cuenta. */
  private commands = new Map<string, SlashCommand[]>()
  private accountCommands = new Map<string, SlashCommand[]>()
  /** Uso del plan por cuenta (cada cuenta tiene sus propios límites). */
  private usage = new Map<string, UsageInfo>()
  private usageSaves = new Map<string, NodeJS.Timeout>()
  /** El límite de uso de las cuentas (ver limit.ts); sin esto no se frena nada. */
  limits: UsageLimits | null = null
  /** El login perdido de las cuentas (ver login-watch.ts); sin esto no se frena ni se retoma nada. */
  logins: LoginWatch | null = null
  /** El server se está apagando: las sesiones que se cierran no son "detenidas a mano". */
  private closing = false
  meta: Meta
  private db: Db
  private hub: Hub
  private attachments: AttachmentStore
  private mcpUrlFor: (token: string) => string
  private hookUrlFor: (token: string) => string
  private runRoot: string
  private launchFor: (session: SessionRecord) => LaunchContext
  private accountIdFor: (session: SessionRecord) => string
  private liveElsewhere?: (session: SessionRecord) => Promise<ExternalSession | null>
  /** Llamadas a list_environments: su resultado (con secretos) no se guarda en el chat. */
  private hiddenResults = new Set<string>()
  /** Conversaciones del dashboard que hoy están abiertas en otro lado (se refresca periódicamente). */
  private external = new Map<string, ExternalSession>()
  /** Envíos recientes por id de cliente (sesión + id): el evento que ya se guardó. */
  private byClientId = new Map<string, StoredEvent>()
  /** Proyectos que se están borrando: sus sesiones no arrancan. */
  private deleting = new Set<string>()

  constructor(opts: SessionManagerOptions) {
    super()
    this.db = opts.db
    this.hub = opts.hub
    this.attachments = opts.attachments
    this.mcpUrlFor = opts.mcpUrlFor
    this.hookUrlFor = opts.hookUrlFor
    this.runRoot = opts.runRoot
    this.launchFor = opts.launchFor
    this.accountIdFor = opts.accountIdFor
    this.liveElsewhere = opts.liveElsewhere
    this.meta = opts.meta
    const db = opts.db
    this.schedules = new Schedules({ load: (id) => db.listScheduleEvents(id, SCHEDULE_TOOLS) })
    this.background = new BackgroundTasks({
      store: {
        load: (id) => db.loadBackgroundTasks(id),
        save: (id, rec) => db.saveBackgroundTask(id, rec),
        markLost: (id, at) => db.markBackgroundLost(id, at),
        prune: (before) => db.pruneBackgroundTasks(before),
      },
    })
    // Si el server se cortó, los procesos de las sesiones y lo que dejaron corriendo no siguen: no se sabe cómo terminó.
    db.markBackgroundLost(null, now())
    this.background.prune()
    // Las líneas que van escribiendo las escuchas se cuentan seguido, aunque la sesión no diga nada.
    this.monitorTimer = setInterval(() => {
      for (const [id, rt] of this.runtimes) if (!rt.proc.exited && this.scanMonitors(id, 0)) this.touchBackground(id)
    }, 3000)
    this.monitorTimer.unref()
    // Si el server se cortó, ninguna sesión sigue viva: arrancan como detenidas.
    for (const s of db.listSessions()) {
      if (s.status !== "stopped") db.updateSession(s.id, { status: "stopped" })
    }
    // Lo último que informó cada cuenta: sirve apenas arranca el server (por ejemplo, para saber cuándo se renueva el uso).
    for (const { accountId, usage } of db.listAccountUsage()) this.usage.set(accountId, usage)
  }

  // ------------------------------------------------------------------ vistas

  view(rec: SessionRecord): Session {
    const rt = this.runtimes.get(rec.id)
    let pending: PendingRequest | null = null
    if (rt) {
      for (const [requestId, p] of rt.pendingControl) {
        pending =
          p.kind === "question"
            ? { kind: "question", requestId, eventId: p.eventId }
            : { kind: "permission", requestId, eventId: p.eventId, toolName: String(p.input.__toolName ?? "") }
        break
      }
    }
    const { mcpToken: _t, startedOnce: _s, limited: _l, loginLost: _ll, ...rest } = rec
    if (!this.lastTexts.has(rec.id)) this.lastTexts.set(rec.id, this.db.lastText(rec.id))
    const lastText = this.lastTexts.get(rec.id) ?? null
    return {
      ...rest,
      lastText: lastText ? oneLine(plainText(lastText), 400) : null,
      status: rt ? rt.status : rec.status,
      statusDetail: rt ? rt.statusDetail : (this.stoppedDetail.get(rec.id) ?? null),
      pending,
      queuedMessages: rt?.queued.size ?? 0,
      currentModel: rt?.currentModel ?? null,
      subagentsRunning: rt ? [...rt.subagents.values()].filter((s) => s.status === "running").length : 0,
      subagents: rt ? this.subagentBriefs(rt) : [],
      context: rt?.context ?? rec.context,
      external: rt && !rt.proc.exited ? null : (this.external.get(rec.id) ?? null),
      scheduled: this.schedules.list(rec.id, {
        claudeSessionId: rec.claudeSessionId,
        dirs: [rec.cwd, this.db.getProject(rec.projectId)?.repoPath ?? rec.cwd],
        running: Boolean(rt && !rt.proc.exited),
        runtimeStartedAt: rt && !rt.proc.exited ? rt.startedAt : null,
      }),
      ...this.backgroundView(rec.id, rt),
      limited: this.limits?.sessionView(rec) ?? null,
      loginLost: this.logins?.sessionView(rec) ?? null,
      held: this.limits?.heldFor(rec.id) ?? [],
    }
  }

  /** Cuenta las líneas nuevas de la salida de las escuchas que corren: son lo que le pasaron a la sesión. */
  private scanMonitors(id: string, everyMs = 1000): boolean {
    let changed = false
    for (const rec of this.background.monitorsToScan(id, everyMs)) {
      let scan: { lines: number; next: number; mtimeMs: number } | null = null
      try {
        const file = resolveOutputFile({ id: rec.id, claudeSessionIds: rec.claudeSessionIds, outputFile: rec.outputFile, cwd: this.db.getSession(id)?.cwd ?? null })
        if (file) {
          this.background.rememberOutput(id, rec.id, file)
          scan = scanLines(file, rec.scanOffset ?? 0)
        }
      } catch {}
      changed = this.background.scanned(id, rec.id, scan) || changed
    }
    return changed
  }

  private backgroundView(id: string, rt: Runtime | undefined): { backgroundTasks: BackgroundTask[]; backgroundRunning: number } {
    this.scanMonitors(id)
    const backgroundTasks = this.background.view(id, rt && !rt.proc.exited ? { runtimeStartedAt: rt.startedAt } : null)
    return { backgroundTasks, backgroundRunning: backgroundTasks.filter((t) => t.status === "running").length }
  }

  /** Avisa a la web que cambió algo de las tareas en segundo plano (juntando los avisos seguidos: un Monitor puede mandar muchos). */
  private touchBackground(id: string) {
    if (this.closing || this.bgBroadcast.has(id)) return
    const t = setTimeout(() => {
      this.bgBroadcast.delete(id)
      this.broadcastSession(id)
    }, 250)
    t.unref()
    this.bgBroadcast.set(id, t)
  }

  /** Con qué cuenta de Claude Code corre la sesión (la de su proyecto). */
  accountOf(rec: SessionRecord): string {
    return this.accountIdFor(rec)
  }

  /** Vuelve a mandar la sesión a la web (cambió algo que se ve en ella). */
  touch(id: string) {
    this.broadcastSession(id)
  }

  /** Actualiza qué sesiones tienen su conversación abierta fuera del dashboard. */
  setExternal(found: Map<string, ExternalSession>) {
    const changed = new Set<string>([...this.external.keys(), ...found.keys()])
    for (const id of changed) {
      const before = JSON.stringify(this.external.get(id) ?? null)
      const after = JSON.stringify(found.get(id) ?? null)
      if (before === after) continue
      if (found.has(id)) this.external.set(id, found.get(id)!)
      else this.external.delete(id)
      this.broadcastSession(id)
    }
  }

  /** Subagentes trabajando y los que terminaron hace poco (para el mapa del proyecto). */
  private subagentBriefs(rt: Runtime): SubagentBrief[] {
    const recent = now() - 15 * 60_000
    const out: SubagentBrief[] = []
    for (const sub of [...rt.subagents.values()].slice(-12)) {
      const ev = this.db.getEvent(sub.eventId)?.event
      if (!ev || ev.kind !== "subagent") continue
      if (ev.status !== "running" && (ev.endedAt ?? 0) < recent) continue
      out.push({
        toolUseId: ev.toolUseId,
        name: ev.name,
        description: ev.description,
        subagentType: ev.subagentType,
        model: ev.model,
        status: ev.status,
        startedAt: ev.startedAt,
        endedAt: ev.endedAt,
        tokens: ev.usage?.tokens ?? null,
        lastActivity: ev.lastActivity,
      })
    }
    return out.slice(-8)
  }

  usageFor(accountId: string): UsageInfo | null {
    return this.usage.get(accountId) ?? null
  }

  /** Si la cuenta está sin uso: hasta cuándo y de qué (ver limit.ts). */
  limitFor(accountId: string) {
    return this.limits?.accountLimit(accountId) ?? null
  }

  commandsFor(id: string): SlashCommand[] {
    const rec = this.db.getSession(id)
    return this.commands.get(id) ?? (rec ? this.accountCommands.get(this.accountIdFor(rec)) : undefined) ?? []
  }

  /** Comandos guardados de una corrida anterior (para autocompletar antes de que arranque una sesión). */
  seedCommands(byAccount: Record<string, SlashCommand[]>) {
    for (const [accountId, list] of Object.entries(byAccount)) {
      if (Array.isArray(list) && !this.accountCommands.has(accountId)) this.accountCommands.set(accountId, list)
    }
  }

  private rememberCommands(id: string, accountId: string, list: SlashCommand[]) {
    if (!list.length) return
    this.commands.set(id, list)
    const changed = JSON.stringify(list) !== JSON.stringify(this.accountCommands.get(accountId))
    this.accountCommands.set(accountId, list)
    if (changed) this.emit("commands", accountId, list)
  }

  get(id: string): SessionRecord | null {
    return this.db.getSession(id)
  }

  list(): Session[] {
    return this.db.listSessions().map((s) => this.view(s))
  }

  /** Las sesiones con el proceso vivo y en qué están (para retomarlas después de un reinicio). */
  liveSessions(): LiveSession[] {
    const out: LiveSession[] = []
    for (const [id, rt] of this.runtimes) {
      if (rt.proc.exited) continue
      if (rt.status !== "idle" && rt.status !== "working" && rt.status !== "needs_input" && rt.status !== "starting") continue
      const rec = this.db.getSession(id)
      if (!rec || rec.archivedAt) continue
      out.push({ id, name: rec.name, projectId: rec.projectId, projectName: this.db.getProject(rec.projectId)?.name ?? "", status: this.seenStatus(rt) })
    }
    return out
  }

  /**
   * El estado como lo ves en el dashboard: con subagentes andando, o con un mensaje tuyo que todavía
   * no empezó a procesar, está trabajando aunque el turno principal ya haya cerrado (o no haya abierto).
   */
  private seenStatus(rt: Runtime): LiveSession["status"] {
    const status = rt.status as LiveSession["status"]
    if (status !== "idle" && status !== "starting") return status
    const subagents = [...rt.subagents.values()].some((s) => s.status === "running")
    return subagents || rt.turnInputs.length > 0 ? "working" : status
  }

  /** Si al arrancar Claude Code no encontró su conversación y empezó una nueva: el id que no encontró. */
  lostConversation(id: string): string | null {
    const rt = this.runtimes.get(id)
    return rt && !rt.proc.exited ? rt.lostConversation : null
  }

  /** Los pid de los procesos de Claude Code que lanzó el dashboard, con la sesión a la que pertenece cada uno. */
  pids(): Map<number, string> {
    const out = new Map<number, string>()
    for (const [id, rt] of this.runtimes) if (!rt.proc.exited && rt.proc.pid) out.set(rt.proc.pid, id)
    return out
  }

  /** Los nombres de los subagentes que la sesión lanzó con la herramienta Agent. */
  agentNames(id: string): string[] {
    const rt = this.runtimes.get(id)
    if (!rt) return []
    return [...rt.agentCalls.values()].map((c) => c.input.name).filter((n): n is string => typeof n === "string" && n.trim() !== "")
  }

  isRunning(id: string) {
    const rt = this.runtimes.get(id)
    return Boolean(rt && !rt.proc.exited)
  }

  statusOf(id: string): SessionStatus {
    return this.runtimes.get(id)?.status ?? "stopped"
  }

  private broadcastSession(id: string) {
    const rec = this.db.getSession(id)
    if (rec) this.hub.broadcast({ type: "session", session: this.view(rec) })
  }

  update(id: string, patch: Partial<SessionRecord>) {
    this.db.updateSession(id, patch)
    this.broadcastSession(id)
  }

  addEvent(sessionId: string, event: TimelineEvent): StoredEvent {
    const stored = this.db.insertEvent(sessionId, now(), event)
    this.hub.broadcast({ type: "event", event: stored })
    if (this.schedules.observe(stored)) this.broadcastSession(sessionId)
    if (event.kind === "text" && !event.parent) {
      this.lastTexts.set(sessionId, event.text)
      this.broadcastSession(sessionId)
    }
    return stored
  }

  /** Guarda como adjuntos las imágenes que devolvió una herramienta (capturas, imágenes leídas). */
  private storeImages(sessionId: string, images: RawImage[]) {
    return images.map((img, i) => {
      const ext = img.mediaType.split("/")[1] ?? "png"
      const rec = this.attachments.save(sessionId, {
        name: `imagen-${Date.now()}-${i + 1}.${ext}`,
        mime: img.mediaType,
        data: Buffer.from(img.data, "base64"),
        source: "tool",
      })
      return toRef(rec)
    })
  }

  private patchEvent(eventId: number, patch: Partial<TimelineEvent>) {
    const stored = this.db.getEvent(eventId)
    if (!stored) return
    stored.event = { ...stored.event, ...patch } as TimelineEvent
    this.db.updateEvent(stored)
    this.hub.broadcast({ type: "event_update", event: stored })
  }

  // ---------------------------------------------------------------- creación

  create(input: CreateSessionInput): SessionRecord {
    const rec: SessionRecord = {
      id: shortId("s_"),
      projectId: input.projectId,
      kind: input.kind,
      name: input.name,
      processName: input.name,
      role: input.role,
      claudeSessionId: input.claudeSessionId ?? uuid(),
      startedOnce: Boolean(input.claudeSessionId),
      mcpToken: token(),
      model: input.model ?? null,
      effort: input.effort ?? null,
      worktree: Boolean(input.worktree),
      cwd: input.cwd,
      status: "stopped",
      taskTitle: null,
      taskState: "none",
      lastActivity: null,
      lastActivityAt: null,
      costUsd: 0,
      costByModel: {},
      tokens: null,
      context: null,
      createdAt: now(),
      archivedAt: null,
    }
    rec.processName = this.processNameFor(rec)
    this.db.insertSession(rec)
    this.broadcastSession(rec.id)
    return rec
  }

  /** El --name que le toca a la sesión ahora (ver names.ts): su nombre, o calificado con el proyecto si otro proyecto ya lo usa. */
  processNameFor(rec: Pick<SessionRecord, "id" | "projectId" | "name">): string {
    return pickProcessName(this.db.listSessions(), rec, this.db.getProject(rec.projectId)?.name ?? "")
  }

  /** Recalcula el --name de una sesión que no está corriendo (al restaurarla, o antes de lanzarla) y lo guarda si cambió. */
  refreshProcessName(id: string): string {
    const rec = this.db.getSession(id)
    if (!rec) return ""
    const processName = this.processNameFor(rec)
    if (processName !== rec.processName) this.update(id, { processName })
    return processName
  }

  // ------------------------------------------------------------------ ciclo

  /**
   * Repara las sesiones que quedaron apuntando a una conversación que no existe por un /clear de
   * antes de 0.4.3 (ver claude/recover.ts): si el transcript del /clear está, lo adopta. No toca las
   * que tienen su transcript ni las que no tienen un candidato claro. Se corre al arrancar el server.
   */
  repairConversations(): { id: string; name: string; from: string; to: string }[] {
    const out: { id: string; name: string; from: string; to: string }[] = []
    const all = this.db.listSessions()
    const taken = new Set(all.map((s) => s.claudeSessionId))
    for (const rec of all) {
      if (rec.archivedAt || !rec.startedOnce || this.runtimes.has(rec.id)) continue
      try {
        const dir = transcriptDir(rec.cwd, this.launchFor(rec).env.CLAUDE_CONFIG_DIR)
        if (fs.existsSync(path.join(dir, `${rec.claudeSessionId}.jsonl`))) continue
        // También el nombre corto (pudo correr con él antes de que se calificara), salvo que hoy sea el proceso de otra
        // sesión: dos proyectos en la misma carpeta y la misma cuenta comparten transcripts, y sería adoptar el suyo.
        const short = rec.name.toLowerCase()
        const names = all.some((o) => o.id !== rec.id && o.processName.toLowerCase() === short) ? [rec.processName] : [rec.processName, rec.name]
        const found = findLostConversation({ dir, names, resets: this.db.noticeTimes(rec.id, RESET_NOTICE), taken })
        if (!found) continue
        taken.add(found)
        this.db.updateSession(rec.id, { claudeSessionId: found })
        this.addEvent(rec.id, {
          kind: "notice",
          level: "info",
          text: `Conversación recuperada después de un /clear: la sesión apuntaba a ${rec.claudeSessionId}, que no existe, y ahora usa ${found}.`,
        })
        out.push({ id: rec.id, name: rec.name, from: rec.claudeSessionId, to: found })
      } catch {
        // sin proyecto o sin carpeta: queda como está
      }
    }
    return out
  }

  /** Lanza el proceso si no está corriendo. Resuelve cuando el CLI terminó el handshake. */
  async start(id: string): Promise<void> {
    const existing = this.runtimes.get(id)
    if (existing && !existing.proc.exited) return existing.ready
    const rec = this.db.getSession(id)
    if (!rec) throw new Error("Sesión inexistente")
    if (rec.archivedAt) throw new Error("La sesión está archivada")
    if (this.deleting.has(rec.projectId)) throw new Error("El proyecto se está borrando")
    // Dos procesos sobre la misma conversación la rompen: si está abierta en otro lado, no se reanuda.
    if (rec.startedOnce && this.liveElsewhere) {
      const live = await this.liveElsewhere(rec).catch(() => null)
      const again = this.runtimes.get(id)
      if (again && !again.proc.exited) return again.ready
      if (live) {
        this.setExternal(new Map([...this.external, [id, live]]))
        throw new Error(
          live.kind === "background"
            ? `Esta conversación corre en segundo plano en Claude Code. Detenela con: claude stop ${live.id ?? ""}`.trim()
            : `Esta conversación está abierta en una terminal${live.pid ? ` (pid ${live.pid})` : ""}. Cerrala con /exit para usarla desde acá: dos procesos sobre la misma conversación la rompen.`
        )
      }
    }
    return this.launch(rec, existing?.retried ?? false)
  }

  private launch(old: SessionRecord, retried: boolean, lostConversation: string | null = null): Promise<void> {
    // Un token nuevo en cada lanzamiento: el del proceso anterior (y lo que haya quedado de él) deja de valer.
    // El --name se recalcula en cada lanzamiento: si otro proyecto creó un nombre igual mientras esta estaba parada, o dejó de usarlo, se ajusta acá.
    const rec = { ...old, mcpToken: token(), processName: this.processNameFor(old) }
    this.db.updateSession(rec.id, { mcpToken: rec.mcpToken, processName: rec.processName })
    const built = this.launchFor(rec)
    const { args, env } = buildLaunch(rec, {
      mcpUrl: this.mcpUrlFor(rec.mcpToken),
      hookUrl: this.hookUrlFor(rec.mcpToken),
      runDir: sessionRunDir(this.runRoot, rec.id),
      protocol: built.protocol,
      orchestratorCanEdit: built.orchestratorCanEdit,
      model: built.model,
      effort: built.effort,
    })
    const proc = new ClaudeProcess(built.bin, args, rec.cwd, { ...env, ...built.env })
    // Una sesión nueva arranca con la huella al día; una de antes (sin huella) la recibe en su primer mensaje.
    const fingerprint: Fingerprint = {
      version,
      tools: this.toolHashes?.(rec) ?? {},
      sections: sectionHashes(built.protocol),
    }
    if (!old.startedOnce && !this.db.getFingerprint(rec.id)) this.db.setFingerprint(rec.id, fingerprint)
    const rt: Runtime = {
      proc,
      normalizer: new StreamNormalizer((u) => rt.ownUuids.has(u)),
      ready: Promise.resolve(),
      cliState: "idle",
      status: "starting",
      statusDetail: null,
      pendingControl: new Map(),
      queued: new Set(),
      ownUuids: new Set(),
      startedAt: now(),
      retried,
      mcpWarned: false,
      currentModel: null,
      accountId: built.accountId,
      subagents: new Map(),
      taskToTool: new Map(),
      agentCalls: new Map(),
      context: rec.context,
      turnHadAssistant: false,
      lastCompactEventId: null,
      hold: null,
      turn: null,
      spentBefore: { usd: rec.costUsd, tokens: rec.tokens, byModel: rec.costByModel },
      restored: { ...(lastCostState(rec.cwd, rec.claudeSessionId, built.env.CLAUDE_CONFIG_DIR) ?? { usd: 0, tokens: null, byModel: {} }), applies: null },
      turnInputs: [],
      failedInputs: null,
      resending: false,
      lastTotals: { usd: 0, tokens: null, byModel: {} },
      seenByModel: null,
      turnModels: null,
      resetPending: false,
      resetFrom: null,
      lostConversation,
      fingerprint,
      noticed: false,
      rejected: null,
      bgCalls: new Map(),
      bootSessionId: null,
    }
    this.runtimes.set(rec.id, rt)
    this.stoppedDetail.delete(rec.id)
    proc.on("message", (msg) => this.onMessage(rec.id, rt, msg))
    proc.on("control_request", (msg) => this.onControlRequest(rec.id, rt, msg))
    proc.on("exit", (info) => this.onExit(rec.id, rt, info))
    proc.start()
    this.db.updateSession(rec.id, { status: "starting" })
    this.broadcastSession(rec.id)

    rt.ready = proc
      .request("initialize", {}, 90_000)
      .then((resp) => {
        this.captureMeta(resp, rt.accountId)
        this.rememberCommands(rec.id, rt.accountId, parseCommands(resp.commands))
        if (this.runtimes.get(rec.id) !== rt) return
        this.setStatus(rec.id, rt, rt.pendingControl.size ? "needs_input" : "idle")
        void this.refreshContext(rec.id, rt)
      })
      .catch((err) => {
        if (!proc.exited) void proc.close(1000)
        throw new Error(`No se pudo iniciar la sesión: ${errorMessage(err)}`)
      })
    rt.ready.catch(() => {})
    return rt.ready
  }

  /** El catálogo de modelos de una cuenta (vacío si todavía no llegó). */
  modelsFor(accountId: string): ModelOption[] {
    return catalogOf(this.meta.models, accountId)
  }

  /** Actualiza solo el catálogo de esa cuenta. Una respuesta sin modelos no pisa lo que había. */
  setModels(accountId: string, models: ModelOption[] | null) {
    if (!models?.length || JSON.stringify(models) === JSON.stringify(this.meta.models[accountId])) return
    this.publishMeta({ ...this.meta, models: { ...this.meta.models, [accountId]: models } })
  }

  /** La cuenta se quitó: su catálogo no queda guardado. */
  forgetModels(accountId: string) {
    if (!(accountId in this.meta.models)) return
    const models = { ...this.meta.models }
    delete models[accountId]
    this.publishMeta({ ...this.meta, models })
  }

  private publishMeta(next: Meta) {
    this.meta = next
    this.hub.broadcast({ type: "meta", meta: next })
    this.emit("meta", next)
  }

  private captureMeta(resp: Record<string, unknown>, accountId: string) {
    this.setModels(accountId, parseCatalog(resp.models))
    const account = (resp.account ?? null) as
      | { email?: string; organization?: string; subscriptionType?: string }
      | null
    if (account)
      this.emit("account_info", accountId, {
        email: account.email,
        organization: account.organization,
        subscription: account.subscriptionType,
      })
  }

  private setStatus(id: string, rt: Runtime, status: SessionStatus, detail: string | null = null) {
    if (detail === null && status === "needs_input" && rt.hold) detail = rt.hold
    const changed = rt.status !== status || rt.statusDetail !== detail
    rt.status = status
    rt.statusDetail = detail
    if (!changed) return
    this.db.updateSession(id, { status })
    this.broadcastSession(id)
    const rec = this.db.getSession(id)
    if (rec) this.emit("status", rec, status)
  }

  private deriveStatus(rt: Runtime): SessionStatus {
    if (rt.hold || rt.pendingControl.size || rt.cliState === "requires_action") return "needs_input"
    return rt.cliState === "running" ? "working" : "idle"
  }

  private onMessage(id: string, rt: Runtime, msg: CliMessage) {
    if (this.runtimes.get(id) !== rt) return
    if (rt.bootSessionId === null && typeof msg.session_id === "string" && msg.session_id) rt.bootSessionId = msg.session_id
    if (rt.resetFrom && typeof msg.session_id === "string" && msg.session_id && msg.session_id !== rt.resetFrom) {
      rt.resetFrom = null
      this.db.updateSession(id, { claudeSessionId: msg.session_id, startedOnce: true })
    }
    if (msg.type === "control_cancel_request") {
      this.cancelControl(rt, String(msg.request_id ?? ""))
      this.setStatus(id, rt, this.deriveStatus(rt))
      return
    }
    for (const action of rt.normalizer.handle(msg)) {
      switch (action.type) {
        case "event": {
          const event = action.event
          if (action.images?.length && event.kind === "tool_result") {
            try {
              event.images = this.storeImages(id, action.images)
            } catch {
              // si no se puede guardar, la imagen queda como "[imagen]" en el texto
            }
          }
          // Lo que llevan secretos (credenciales de prueba) no se guarda tal cual en el chat.
          // Quién escribió, con el nombre corto: Claude Code manda el del proceso (calificado si otro proyecto repite el nombre).
          if (event.kind === "peer") event.from = displayName(this.db.listSessions(), event.from)
          if (event.kind === "tool_use") {
            event.input = redactInput(event.name, event.input)
            if (hidesResult(event.name)) this.hiddenResults.add(event.id)
          }
          if (event.kind === "tool_result" && this.hiddenResults.delete(event.toolUseId)) {
            event.content = HIDDEN_RESULT
            delete event.structured
          }
          if (event.kind === "tool_use" && (event.name === "Bash" || event.name === "Monitor") && !event.parent) {
            if (rt.bgCalls.size >= 200) rt.bgCalls.delete(rt.bgCalls.keys().next().value!)
            rt.bgCalls.set(event.id, { name: event.name, input: (event.input ?? {}) as Record<string, unknown> })
          }
          if (event.kind === "tool_use" && AGENT_TOOLS.has(event.name)) {
            rt.agentCalls.set(event.id, { input: (event.input ?? {}) as Record<string, unknown>, parent: event.parent })
          }
          if ((event.kind === "text" || event.kind === "tool_use" || event.kind === "thinking") && !event.parent) rt.turnHadAssistant = true
          if (event.kind === "turn_end") {
            if (rt.resetPending) {
              rt.resetPending = false
              this.decideRestored(rt, event.costUsd, null)
            }
            // El "acumulado" del fin de turno es el de la sesión, no el de este proceso.
            if (event.costUsd > 0) event.costUsd = rt.spentBefore.usd + this.processUsd(rt, event.costUsd)
            const models = Object.entries(rt.turnModels ?? {})
              .sort((a, b) => b[1] - a[1])
              .map(([model, usd]) => ({ model, usd }))
            if (models.length) event.models = models
            if (rt.currentModel) event.model = rt.currentModel
            rt.turnModels = null
          }
          const stored = this.addEvent(id, event)
          if (event.kind === "compact") {
            rt.lastCompactEventId = stored.id
            this.emit("compacted", id, stored.id)
          }
          break
        }
        case "compact_summary":
          if (rt.lastCompactEventId !== null) this.patchEvent(rt.lastCompactEventId, { summary: action.text } as Partial<TimelineEvent>)
          break
        case "compact_failed":
          this.emit("compactFailed", id, action.reason)
          break
        case "commands":
          this.rememberCommands(id, rt.accountId, action.commands)
          break
        case "subagent_start": {
          const call = rt.agentCalls.get(action.toolUseId)
          const input = call?.input ?? {}
          const ev = this.addEvent(id, {
            kind: "subagent",
            toolUseId: action.toolUseId,
            taskId: action.taskId,
            description: action.description,
            subagentType: action.subagentType,
            name: typeof input.name === "string" ? input.name : null,
            model: typeof input.model === "string" ? input.model : null,
            background: action.background,
            prompt: action.prompt || String(input.prompt ?? ""),
            status: "running",
            startedAt: now(),
            endedAt: null,
            usage: null,
            lastActivity: null,
            summary: null,
            parent: call?.parent ?? null,
          })
          rt.subagents.set(action.toolUseId, { eventId: ev.id, status: "running" })
          rt.taskToTool.set(action.taskId, action.toolUseId)
          this.broadcastSession(id)
          break
        }
        case "subagent_progress": {
          const toolUseId = action.toolUseId ?? rt.taskToTool.get(action.taskId)
          const sub = toolUseId ? rt.subagents.get(toolUseId) : undefined
          if (!sub) break
          this.patchEvent(sub.eventId, {
            ...(action.usage ? { usage: action.usage } : {}),
            ...(action.activity ? { lastActivity: action.activity } : {}),
          } as Partial<TimelineEvent>)
          this.broadcastSession(id)
          break
        }
        case "subagent_end": {
          const toolUseId = action.toolUseId ?? rt.taskToTool.get(action.taskId)
          const sub = toolUseId ? rt.subagents.get(toolUseId) : undefined
          if (!sub || sub.status !== "running") break
          sub.status = action.status
          this.patchEvent(sub.eventId, {
            status: action.status,
            endedAt: now(),
            ...(action.summary ? { summary: action.summary } : {}),
            ...(action.usage ? { usage: action.usage } : {}),
          } as Partial<TimelineEvent>)
          this.broadcastSession(id)
          break
        }
        case "bg_started": {
          const call = action.toolUseId ? rt.bgCalls.get(action.toolUseId) : undefined
          if (action.toolUseId) rt.bgCalls.delete(action.toolUseId)
          if (this.background.started(id, action, { runtimeStartedAt: rt.startedAt, taskSessionId: rt.bootSessionId, call })) this.touchBackground(id)
          break
        }
        case "bg_updated":
          // Lo último que escribió una escucha, antes de darla por terminada.
          if (action.status) this.scanMonitors(id, 0)
          if (this.background.updated(id, action)) this.touchBackground(id)
          break
        case "bg_ended":
          this.scanMonitors(id, 0)
          if (this.background.ended(id, action)) this.touchBackground(id)
          break
        case "bg_list":
          if (this.background.list(id, action, { runtimeStartedAt: rt.startedAt, taskSessionId: rt.bootSessionId })) this.touchBackground(id)
          break
        case "bg_event":
          if (this.background.event(id, action.taskId)) this.touchBackground(id)
          break
        case "status":
          rt.cliState = action.state
          if (action.state === "running" && !rt.turn) this.startTurn(id, rt)
          this.setStatus(id, rt, this.deriveStatus(rt))
          break
        case "stream_chars":
          if (!rt.turn) this.startTurn(id, rt)
          rt.turn!.chars.set(action.messageId, (rt.turn!.chars.get(action.messageId) ?? 0) + action.chars)
          this.queueTurn(id, rt)
          break
        case "message_tokens":
          if (!rt.turn) break
          rt.turn.final.set(action.messageId, action.outputTokens)
          rt.turn.chars.delete(action.messageId)
          rt.turn.thinking = 0
          this.queueTurn(id, rt)
          break
        case "thinking_estimate":
          if (!rt.turn) this.startTurn(id, rt)
          rt.turn!.thinking += action.delta
          this.queueTurn(id, rt)
          break
        case "partial":
          this.hub.broadcast({
            type: "partial",
            sessionId: id,
            messageId: action.messageId,
            index: action.index,
            block: action.block,
            delta: action.delta,
          })
          break
        case "partial_clear":
          this.hub.broadcast({ type: "partial_clear", sessionId: id })
          break
        case "activity":
          // Sin marcas de markdown (los resúmenes de subagentes suelen traer títulos y negritas).
          this.db.updateSession(id, {
            lastActivity: oneLine(action.text.replace(/(^|\s)#{1,6}\s+/g, "$1").replace(/\*\*/g, ""), 160),
            lastActivityAt: now(),
          })
          this.broadcastSession(id)
          break
        case "cost":
          // total_cost_usd y modelUsage siguen desde lo que Claude Code restauró al reanudar: se suma solo lo nuevo.
          // modelUsage también es acumulado: lo de cada turno sale de restarle el total anterior.
          this.decideRestored(rt, action.totalUsd, null)
          const restoredByModel = rt.restored.applies ? rt.restored.byModel : {}
          rt.turnModels = costsSince(action.byModel, rt.seenByModel ?? restoredByModel)
          if (Object.keys(action.byModel).length) rt.seenByModel = action.byModel
          rt.lastTotals = { usd: action.totalUsd, tokens: action.tokens ?? rt.lastTotals.tokens, byModel: action.byModel }
          this.db.updateSession(id, {
            ...(action.totalUsd > 0 ? { costUsd: rt.spentBefore.usd + this.processUsd(rt, action.totalUsd) } : {}),
            ...(Object.keys(action.byModel).length
              ? { costByModel: addCosts(rt.spentBefore.byModel, costsSince(action.byModel, restoredByModel)) }
              : {}),
            ...(action.tokens ? { tokens: addTokens(rt.spentBefore.tokens, tokensSince(action.tokens, rt.restored)) } : {}),
          })
          break
        case "usage": {
          // Un evento sin una de las ventanas no borra lo que se sabía de ella.
          const prev = this.usage.get(rt.accountId)
          const usage: UsageInfo = { ...action.usage, fiveHour: action.usage.fiveHour ?? prev?.fiveHour ?? null, sevenDay: action.usage.sevenDay ?? prev?.sevenDay ?? null }
          this.usage.set(rt.accountId, usage)
          this.saveUsageLater(rt.accountId)
          // Un "allowed" posterior en el mismo turno (cambió de modelo, otra ventana) desmiente al rechazo anterior.
          if (action.rejected) rt.rejected = action.rejected
          else if (action.usage.status === "allowed" || action.usage.status === "allowed_warning") rt.rejected = null
          this.hub.broadcast({ type: "usage", accountId: rt.accountId, usage })
          break
        }
        case "init": {
          if (action.model && action.model !== rt.currentModel) {
            rt.currentModel = action.model
            this.broadcastSession(id)
          }
          const rec = this.db.getSession(id)
          if (!rec) break
          const patch: Partial<SessionRecord> = {}
          if (!rec.startedOnce) patch.startedOnce = true
          if (action.cwd && action.cwd !== rec.cwd && rec.worktree) patch.cwd = action.cwd
          if (Object.keys(patch).length) this.db.updateSession(id, patch)
          const cp = action.mcpServers.find((s) => s.name === "control-plane")
          if (cp && cp.status !== "connected" && cp.status !== "pending" && !rt.mcpWarned) {
            rt.mcpWarned = true
            this.addEvent(id, {
              kind: "notice",
              level: "warn",
              text: `El MCP de control-plane no está conectado (${cp.status}). La sesión no va a poder reportar ni proponer.`,
            })
          }
          break
        }
        case "turn_end": {
          if (rt.cliState !== "idle" && !rt.pendingControl.size) {
            rt.cliState = "idle"
            this.setStatus(id, rt, this.deriveStatus(rt))
          }
          const local = !rt.turnHadAssistant
          rt.turnHadAssistant = false
          const inputs = rt.turnInputs
          const retried = rt.resending
          rt.turnInputs = []
          rt.resending = false
          if (action.contextFull && inputs.length) rt.failedInputs = inputs
          else if (action.ok && !local) rt.failedInputs = null
          this.endTurn(id, rt)
          // Sin uso: el error lo dice (o el CLI lo marcó como rechazado en este turno aunque el texto sea otro).
          const rejected = rt.rejected
          rt.rejected = null
          const limit: LimitHit | null =
            action.limit ??
            (!action.ok && !action.aborted && !action.contextFull && rejected && rejected.kind !== "other" && action.terminalReason === "api_error"
              ? { kind: rejected.kind, message: oneLine(action.result || "Sin uso", 400), resetText: null }
              : null)
          const rec = this.db.getSession(id)
          if (rec && limit) this.limits?.hit(rec, rt.accountId, limit, rejected)
          // Perdió el login (no es un límite de uso): la cuenta queda vencida y la sesión frenada hasta que vuelva.
          const auth = !limit && !action.ok && !action.aborted ? action.auth : null
          if (rec && auth) this.logins?.lost(rec, rt.accountId, auth)
          else if (rec && action.ok && !local) this.logins?.onTurnOk(rec, rt.accountId)
          if (rec) {
            this.broadcastSession(id)
            this.emit("turnEnd", this.db.getSession(id) ?? rec, {
              ok: action.ok,
              aborted: action.aborted,
              result: action.result,
              local,
              contextFull: action.contextFull,
              retried,
              limit: limit?.kind ?? null,
              loginLost: Boolean(auth),
            })
          }
          void this.refreshContext(id, rt)
          break
        }
        case "command":
          if (action.state !== "queued" && rt.queued.delete(action.uuid)) this.broadcastSession(id)
          break
        case "reset": {
          // /clear: la conversación nueva arranca sus totales de cero (o, si algún día no, sigue desde los
          // últimos). Lo gastado hasta acá queda como base; el resultado del /clear dice cuál de las dos.
          const cur = this.db.getSession(id)
          rt.spentBefore = { usd: cur?.costUsd ?? 0, tokens: cur?.tokens ?? null, byModel: cur?.costByModel ?? {} }
          rt.restored = { ...rt.lastTotals, applies: null }
          rt.seenByModel = null
          rt.resetPending = true
          // El id nuevo es el session_id de lo que sigue (ver resetFrom), no el new_conversation_id.
          rt.resetFrom = cur?.claudeSessionId ?? null
          break
        }
      }
    }
  }

  private onControlRequest(id: string, rt: Runtime, msg: CliMessage) {
    const requestId = String(msg.request_id ?? "")
    const req = (msg.request ?? {}) as {
      subtype?: string
      tool_name?: string
      input?: Record<string, unknown>
      tool_use_id?: string
    }
    if (req.subtype === "can_use_tool") {
      const input = req.input ?? {}
      if (req.tool_name === "AskUserQuestion") {
        const questions = normalizeQuestions(input.questions)
        const ev = this.addEvent(id, {
          kind: "question",
          requestId,
          toolUseId: String(req.tool_use_id ?? ""),
          questions,
          state: "pending",
        })
        rt.pendingControl.set(requestId, { kind: "question", eventId: ev.id, input })
      } else {
        const ev = this.addEvent(id, {
          kind: "permission",
          requestId,
          toolName: String(req.tool_name ?? "herramienta"),
          input: clampJson(redactInput(String(req.tool_name ?? ""), input), 20_000),
          state: "pending",
        })
        rt.pendingControl.set(requestId, {
          kind: "permission",
          eventId: ev.id,
          input: { ...input, __toolName: req.tool_name },
        })
      }
      this.setStatus(id, rt, "needs_input")
      const rec = this.db.getSession(id)
      if (rec)
        this.hub.broadcast({
          type: "toast",
          level: "warn",
          event: "needs_you",
          title: `${rec.name} te necesita`,
          body: req.tool_name === "AskUserQuestion" ? "Tiene una pregunta para vos." : `Pide aprobar ${req.tool_name}.`,
          projectId: rec.projectId,
          sessionId: rec.id,
        })
      return
    }
    rt.proc.respondError(requestId, `control-plane no maneja ${req.subtype ?? "este pedido"}`)
  }

  private cancelControl(rt: Runtime, requestId: string) {
    const p = rt.pendingControl.get(requestId)
    if (!p) return
    rt.pendingControl.delete(requestId)
    this.patchEvent(p.eventId, { state: "cancelled" } as Partial<TimelineEvent>)
  }

  private onExit(id: string, rt: Runtime, info: ExitInfo) {
    if (this.runtimes.get(id) !== rt) return
    this.endTurn(id, rt)
    this.runtimes.delete(id)
    // Sin proceso no hace falta lo que leía (los tokens); un relanzamiento lo vuelve a escribir.
    this.dropRunFiles(id)
    for (const requestId of [...rt.pendingControl.keys()]) this.cancelControl(rt, requestId)
    // Lo que dejó corriendo en segundo plano muere con el proceso.
    this.background.runtimeEnded(id)
    // Los subagentes mueren con su sesión.
    for (const sub of rt.subagents.values()) {
      if (sub.status !== "running") continue
      sub.status = "killed"
      this.patchEvent(sub.eventId, { status: "killed", endedAt: now(), summary: "La sesión se detuvo" } as Partial<TimelineEvent>)
    }
    const rec = this.db.getSession(id)
    if (!rec) return

    // Fallbacks del primer arranque: la sesión ya existía o todavía no existía.
    const quick = now() - rt.startedAt < 20_000
    if (quick && !rt.retried && !info.expected) {
      if (/No conversation found/i.test(info.stderr)) {
        this.db.updateSession(id, { startedOnce: false })
        if (rec.startedOnce)
          this.addEvent(id, {
            kind: "notice",
            level: "warn",
            text: `Claude Code no encontró la conversación de esta sesión (${rec.claudeSessionId}): arrancó una nueva, sin el contexto de antes.`,
          })
        void this.launch({ ...rec, startedOnce: false }, true, rec.startedOnce ? rec.claudeSessionId : null).catch(() => {})
        return
      }
      if (/already in use/i.test(info.stderr)) {
        this.db.updateSession(id, { startedOnce: true })
        void this.launch({ ...rec, startedOnce: true }, true).catch(() => {})
        return
      }
    }

    if (info.expected) {
      this.db.updateSession(id, { status: "stopped" })
      this.addEvent(id, { kind: "notice", level: "info", text: "Sesión detenida." })
    } else {
      const tail = info.stderr.split("\n").filter(Boolean).slice(-3).join(" · ")
      const detail = tail || `el proceso terminó (código ${info.code ?? info.signal ?? "?"})`
      this.stoppedDetail.set(id, detail)
      this.db.updateSession(id, { status: "error" })
      this.addEvent(id, {
        kind: "notice",
        level: "error",
        text: `La sesión terminó inesperadamente: ${oneLine(detail, 400)}`,
      })
    }
    this.broadcastSession(id)
    const after = this.db.getSession(id)
    if (after) this.emit("status", after, after.status)
  }

  // ---------------------------------------------------------------- acciones

  /** Manda un mensaje como si lo escribieras vos. Si la sesión estaba detenida, la reanuda. */
  /**
   * Le pide a la sesión que cancele algo que programó (solo ella puede llamar a CronDelete): le manda
   * el mensaje por el mismo camino que el composer y anota el pedido, que se ve hasta que lo cancela.
   * Si ya hay un pedido pendiente para lo mismo, no lo vuelve a mandar.
   */
  async requestCancelScheduled(id: string, itemId: string, clientId?: string): Promise<{ sent: boolean }> {
    const rec = this.db.getSession(id)
    if (!rec) throw new Error("La sesión no existe")
    const view = this.view(rec)
    const item = view.scheduled.find((i) => i.id === itemId)
    if (!item || item.status !== "active") throw new Error("Eso ya no está programado")
    if (cancelState(item.cancelRequest, item, view.status, now()) === "pending") return { sent: false }
    this.schedules.requestCancel(id, itemId)
    try {
      await this.send(id, cancelMessage(item), { origin: "user", clientId })
    } catch (err) {
      this.schedules.dropCancel(id, itemId)
      throw err
    }
    this.broadcastSession(id)
    return { sent: true }
  }

  async send(id: string, text: string, opts: SendOptions): Promise<StoredEvent> {
    const clientKey = opts.clientId ? `${id}:${opts.clientId}` : null
    const already = clientKey ? this.byClientId.get(clientKey) : undefined
    if (already) return already
    // Sin uso, no se manda nada: cada intento sería un turno que falla (ver limit.ts).
    const blocked = this.blockedFor(id, text, opts)
    if (blocked) throw new LimitedError(blocked)
    await this.start(id)
    const again = clientKey ? this.byClientId.get(clientKey) : undefined
    if (again) return again
    const rt = this.runtimes.get(id)
    const rec = this.db.getSession(id)
    if (!rt || !rec) throw new Error("La sesión no está corriendo")
    const u = uuid()
    const files = opts.attachments ?? []
    const event: TimelineEvent = opts.event ?? {
      kind: "user",
      text: opts.display ?? text,
      origin: opts.origin,
      uuid: u,
      ...(opts.clientId ? { clientId: opts.clientId } : {}),
      ...(opts.draftId ? { draftId: opts.draftId } : {}),
      ...(opts.draftTitle ? { draftTitle: opts.draftTitle } : {}),
      ...(files.length ? { attachments: files.map(toRef) } : {}),
      ...(opts.subagents?.length ? { subagents: opts.subagents } : {}),
      ...(opts.plan ? { plan: opts.plan } : {}),
    }
    // Lo primero que recibe después de un lanzamiento: si cambiaron sus herramientas o su protocolo, un aviso para el modelo.
    // No va a los comandos (/clear, /compact) ni se muestra en el chat: el evento se arma con el texto original.
    const notice = !rt.noticed && !text.startsWith("/") ? fingerprintNotice(this.db.getFingerprint(id), rt.fingerprint) : null
    if (notice) text = `${notice}\n\n${text}`
    // Primero sale al proceso y después se guarda: si no sale, no queda en el chat como enviado.
    // (La salida del proceso se lee en otro tick, así que el eco nunca llega antes que el evento.)
    if (!rt.proc.sendUser(files.length ? contentWithFiles(text, files) : text, u, rec.claudeSessionId))
      throw new Error("La sesión se cerró antes de recibir el mensaje")
    rt.ownUuids.add(u)
    if (rt.ownUuids.size > 500) rt.ownUuids.delete(rt.ownUuids.values().next().value!)
    rt.queued.add(u)
    const stored = this.addEvent(id, event)
    if (clientKey) {
      this.byClientId.set(clientKey, stored)
      if (this.byClientId.size > CLIENT_IDS_KEPT) this.byClientId.delete(this.byClientId.keys().next().value!)
    }
    if (!rt.noticed && !text.startsWith("/")) {
      rt.noticed = true
      this.db.setFingerprint(id, rt.fingerprint)
      if (notice) this.addEvent(id, { kind: "notice", level: "info", text: "control-plane se actualizó: se le avisó a la sesión de sus herramientas y secciones nuevas." })
    }
    rt.turnInputs.push({ text, opts })
    // Hasta que el CLI avise, la mostramos trabajando.
    if (rt.status === "idle") this.setStatus(id, rt, "working")
    this.broadcastSession(id)
    return stored
  }

  /** El evento de un envío anterior con ese id de cliente (un reintento de algo que ya salió), si se recuerda. */
  sentByClientId(id: string, clientId: string): StoredEvent | null {
    return this.byClientId.get(`${id}:${clientId}`) ?? null
  }

  /** Lo que frena el envío (la cuenta sin uso), o null. /clear no llama a la API: pasa. */
  blockedFor(id: string, text: string, opts: SendOptions) {
    if (opts.bypassLimit || text === "/clear" || !this.limits) return null
    const rec = this.db.getSession(id)
    // Un mensaje que escribe el usuario a mano pasa aunque la cuenta haya perdido el login (puede querer probar).
    return rec ? this.limits.blocking(rec, { manual: opts.origin === "user" }) : null
  }

  /**
   * Pedido de control a la sesión (side_question, mcp_status, mcp_toggle, …). Si está detenida,
   * la reanuda: el proceso carga la conversación, pero no se manda ningún mensaje.
   */
  async control(id: string, subtype: string, payload: Record<string, unknown> = {}, timeoutMs = 30_000) {
    await this.start(id)
    const rt = this.runtimes.get(id)
    if (!rt || rt.proc.exited) throw new Error("La sesión no está corriendo")
    return rt.proc.request(subtype, payload, timeoutMs)
  }

  // ------------------------------------------------------------- turno en curso

  private startTurn(id: string, rt: Runtime) {
    rt.turn = { startedAt: now(), final: new Map(), chars: new Map(), thinking: 0, timer: null }
    this.broadcastTurn(id, rt)
  }

  private turnTokens(t: TurnCounter): number {
    let n = t.thinking
    for (const v of t.final.values()) n += v
    for (const c of t.chars.values()) n += Math.round(c / 4)
    return n
  }

  /** Como mucho una actualización por segundo por sesión: el indicador no necesita más. */
  private queueTurn(id: string, rt: Runtime) {
    const t = rt.turn
    if (!t || t.timer) return
    t.timer = setTimeout(() => {
      t.timer = null
      if (rt.turn === t) this.broadcastTurn(id, rt)
    }, 1000)
    t.timer.unref()
  }

  private broadcastTurn(id: string, rt: Runtime) {
    const t = rt.turn
    this.hub.broadcast({ type: "turn", sessionId: id, turn: t ? { startedAt: t.startedAt, tokens: this.turnTokens(t) } : null })
  }

  private endTurn(id: string, rt: Runtime) {
    if (!rt.turn) return
    if (rt.turn.timer) clearTimeout(rt.turn.timer)
    rt.turn = null
    this.broadcastTurn(id, rt)
  }

  /** Turnos en curso (para quien se conecta a mitad de uno). */
  turns(): { sessionId: string; turn: { startedAt: number; tokens: number } }[] {
    const out: { sessionId: string; turn: { startedAt: number; tokens: number } }[] = []
    for (const [id, rt] of this.runtimes) if (rt.turn) out.push({ sessionId: id, turn: { startedAt: rt.turn.startedAt, tokens: this.turnTokens(rt.turn) } })
    return out
  }

  /** Marca que la sesión espera algo tuyo (aparece como "te necesita" con ese detalle), o lo limpia. */
  setHold(id: string, reason: string | null) {
    const rt = this.runtimes.get(id)
    if (!rt || rt.hold === reason) return
    rt.hold = reason
    this.setStatus(id, rt, this.deriveStatus(rt), reason)
  }

  contextOf(id: string): ContextUsage | null {
    return this.runtimes.get(id)?.context ?? this.db.getSession(id)?.context ?? null
  }

  /** Pide a Claude Code cuánto contexto usa la sesión (estimación local, sin llamar a la API). */
  async refreshContext(id: string, rt = this.runtimes.get(id)) {
    if (!rt || rt.proc.exited) return
    try {
      const usage = toContextUsage(await rt.proc.request("get_context_usage", { detail: "summary" }, 15_000))
      if (!usage || this.runtimes.get(id) !== rt) return
      rt.context = usage
      this.db.updateSession(id, { context: usage })
      this.broadcastSession(id)
      this.emit("context", id, usage)
    } catch {
      // versiones viejas del CLI o proceso cerrándose: no es grave
    }
  }

  async interrupt(id: string) {
    const rt = this.runtimes.get(id)
    if (!rt || rt.proc.exited) return
    await rt.proc.request("interrupt", {}, 15_000)
  }

  /**
   * Corta una tarea en segundo plano con el pedido de control `stop_task` de Claude Code (no interrumpe el turno: es lo
   * mismo que hacer Ctrl+X en su panel de tareas). El final real llega después por el aviso `task_notification`.
   * Si el proceso de la sesión no está vivo, no hay nada que cortar: no se toca ningún proceso.
   */
  async stopBackgroundTask(id: string, taskId: string): Promise<BackgroundTask> {
    const rec = this.background.get(id, taskId)
    if (!rec) throw new Error("Esa tarea no existe")
    const rt = this.runtimes.get(id)
    const alive = Boolean(rt && !rt.proc.exited)
    if (rec.status === "completed" || rec.status === "failed" || rec.status === "killed") throw new Error("La tarea ya terminó")
    if (rec.status !== "running" || !alive || rec.runtimeStartedAt !== rt!.startedAt) {
      throw new Error("La sesión no está corriendo: la tarea se perdió con su proceso y no hay nada que cortar")
    }
    // Claude Code contesta "ok" aunque no exista la tarea: solo se manda cuando sabemos que está corriendo en este proceso.
    await rt!.proc.request("stop_task", { task_id: taskId }, 10_000)
    this.background.stopRequested(id, taskId)
    this.broadcastSession(id)
    return this.backgroundView(id, this.runtimes.get(id)).backgroundTasks.find((t) => t.id === taskId)!
  }

  backgroundTasksOf(id: string): BackgroundTask[] {
    return this.backgroundView(id, this.runtimes.get(id)).backgroundTasks
  }

  /**
   * La salida de una tarea en segundo plano de esta sesión: la cola (sin `offset`) o lo que se agregó desde `offset`.
   * Lee solo el archivo que Claude Code registró para esa tarea (ver background-output.ts); null si no se encuentra.
   */
  backgroundOutput(id: string, taskId: string, offset: number | null): BackgroundOutput | null {
    const rec = this.background.get(id, taskId)
    const session = this.db.getSession(id)
    if (!rec || !session) throw new Error("Esa tarea no existe")
    const file = resolveOutputFile({ id: rec.id, claudeSessionIds: rec.claudeSessionIds, outputFile: rec.outputFile, cwd: session.cwd })
    if (!file) return null
    this.background.rememberOutput(id, taskId, file)
    const rt = this.runtimes.get(id)
    const running = rec.status === "running" && Boolean(rt && !rt.proc.exited && rt.startedAt === rec.runtimeStartedAt)
    return readOutput(file, { offset, running })
  }

  /** Con el primer total que informa el proceso se sabe si restauró lo anterior: si es menor, no lo hizo. */
  private decideRestored(rt: Runtime, usd: number, tokens: TokenUsage | null) {
    if (rt.restored.applies !== null) return
    const r = rt.restored
    rt.restored.applies = usd >= r.usd && (!r.tokens || !tokens || tokens.total >= r.tokens.total)
  }

  /** Lo que sumó este proceso: el total que informa Claude Code menos lo que restauró al arrancar. */
  private processUsd(rt: Runtime, total: number): number {
    this.decideRestored(rt, total, null)
    return rt.restored.applies ? total - rt.restored.usd : total
  }

  /**
   * Empieza la conversación de cero (/clear): Claude Code descarta el contexto y sigue con un id nuevo,
   * en el mismo proceso y con el mismo protocolo. Vuelve cuando terminó, para que lo que se mande
   * después vaya a la conversación nueva.
   */
  async clearConversation(id: string): Promise<void> {
    const before = this.runtimes.get(id)
    if (before && (before.status === "working" || before.pendingControl.size)) {
      throw new Error("La sesión está trabajando: esperá a que termine para que empiece de cero")
    }
    const prevId = this.db.getSession(id)?.claudeSessionId
    let onEnd: ((rec: SessionRecord) => void) | null = null
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (onEnd) this.off("turnEnd", onEnd)
        reject(new Error("Claude Code no confirmó que empezó de cero"))
      }, 60_000)
      onEnd = (rec) => {
        if (rec.id !== id) return
        clearTimeout(timer)
        this.off("turnEnd", onEnd!)
        resolve()
      }
      this.on("turnEnd", onEnd)
    })
    try {
      await this.send(id, "/clear", { origin: "control", event: { kind: "notice", level: "info", text: "Empieza de cero para la tarea nueva (/clear)." } })
    } catch (err) {
      if (onEnd) this.off("turnEnd", onEnd)
      throw err
    }
    await done
    const rt = this.runtimes.get(id)
    if (rt) {
      rt.failedInputs = null
      if (rt.hold) this.setHold(id, null)
    }
    if (this.db.getSession(id)?.claudeSessionId === prevId) throw new Error("La conversación no se reinició")
  }

  /** Si el último turno no salió porque el contexto estaba lleno, qué hay para reenviar. */
  hasUnsent(id: string): boolean {
    return this.unsent(id).length > 0
  }

  /**
   * Lo que no entró en el último turno. Si el proceso es otro (se reinició el server), se arma desde el
   * historial: los mensajes entre el fin de turno anterior y el que falló.
   */
  private unsent(id: string): TurnInput[] {
    return this.runtimes.get(id)?.failedInputs ?? this.unsentFromHistory(id)
  }

  /**
   * Deja fijado lo que hay que reenviar antes de compactar: después el último fin de turno es el
   * de /compact y el historial ya no dice qué había fallado.
   */
  async holdUnsent(id: string): Promise<number> {
    const inputs = this.unsent(id)
    if (!inputs.length) return 0
    await this.start(id)
    const rt = this.runtimes.get(id)
    if (rt) rt.failedInputs = inputs
    return inputs.length
  }

  /** Reenvía lo que no entró en el último turno (después de compactar). */
  async resendUnsent(id: string): Promise<number> {
    const inputs = this.unsent(id)
    if (!inputs.length) throw new Error("No hay ningún mensaje sin enviar")
    await this.start(id)
    const rt = this.runtimes.get(id)
    if (!rt) throw new Error("La sesión no está corriendo")
    rt.failedInputs = null
    for (const input of inputs) {
      await this.send(id, input.text, { ...input.opts, event: { kind: "notice", level: "info", text: RESENT_NOTICE } })
      rt.resending = true
    }
    return inputs.length
  }

  private unsentFromHistory(id: string): TurnInput[] {
    const events = this.db.listEvents(id, { limit: 200 })
    const ends = events.map((e, i) => (e.event.kind === "turn_end" ? i : -1)).filter((i) => i >= 0)
    const last = ends.at(-1)
    if (last === undefined) return []
    const end = events[last]!.event
    if (end.kind !== "turn_end" || end.ok || !isContextFull(end.terminalReason, end.error)) return []
    const from = (ends.at(-2) ?? -1) + 1
    const out: TurnInput[] = []
    for (const e of events.slice(from, last)) {
      const ev = e.event
      if (ev.kind !== "user" || ev.text.startsWith("/")) continue
      const files = (ev.attachments ?? []).map((a) => this.db.getAttachment(a.id)).filter((a): a is AttachmentRecord => a !== null)
      const text = ev.subagents?.length ? withSubagents(ev.text, ev.subagents, { promptReview: this.db.getProject(this.db.getSession(id)?.projectId ?? "")?.settings.promptReview }) : ev.text
      out.push({ text, opts: { origin: ev.origin, attachments: files, ...(ev.draftId ? { draftId: ev.draftId } : {}) } })
    }
    return out
  }

  /** `manual`: lo pidió el usuario (no se lo vuelve a lanzar solo al renovarse el uso). */
  async stop(id: string, opts: { manual?: boolean } = {}) {
    if (opts.manual) {
      this.limits?.onStoppedByUser(id)
      this.logins?.onStoppedByUser(id)
    }
    const rt = this.runtimes.get(id)
    if (!rt) return
    await rt.proc.close()
  }

  answerQuestion(id: string, requestId: string, answers: Record<string, string>) {
    const rt = this.runtimes.get(id)
    const p = rt?.pendingControl.get(requestId)
    if (!rt || !p || p.kind !== "question") throw new Error("La pregunta ya no está pendiente")
    rt.proc.respond(requestId, { behavior: "allow", updatedInput: { ...p.input, answers } })
    rt.pendingControl.delete(requestId)
    this.patchEvent(p.eventId, { state: "answered", answers } as Partial<TimelineEvent>)
    this.setStatus(id, rt, this.deriveStatus(rt))
  }

  /** El permiso que la CLI dejó pendiente (herramienta e input tal cual los pidió), o null. Solo lee. La herramienta nunca sale del cliente. */
  pendingPermission(id: string, requestId: string): { toolName: string; input: Record<string, unknown> } | null {
    const p = this.runtimes.get(id)?.pendingControl.get(requestId)
    if (!p || p.kind !== "permission") return null
    const { __toolName, ...input } = p.input
    return { toolName: typeof __toolName === "string" ? __toolName : "", input }
  }

  respondPermission(id: string, requestId: string, allow: boolean, message?: string) {
    const rt = this.runtimes.get(id)
    const p = rt?.pendingControl.get(requestId)
    if (!rt || !p || p.kind !== "permission") throw new Error("El pedido ya no está pendiente")
    const { __toolName: _n, ...input } = p.input
    rt.proc.respond(
      requestId,
      allow
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: message || "El usuario lo rechazó desde el dashboard." }
    )
    rt.pendingControl.delete(requestId)
    this.patchEvent(p.eventId, { state: allow ? "allowed" : "denied" } as Partial<TimelineEvent>)
    this.setStatus(id, rt, this.deriveStatus(rt))
  }

  /** Cambia el modelo: queda guardado y, si la sesión está corriendo, aplica desde el próximo turno. */
  async setModel(id: string, model: string | null) {
    const rt = this.runtimes.get(id)
    // El modelo que informó el proceso ya no vale: hasta el próximo turno se ve el elegido.
    if (rt) rt.currentModel = null
    this.update(id, { model })
    if (rt && !rt.proc.exited) await rt.proc.request("set_model", { model }, 15_000)
  }

  async setEffort(id: string, effort: string | null) {
    this.update(id, { effort })
    const rt = this.runtimes.get(id)
    if (rt && !rt.proc.exited && effort)
      await rt.proc.request("apply_flag_settings", { settings: { effortLevel: effort } }, 15_000)
  }

  async rename(id: string, name: string) {
    const rec = this.db.getSession(id)
    if (!rec) return
    // El nombre que se ve es el elegido; el del proceso, el que le toca ahora (calificado si otro proyecto ya lo usa).
    const processName = this.processNameFor({ ...rec, name })
    this.update(id, { name, processName })
    const rt = this.runtimes.get(id)
    if (rt && !rt.proc.exited) {
      await rt.proc.request("rename_session", { title: processName, source: "host" }, 10_000).catch(() => {})
    }
  }

  async archive(id: string) {
    this.emit("archiving", id)
    await this.stop(id)
    this.dropRunFiles(id)
    this.limits?.onArchived(id)
    this.logins?.onArchived(id)
    this.update(id, { archivedAt: now(), status: "stopped" })
  }

  private dropRunFiles(id: string) {
    try {
      removeSessionRunDir(this.runRoot, id)
    } catch {
      // se limpian igual al arrancar el server
    }
  }

  /** Mientras se borra un proyecto, ninguna de sus sesiones arranca (ni por un prompt ni por un reintento). */
  setDeleting(projectId: string, on: boolean) {
    if (on) this.deleting.add(projectId)
    else this.deleting.delete(projectId)
  }

  /** Detiene las sesiones con el apagado de siempre; devuelve las que siguen corriendo después de `timeoutMs`. */
  async stopAll(ids: string[], timeoutMs: number): Promise<string[]> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    })
    await Promise.race([Promise.allSettled(ids.map((id) => this.stop(id))), timeout])
    clearTimeout(timer)
    return ids.filter((id) => this.isRunning(id))
  }

  /** Olvida lo que se guarda en memoria de sesiones que ya no existen. */
  forget(ids: string[]) {
    for (const id of ids) {
      this.stoppedDetail.delete(id)
      this.lastTexts.delete(id)
      this.commands.delete(id)
      this.external.delete(id)
      this.background.forget(id)
      clearTimeout(this.bgBroadcast.get(id))
      this.bgBroadcast.delete(id)
    }
  }

  async shutdown() {
    this.closing = true
    if (this.monitorTimer) clearInterval(this.monitorTimer)
    for (const t of this.bgBroadcast.values()) clearTimeout(t)
    this.bgBroadcast.clear()
    for (const t of this.usageSaves.values()) clearTimeout(t)
    for (const accountId of this.usageSaves.keys()) this.saveUsage(accountId)
    this.usageSaves.clear()
    await Promise.all([...this.runtimes.values()].map((rt) => rt.proc.close(2000)))
  }

  /** El uso informado se guarda a lo sumo cada pocos segundos: llega con cada respuesta. */
  private saveUsageLater(accountId: string) {
    if (this.usageSaves.has(accountId) || this.closing) return
    const t = setTimeout(() => {
      this.usageSaves.delete(accountId)
      this.saveUsage(accountId)
    }, 5000)
    t.unref()
    this.usageSaves.set(accountId, t)
  }

  private saveUsage(accountId: string) {
    const usage = this.usage.get(accountId)
    if (!usage) return
    try {
      this.db.setAccountUsage(accountId, usage)
    } catch {
      // la base ya se cerró: no es grave, el próximo evento lo vuelve a guardar
    }
  }
}

/**
 * Mensaje con adjuntos: las imágenes van como bloques (Claude las ve directo) y todos los
 * archivos quedan listados con su ruta, para que pueda abrirlos con sus herramientas.
 */
/** Los tokens que sumó este proceso (los totales de Claude Code siguen desde lo restaurado). */
function tokensSince(total: TokenUsage, restored: Runtime["restored"]): TokenUsage {
  const r = restored.tokens
  if (!r || !restored.applies || total.total < r.total) return total
  const d = (a: number, b: number) => Math.max(0, a - b)
  return {
    input: d(total.input, r.input),
    output: d(total.output, r.output),
    cacheRead: d(total.cacheRead, r.cacheRead),
    cacheWrite: d(total.cacheWrite, r.cacheWrite),
    total: d(total.total, r.total),
  }
}

/** Lo que sumó cada modelo desde `base` (los dos acumulados); lo que no creció no aparece. */
function costsSince(total: Record<string, number>, base: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [model, usd] of Object.entries(total)) {
    const d = usd - (base[model] ?? 0)
    if (d > 1e-9) out[model] = d
  }
  return out
}

function addCosts(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a }
  for (const [model, usd] of Object.entries(b)) out[model] = (out[model] ?? 0) + usd
  return out
}

function addTokens(a: TokenUsage | null, b: TokenUsage): TokenUsage {
  if (!a) return b
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    total: a.total + b.total,
  }
}

function contentWithFiles(text: string, files: AttachmentRecord[]): Record<string, unknown>[] {
  const list = files.map((f) => `- ${f.path} (${f.name}, ${f.mime}, ${Math.max(1, Math.round(f.size / 1024))} KB)`).join("\n")
  const blocks: Record<string, unknown>[] = [
    {
      type: "text",
      text: `${text || "Te paso estos archivos."}\n\nArchivos adjuntos (guardados en disco; podés abrirlos con tus herramientas):\n${list}`,
    },
  ]
  for (const f of files) {
    if (!VISION_TYPES.has(f.mime) || f.size > 5 * 1024 * 1024) continue
    try {
      blocks.push({ type: "image", source: { type: "base64", media_type: f.mime, data: fs.readFileSync(f.path).toString("base64") } })
    } catch {
      // si no se puede leer, queda la ruta en el texto
    }
  }
  return blocks
}

function toContextUsage(raw: Record<string, unknown>): ContextUsage | null {
  const tokens = Number(raw.totalTokens)
  const max = Number(raw.maxTokens)
  if (!Number.isFinite(tokens) || !Number.isFinite(max) || max <= 0) return null
  const autoCompact = raw.isAutoCompactEnabled !== false
  const threshold = Number(raw.autoCompactThreshold)
  const categories = Array.isArray(raw.categories)
    ? (raw.categories as { name?: string; tokens?: number; kind?: string; isDeferred?: boolean }[])
        // Solo lo que ocupa contexto de verdad: sin espacio libre, herramientas diferidas ni el margen reservado para compactar.
        .filter((c) => (c.kind ?? "used") === "used" && !c.isDeferred && !/buffer/i.test(String(c.name)) && typeof c.tokens === "number" && c.tokens > 0)
        .map((c) => ({ name: String(c.name ?? ""), tokens: Number(c.tokens) }))
    : []
  return {
    tokens,
    max,
    threshold: autoCompact && Number.isFinite(threshold) && threshold > 0 ? threshold : null,
    autoCompact,
    categories,
    updatedAt: now(),
  }
}

function normalizeQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw)) return []
  return raw.map((q: Record<string, unknown>) => ({
    question: String(q.question ?? ""),
    header: q.header ? String(q.header) : undefined,
    multiSelect: Boolean(q.multiSelect),
    options: Array.isArray(q.options)
      ? (q.options as Record<string, unknown>[]).map((o) => ({
          label: String(o.label ?? ""),
          description: o.description ? String(o.description) : undefined,
          preview: o.preview ? String(o.preview) : undefined,
        }))
      : [],
  }))
}
