import { toast } from "sonner"

import type {
  AfkLog,
  BackgroundOutput,
  BackgroundTask,
  Account,
  EnvFile,
  EnvFileContent,
  SecretRequest,
  AppSettings,
  HeldMessage,
  AppInput,
  AppSuggestion,
  AppView,
  AccountAuth,
  Attachment,
  CatalogPlugin,
  CatalogSkill,
  ClaudeSetting,
  ClaudeSettingValue,
  CliJob,
  CliView,
  LoginRequest,
  UserTask,
  Environment,
  Credential,
  CompactionState,
  ContextUsage,
  Draft,
  PlanStep,
  EditorSettings,
  DictationStatus,
  EngramInstallResult,
  Marketplace,
  Project,
  RemoteAuditView,
  RemoteCapabilities,
  RemoteConfigView,
  RemoteDevice,
  RemoteStatus,
  ProjectMessage,
  ProjectOverview,
  ProjectSettings,
  Report,
  Session,
  SessionChanges,
  SkillMarketView,
  SkillSourceView,
  SkillState,
  SlashCommand,
  StoredEvent,
  SubagentSpec,
  ToolsView,
} from "@shared/types"
import { NetworkError } from "@shared/deliver"
import { remoteErrorMessage, toastsRemoteError } from "@shared/remote-access"
import type { ResolvedRef } from "@shared/file-refs"

export interface EnvironmentFields {
  name: string
  url?: string | null
  /** Id de la app del proyecto que le da la URL; "" o null la desconecta. */
  app?: string | null
  notes?: string | null
}
export interface CredentialFields {
  name: string
  username?: string | null
  secret?: string | null
  loginUrl?: string | null
  notes?: string | null
}

/** Un error del server: el mensaje ya viene en castellano; el código (`remote_*`, `invalid`…) y el estado, por si hace falta. */
export class ApiError extends Error {
  status: number
  code: string | undefined
  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
  }
}

/** Qué hacer cuando el server dice que este dispositivo no está vinculado (lo registra lib/access, sin importarlo acá). */
let onUnpaired: (() => void) | null = null
export const setUnpairedHandler = (fn: (() => void) | null) => {
  onUnpaired = fn
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch (err) {
    // Sin respuesta: el server puede haberlo recibido igual (ver deliver).
    throw new NetworkError(err)
  }
  const data = (await res.json().catch(() => null)) as { error?: string; code?: string } | null
  if (!res.ok) {
    const code = data?.code
    // Un 401 solo sale de la puerta remota: el dispositivo no está (o ya no está) vinculado.
    if (res.status === 401 || code === "remote_unpaired") onUnpaired?.()
    const message = remoteErrorMessage(code, data?.error ?? "", Number(res.headers.get("retry-after")) || undefined, res.status)
    if (toastsRemoteError(code)) toast.error(message, { id: code })
    throw new ApiError(message, res.status, code)
  }
  return data as T
}

export interface DirSuggestion {
  path: string
  exists: boolean
  isGitRepo: boolean
  dirs: { path: string; isGitRepo: boolean }[]
  home: string
}

export interface Importable {
  sessionId: string
  name: string | null
  updatedAt: number
  preview: string | null
  sizeKb: number
  running: { kind: "interactive" | "background"; pid: number | null; id: string | null } | null
  imported: boolean
}

/** Lo que mandás al compactar: cada punto (quizás editado) y si sobrevive. */
export interface CompactionSelection {
  sections: { title: string; points: { text: string; keep: boolean }[] }[]
  extra?: string
}

export interface McpInput {
  name: string
  scope: "user" | "local" | "project"
  transport: "stdio" | "http" | "sse"
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  projectId?: string
}

export type AiSearchResult =
  | { kind: "skill"; why: string; skill: CatalogSkill }
  | { kind: "plugin"; why: string; plugin: CatalogPlugin }
  | { kind: "installed"; why: string; installed: { name: string; description: string; scope: "user" | "project" } }

export type PluginActionResult = { ok: true; message: string } | { needsConfirm: { command: string; sha256: string } }

