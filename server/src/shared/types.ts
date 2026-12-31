// Tipos compartidos entre el server y la web. Solo tipos: la web los importa con `import type`.

export type SessionKind = "orchestrator" | "worker"

export type SessionStatus =
  | "stopped" // sin proceso (se puede reanudar)
  | "starting" // proceso lanzado, esperando handshake
  | "idle" // esperando un mensaje
  | "working" // turno en curso
  | "needs_input" // pregunta o permiso pendiente
  | "error" // el proceso terminó mal

export type TaskState =
  | "none"
  | "assigned"
  | "reported_done"
  | "reported_blocked"
  | "reported_partial"

/**
 * Equipo con el que trabaja la orquestadora del proyecto.
 * solo: como siempre. medio: implementador + 2 judges ciegos. completo: suma red team, verificador y revisor de calidad.
 */
export type TeamLevel = "solo" | "medio" | "completo"

export interface ProjectSettings {
  /** Equipo de la orquestadora (por defecto "solo"). */
  teamLevel: TeamLevel
  /** Claves de especialistas activos para el proyecto (vacío = todos los del catálogo). */
  teamSpecialists: string[]
  /** Criterios del proyecto para el equipo (stack, foco del red team, qué es crítico). Se suman a las reglas de cada rol. */
  teamInstructions: string
  /** Si un revisor de prompts tiene que aprobar los prompts de los subagentes antes de que el worker los lance. */
  promptReview: boolean
  /** Ventana (segundos) para agrupar resultados que llegan casi juntos. */
  batchWindowSec: number
  /** Si la orquestadora puede editar archivos (por defecto no). */
  orchestratorCanEdit: boolean
  /** Instrucciones extra que se suman al protocolo de los workers. */
  workerInstructions: string
  /** Instrucciones extra que se suman al protocolo de la orquestadora. */
  orchestratorInstructions: string
  defaultModel: string | null
  defaultEffort: string | null
  /** Modelo de los workers que no tienen uno propio (null = igual que defaultModel). La orquestadora usa defaultModel. */
  workerModel: string | null
  /** Esfuerzo de los workers que no tienen uno propio (null = igual que defaultEffort). */
  workerEffort: string | null
  /** Qué pasa cuando Claude Code va a compactar solo. */
  compactMode: CompactMode
  /** Modo "esperarme": cuántos minutos espera tu elección antes de compactar solo. */
  compactWaitMin: number
}

/**
 * auto: Claude Code compacta como siempre, sin avisar.
 * notify: te avisa cuando el contexto se está llenando, para que elijas qué conservar.
 * ask: además, cuando llega el momento, la sesión espera tu elección (hasta compactWaitMin).
 */
export type CompactMode = "auto" | "notify" | "ask"

/** Cuánto contexto usa la sesión (lo informa Claude Code después de cada turno). */
export interface ContextUsage {
  tokens: number
  max: number
  /** Dónde compacta solo Claude Code (null si no compacta por umbral). */
  threshold: number | null
  autoCompact: boolean
  categories: { name: string; tokens: number }[]
  updatedAt: number
}

export interface CompactionPoint {
  id: string
  text: string
}

export interface CompactionSection {
  title: string
  points: CompactionPoint[]
}

/** Borrador del resumen, punto por punto, para elegir qué sobrevive a la compactación. */
export interface CompactionDraft {
  sections: CompactionSection[]
  createdAt: number
  /** Tokens de contexto cuando se armó (para saber si quedó viejo). */
  contextTokens: number | null
}

export interface CompactionState {
  sessionId: string
  draft: CompactionDraft | null
  drafting: boolean
  error: string | null
  /** La sesión está por compactar y espera tu elección (modo "esperarme"). */
  waiting: { since: number; deadline: number } | null
  /** Se mandó la compactación con tu selección y todavía no terminó. */
  applying: boolean
  /** Hay un mensaje que no entró por el contexto lleno: sale solo después de compactar. */
  resendPending: boolean
}

export interface ReviewState {
  /** Resultados en cola, todavía no entregados a la orquestadora. */
  queued: number
  /** Resultados entregados en la revisión actual (todavía abierta). */
  inReview: number
  /** Hay una revisión abierta: las propuestas quedan bloqueadas. */
  active: boolean
  /** Interrumpiste a la orquestadora a mitad de revisión: no se entrega ni se libera nada solo. */
  paused: boolean
  /** Cuándo se entrega el próximo lote (ventana de agrupación). */
  deliverAt: number | null
}

/**
 * Modo AFK (away from keyboard): mientras dura, lo que propone la orquestadora sale sin esperar tu aprobación
 * (salvo lo que marque con `hold`). Termina cuando lo apagás, cuando vence `until` o cuando se gasta `budgetUsd`.
 */
export interface AfkState {
  /** Cuándo empezó. */
  since: number
  /** Cuándo termina solo (null = sin límite de tiempo). */
  until: number | null
  /** Cuánto se puede gastar en el proyecto desde `since` (US$; null = sin límite). */
  budgetUsd: number | null
  /** Lo que llevaba gastado el proyecto (suma del costUsd de sus sesiones) al entrar: lo gastado en AFK es la diferencia. */
  spentAtStart: number
}

export interface Project {
  id: string
  name: string
  repoPath: string
  settings: ProjectSettings
  /** null = estás presente. */
  afk: AfkState | null
  accountId: string | null
  createdAt: number
  archivedAt: number | null
  review: ReviewState
}

export interface QuestionOption {
  label: string
  description?: string
  preview?: string
}

export interface Question {
  question: string
  header?: string
  multiSelect?: boolean
  options: QuestionOption[]
}

export type PendingRequest =
  | { kind: "question"; requestId: string; eventId: number }
  | { kind: "permission"; requestId: string; eventId: number; toolName: string }

export interface Session {
  id: string
  projectId: string
  kind: SessionKind
  name: string
  role: string
  claudeSessionId: string
  model: string | null
  effort: string | null
  worktree: boolean
  cwd: string
  status: SessionStatus
  statusDetail: string | null
  taskTitle: string | null
  taskState: TaskState
  lastActivity: string | null
  lastActivityAt: number | null
  costUsd: number
  /** Lo gastado por cada modelo (US$ por id resuelto, ej. claude-sonnet-5-5), incluidos los subagentes. */
  costByModel: Record<string, number>
  createdAt: number
  archivedAt: number | null
  pending: PendingRequest | null
  /** Mensajes enviados que el CLI todavía no empezó a procesar. */
  queuedMessages: number
  /** Último texto que escribió la sesión (para las tarjetas). */
  lastText: string | null
  /** Modelo que está usando ahora el proceso (lo informa el CLI en cada turno). */
  currentModel: string | null
  /** Subagentes trabajando en este momento. */
  subagentsRunning: number
  /** Tokens acumulados de la sesión (incluye a sus subagentes). */
  tokens: TokenUsage | null
  /** Subagentes activos y recientes de este proceso (para el mapa del proyecto). */
  subagents: SubagentBrief[]
  /** Uso de contexto al terminar el último turno. */
  context: ContextUsage | null
  /** La conversación está abierta fuera del dashboard (en una terminal o en segundo plano). */
  external: ExternalSession | null
  /** Lo que programó para más tarde (crons, wakeups de /loop, rutinas): lo activo y lo reciente. */
  scheduled: ScheduledItem[]
  /** Lo que dejó corriendo en segundo plano (comandos con run_in_background, Monitor): lo activo y lo reciente (24 h). Sin subagentes, que van aparte. */
  backgroundTasks: BackgroundTask[]
  /** Cuántas de `backgroundTasks` siguen corriendo (para el indicador). */
  backgroundRunning: number
  /** Sin uso: la cuenta (o, en un límite de un modelo, esta sesión) está frenada hasta que se renueve. null = anda. */
  limited: SessionLimit | null
  /** Claude Code perdió el login de la cuenta mientras esta sesión trabajaba (ver login-watch.ts). null = anda. */
  loginLost: SessionLoginLost | null
  /** Mensajes tuyos que esperan a que se renueve el uso (salen solos al renovarse). */
  held: HeldMessage[]
}

/** La sesión se frenó porque la cuenta de Claude Code perdió el login. */
export interface SessionLoginLost {
  accountId: string
  since: number
  /** El turno se cortó por el error de autenticación: al volver el login se le pide que siga. */
  interrupted: boolean
  /** Sigue sola al volver el login (el ajuste "Retomar solas" está prendido, el turno se cortó y no la detuviste). */
  willResume: boolean
  /** El error tal cual, para mostrarlo. */
  message: string
}

/**
 * De qué es el límite de uso que frenó a la cuenta:
 * - five_hour: el de 5 horas ("session limit");
 * - seven_day: el semanal ("weekly limit");
 * - spend: el tope de gasto de un plan Team ("individual spend limit"), que se renueva con el semanal y se puede subir a mano;
 * - other: uno que no se reconoce (por ejemplo, el de un modelo). Solo frena a la sesión que lo recibió, no a la cuenta.
 */
export type LimitKind = "five_hour" | "seven_day" | "spend" | "other"

/** De dónde salió cuándo se renueva: el reloj del CLI (rate_limit_event), el texto del error ("resets 10pm") o un reintento a ciegas. */
export type LimitSource = "event" | "text" | "fallback"

/** El límite de una cuenta (CLAUDE_CONFIG_DIR): mientras dura, el server no le manda nada a sus sesiones. */
export interface AccountLimit {
  kind: LimitKind
  /** Cuándo se renueva (ms desde epoch). Con source "fallback" es solo cuándo se vuelve a probar. */
  resetsAt: number
  source: LimitSource
  /** El texto del error, tal cual lo dio Claude Code. */
  message: string
  since: number
}

/** El límite visto desde una sesión. */
export interface SessionLimit {
  kind: LimitKind
  resetsAt: number
  source: LimitSource
  since: number
  /** El turno se cortó por el límite: al renovarse se le pide que siga. */
  interrupted: boolean
  /** Sigue sola al renovarse (el ajuste está prendido, el turno se cortó y no la marcaste con "No retomar"). */
  willResume: boolean
}

/** Un mensaje tuyo (o una propuesta aprobada) retenido hasta que se renueve el uso. */
export interface HeldMessage {
  id: string
  sessionId: string
  /** Lo que se ve en el chat (sin las instrucciones de subagentes). */
  text: string
  origin: UserOrigin
  /** Título de la propuesta, si es una. */
  draftTitle: string | null
  attachments: number
  createdAt: number
}

/** Ajustes del dashboard (de toda la instalación, no de un proyecto). */
export interface AppSettings {
  /** Retomar solas las sesiones cuando se renueva el uso (5 h y semanal). Prendido por defecto. */
  resumeOnRenewal: boolean
}

export interface RepoInfo {
  path: string
  /** Relativo a la carpeta del proyecto ("" si es la raíz). */
  name: string
  isRoot: boolean
  branch: string | null
  remote: string | null
  github: { owner: string; repo: string; url: string; branchUrl: string | null } | null
  head: { hash: string; subject: string; at: number | null; author: string | null } | null
  /** Archivos con cambios sin commitear (null si no se pudo leer). */
  changes: number | null
  ahead: number | null
  behind: number | null
  /** Otros worktrees del repo (donde suelen trabajar las sesiones en sus ramas). */
  worktrees: { path: string; branch: string | null }[]
  /** El repo al que pertenece (su carpeta .git común): los worktrees de un mismo repo comparten `group`. */
  group: string
  /** Es un worktree agregado (no el checkout principal del repo). */
  worktree: boolean
}

export interface ProjectOverview {
  projectId: string
  repos: RepoInfo[]
  /** Todo lo que gastaron las sesiones del proyecto, incluidas las archivadas. */
  tokens: TokenUsage
  costUsd: number
  /** Lo mismo, por modelo (id resuelto → US$): la suma del `costByModel` de cada sesión. */
  costByModel: Record<string, number>
  sessions: number
  lastActivity: { sessionId: string; name: string; kind: SessionKind; at: number; text: string | null } | null
  at: number
}

/** Un archivo cambiado en el repo de una sesión. */
export interface FileChange {
  /** Relativa a la carpeta de la sesión. */
  path: string
  /** Líneas agregadas y sacadas; null en los binarios (y en un archivo nuevo muy grande). */
  added: number | null
  deleted: number | null
  binary: boolean
  /** Archivo nuevo que git todavía no sigue. */
  untracked: boolean
  /** Ya no está en la carpeta (lo borraron). */
  removed: boolean
}

export interface ChangeGroup {
  files: FileChange[]
  /** Archivos que no entraron en la lista por el tope. */
  more: number
  added: number
  deleted: number
}

/** Lo que cambió en la carpeta de una sesión: lo que no se commiteó y lo commiteado en su rama. */
export interface SessionChanges {
  branch: string | null
  uncommitted: ChangeGroup
  /** Lo commiteado desde que la rama se separó de la principal; null en la principal (o si no hay). */
  committed: (ChangeGroup & { base: string; commits: number }) | null
  at: number
}

export type EditorKind = "code" | "cursor" | "custom"

/** Con qué editor se abren los archivos de "Cambios". */
export interface EditorSettings {
  kind: EditorKind
  /** Comando propio: `{file}`, `{base}` (la versión anterior) y `{dir}` se reemplazan. */
  command: string
}

import type { CancelRequest } from "./cancel-scheduled.ts"

/**
 * Algo que una sesión programó para más tarde: un cron (`CronCreate`), un "despertame" de `/loop`
 * (`ScheduleWakeup`) o una rutina en la nube (`RemoteTrigger`, no corre en esta máquina).
 */