const enc = encodeURIComponent
const qs = (params: Record<string, string | null | undefined>) => {
  const q = Object.entries(params)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${enc(v!)}`)
    .join("&")
  return q ? `?${q}` : ""
}

export const attachmentUrl = (id: string, download = false) => `/api/attachments/${id}${download ? "?download=1" : ""}`

/** Lo que el usuario cambia de una propuesta antes de aprobarla (o de un plan pausado). */
export interface DraftEdits {
  title?: string
  prompt?: string
  subagents?: SubagentSpec[]
  fresh?: boolean
  /** null = la sesión sigue con el que tiene. */
  model?: string | null
  effort?: string | null
  steps?: PlanStepEdit[]
}

export type PlanStepEdit = Pick<PlanStep, "title" | "prompt" | "model" | "effort" | "fresh" | "subagents">

export const api = {
  remoteStatus: () => request<RemoteStatus>("GET", "/api/remote/status"),
  remoteCapabilities: () => request<RemoteCapabilities>("GET", "/api/remote/capabilities"),
  remoteEnable: () => request<RemoteStatus>("POST", "/api/remote/enable", {}),
  remoteDisable: () => request("POST", "/api/remote/disable", {}),
  remoteKill: () => request("POST", "/api/remote/kill", {}),
  remoteConfig: () => request<RemoteConfigView>("GET", "/api/remote/config"),
  // `confirm` solo se manda después de que esta máquina confirmó el nivel Control en el diálogo (el server también lo exige).
  setRemoteConfig: (patch: { tier?: RemoteConfigView["tier"]; requireLocalForDangerous?: boolean; confirm?: "control" }) =>
    request<RemoteConfigView>("PATCH", "/api/remote/config", patch),
  remoteDevices: () => request<RemoteDevice[]>("GET", "/api/remote/devices"),
  revokeRemoteDevice: (id: string) => request("DELETE", `/api/remote/devices/${id}`),
  revokeAllRemoteDevices: () => request<{ ok: true; revoked: number }>("POST", "/api/remote/devices/revoke-all", {}),
  setRemoteDeviceTier: (id: string, tier: RemoteConfigView["tier"], confirm?: "control") =>
    request<RemoteDevice>("PATCH", `/api/remote/devices/${id}`, confirm ? { tier, confirm } : { tier }),
  remoteAudit: (limit = 200) => request<RemoteAuditView>("GET", `/api/remote/audit?limit=${limit}`),
  remoteLogout: () => request("POST", "/api/remote/logout", {}),
  createPairing: (name?: string, tier?: RemoteConfigView["tier"], confirm?: "control") =>
    request<{ url: string; expiresAt: number }>("POST", "/api/remote/pairings", { ...(name ? { name } : {}), ...(tier ? { tier } : {}), ...(confirm ? { confirm } : {}) }),
  /** Desde el dispositivo remoto: canjea el token del enlace por la cookie del dispositivo. */
  pairDevice: (token: string, name?: string) => request<{ ok: true; name: string; tier: string }>("POST", "/api/remote/pair", name ? { token, name } : { token }),
  accounts: (refresh = false) => request<Account[]>("GET", `/api/accounts${refresh ? "?refresh=1" : ""}`),
  detectAccounts: () => request<{ configDir: string; name: string; auth: AccountAuth }[]>("GET", "/api/accounts/detect"),
  createAccount: (body: { name: string; configDir: string; bin?: string | null }) => request<Account>("POST", "/api/accounts", body),
  updateAccount: (id: string, body: { name?: string; bin?: string | null }) => request<Account>("PATCH", `/api/accounts/${id}`, body),
  removeAccount: (id: string) => request("DELETE", `/api/accounts/${id}`),
  claudeSettings: (id: string) =>
    request<{ files: { user: string; global: string }; items: ClaudeSetting[] }>("GET", `/api/accounts/${id}/settings`),
  setClaudeSetting: (id: string, key: string, value: ClaudeSettingValue) =>
    request<ClaudeSetting>("PATCH", `/api/accounts/${id}/settings`, { key, value }),
  archivedSessions: (projectId: string) => request<Session[]>("GET", `/api/projects/${projectId}/archived`),
  projectOverview: (projectId: string, refresh = false) =>
    request<ProjectOverview>("GET", `/api/projects/${projectId}/overview${refresh ? "?refresh=1" : ""}`),
  restoreSession: (id: string) => request<Session>("POST", `/api/sessions/${id}/restore`),
  purgeSession: (id: string) => request("DELETE", `/api/sessions/${id}?purge=1`),
  suggestDirs: (path: string) => request<DirSuggestion>("GET", `/api/fs/suggest?path=${encodeURIComponent(path)}`),

  createProject: (body: { name?: string; repoPath: string; accountId?: string; settings?: Partial<ProjectSettings> }) =>
    request<Project>("POST", "/api/projects", body),
  updateProject: (id: string, body: { name?: string; settings?: Partial<ProjectSettings> }) =>
    request<Project>("PATCH", `/api/projects/${id}`, body),
  archiveProject: (id: string) => request<Project>("DELETE", `/api/projects/${id}`),
  archivedProjects: () => request<Project[]>("GET", "/api/projects/archived"),
  restoreProject: (id: string) =>
    request<{ project: Project; restored: number; skipped: string[] }>("POST", `/api/projects/${id}/restore`),
  deleteProject: (id: string, confirm: string) =>
    request<{ ok: true; stopped: number }>("POST", `/api/projects/${id}/delete`, { confirm }),
  reviewNow: (id: string) => request("POST", `/api/projects/${id}/review-now`),
  importable: (id: string) => request<Importable[]>("GET", `/api/projects/${id}/importable`),
  importSession: (id: string, body: { claudeSessionId: string; name: string; role?: string; allowLive?: boolean }) =>
    request<Session>("POST", `/api/projects/${id}/import`, body),
  releaseReview: (id: string) => request("POST", `/api/projects/${id}/release`),
  startAll: (id: string) => request("POST", `/api/projects/${id}/start-all`),
  stopAll: (id: string) => request("POST", `/api/projects/${id}/stop-all`),

  createSession: (
    projectId: string,
    body: { name: string; role?: string; prompt?: string; model?: string | null; effort?: string | null; worktree?: boolean }
  ) => request<Session>("POST", `/api/projects/${projectId}/sessions`, body),
  updateSession: (id: string, body: { name?: string; role?: string; model?: string | null; effort?: string | null }) =>
    request<Session>("PATCH", `/api/sessions/${id}`, body),
  archiveSession: (id: string) => request("DELETE", `/api/sessions/${id}`),
  /** Abre (o retoma) la terminal de la sesión; el token sirve para conectarse a /ws/terminal. */
  openTerminal: (id: string, cols: number, rows: number) => request<{ token: string; created: boolean }>("POST", `/api/sessions/${id}/terminal`, { cols, rows }),
  closeTerminal: (id: string) => request("DELETE", `/api/sessions/${id}/terminal`),
  /** Si la terminal está abierta y qué corre adentro (vacío si espera un comando). */
  terminalStatus: (id: string) => request<{ open: boolean; running: string[] }>("GET", `/api/sessions/${id}/terminal`),
  events: (id: string, before?: number, limit = 300) =>
    request<StoredEvent[]>("GET", `/api/sessions/${id}/events?limit=${limit}${before ? `&before=${before}` : ""}`),
  afkLog: (id: string) => request<AfkLog | null>("GET", `/api/projects/${id}/afk-log`),
  projectMessages: (id: string) => request<ProjectMessage[]>("GET", `/api/projects/${id}/messages`),
  sessionReports: (id: string) => request<Report[]>("GET", `/api/sessions/${id}/reports`),
  sessionChanges: (id: string) => request<SessionChanges>("GET", `/api/sessions/${id}/changes`),
  openFile: (id: string, path: string, side: "uncommitted" | "committed") =>
    request<{ diff: boolean }>("POST", `/api/sessions/${id}/open-file`, { path, side }),
  editor: () => request<EditorSettings>("GET", "/api/editor"),
  openProjectInEditor: (projectId: string, path?: string) => request<{ dir: string }>("POST", `/api/projects/${projectId}/open-in-editor`, { path }),
  submitSecretRequest: (id: string, values: Record<string, string>) => request<SecretRequest>("POST", `/api/secret-requests/${id}/submit`, { values }),
  dismissSecretRequest: (id: string) => request<SecretRequest>("POST", `/api/secret-requests/${id}/dismiss`),
  envFiles: (projectId: string) => request<{ files: EnvFile[] }>("GET", `/api/projects/${projectId}/env-files`),
  envFile: (projectId: string, path: string) => request<EnvFileContent>("GET", `/api/projects/${projectId}/env-files/content?path=${encodeURIComponent(path)}`),
  saveEnvFile: (projectId: string, path: string, text: string, baseHash: string) =>
    request<EnvFileContent>("PUT", `/api/projects/${projectId}/env-files/content`, { path, text, baseHash }),
  createEnvFile: (projectId: string, path: string, from?: string) => request<EnvFileContent>("POST", `/api/projects/${projectId}/env-files`, { path, from }),
  resolvePaths: (projectId: string, paths: string[], sessionId?: string) =>
    request<{ ok: ResolvedRef[] }>("POST", `/api/projects/${projectId}/resolve-paths`, { paths, sessionId }),
  openPath: (projectId: string, path: string, sessionId?: string) =>
    request<{ rel: string; kind: "file" | "dir" }>("POST", `/api/projects/${projectId}/open-path`, { path, sessionId }),
  apps: (projectId: string, watch = false) => request<AppView[]>("GET", `/api/projects/${projectId}/apps${watch ? "?watch=1" : ""}`),
  appSuggestions: (projectId: string) => request<AppSuggestion[]>("GET", `/api/projects/${projectId}/apps/suggestions`),
  createApp: (projectId: string, input: AppInput) => request<AppView>("POST", `/api/projects/${projectId}/apps`, input),
  updateApp: (id: string, input: AppInput) => request<AppView>("PATCH", `/api/apps/${id}`, input),
  removeApp: (id: string) => request("DELETE", `/api/apps/${id}`),
  startApp: (id: string) => request<AppView>("POST", `/api/apps/${id}/start`),
  stopApp: (id: string) => request<AppView>("POST", `/api/apps/${id}/stop`),
  restartApp: (id: string) => request<AppView>("POST", `/api/apps/${id}/restart`),
  appLog: (id: string) => request<{ lines: string[] }>("GET", `/api/apps/${id}/log`),
  startAllApps: (projectId: string) =>
    request<{ started: string[]; failed: { name: string; error: string }[] }>("POST", `/api/projects/${projectId}/apps/start-all`),
  stopAllApps: (projectId: string) => request("POST", `/api/projects/${projectId}/apps/stop-all`),
  saveEditor: (patch: Partial<EditorSettings>) => request<EditorSettings>("PUT", "/api/editor", patch),
  stopBackgroundTask: (id: string, taskId: string) => request<BackgroundTask>("POST", `/api/sessions/${id}/background/${encodeURIComponent(taskId)}/stop`),
  /** La cola de la salida (sin offset) o lo nuevo desde `offset`. Desde otro dispositivo el server la niega. */
  backgroundOutput: (id: string, taskId: string, offset: number | null) =>
    request<BackgroundOutput>("GET", `/api/sessions/${id}/background/${encodeURIComponent(taskId)}/output${offset === null ? "" : `?offset=${offset}`}`),
  cancelScheduled: (id: string, itemId: string, clientId: string) =>
    request<{ sent: boolean }>("POST", `/api/sessions/${id}/scheduled/${encodeURIComponent(itemId)}/cancel`, { clientId }),
  send: (id: string, text: string, attachmentIds: string[] = [], clientId?: string) =>
    request<StoredEvent | { held: HeldMessage; note: string }>("POST", `/api/sessions/${id}/messages`, { text, attachmentIds, clientId }),
  settings: () => request<AppSettings>("GET", "/api/settings"),
  dictationInstall: () => request<DictationStatus>("POST", "/api/dictation/install", {}),
  dictationCancelInstall: () => request<DictationStatus>("POST", "/api/dictation/install/cancel", {}),
  dictationUninstall: () => request<DictationStatus>("DELETE", "/api/dictation/install"),
  dictationSettings: (patch: { clean: boolean }) => request<DictationStatus>("PUT", "/api/dictation/settings", patch),
  /** Un token de un solo uso para /ws/dictation (vence en un minuto). */
  dictationStart: (id: string) => request<{ token: string }>("POST", `/api/sessions/${id}/dictation`, {}),
  saveSettings: (patch: Partial<AppSettings>) => request<AppSettings>("PATCH", "/api/settings", patch),
  retryAccountLimit: (id: string) => request<Account>("POST", `/api/accounts/${id}/limit/retry`),
  retrySessionLimit: (id: string) => request<Session>("POST", `/api/sessions/${id}/limit/retry`),
  setSessionResume: (id: string, resume: boolean) => request<Session>("PATCH", `/api/sessions/${id}/limit`, { resume }),
  cancelHeld: (id: string, heldId: string) => request<Session>("DELETE", `/api/sessions/${id}/held/${heldId}`),
  upload: (id: string, file: { name: string; mime: string; data: string }) =>
    request<Attachment>("POST", `/api/sessions/${id}/attachments`, file),
  attachments: (id: string) => request<Attachment[]>("GET", `/api/sessions/${id}/attachments`),
  commands: (id: string) => request<SlashCommand[]>("GET", `/api/sessions/${id}/commands`),
  start: (id: string) => request("POST", `/api/sessions/${id}/start`),
  stop: (id: string) => request("POST", `/api/sessions/${id}/stop`),
  interrupt: (id: string) => request("POST", `/api/sessions/${id}/interrupt`),
  answer: (id: string, requestId: string, answers: Record<string, string>) =>
    request("POST", `/api/sessions/${id}/answer`, { requestId, answers }),
  permission: (id: string, requestId: string, allow: boolean) =>
    request("POST", `/api/sessions/${id}/permission`, { requestId, allow }),

  /** `force`: enviar igual una propuesta frenada por un login (sin force, 409 con code "blocked_by_login"). */
  sendDraft: (id: string, edits: DraftEdits & { name?: string; role?: string; force?: boolean } = {}) => request<Draft>("POST", `/api/drafts/${id}/send`, edits),
  /** El usuario dice que un pedido de login ya no hace falta. */
  dismissLoginRequest: (id: string) => request<LoginRequest>("POST", `/api/login-requests/${id}/dismiss`),
  discardDraft: (id: string) => request<Draft>("POST", `/api/drafts/${id}/discard`),
  editDraft: (id: string, edits: DraftEdits) => request<Draft>("PATCH", `/api/drafts/${id}`, edits),
  pausePlan: (id: string) => request<Draft>("POST", `/api/drafts/${id}/plan/pause`),
  /** retry repite el paso que se cortó; next sigue con el siguiente (por defecto, lo que corresponda). */
  resumePlan: (id: string, mode?: "retry" | "next") => request<Draft>("POST", `/api/drafts/${id}/plan/resume`, mode ? { mode } : {}),
  cancelPlan: (id: string) => request<Draft>("POST", `/api/drafts/${id}/plan/cancel`),

  dismissReport: (id: string) => request("POST", `/api/reports/${id}/dismiss`),

  compactionDraft: (id: string) => request<CompactionState>("POST", `/api/sessions/${id}/compaction/draft`),
  compactionApply: (id: string, selection: CompactionSelection) =>
    request("POST", `/api/sessions/${id}/compaction/apply`, selection),
  compactionDirect: (id: string) => request("POST", `/api/sessions/${id}/compaction/direct`),
  createTask: (projectId: string, task: { title: string; steps: string[]; why?: string; due?: number | null; priority?: number | null; tags?: string[] }) =>
    request<UserTask>("POST", `/api/projects/${projectId}/tasks`, task),
  updateTask: (
    id: string,
    patch: { status?: "open" | "done" | "dismissed"; note?: string; notify?: boolean; title?: string; steps?: string[]; priority?: number | null; tags?: string[] }
  ) => request<UserTask>("PATCH", `/api/tasks/${id}`, patch),
  /** El login del CLI de la tarea: si sale bien, la tarea se cierra sola. */
  taskCliLogin: (id: string) => request<CliJob>("POST", `/api/tasks/${id}/cli-login`),
  createEnvironment: (projectId: string, env: EnvironmentFields) => request<Environment>("POST", `/api/projects/${projectId}/environments`, env),
  updateEnvironment: (id: string, patch: Partial<EnvironmentFields>) => request<Environment>("PATCH", `/api/environments/${id}`, patch),
  deleteEnvironment: (id: string) => request("DELETE", `/api/environments/${id}`),
  createCredential: (environmentId: string, c: CredentialFields) => request<Credential>("POST", `/api/environments/${environmentId}/credentials`, c),
  updateCredential: (id: string, patch: Partial<CredentialFields>) => request<Credential>("PATCH", `/api/credentials/${id}`, patch),
  deleteCredential: (id: string) => request("DELETE", `/api/credentials/${id}`),
  /** El secreto de una credencial: solo al mostrarlo o copiarlo (no se guarda en el store). */
  credentialSecret: (id: string) => request<{ secret: string | null }>("GET", `/api/credentials/${id}/secret`),
  clis: (refresh = false) => request<CliView>("GET", `/api/clis${refresh ? "?refresh=1" : ""}`),
  /** Reautenticar (o iniciar sesión en) una cuenta de Claude Code: un job de login, igual que el de un CLI (cliAnswer pega el código). */
  accountLogin: (id: string) => request<CliJob>("POST", `/api/accounts/${id}/login`),
  cliLogin: (id: string, credential = 0) => request<CliJob>("POST", `/api/clis/${id}/login`, { credential }),
  cliInstall: (id: string) => request<CliJob>("POST", `/api/clis/${id}/install`),
  cliJob: (id: string) => request<CliJob>("GET", `/api/clis/jobs/${id}`),
  cliAnswer: (id: string, text: string) => request<CliJob>("POST", `/api/clis/jobs/${id}/input`, { text }),
  cliCancel: (id: string) => request<CliJob>("POST", `/api/clis/jobs/${id}/cancel`),
  compactionResend: (id: string) => request("POST", `/api/sessions/${id}/compaction/resend`),
  compactionDiscard: (id: string) => request("DELETE", `/api/sessions/${id}/compaction`),
  refreshContext: (id: string) => request<ContextUsage | null>("POST", `/api/sessions/${id}/context`),

  tools: (accountId: string, projectId: string | null, refresh = false) =>
    request<ToolsView>("GET", `/api/accounts/${accountId}/tools${qs({ projectId, refresh: refresh ? "1" : null })}`),
  sessionTools: (id: string) => request<ToolsView>("GET", `/api/sessions/${id}/tools`),
  reloadSessionTools: (id: string) => request<ToolsView>("POST", `/api/sessions/${id}/tools/reload`),
  pluginCatalog: (accountId: string, refresh = false) =>
    request<CatalogPlugin[]>("GET", `/api/accounts/${accountId}/plugins/catalog${refresh ? "?refresh=1" : ""}`),
  pluginAction: (
    accountId: string,
    body: { id: string; action: "enable" | "disable" | "install" | "uninstall" | "update"; projectId?: string | null; scope?: string; acceptCommand?: string }
  ) => request<PluginActionResult>("POST", `/api/accounts/${accountId}/plugins/action`, { ...body, projectId: body.projectId ?? undefined }),
  marketplaces: (accountId: string) => request<Marketplace[]>("GET", `/api/accounts/${accountId}/marketplaces`),
  marketplaceAction: (accountId: string, action: "add" | "remove" | "update", target?: string) =>
    request("POST", `/api/accounts/${accountId}/marketplaces`, { action, target }),
  installEngram: (accountId: string) => request<EngramInstallResult>("POST", `/api/accounts/${accountId}/engram/install`),
  addMcp: (accountId: string, input: McpInput) => request("POST", `/api/accounts/${accountId}/mcp`, input),
  removeMcp: (accountId: string, name: string, scope: string, projectId: string | null) =>
    request("DELETE", `/api/accounts/${accountId}/mcp/${enc(name)}${qs({ scope, projectId })}`),
  loginMcp: (accountId: string, name: string) => request("POST", `/api/accounts/${accountId}/mcp/${enc(name)}/login`),
  toggleMcp: (projectId: string, name: string, enabled: boolean) =>
    request<{ warning?: string }>("POST", `/api/projects/${projectId}/mcp/${enc(name)}/toggle`, { enabled }),
  reconnectMcp: (sessionId: string, name: string) => request("POST", `/api/sessions/${sessionId}/mcp/${enc(name)}/reconnect`),
  readSkill: (accountId: string, name: string, projectId: string | null) =>
    request<{ path: string; content: string }>("GET", `/api/accounts/${accountId}/skills/${enc(name)}${qs({ projectId })}`),
  saveSkill: (accountId: string, name: string, content: string, projectId: string | null) =>
    request("PUT", `/api/accounts/${accountId}/skills/${enc(name)}`, { content, projectId: projectId ?? undefined }),
  createSkill: (
    accountId: string,
    body: { scope: "user" | "project"; name: string; description: string; body: string; content?: string; projectId?: string | null }
  ) =>
    request<{ path: string }>("POST", `/api/accounts/${accountId}/skills`, { ...body, projectId: body.projectId ?? undefined }),
  deleteSkill: (accountId: string, name: string, projectId: string | null) =>
    request<{ movedTo: string }>("DELETE", `/api/accounts/${accountId}/skills/${enc(name)}${qs({ projectId })}`),
  setSkillState: (accountId: string, name: string, state: SkillState, scope: "user" | "local", projectId: string | null) =>
    request("POST", `/api/accounts/${accountId}/skills/${enc(name)}/state`, { state, scope, projectId: projectId ?? undefined }),

  skillMarket: (accountId: string, projectId: string | null) =>
    request<SkillMarketView>("GET", `/api/accounts/${accountId}/skill-market${qs({ projectId })}`),
  addSkillSource: (accountId: string, source: string) => request<SkillSourceView>("POST", `/api/accounts/${accountId}/skill-market/sources`, { source }),
  updateSkillSource: (accountId: string, id: string) => request("POST", `/api/accounts/${accountId}/skill-market/sources/${enc(id)}/update`),
  removeSkillSource: (accountId: string, id: string) => request("DELETE", `/api/accounts/${accountId}/skill-market/sources/${enc(id)}`),
  previewMarketSkill: (accountId: string, skill: string) =>
    request<{ content: string; files: string[] }>("GET", `/api/accounts/${accountId}/skill-market/preview${qs({ skill })}`),
  installMarketSkill: (accountId: string, skill: string, scope: "user" | "project", projectId: string | null) =>
    request<{ path: string }>("POST", `/api/accounts/${accountId}/skill-market/install`, { skill, scope, projectId: projectId ?? undefined }),
  aiSearchSkills: (accountId: string, query: string, projectId: string | null) =>
    request<{ results: AiSearchResult[]; note: string | null }>("POST", `/api/accounts/${accountId}/skills/ai-search`, { query, projectId: projectId ?? undefined }),
  aiDraftSkill: (accountId: string, description: string, scope: "user" | "project", projectId: string | null) =>
    request<{ name: string; content: string }>("POST", `/api/accounts/${accountId}/skills/ai-draft`, { description, scope, projectId: projectId ?? undefined }),
  aiEditSkill: (accountId: string, name: string, instruction: string, projectId: string | null) =>
    request<{ path: string; before: string; content: string }>("POST", `/api/accounts/${accountId}/skills/${enc(name)}/ai-edit`, {
      instruction,
      projectId: projectId ?? undefined,
    }),
}