export interface ScheduledItem {
  /** El id del job de Claude Code (o el del tool_use, en los wakeups). */
  id: string
  kind: "cron" | "wakeup" | "routine"
  cron: string | null
  /** Cuándo corre, en palabras ("todos los días a las 9:00"). */
  when: string
  prompt: string
  /** El motivo de un wakeup de `/loop`. */
  reason: string | null
  recurring: boolean
  /** Persistido en `.claude/scheduled_tasks.json`: sobrevive a que se cierre la sesión. */
  durable: boolean
  createdAt: number
  /** Próxima ejecución (hora de esta máquina); null si ya no va a correr o no se sabe. */
  nextAt: number | null
  lastFiredAt: number | null
  fires: number
  /**
   * active: va a correr · done: ya corrió (una vez) · cancelled: la borró (CronDelete) ·
   * expired: recurrente con más de 7 días · lost: era de la sesión y el proceso terminó ·
   * missed: le llegó la hora sin que corriera.
   */
  status: "active" | "done" | "cancelled" | "expired" | "lost" | "missed"
  /** Activa pero frenada: la sesión está detenida y no corre hasta que vuelva a arrancar. */
  paused: boolean
  /** Se le pidió a la sesión que la cancele (desde el panel) y todavía no lo hizo. */
  cancelRequest: CancelRequest | null
}

/**
 * Una tarea que la sesión dejó corriendo en segundo plano y no es un subagente: un comando (`Bash` con
 * `run_in_background`) o un `Monitor` (corre un comando y le pasa a la sesión cada línea como evento).
 * Su salida está en un archivo que solo conoce el server (`GET /api/sessions/:id/background/:taskId/output`).
 */
export interface BackgroundTask {
  /** El task_id de Claude Code. */
  id: string
  kind: "shell" | "monitor" | "other"
  description: string
  /** El comando, recortado y sin secretos conocidos. null si no se vio (la tarea no salió de una llamada que se guardó). */
  command: string | null
  toolUseId: string | null
  startedAt: number
  endedAt: number | null
  /**
   * running: corre · completed / failed: terminó (con su exitCode) · killed: la cortaron (a mano, por timeout o con la sesión) ·
   * lost: la sesión se detuvo o se reinició sin que llegara el aviso final y no se sabe qué pasó.
   */
  status: "running" | "completed" | "failed" | "killed" | "lost"
  exitCode: number | null
  /** El resumen con el que Claude Code dio por terminada la tarea. */
  summary: string | null
  /** Monitor: cuántos eventos (líneas de salida) le pasó a la sesión y cuándo fue el último. */
  eventCount: number
  lastEventAt: number | null
  /** Se pidió cortarla desde el dashboard y todavía no llegó el aviso (null si no). */
  stopRequestedAt: number | null
  /** Tiene (o puede tener) salida para ver. */
  hasOutput: boolean
}

/** Lo que devuelve `GET /api/sessions/:id/background/:taskId/output`. */
export interface BackgroundOutput {
  /** Texto nuevo, sin secretos conocidos. Con `reset` reemplaza lo que se tenía. */
  text: string
  /** Desde dónde seguir (se manda de vuelta como `?offset=`). */
  offset: number
  /** Tamaño del archivo ahora. */
  size: number
  /** Había más atrás del tramo que se devolvió (la cola, al empezar) o se salteó una parte. */
  truncated: boolean
  /** El archivo se achicó o cambió: lo que había que se descarte y arranque con `text`. */
  reset: boolean
  /** La tarea ya terminó y se leyó todo: no hace falta seguir preguntando. */
  done: boolean
}

export interface TurnProgress {
  startedAt: number
  /** Tokens que devolvió el modelo en este turno (estimados mientras llegan). */
  tokens: number
}

export interface ExternalSession {
  pid: number | null
  kind: "interactive" | "background"
  /** Id corto de Claude Code (para `claude stop <id>` en las de segundo plano). */
  id: string | null
}

export interface SubagentBrief {
  toolUseId: string
  name: string | null
  description: string
  subagentType: string | null
  model: string | null
  status: SubagentStatus
  startedAt: number
  endedAt: number | null
  tokens: number | null
  lastActivity: string | null
}

export interface AccountAuth {
  loggedIn: boolean
  email?: string
  organization?: string
  subscription?: string
  method?: string
  error?: string
  /**
   * Claude Code perdió el login de esta cuenta (un turno terminó con un error de autenticación: la sesión de OAuth venció y no
   * se pudo renovar, o se revocó). `claude auth status` puede seguir diciendo loggedIn: true: esto manda. Se apaga cuando vuelve el login.
   */
  expired?: { since: number; message: string }
}

/** Una cuenta de Claude Code (un directorio de configuración con su login). */
export interface Account {
  id: string
  name: string
  configDir: string
  isDefault: boolean
  bin: string | null
  auth: AccountAuth | null
  usage: UsageInfo | null
  /** Sin uso hasta que se renueve (null = anda). */
  limit: AccountLimit | null
  projects: number
  engram: EngramStatus
}

/** ready = todo instalado; no-binary = plugin y MCP, pero falta el programa; partial = a medias; missing = nada. */
export type EngramState = "ready" | "no-binary" | "partial" | "missing"

export interface EngramStatus {
  state: EngramState
  plugin: "ok" | "disabled" | "missing"
  mcp: boolean
  binary: string | null
  /** Cómo conseguir el programa, cuando no está. */
  binaryHint?: { command: string; url: string }
}

export type EngramInstallResult = { ok: true; message: string } | { needsConfirm: { command: string; sha256: string } }

export type ClaudeSettingValue = string | boolean | null

/** Una opción del menú /config de Claude Code, con su valor actual en la cuenta. */
export interface ClaudeSetting {
  key: string
  label: string
  description: string
  group: string
  type: "boolean" | "enum"
  options?: { value: string; label: string }[]
  /** Dónde lo guarda Claude Code: settings.json de la cuenta o su config global (.claude.json). */
  file: "user" | "global"
  value: ClaudeSettingValue
  defaultValue: ClaudeSettingValue
  isSet: boolean
  terminalOnly?: boolean
}

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}

/** Subagente que la orquestadora le pide a un worker, con su rol, tarea y reglas. */
export interface SubagentSpec {
  name: string
  role: string
  task: string
  rules: string[]
  model: string | null
  background: boolean
  readOnly: boolean
}

export interface AttachmentRef {
  id: string
  name: string
  mime: string
  size: number
}

export interface Attachment extends AttachmentRef {
  sessionId: string
  source: "user" | "tool"
  createdAt: number
}

export interface SlashCommand {
  name: string
  description: string
  argumentHint: string
  builtin?: boolean
}

// ------------------------------------------------------------ herramientas

export type McpStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled" | (string & {})

export interface McpTool {
  name: string
  readOnly?: boolean
  destructive?: boolean
}

/** Un servidor MCP como lo ve Claude Code en esa cuenta y carpeta. */
export interface McpServerInfo {
  name: string
  status: McpStatus
  /** user (tu cuenta) · local (solo vos en este proyecto) · project (.mcp.json) · claudeai (conector) · dynamic (plugin o dashboard) · managed */
  scope: string | null
  source: string | null
  transport: string | null
  /** URL o comando. */
  target: string | null
  error: string | null
  tools: McpTool[]
  /** El MCP propio del dashboard: no se puede tocar desde acá. */
  internal?: boolean
}

export interface PluginComponents {
  skills: string[]
  agents: string[]
  commands: string[]
  hooks: number
  mcpServers: string[]
}

export interface PluginInfo {
  /** nombre@marketplace */
  id: string
  name: string
  marketplace: string
  version: string | null
  /** user · project · local · synced (de tu organización) · managed */
  scope: string | null
  enabled: boolean
  description: string | null
  components: PluginComponents | null
  /** Tokens que suma a cada sesión aunque no se use. */
  alwaysOnTokens: number | null
}

export interface CatalogPlugin {
  id: string
  name: string
  description: string
  marketplace: string
  installs: number | null
  installed: boolean
}

export interface Marketplace {
  name: string
  source: string
  repo?: string
  url?: string
  path?: string
}

export type SkillState = "on" | "name-only" | "user-invocable-only" | "off"

export interface SkillInfo {
  name: string
  description: string
  /** user · project · plugin · bundled · managed */
  source: string
  plugin: string | null
  /** SKILL.md (o el .md del comando), si se puede abrir. */
  path: string | null
  /** Tokens que ocupa en el contexto de cada sesión (su nombre y descripción). */
  tokens: number | null
  state: SkillState
  /** Dónde está definido el estado (si no es el de siempre). */
  stateScope: "user" | "project" | "local" | null
  /** Se puede editar el archivo desde el dashboard. */
  editable: boolean
}

/** Una skill de un marketplace (fuente de skills o marketplace de plugins), para instalarla suelta. */
export interface CatalogSkill {
  /** "<fuente>::<carpeta relativa>" */
  id: string
  name: string
  description: string
  sourceId: string
  sourceName: string
  /** Si viene adentro de un plugin de un marketplace de plugins. */
  plugin: string | null
  /** Si ya hay una skill con ese nombre en tu cuenta o en el proyecto. */
  installed: "user" | "project" | null
}

export interface SkillSourceView {
  id: string
  name: string
  kind: "git" | "local" | "plugin-marketplace"
  url: string | null
  path: string
  skills: number
  updatedAt: number | null
  /** Las de marketplaces de plugins se administran en Plugins. */
  removable: boolean
}

export interface SkillMarketView {
  sources: SkillSourceView[]
  skills: CatalogSkill[]
  suggested: { name: string; url: string; description: string }[]
}

export interface ToolsView {
  accountId: string
  projectId: string | null
  cwd: string
  mcp: McpServerInfo[]
  plugins: PluginInfo[]
  skills: SkillInfo[]
  /** De dónde salió lo que ves: una sesión abierta, o una consulta a Claude Code sin sesión. */
  via: { kind: "session"; sessionId: string; name: string } | { kind: "inspector" }
  at: number
}

export type SubagentStatus = "running" | "completed" | "failed" | "killed"

export interface SubagentUsage {
  tokens: number
  toolUses: number
  durationMs: number
}

export type DraftKind = "prompt" | "session" | "plan"

/** En qué anda un plan aprobado. null mientras no se aprobó (o si la propuesta no es un plan). */
export type PlanState = "running" | "paused" | "done" | "cancelled"

export type PlanStepState = "pending" | "running" | "done" | "blocked" | "partial" | "skipped"

/** Un paso de un plan: su prompt y con qué modelo, esfuerzo y contexto sale. */
export interface PlanStep {
  title: string
  prompt: string
  /** null = la sesión sigue con el modelo que tiene. */
  model: string | null
  effort: string | null
  /** La sesión empieza de cero (/clear) antes de este paso; recibe lo que reportó el paso anterior. */
  fresh: boolean
  subagents: SubagentSpec[]
  state: PlanStepState
  startedAt: number | null
  endedAt: number | null
  /** Lo que reportó el worker en este paso (el último report_result). */
  summary: string | null
  details: string | null
}

export type DraftState =
  | "staged" // en preparación: la orquestadora está revisando, no se puede enviar
  | "ready" // lista para que la apruebes
  | "sent"
  | "discarded"

export interface Draft {
  id: string
  projectId: string
  kind: DraftKind
  targetSessionId: string | null
  newSession: { name: string; role: string } | null
  title: string
  prompt: string
  state: DraftState
  createdBy: string | null
  createdAt: number
  updatedAt: number
  decidedAt: number | null
  edited: boolean
  revision: number
  subagents: SubagentSpec[]
  /** La sesión empieza de cero (/clear) antes de este prompt. */
  fresh: boolean
  /** Modelo y esfuerzo con que sale (prompt o sesión nueva). null = la sesión sigue con el que tiene. En un plan, van por paso. */
  model: string | null
  effort: string | null
  /** Los pasos, si es un plan ([] si no). En un plan, `prompt` queda vacío. */
  steps: PlanStep[]
  planState: PlanState | null
  /** Índice (desde 0) del paso en curso, o del último que corrió. */
  currentStep: number | null
  /** Por qué el plan está pausado o cómo terminó, en una línea (null si sigue sin novedades). */
  planNote: string | null
  /**
   * Si esta propuesta cambia los pasos de un plan ya aprobado: el id de ese plan. Trae todos los pasos
   * (los ya hechos, tal cual) y, al aprobarla, el plan original sigue con los pasos nuevos.
   */
  revises: string | null
  /** La orquestadora pidió que la apruebes vos aunque estés AFK. */
  hold: boolean
  /** Quién la aprobó: vos ("user") o el modo AFK ("afk"). null mientras no se envió. */
  sentBy: "user" | "afk" | null
  /** Logins que pidió la orquestadora antes de que esto pueda salir ([] si ninguno). En un plan, frena que arranque. */
  needsLogin: LoginNeed[]
  /** De esos, los que todavía no están en "ok" (los calcula el server; "unknown" cuenta). [] = no está frenada. */
  blockedBy: LoginNeedState[]
}

/** Algo que hay que loguear para seguir: un CLI del catálogo o, con cli "claude", la cuenta de Claude Code del proyecto. */
export interface LoginNeed {
  cli: string
  credential: number
}

/** Ese login con su estado ahora. */
export interface LoginNeedState extends LoginNeed {
  /** "GitHub CLI", "Claude Code (Principal)". */
  name: string
  /** La credencial, si el CLI tiene varias. */
  label: string | null
  state: CliAuthState
  /** false: el CLI no está instalado en esta máquina (no hay a qué loguearse todavía; no se sondea hasta que se instale). Con "claude", siempre true. */
  installed: boolean
  /** Solo con cli "claude": la cuenta de Claude Code a loguear (POST /api/accounts/:id/login). */
  accountId: string | null
}

/** Un pedido de login hecho desde el chat con request_login. */
export interface LoginRequest {
  /** "lr_…": la web encuentra la tarjeta del chat por este id. */
  id: string
  projectId: string
  /** Quién lo pidió. */
  sessionId: string
  need: LoginNeed
  why: string | null
  status: "pending" | "done" | "dismissed"
  createdAt: number
  doneAt: number | null
  /** El login con su estado ahora (nombre, credencial, cuenta a loguear): para dibujar la tarjeta sin cruzar datos. */
  state: LoginNeedState
}

export type AfkEndReason = "user" | "until" | "budget"

/** Una propuesta que pasó por un período AFK. */
export interface AfkLogDraft {
  id: string
  kind: DraftKind
  title: string
  state: DraftState
  hold: boolean
  sentBy: Draft["sentBy"]
  /** Sesión destino (la nueva, si se creó). */
  sessionId: string | null
  sessionName: string | null
  /** true si al enviarse creó una sesión (propose_session, o un plan con newSession). */
  createdSession: boolean
  /** Cuándo se envió (null si no se envió). */
  sentAt: number | null
}

export interface AfkLogResult {
  id: string
  sessionName: string
  taskTitle: string | null
  status: ReportStatus
  summary: string
  createdAt: number
}

/** Lo que pasó en un período AFK (el actual, o el último que hubo): para "Mientras estabas AFK". */
export interface AfkLog {
  projectId: string
  since: number
  /** Hasta cuándo se había pedido (null = sin límite). */
  until: number | null
  budgetUsd: number | null
  /** null = el período sigue en curso. */
  endedAt: number | null
  endReason: AfkEndReason | null
  /** Lo gastado en el proyecto durante el período (US$) y por modelo (si se conoce). */
  spentUsd: number
  costByModel: Record<string, number>
  /** Lo que salió solo (sentBy = "afk"), en orden. */
  sent: AfkLogDraft[]
  /** Lo que la orquestadora marcó con hold en el período: esperó o espera tu aprobación. */
  held: AfkLogDraft[]
  /** Los resultados de los workers que llegaron en el período. */
  results: AfkLogResult[]
  /** Lo que la cuenta del proyecto esperó a que se renovara el uso durante el período. */
  limitWaits: AfkLogLimitWait[]
}

/** Un lapso sin uso ("esperó el límite de 5 h de 18:10 a 22:00"). endedAt null = sigue esperando. */
export interface AfkLogLimitWait {
  kind: LimitKind
  since: number
  endedAt: number | null
}

export type ReportStatus = "done" | "blocked" | "partial"

export type ReportState = "queued" | "in_review" | "reviewed" | "dismissed"

export interface Report {
  id: string
  projectId: string
  sessionId: string
  sessionName: string
  taskTitle: string | null
  status: ReportStatus
  summary: string
  details: string | null
  state: ReportState
  createdAt: number
  deliveredAt: number | null
  reviewedAt: number | null
}

/** Un mensaje de la orquestadora de un proyecto a la de otro (por message_project). */
export interface ProjectMessage {
  id: string
  fromProjectId: string
  fromProjectName: string
  toProjectId: string
  toProjectName: string
  fromSessionId: string
  /** La orquestadora destino al entregarse (null mientras espera en la cola). */
  toSessionId: string | null
  text: string
  /** El id del mensaje que contesta, para armar la conversación. */
  replyTo: string | null
  createdAt: number
  /** null = todavía en la cola de la orquestadora destino. */
  deliveredAt: number | null
}

/** Lo que el lote le muestra a la web de cada mensaje ajeno. */
export interface BatchProjectMessage {
  id: string
  fromProjectId: string
  fromProjectName: string
  text: string
  replyTo: string | null
}

export type UserOrigin = "user" | "draft" | "control" | "external"

export type TimelineEvent =
  | {
      kind: "user"
      text: string
      origin: UserOrigin
      uuid: string
      /** El id que le puso la web al envío (para reconocer su eco y no duplicarlo si reintenta). */
      clientId?: string
      draftId?: string
      draftTitle?: string
      attachments?: AttachmentRef[]
      /** Subagentes que pidió la orquestadora en esta propuesta (el texto enviado incluye sus instrucciones). */
      subagents?: SubagentSpec[]
      /** Si es un paso de un plan: step es el índice (desde 0), title el título del paso (draftTitle es el del plan). */
      plan?: { draftId: string; step: number; total: number; title: string }
    }
  | { kind: "peer"; from: string; body: string }
  | {
      kind: "text"
      text: string
      messageId: string
      parent: string | null
      aborted?: boolean
    }
  | { kind: "thinking"; text: string; messageId: string; parent: string | null }
  | {
      kind: "tool_use"
      id: string
      name: string
      input: unknown
      parent: string | null
    }
  | {
      kind: "tool_result"
      toolUseId: string
      content: string
      isError: boolean
      structured?: unknown
      truncated?: boolean
      parent: string | null
      images?: AttachmentRef[]
    }
  | {
      kind: "turn_end"
      ok: boolean
      subtype: string
      durationMs: number
      costUsd: number
      /** Tokens de este turno (entrada + salida + caché). */
      tokens?: number
      /** Lo que costó este turno por modelo (id resuelto, ej. claude-sonnet-5-5), de mayor a menor; incluye a los subagentes. */
      models?: { model: string; usd: number }[]
      /** El modelo de la sesión en este turno (sin sus subagentes), según el init del CLI. */
      model?: string
      terminalReason?: string
      error?: string
      /** El turno se cortó porque se acabó el uso (ver LimitKind). */
      limit?: LimitKind
      /** El turno se cortó porque Claude Code perdió el login de la cuenta (ver login-watch.ts). */
      loginLost?: boolean
    }
  | {
      kind: "question"
      requestId: string
      toolUseId: string
      questions: Question[]
      state: "pending" | "answered" | "cancelled"
      answers?: Record<string, string>
    }
  | {
      kind: "permission"
      requestId: string
      toolName: string
      input: unknown
      state: "pending" | "allowed" | "denied" | "cancelled"
    }
  | { kind: "notice"; level: "info" | "warn" | "error"; text: string }
  | { kind: "batch"; reportIds: string[]; text: string; followUp: boolean; projectMessages?: BatchProjectMessage[] }
  | {
      kind: "compact"
      trigger: string
      preTokens: number
      postTokens?: number
      durationMs?: number
      /** El resumen con el que siguió la conversación. */
      summary?: string
      /** Si la compactación usó tu selección: cuántos puntos quedaron y cuántos descartaste. */
      kept?: number
      dropped?: number
    }
  | {
      kind: "subagent"
      toolUseId: string
      taskId: string
      description: string
      subagentType: string | null
      name: string | null
      model: string | null
      background: boolean
      prompt: string
      status: SubagentStatus
      startedAt: number
      endedAt: number | null
      usage: SubagentUsage | null
      lastActivity: string | null
      summary: string | null
      /** Llamada Agent que lanzó a este subagente, si es un subagente de otro subagente. */
      parent: string | null
    }

export interface StoredEvent {
  id: number
  sessionId: string
  ts: number
  event: TimelineEvent
}

export interface UsageWindow {
  utilization: number
  resetsAt: number
}

export interface UsageInfo {
  status: string | null
  fiveHour: UsageWindow | null
  sevenDay: UsageWindow | null
  updatedAt: number
}

export interface ModelOption {
  value: string
  label: string
  description?: string
  efforts?: string[]
  /** Id real del modelo (ej. claude-sonnet-5), para reconocer el que está usando una sesión. */
  resolved?: string
}

export interface Meta {
  version: string
  /** El repo del proyecto (campo `repository` del package.json raíz). */
  repoUrl?: string | null
  claudeVersion: string | null
  /** El catálogo de modelos de cada cuenta, por id de cuenta: lo informa su Claude Code. */
  models: Record<string, ModelOption[]>
  account: { email?: string; organization?: string; subscription?: string } | null
  homeDir: string
}

export interface Snapshot {
  projects: Project[]
  sessions: Session[]
  drafts: Draft[]
  reports: Report[]
  accounts: Account[]
  compactions: CompactionState[]
  turns: { sessionId: string; turn: TurnProgress }[]
  tasks: UserTask[]
  /** Pedidos de login: los pendientes y los cerrados en las últimas 24 h. */
  loginRequests: LoginRequest[]
  /** Pedidos de secretos (sin valores): los pendientes y los cerrados en las últimas 24 h. */
  secretRequests: SecretRequest[]
  /** Entornos con sus credenciales, sin los secretos. */
  environments: Environment[]
  apps: AppView[]
  /** El dictado local. Para un cliente remoto va como "unsupported". */
  dictation: DictationStatus
  settings: AppSettings
  meta: Meta
}

export type ToastLevel = "info" | "success" | "warn" | "error"

/**
 * Qué mostrar al tocar un aviso. Viaja como texto por la app de escritorio (que reenvía solo
 * projectId, sessionId y open), así que un valor desconocido se ignora.
 * - compaction: el panel de compactación de la sesión.
 * - proposals: en el chat de la orquestadora, baja hasta la primera propuesta lista.
 * - tasks: el tablero del proyecto, en "Tareas para vos" (aunque venga la sesión que la pidió).
 * - environments: el resumen del proyecto, con "Entornos" abierto.
 */
export type NoticeOpen = "compaction" | "proposals" | "tasks" | "environments"

/** Lo que muestra la app de escritorio en la bandeja: cuántas te necesitan y cuántas trabajan. */
export interface DesktopSummary {
  /** Sesiones que te necesitan, propuestas listas y tareas que frenan a una sesión (lo mismo que la bandeja de entrada). */
  needs: number
  /** Sesiones trabajando o iniciando. */
  working: number
  /**
   * Sesiones con el proceso de Claude Code vivo (iniciando, esperando, trabajando o que te necesitan):
   * las que corta detener el server (se reanudan después). Solo el total.
   */
  running: number
  /** Proyectos sin archivar, con sus conteos. */
  projects: { id: string; name: string; needs: number; working: number }[]
  /** El acceso remoto está activo (hay exposición por Tailscale). Solo viene cuando es true; la app lo toma como false si falta. */
  remote?: boolean
  /** Sesiones sin uso (esperan que se renueve el límite): no cuentan en `needs`. */
  limited: number
  /** Hasta cuándo, ya formateado ("22:00", "lun 9:00"); el más lejano si hay varios. null si no hay. */
  limitedUntil: string | null
}

/** Lo que responde GET /api/health: la app de escritorio lo usa para reconocer al server. */
export interface Health {
  app: "control-plane"
  version: string
  pid: number
  port: number
  startedAt: number
  /** El que puso la app al lanzarlo (CONTROL_PLANE_LAUNCH_ID), o null. */
  launchId: string | null
  /** Retomando las sesiones de un reinicio para actualizar (ver restart.ts). */
  resuming: boolean
}

// ------------------------------------------------------------------ acceso remoto (Tailscale)

/** Cómo está Tailscale para el acceso remoto (los mismos nombres que server/src/tailscale.ts). */
export type RemoteState =
  | "not_installed"
  | "timeout"
  | "stopped"
  | "needs_login"
  | "needs_machine_auth"
  | "https_disabled"
  | "serve_denied"
  | "port_in_use"
  | "error"
  | "outdated"
  | "ready"

/** Lo que responde GET /api/remote/capabilities: desde dónde se entra y qué nivel tiene el dispositivo. */
export interface RemoteCapabilities {
  mode: "local" | "remote-read" | "remote-respond" | "remote-control"
  /** Solo en los modos remotos: si el dispositivo está vinculado (si no, la web muestra la pantalla de vinculación). */
  paired?: boolean
  device?: { name: string; tier: "read" | "respond" | "control" }
}

/** Un dispositivo vinculado, como lo lista GET /api/remote/devices (sin su cookie ni su hash). */
export interface RemoteDevice {
  id: string
  name: string
  tier: "read" | "respond" | "control"
  tsLogin: string | null
  createdAt: number
  expiresAt: number
  lastSeenAt: number | null
}

/** Los ajustes del acceso remoto (GET|PATCH /api/remote/config, solo desde esta máquina). */
/** Una fila de la auditoría del acceso remoto (sin contenido: ver server/src/remote/audit.ts). */
export interface RemoteAuditEntry {
  id: number
  at: number
  deviceId: string | null
  kind: string
  method: string | null
  route: string | null
  targetId: string | null
  toolName: string | null
  inputHash: string | null
  status: number | null
  outcome: string
  reason: string | null
}

export interface RemoteAuditView {
  rows: RemoteAuditEntry[]
  counters: { reads: number }
}

export interface RemoteConfigView {
  enabled: boolean
  tier: "read" | "respond" | "control"
  requireLocalForDangerous: boolean
  httpsPort: number
  localPort: number
}

/** Lo que responde GET /api/remote/status (solo desde esta máquina). */
export interface RemoteStatus {
  state: RemoteState
  /** Qué pasó y qué hacer, en castellano; null cuando está listo. */
  message: string | null
  enabled: boolean
  tailnet: string | null
  ips: string[]
  host: string | null
  version: string | null
  /** El enlace para entrar desde otro dispositivo: solo si Tailscale está listo y el acceso está prendido. */
  url: string | null
  /** Prendido y con el listener abierto (prendido pero sin exposición: `enabled` true y `active` false). */
  active: boolean
  /** Por qué está prendido pero sin exposición, si lo hay. */
  problem: { state: RemoteState; message: string } | null
}

export type ServerMessage =
  | { type: "hello"; snapshot: Snapshot }
  | { type: "project"; project: Project }
  /** Se borró un proyecto (con todo lo suyo). */
  | { type: "project_removed"; id: string }
  | { type: "session"; session: Session }
  | { type: "event"; event: StoredEvent }
  | { type: "event_update"; event: StoredEvent }
  | {
      type: "partial"
      sessionId: string
      messageId: string
      index: number
      block: "text" | "thinking"
      delta: string
    }
  | { type: "partial_clear"; sessionId: string }
  | { type: "draft"; draft: Draft }
  | { type: "report"; report: Report }
  | { type: "usage"; accountId: string; usage: UsageInfo }
  | { type: "account"; account: Account }
  | { type: "settings"; settings: AppSettings }
  | { type: "account_removed"; id: string }
  | { type: "meta"; meta: Meta }
  | { type: "compaction"; state: CompactionState }
  /** El turno en curso de una sesión (null cuando termina): para el indicador de "trabajando". */
  | { type: "turn"; sessionId: string; turn: TurnProgress | null }
  /** Cambió algo de los CLIs (un login o una instalación que avanzó o terminó). */
  | { type: "clis_changed" }
  /** Cambió el acceso remoto (prendido, apagado, dispositivos): se vuelve a pedir su estado. */
  | { type: "remote" }
  /** Solo a la app de escritorio: el resumen para la bandeja (al conectar y cuando cambia). */
  | { type: "desktop_summary"; summary: DesktopSummary }
  /** Solo a la web: si hay una app de escritorio conectada (al conectar y cuando cambia). */
  | { type: "desktop"; connected: boolean }
  | { type: "task"; task: UserTask }
  /** Un pedido de login nuevo o que cambió (el pedido entero: se reemplaza por id). */
  | { type: "login_request"; request: LoginRequest }
  /** Un pedido de secretos nuevo o que cambió (el pedido entero: se reemplaza por id). Nunca lleva valores. */
  | { type: "secret_request"; request: SecretRequest }
  /** Cambió un entorno o sus credenciales (sin los secretos). */
  | { type: "environment"; environment: Environment }
  | { type: "environment_removed"; id: string; projectId: string }
  /** Cambiaron las apps de un proyecto (una definición o un estado): todas las del proyecto. */
  | { type: "apps"; projectId: string; apps: AppView[] }
  /** Cambió el estado del dictado (bajada, instalación o el ajuste). No llega a clientes remotos. */
  | { type: "dictation"; status: DictationStatus }
  | {
      type: "toast"
      level: ToastLevel
      title: string
      body?: string
      projectId?: string
      sessionId?: string
      /** Qué abrir al tocar "Ver", además de ir a la sesión o al proyecto (ver notice.ts). */
      open?: NoticeOpen
      /** De qué se trata, para elegir el sonido. */
      event?: NoticeEvent
    }

// ------------------------------------------------------------------ Dictado

export interface DictationStatus {
  /**
   * unsupported: no hay motor para esta máquina (o se mira desde otro dispositivo). missing: hay que bajarlo.
   * failed: la última bajada falló (`error` dice por qué) y se puede volver a intentar.
   */
  state: "unsupported" | "missing" | "downloading" | "ready" | "failed"
  /** Cuánto hay que bajar en total. */
  downloadBytes: number
  /** Cuánto se lleva bajado (mientras baja, o lo que quedó de una bajada cortada). */
  receivedBytes: number
  /** Cuánto ocupa instalado (0 si no está). */
  diskBytes: number
  error: string | null
  /** El ajuste "Limpiar lo dictado con Claude", prendido por defecto. */
  clean: boolean
}

/** Por qué el texto final es el crudo, sin limpiar. */
export type DictationRawReason = "off" | "login" | "limit" | "offline" | "timeout" | "suspicious" | "error"

/** Lo que manda la web por /ws/dictation. Después de "start" van mensajes binarios: PCM Int16 LE mono. */
export type DictationClientMessage =
  | { type: "start"; sampleRate: 16000 }
  | { type: "stop" }
  | { type: "cancel" }

export type DictationServerMessage =
  /** Ya se puede hablar. */
  | { type: "ready" }
  /** El texto en vivo, crudo: `committed` no cambia más; `pending` puede cambiar. */
  | { type: "live"; committed: string; pending: string }
  /** Apenas frena. */
  | { type: "raw"; text: string }
  | { type: "final"; text: string; cleaned: boolean; reason: DictationRawReason | null }
  | { type: "error"; code: "busy" | "not_ready" | "engine" | "too_long"; message: string }

// ------------------------------------------------------------------ CLIs

/** Los tipos de aviso de la bandeja, cada uno con su sonido. */
export type NoticeEvent = "result" | "blocked" | "needs_you" | "proposals" | "compaction" | "error" | "task"

// ------------------------------------------------------------------ tareas para vos

export type UserTaskStatus = "open" | "done" | "dismissed"

/** Algo que las sesiones necesitan que hagas vos (un login, una web, una aprobación en otro sistema). */
export interface UserTask {
  id: string
  projectId: string
  title: string
  /** Pasos cortos, en orden. Pueden tener `comandos` y links. */
  steps: string[]
  /** Para qué hace falta, en una línea. */
  why: string | null
  /** Alguna sesión está frenada esperando esto. */
  blocking: boolean
  /** Para cuándo (las que tienen día, como "el 30/9 a la noche"). */
  due: number | null
  /** Quién la pidió (id de sesión) o null si la creaste vos. */
  createdBy: string | null
  /** Otras sesiones que pidieron lo mismo. */
  alsoBy: string[]
  status: UserTaskStatus
  /** Cómo se cerró ("ya estaba hecho", tu nota al marcarla). */
  note: string | null
  /** "user" o el id de la sesión que la cerró. */
  closedBy: string | null
  createdAt: number
  updatedAt: number
  closedAt: number | null
  /**
   * Si la tarea es loguearse en un CLI del catálogo: cuál (y qué credencial, si tiene más de una).
   * La tarea muestra el botón para hacerlo y se cierra sola si el login sale bien.
   */
  cli: UserTaskCli | null
  /** En qué orden hacerla: 1 va primero. null: sin orden (va después de las que tienen). */
  priority: number | null
  /** Para relacionar dos o más tareas que van juntas (ej. postmark-dominios). No para clasificar. */
  tags: string[]
}

export interface UserTaskCli {
  /** El id del catálogo de CLIs (gh, gcloud, aws…), o "claude": la cuenta de Claude Code del proyecto. */
  id: string
  /** Qué credencial, si tiene más de una (gcloud: 0 tu usuario, 1 las de aplicación). Con "claude", 0. */
  credential: number
}

export type CliAuthState = "ok" | "expired" | "logged_out" | "unknown"

export interface CliCredential {
  index: number
  /** Qué credencial es, si el CLI tiene más de una (ej. gcloud: tu usuario y las de aplicación). */
  label: string | null
  state: CliAuthState
  account: string | null
  detail: string | null
  /** Si el login pide pegar una credencial, no hay botón: este comando es para la terminal. */
  terminalLogin: string | null
}

export interface CliInfo {
  id: string
  name: string
  description: string
  category: string
  docs: string
  installed: boolean
  path: string | null
  version: string | null
  /** Cómo instalarlo en esta máquina; runnable: el dashboard lo puede correr (no pide sudo). */
  install: { command: string; runnable: boolean } | null
  credentials: CliCredential[]
  /** Cuántas veces lo usaron tus sesiones (últimos 30 días). */
  usage: { count: number; lastAt: number } | null
  /** Cuántas veces lo quisieron usar y no estaba instalado ("command not found"). */
  wanted: number
}

/** Un programa que usaron tus sesiones y no está en el catálogo. */
export interface UsedProgram {
  name: string
  path: string
  count: number
  lastAt: number
  projects: string[]
}

export interface CliJob {
  id: string
  cliId: string
  kind: "login" | "install"
  label: string
  command: string
  status: "running" | "done" | "failed"
  exitCode: number | null
  /** Lo que imprime (sin tokens), para ver links, códigos o preguntas. */
  output: string
  urls: string[]
  code: string | null
  startedAt: number
  endedAt: number | null
  /** El login de la cuenta de Claude Code de ese id (cliId "claude"). null en los CLIs del catálogo. */
  accountId: string | null
}

export interface CliView {
  platform: string
  at: number
  clis: CliInfo[]
  jobs: CliJob[]
  used: UsedProgram[]
  /** Todavía está leyendo los transcripts (la primera vez tarda). */
  usageScanning: boolean
}

// ------------------------------------------------------------------ Entornos

/**
 * Una credencial de prueba de un entorno, como la ve la web: **sin el secreto**. El secreto se pide
 * aparte (GET /api/credentials/:id/secret) solo al mostrarlo o copiarlo.
 */
export interface Credential {
  id: string
  environmentId: string
  /** Para qué es ("Inquilino", "Usuario admin"). Único dentro del entorno. */
  name: string
  username: string | null
  /** Si tiene contraseña o token guardado. */
  hasSecret: boolean
  loginUrl: string | null
  notes: string | null
  /** La sesión que la dejó, o null si la cargaste vos. */
  createdBy: string | null
  createdAt: number
  updatedAt: number
}

/** Un entorno local o de staging del proyecto ("Local", "Staging"), con sus credenciales de prueba. */
export interface Environment {
  id: string
  projectId: string
  /** Único dentro del proyecto. */
  name: string
  url: string | null
  /** Una app levantable del proyecto (ver "Apps"): si está, su URL manda sobre `url`. */
  appId: string | null
  notes: string | null
  createdBy: string | null
  createdAt: number
  updatedAt: number
  credentials: Credential[]
}

// ------------------------------------------------------------------ Apps (TRAY)

/** Cómo se verifica que una app está levantada: una URL que responde o un puerto que acepta conexiones. */
export type AppHealth = { kind: "http"; url: string } | { kind: "tcp"; port: number; host?: string }

/** Una app del proyecto que se levanta localmente (un backend, un frontend, un worker). */
export interface AppDef {
  id: string
  projectId: string
  name: string
  /** Se parte en argumentos y se corre sin shell, salvo que `shell` sea true (para && o pipes). */
  command: string
  shell: boolean
  /** La carpeta donde corre, relativa a la del proyecto ("" es la raíz); puede ser un worktree o un subrepo. */
  cwd: string
  env: Record<string, string>
  health: AppHealth | null
  /** La URL para abrir en el navegador, si no es la de salud. */
  url: string | null
  /** Cómo se baja, si no alcanza con terminar el proceso (ej. `docker compose down`). */
  stopCommand: string | null
  /** La sesión que la registró (null: el usuario). */
  createdBy: string | null
  createdAt: number
  updatedAt: number
}

/**
 * - stopped: no corre. - starting: la lanzó el dashboard y espera a que la salud responda.
 * - up: levantada (la salud responde, o sin salud definida, el proceso vive).
 * - unresponsive: el proceso vive pero la salud no contesta. - crashed: el proceso terminó solo.
 * - external: la salud responde pero no la lanzó el dashboard (no se toca).
 */
export type AppStatus = "stopped" | "starting" | "up" | "unresponsive" | "crashed" | "external"

export interface AppState {
  status: AppStatus
  pid: number | null
  startedAt: number | null
  /** Si se cayó: el código de salida o la señal, y las últimas líneas del log. */
  exitCode: number | null
  signal: string | null
  error: string | null
  tail: string[]
  checkedAt: number | null
}

export interface AppView extends Omit<AppDef, "url"> {
  /** La URL para abrir: la definida, la de salud o http://127.0.0.1:<puerto>. */
  url: string | null
  /** La que se definió (para editarla). */
  definedUrl: string | null
  state: AppState
}

/** Lo que se pide para registrar o cambiar una app. */
export interface AppInput {
  name?: string
  command?: string
  shell?: boolean
  cwd?: string
  env?: Record<string, string>
  health?: AppHealth | null
  url?: string | null
  stopCommand?: string | null
}

/** Una app que parece haber en el repo (scripts de package.json, docker compose, Procfile): el usuario la confirma. */
export interface AppSuggestion extends AppInput {
  name: string
  command: string
  /** De dónde salió (ej. "package.json: dev"). */
  source: string
}

/** Un `.env` del proyecto (ver env-files.ts). El contenido solo viaja por las rutas de /env-files, nunca en el snapshot. */
export interface EnvFile {
  /** Ruta relativa a la carpeta del proyecto, con "/" (ej. "server/.env.local"). Es su id. */
  path: string
  size: number
  mtimeMs: number
  /** Cuántas variables tiene (líneas KEY=… o export KEY=…, sin comentarios). */
  keys: number
  /** Es una plantilla (.env.example, .env.sample, .env.template, .env.dist): suele ir en git y sin secretos. */
  template: boolean
  /** Está en git (git ls-files): lo que se guarde se commitea. */
  tracked: boolean
  /** Más grande que el tope: se lista pero no se abre. */
  tooLarge: boolean
}

export interface EnvFileContent {
  path: string
  text: string
  mtimeMs: number
  hash: string
}

/** Adónde va un valor que carga el usuario (ver secret-requests.ts). Nunca se guarda en otro lado. */
export type SecretTarget =
  /** Un .env (key null = la clave del campo); se crea con 0600 si no existe; base "session" = la carpeta (worktree) de la sesión que lo pidió. */
  | { kind: "env"; path: string; key: string | null; base: "project" | "session" }
  /** El valor va por stdin o en la variable $CP_SECRET; nunca adentro del texto del comando. */
  | { kind: "command"; command: string; input: "stdin" | "env"; cwd: "project" | "session" }

export interface SecretField {
  /** Ej. STRIPE_SECRET_KEY (también la clave por defecto del .env). */
  key: string
  /** Cómo se lo explica al usuario. */
  label: string | null
  /** De dónde sacarlo (puede tener un link) o qué formato tiene. */
  hint: string | null
  /** Regex opcional para validar. */
  pattern: string | null
  /** Ofrecer "Generar" (aleatorio) para secretos que solo tienen que ser random. */
  generate: boolean
  optional: boolean
  /** Al menos uno. */
  targets: SecretTarget[]
}

export interface SecretTargetResult {
  field: string
  /** Índice en `targets` del campo. */
  target: number
  ok: boolean
  /** Lo que imprimió el comando (recortado y sin el valor); null si no hubo salida o no era un comando. */
  output: string | null
}

/** Un pedido de secretos hecho con request_secrets. Nunca lleva valores. */
export interface SecretRequest {
  /** "sr_…": la web encuentra la tarjeta del chat por este id. */
  id: string
  projectId: string
  /** Quién lo pidió. */
  sessionId: string
  title: string
  why: string | null
  fields: SecretField[]
  status: "pending" | "running" | "done" | "failed" | "dismissed"
  results: SecretTargetResult[] | null
  createdAt: number
  doneAt: number | null
}
