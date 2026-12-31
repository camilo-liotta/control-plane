import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"

import type { Accounts } from "./accounts.ts"
import type { ModelCatalog } from "./model-catalog.ts"
import type { Apps } from "./apps.ts"
import { toRef, type AttachmentStore } from "./attachments.ts"
import { readSettings, writeSetting } from "./claude/config-settings.ts"
import { sessionChanges } from "./changes.ts"
import type { Compaction, CompactionSelection } from "./compaction.ts"
import { listLiveSessions, listTranscripts } from "./claude/local.ts"
import { defaultSettings, type Db } from "./db.ts"
import { unsupportedStatus, type Dictation } from "./dictation/service.ts"
import { projectFolder, type Editor } from "./editor.ts"
import { createEnvFile, EnvFileError, listEnvFiles, readEnvFile, writeEnvFile } from "./env-files.ts"
import { PathResolver } from "./file-refs.ts"
import type { Hub } from "./hub.ts"
import type { Afk } from "./afk.ts"
import { importSession, type DraftEdits, type Orchestration } from "./orchestration.ts"
import type { SessionManager } from "./sessions.ts"
import type { McpInput, McpScope, PluginAction, Tools } from "./tools.ts"
import type { Overview } from "./overview.ts"
import { deleteProject } from "./project-delete.ts"
import { assertNotReserved, nameTaken } from "./names.ts"
import { archiveProject, restoreProject } from "./project-archive.ts"
import type { Clis } from "./clis.ts"
import { startAccountLogin } from "./login-watch.ts"
import type { UserTasks } from "./user-tasks.ts"
import { BLOCKED_BY_LOGIN, LoginBlockedError, type Logins } from "./logins.ts"
import type { SecretRequests } from "./secret-requests.ts"
import type { Environments } from "./environments.ts"
import type { SkillMarket } from "./skill-market.ts"
import { redactSnapshot } from "./remote/redact.ts"
import { checkModelChoice } from "./shared/models.ts"
import type { AppInput, AppSettings, ClaudeSettingValue, EditorSettings, ProjectSettings, SkillState, Snapshot } from "./shared/types.ts"
import { SPECIALIST_KEYS } from "./specialists.ts"
import { normalizeTeamLevel } from "./team.ts"
import { errorMessage, now, sanitizeSessionName, shortId, slug } from "./util.ts"

export interface Deps {
  db: Db
  hub: Hub
  /** Refresca los modelos de una cuenta (los tests que no lo necesitan no lo pasan). */
  catalogs?: Pick<ModelCatalog, "refresh">
  sessions: SessionManager
  orchestration: Orchestration
  afk: Afk
  attachments: AttachmentStore
  accounts: Accounts
  compaction: Compaction
  tools: Tools
  overview: Overview
  skillMarket: SkillMarket
  clis: Clis
  tasks: UserTasks
  logins: Logins
  secretRequests: SecretRequests
  environments: Environments
  editor: Editor
  apps: Apps
  /** El dictado local (los tests que no lo necesitan no lo pasan). */
  dictation?: Dictation
  /** Si el pedido entró por el listener remoto: ahí el snapshot sale redactado (ver remote/redact.ts). */
  isRemote?: (req: FastifyRequest) => boolean
}

/** Tipos que se pueden mostrar en el navegador sin riesgo; el resto se descarga o se ve como texto. */
const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"])
const TEXT_TYPES = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|typescript|sql|csv))/

const DAY = 24 * 60 * 60 * 1000

const DEFAULT_APP_SETTINGS: AppSettings = { resumeOnRenewal: true }

export function snapshot({ db, sessions, orchestration, accounts, compaction, tasks, logins, secretRequests, environments, apps, dictation }: Deps): Snapshot {
  return {
    projects: db.listProjects().map((p) => orchestration.projectView(p)),
    sessions: sessions.list(),
    drafts: db.listRecentDrafts(now() - DAY),
    reports: db.listRecentReports(now() - 2 * DAY).map((r) => orchestration.reportView(r)),
    accounts: accounts.list().map((a) => accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id))),
    compactions: compaction.list(),
    tasks: tasks.list(),
    loginRequests: logins.list(),
    secretRequests: secretRequests.list(),
    environments: environments.list(),
    apps: apps.all(),
    turns: sessions.turns(),
    dictation: dictation?.status() ?? unsupportedStatus(),
    settings: sessions.limits?.settings() ?? DEFAULT_APP_SETTINGS,
    meta: sessions.meta,
  }
}

async function guard(reply: FastifyReply, fn: () => unknown | Promise<unknown>) {
  try {
    const result = await fn()
    return reply.send(result ?? { ok: true })
  } catch (err) {
    return reply.code(400).send({ error: errorMessage(err) })
  }
}

function expandHome(p: string) {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p
}

function isGitRepo(dir: string) {
  return fs.existsSync(path.join(dir, ".git"))
}

export function registerApi(app: FastifyInstance, deps: Deps) {
  const { db, sessions, orchestration, attachments, accounts, compaction, tools, overview, skillMarket, clis, tasks, logins, secretRequests, environments, editor, apps } = deps
  const fileRefs = new PathResolver()

  // ------------------------------------------------------------------ entornos (sin secretos, salvo /secret)

  type EnvBody = { name?: string; url?: string | null; app?: string | null; notes?: string | null }
  type CredBody = { name?: string; username?: string | null; secret?: string | null; loginUrl?: string | null; notes?: string | null }
  app.post<{ Params: { id: string }; Body: EnvBody }>("/api/projects/:id/environments", (req, reply) =>
    guard(reply, () => {
      if (environments.list(req.params.id).some((e) => e.name.toLowerCase() === String(req.body?.name ?? "").trim().toLowerCase()))
        throw new Error(`Ya hay un entorno "${String(req.body?.name).trim()}"`)
      return environments.setEnvironment(req.params.id, { ...req.body, name: String(req.body?.name ?? "") }, "user").environment
    })
  )
  app.patch<{ Params: { id: string }; Body: EnvBody }>("/api/environments/:id", (req, reply) =>
    guard(reply, () => environments.updateEnvironment(req.params.id, req.body ?? {}, "user"))
  )
  app.delete<{ Params: { id: string } }>("/api/environments/:id", (req, reply) => guard(reply, () => environments.removeEnvironment(req.params.id, "user")))
  app.post<{ Params: { id: string }; Body: CredBody }>("/api/environments/:id/credentials", (req, reply) =>
    guard(reply, () => {
      const env = db.getEnvironment(req.params.id)
      if (!env) throw new Error("No existe el entorno")
      if (db.findCredential(env.id, String(req.body?.name ?? "").trim())) throw new Error(`Ya hay una credencial "${String(req.body?.name).trim()}" en ese entorno`)
      return environments.addCredential(env.projectId, env.id, { ...req.body, name: String(req.body?.name ?? "") }, "user").credential
    })
  )
  app.patch<{ Params: { id: string }; Body: CredBody }>("/api/credentials/:id", (req, reply) =>
    guard(reply, () => {
      const c = db.getCredential(req.params.id)
      const env = c && db.getEnvironment(c.environmentId)
      if (!env) throw new Error("No existe la credencial")
      return environments.updateCredential(env.projectId, { id: req.params.id }, req.body ?? {}, "user")
    })
  )
  app.delete<{ Params: { id: string } }>("/api/credentials/:id", (req, reply) =>
    guard(reply, () => {
      const c = db.getCredential(req.params.id)
      const env = c && db.getEnvironment(c.environmentId)
      if (!env) throw new Error("No existe la credencial")
      environments.removeCredential(env.projectId, { id: req.params.id }, "user")
    })
  )
  // El secreto, solo al mostrarlo o copiarlo. Sin caché: no queda en el navegador.
  app.get<{ Params: { id: string } }>("/api/credentials/:id/secret", (req, reply) => {
    reply.header("cache-control", "no-store")
    return guard(reply, () => ({ secret: environments.secret(req.params.id) }))
  })

  // ------------------------------------------------------------------ .env del proyecto (secretos: solo local, ver env-files.ts)

  /** Como `guard`, pero con el código HTTP de cada fallo y sin copiar mensajes ajenos (un error de fs no lleva rutas absolutas ni texto). */
  const envGuard = async (reply: FastifyReply, id: string, fn: (root: string) => unknown | Promise<unknown>) => {
    try {
      const p = db.getProject(id)
      if (!p || p.archivedAt) throw new EnvFileError(404, "El proyecto no existe")
      return reply.send(await fn(p.repoPath))
    } catch (err) {
      if (err instanceof EnvFileError) return reply.code(err.status).send({ error: err.message, ...(err.code ? { code: err.code } : {}) })
      return reply.code(500).send({ error: "No se pudo completar la operación" })
    }
  }
  app.get<{ Params: { id: string } }>("/api/projects/:id/env-files", (req, reply) =>
    envGuard(reply, req.params.id, async (root) => ({ files: await listEnvFiles(root) }))
  )
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/projects/:id/env-files/content", (req, reply) =>
    envGuard(reply, req.params.id, (root) => readEnvFile(root, req.query.path))
  )
  app.put<{ Params: { id: string }; Body: { path?: unknown; text?: unknown; baseHash?: unknown } }>("/api/projects/:id/env-files/content", (req, reply) =>
    envGuard(reply, req.params.id, (root) => writeEnvFile(root, req.body?.path, req.body?.text, req.body?.baseHash))
  )
  app.post<{ Params: { id: string }; Body: { path?: unknown; from?: unknown } }>("/api/projects/:id/env-files", (req, reply) =>
    envGuard(reply, req.params.id, (root) => createEnvFile(root, req.body?.path, req.body?.from))
  )

  // ------------------------------------------------------------------ apps (TRAY)

  // `watch=1`: la web está mirando el proyecto; mientras dure, se mira la salud de las que no corren.
  app.get<{ Params: { id: string }; Querystring: { watch?: string } }>("/api/projects/:id/apps", (req, reply) =>
    guard(reply, () => {
      requireProject(req.params.id)
      if (req.query.watch) apps.watch(req.params.id)
      return apps.list(req.params.id)
    })
  )
  app.get<{ Params: { id: string } }>("/api/projects/:id/apps/suggestions", (req, reply) => guard(reply, () => apps.suggest(req.params.id)))
  app.post<{ Params: { id: string }; Body: AppInput }>("/api/projects/:id/apps", (req, reply) => guard(reply, () => apps.create(req.params.id, req.body ?? {}, null)))
  app.post<{ Params: { id: string } }>("/api/projects/:id/apps/start-all", (req, reply) => guard(reply, () => apps.startAll(req.params.id)))
  app.post<{ Params: { id: string } }>("/api/projects/:id/apps/stop-all", (req, reply) => guard(reply, () => apps.stopAll(req.params.id)))
  app.patch<{ Params: { id: string }; Body: AppInput }>("/api/apps/:id", (req, reply) => guard(reply, () => apps.update(req.params.id, req.body ?? {})))
  app.delete<{ Params: { id: string } }>("/api/apps/:id", (req, reply) => guard(reply, () => apps.remove(req.params.id)))
  app.post<{ Params: { id: string } }>("/api/apps/:id/start", (req, reply) => guard(reply, () => apps.start(req.params.id)))
  app.post<{ Params: { id: string } }>("/api/apps/:id/stop", (req, reply) => guard(reply, () => apps.stop(req.params.id)))
  app.post<{ Params: { id: string } }>("/api/apps/:id/restart", (req, reply) => guard(reply, () => apps.restart(req.params.id)))
  app.get<{ Params: { id: string } }>("/api/apps/:id/log", (req, reply) => guard(reply, () => ({ lines: apps.log(req.params.id) })))

  // ------------------------------------------------------------------ tareas para vos

  const tagList = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined)
  app.post<{ Params: { id: string }; Body: { title?: string; steps?: string[]; why?: string; due?: number | null; priority?: number | null; tags?: string[] } }>("/api/projects/:id/tasks", (req, reply) =>
    guard(reply, () => {
      const b = req.body ?? {}
      const steps = Array.isArray(b.steps) ? b.steps.map(String) : []
      return tasks.create(req.params.id, { title: String(b.title ?? ""), steps, why: b.why ?? null, due: b.due ?? null, priority: b.priority ?? null, tags: tagList(b.tags) }, null).task
    })
  )
  app.patch<{
    Params: { id: string }
    Body: { status?: "open" | "done" | "dismissed"; note?: string; notify?: boolean; title?: string; steps?: string[]; priority?: number | null; tags?: string[] }
  }>("/api/tasks/:id", (req, reply) =>
    guard(reply, () => {
      const b = req.body ?? {}
      return tasks.update(req.params.id, { status: b.status, note: b.note, title: b.title, steps: b.steps, priority: b.priority, tags: tagList(b.tags) }, "user", { notify: b.notify })
    })
  )
  // El botón de la tarea: el mismo login que Herramientas → CLIs; si sale bien, la tarea se cierra sola.
  app.post<{ Params: { id: string } }>("/api/tasks/:id/cli-login", (req, reply) => guard(reply, () => tasks.loginFromTask(req.params.id)))

  // ------------------------------------------------------------------ CLIs (de la máquina, para todos)

  app.get<{ Querystring: { refresh?: string } }>("/api/clis", (req, reply) => guard(reply, () => clis.view(req.query.refresh === "1")))
  app.post<{ Params: { id: string }; Body: { credential?: number } }>("/api/clis/:id/login", (req, reply) =>
    guard(reply, () => clis.login(req.params.id, Number(req.body?.credential ?? 0)))
  )
  app.post<{ Params: { id: string } }>("/api/clis/:id/install", (req, reply) => guard(reply, () => clis.install(req.params.id)))
  app.get<{ Params: { id: string } }>("/api/clis/jobs/:id", (req, reply) => guard(reply, () => clis.job(req.params.id)))
  app.post<{ Params: { id: string }; Body: { text?: string } }>("/api/clis/jobs/:id/input", (req, reply) =>
    guard(reply, () => {
      clis.answer(req.params.id, String(req.body?.text ?? ""))
      return clis.job(req.params.id)
    })
  )
  app.post<{ Params: { id: string } }>("/api/clis/jobs/:id/cancel", (req, reply) =>
    guard(reply, () => {
      clis.cancel(req.params.id)
      return clis.job(req.params.id)
    })
  )

  const broadcastAccount = (id: string) => {
    const a = accounts.get(id)
    if (a) deps.hub.broadcast({ type: "account", account: accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id)) })
  }

  const requireAccount = (id: string) => {
    const a = accounts.get(id)
    if (!a) throw new Error("La cuenta no existe")
    return a
  }

  const settingsFiles = (id: string) => {
    const a = requireAccount(id)
    return { user: accounts.settingsFile(a), global: accounts.globalConfigFile(a) }
  }

  // ---------------------------------------------------------------- accounts

  app.get<{ Querystring: { refresh?: string } }>("/api/accounts", (req, reply) =>
    guard(reply, async () => {
      const list = accounts.list()
      if (req.query.refresh) {
        await Promise.all(list.map((a) => accounts.authStatus(a, true)))
        // "Volver a verificar los logins": también sirve para un login hecho desde la terminal.
        for (const a of list) void deps.catalogs?.refresh(a.id)
      }
      return list.map((a) => accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id)))
    })
  )

  app.get("/api/accounts/detect", (_req, reply) =>
    guard(reply, async () => {
      const found = accounts.detect()
      // Para cada directorio encontrado, con qué cuenta está logueado.
      return Promise.all(
        found.map(async (f) => {
          const probe = { id: `probe:${f.configDir}`, name: f.name, configDir: f.configDir, bin: null, createdAt: 0 }
          return { ...f, auth: await accounts.authStatus(probe, true) }
        })
      )
    })
  )

  app.post<{ Body: { name: string; configDir: string; bin?: string | null } }>("/api/accounts", (req, reply) =>
    guard(reply, async () => {
      const rec = accounts.create(req.body)
      await accounts.authStatus(rec, true)
      broadcastAccount(rec.id)
      void deps.catalogs?.refresh(rec.id)
      return accounts.view(rec, null)
    })
  )

  app.patch<{ Params: { id: string }; Body: { name?: string; bin?: string | null } }>("/api/accounts/:id", (req, reply) =>
    guard(reply, async () => {
      const a = requireAccount(req.params.id)
      accounts.update(a.id, req.body ?? {})
      if (req.body?.bin !== undefined) await accounts.authStatus(accounts.get(a.id)!, true)
      broadcastAccount(a.id)
      // Otro binario, otro catálogo.
      if (req.body?.bin !== undefined) void deps.catalogs?.refresh(a.id)
      return accounts.view(accounts.get(a.id)!, sessions.usageFor(a.id), sessions.limitFor(a.id))
    })
  )

  app.delete<{ Params: { id: string } }>("/api/accounts/:id", (req, reply) =>
    guard(reply, () => {
      accounts.remove(req.params.id)
      sessions.forgetModels(req.params.id)
      deps.hub.broadcast({ type: "account_removed", id: req.params.id })
    })
  )

  // Opciones del /config de Claude Code para una cuenta.
  app.get<{ Params: { id: string } }>("/api/accounts/:id/settings", (req, reply) =>
    guard(reply, () => {
      const files = settingsFiles(req.params.id)
      return { files, items: readSettings(files, sessions.modelsFor(req.params.id)) }
    })
  )

  app.patch<{ Params: { id: string }; Body: { key: string; value: ClaudeSettingValue } }>(
    "/api/accounts/:id/settings",
    (req, reply) => guard(reply, () => writeSetting(settingsFiles(req.params.id), req.body.key, req.body.value, sessions.modelsFor(req.params.id)))
  )

  const requireSession = (id: string) => {
    const s = db.getSession(id)
    if (!s || s.archivedAt) throw new Error("La sesión no existe")
    return s
  }

  const requireProject = (id: string) => {
    const p = db.getProject(id)
    if (!p || p.archivedAt) throw new Error("El proyecto no existe")
    return p
  }

  app.get("/api/snapshot", async (req) => (deps.isRemote?.(req) ? redactSnapshot(snapshot(deps)) : snapshot(deps)))

  // Autocompletado de carpetas para elegir el repo.
  app.get<{ Querystring: { path?: string } }>("/api/fs/suggest", async (req) => {
    const raw = expandHome(req.query.path?.trim() || "~/")
    const resolved = path.resolve(raw)
    const exists = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
    const dir = exists ? resolved : path.dirname(resolved)
    const prefix = exists ? "" : path.basename(resolved).toLowerCase()
    let dirs: string[] = []
    try {
      dirs = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name.toLowerCase().startsWith(prefix))
        .map((d) => path.join(dir, d.name))
        .sort()
        .slice(0, 30)
    } catch {
      dirs = []
    }
    return {
      path: resolved,
      exists,
      isGitRepo: exists && isGitRepo(resolved),
      dirs: dirs.map((d) => ({ path: d, isGitRepo: isGitRepo(d) })),
      home: os.homedir(),
    }
  })

  // ---------------------------------------------------------------- projects

  app.post<{
    Body: { name?: string; repoPath: string; orchestratorName?: string; accountId?: string; settings?: Partial<ProjectSettings> }
  }>(
    "/api/projects",
    (req, reply) =>
      guard(reply, async () => {
        const repoPath = path.resolve(expandHome(req.body.repoPath?.trim() ?? ""))
        if (!repoPath || !fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory())
          throw new Error("La carpeta del repo no existe")
        const name = req.body.name?.trim() || path.basename(repoPath)
        const account = req.body.accountId ? requireAccount(req.body.accountId) : accounts.defaultAccount()
        const settings = { ...defaultSettings, ...(req.body.settings ?? {}) }
        delete (settings as Record<string, unknown>).autoDispatch
        settings.teamLevel = normalizeTeamLevel(settings.teamLevel)
        settings.promptReview = settings.promptReview === true
        settings.teamInstructions = typeof settings.teamInstructions === "string" ? settings.teamInstructions.slice(0, 4000) : ""
        settings.teamSpecialists = Array.isArray(settings.teamSpecialists) ? settings.teamSpecialists.filter((k) => typeof k === "string" && SPECIALIST_KEYS.includes(k)) : []
        const project = {
          id: shortId("p_"),
          name,
          repoPath,
          settings,
          afk: null,
          accountId: account.id,
          createdAt: now(),
          archivedAt: null,
        }
        db.insertProject(project)
        const taken = new Set(db.listSessions().map((s) => s.name.toLowerCase()))
        let orchName = sanitizeSessionName(req.body.orchestratorName ?? "").toUpperCase() || `ORQ-${slug(name)}`
        assertNotReserved(orchName)
        for (let i = 2; taken.has(orchName.toLowerCase()); i++) orchName = `ORQ-${slug(name)}-${i}`
        const orch = sessions.create({
          projectId: project.id,
          kind: "orchestrator",
          name: orchName,
          role: "Orquestadora",
          cwd: repoPath,
        })
        void sessions.start(orch.id).catch(() => {})
        const view = orchestration.projectView(project)
        deps.hub.broadcast({ type: "project", project: view })
        broadcastAccount(account.id)
        return view
      })
  )

  app.patch<{ Params: { id: string }; Body: { name?: string; settings?: Partial<ProjectSettings> } }>(
    "/api/projects/:id",
    (req, reply) =>
      guard(reply, () => {
        const p = requireProject(req.params.id)
        const settings = req.body.settings ? { ...p.settings, ...req.body.settings } : undefined
        if (settings) {
          // Lo reemplazó el AFK (POST /api/projects/:id/afk): una web vieja puede seguir mandándolo.
          delete (settings as Record<string, unknown>).autoDispatch
          settings.batchWindowSec = Math.min(600, Math.max(0, Number(settings.batchWindowSec) || 0))
          if (!["auto", "notify", "ask"].includes(settings.compactMode)) settings.compactMode = defaultSettings.compactMode
          settings.teamLevel = normalizeTeamLevel(settings.teamLevel)
          settings.promptReview = settings.promptReview === true
          settings.teamInstructions = typeof settings.teamInstructions === "string" ? settings.teamInstructions.slice(0, 4000) : ""
          settings.teamSpecialists = Array.isArray(settings.teamSpecialists) ? settings.teamSpecialists.filter((k) => typeof k === "string" && SPECIALIST_KEYS.includes(k)) : []
          settings.compactWaitMin = Math.min(45, Math.max(1, Math.round(Number(settings.compactWaitMin) || defaultSettings.compactWaitMin)))
          // El de los workers se valida contra el catálogo; null = igual que el del proyecto.
          const worker = checkModelChoice(
            sessions.modelsFor(accounts.forProject(p.id).id),
            settings.workerModel ?? null,
            settings.workerEffort ?? null,
            settings.workerModel ?? settings.defaultModel ?? null
          )
          settings.workerModel = worker.model
          settings.workerEffort = worker.effort
        }
        db.updateProject(p.id, { name: req.body.name?.trim() || undefined, settings })
        const view = orchestration.projectView(db.getProject(p.id)!)
        deps.hub.broadcast({ type: "project", project: view })
        orchestration.schedule(p.id)
        return view
      })
  )

  app.delete<{ Params: { id: string } }>("/api/projects/:id", (req, reply) =>
    guard(reply, () => {
      const p = requireProject(req.params.id)
      // Un proyecto archivado no puede quedar enviando solo.
      deps.afk.stop(p.id, "user")
      return archiveProject(deps, p)
    })
  )

  // Modo AFK: la orquestadora envía sin esperar tu aprobación, con tiempo y presupuesto como topes.
  app.post<{ Params: { id: string }; Body: { until?: number | null; budgetUsd?: number | null } }>("/api/projects/:id/afk", (req, reply) =>
    guard(reply, () => {
      requireProject(req.params.id)
      return deps.afk.start(req.params.id, { until: req.body?.until, budgetUsd: req.body?.budgetUsd })
    })
  )
  app.delete<{ Params: { id: string } }>("/api/projects/:id/afk", (req, reply) =>
    guard(reply, () => {
      const p = requireProject(req.params.id)
      return deps.afk.stop(p.id, "user") ?? orchestration.projectView(p)
    })
  )
  // Lo que pasó en el último período AFK (null si el proyecto nunca estuvo AFK).
  app.get<{ Params: { id: string } }>("/api/projects/:id/afk-log", (req, reply) => {
    try {
      requireProject(req.params.id)
      // A mano (no por guard): el "nunca estuvo AFK" es un JSON null, no { ok: true }.
      return reply.type("application/json").send(JSON.stringify(deps.afk.log(req.params.id)))
    } catch (err) {
      return reply.code(400).send({ error: errorMessage(err) })
    }
  })

  // Los archivados (de todas las cuentas: la web filtra por la que estás mirando).
  // Los mensajes entre orquestadoras que mandó o recibió el proyecto, más nuevos primero.
  app.get<{ Params: { id: string } }>("/api/projects/:id/messages", (req, reply) =>
    guard(reply, () => {
      if (!db.getProject(req.params.id)) throw new Error("El proyecto no existe")
      return orchestration.projectMessages(req.params.id)
    })
  )

  app.get("/api/projects/archived", () => db.listArchivedProjects().map((p) => orchestration.projectView(p)))

  app.post<{ Params: { id: string } }>("/api/projects/:id/restore", (req, reply) =>
    guard(reply, () => {
      const result = restoreProject(deps, req.params.id)
      if (result.project.accountId) broadcastAccount(result.project.accountId)
      return result
    })
  )

  // Borrar del todo (también uno archivado): pide el nombre del proyecto en el body, para que un pedido suelto no borre nada.
  app.post<{ Params: { id: string }; Body: { confirm?: string } }>("/api/projects/:id/delete", (req, reply) =>
    guard(reply, async () => {
      const p = db.getProject(req.params.id)
      const result = await deleteProject(deps, req.params.id, req.body?.confirm)
      if (p?.accountId) broadcastAccount(p.accountId)
      return result
    })
  )

  app.post<{
    Params: { id: string }
    Body: { name: string; role?: string; prompt?: string; model?: string | null; effort?: string | null; worktree?: boolean }
  }>("/api/projects/:id/sessions", (req, reply) =>
    guard(reply, async () => {
      const p = requireProject(req.params.id)
      const rec = await orchestration.createWorker(p.id, {
        name: req.body.name,
        role: req.body.role ?? "",
        prompt: req.body.prompt,
        model: req.body.model,
        effort: req.body.effort,
        worktree: req.body.worktree,
      })
      return sessions.view(db.getSession(rec.id)!)
    })
  )

  // Conversaciones de Claude Code en la carpeta del repo que se pueden traer al dashboard.
  app.get<{ Params: { id: string } }>("/api/projects/:id/importable", (req, reply) =>
    guard(reply, async () => {
      const p = requireProject(req.params.id)
      const target = orchestration.targetFor(p.id)
      const live = await listLiveSessions(target)
      const ours = new Set(db.listSessions().map((s) => s.claudeSessionId))
      return listTranscripts(p.repoPath, target?.configDir).map((t) => {
        const running = live.find((l) => l.sessionId === t.sessionId)
        return {
          ...t,
          name: running?.name ?? t.name,
          running: running ? { kind: running.kind, pid: running.pid ?? null, id: running.id ?? null } : null,
          imported: ours.has(t.sessionId),
        }
      })
    })
  )

  app.post<{ Params: { id: string }; Body: { claudeSessionId: string; name: string; role?: string; allowLive?: boolean } }>(
    "/api/projects/:id/import",
    (req, reply) =>
      guard(reply, async () => {
        const p = requireProject(req.params.id)
        const rec = await importSession(db, sessions, orchestration, p.id, {
          claudeSessionId: req.body.claudeSessionId,
          name: req.body.name,
          role: req.body.role ?? "",
          allowLive: req.body.allowLive === true,
        })
        return sessions.view(db.getSession(rec.id)!)
      })
  )

  // Pedirle a una sesión que cancele algo que programó (lo cancela ella, con sus herramientas).
  app.post<{ Params: { id: string; itemId: string }; Body: { clientId?: string } }>("/api/sessions/:id/scheduled/:itemId/cancel", (req, reply) =>
    guard(reply, () => {
      const s = requireSession(req.params.id)
      const clientId = typeof req.body?.clientId === "string" ? req.body.clientId.slice(0, 100) : undefined
      return sessions.requestCancelScheduled(s.id, req.params.itemId, clientId)
    })
  )

  // Tareas en segundo plano de la sesión (comandos con run_in_background, Monitor). También viajan en cada sesión, por WS.
  app.get<{ Params: { id: string } }>("/api/sessions/:id/background", (req, reply) =>
    guard(reply, () => sessions.backgroundTasksOf(requireSession(req.params.id).id))
  )

  // La salida de una de ellas: la cola (sin offset) o lo nuevo desde `offset`. La ruta del archivo la sabe el server, no llega de la web.
  app.get<{ Params: { id: string; taskId: string }; Querystring: { offset?: string } }>("/api/sessions/:id/background/:taskId/output", (req, reply) =>
    guard(reply, () => {
      const s = requireSession(req.params.id)
      const raw = req.query.offset
      const offset = raw === undefined || raw === "" ? null : Number(raw)
      if (offset !== null && (!Number.isSafeInteger(offset) || offset < 0)) throw new Error("offset inválido")
      const out = sessions.backgroundOutput(s.id, req.params.taskId, offset)
      if (!out) throw new Error("No hay salida para esa tarea (el archivo no está o no se puede leer)")
      return out
    })
  )

  // Cortar una (stop_task de Claude Code). Devuelve la tarea como queda; el final real llega por el aviso de Claude Code.
  app.post<{ Params: { id: string; taskId: string } }>("/api/sessions/:id/background/:taskId/stop", (req, reply) =>
    guard(reply, () => sessions.stopBackgroundTask(requireSession(req.params.id).id, req.params.taskId))
  )

  // Lo programado por todas las sesiones del proyecto (también viaja en cada sesión, por WS).
  app.get<{ Params: { id: string } }>("/api/projects/:id/scheduled", (req, reply) =>
    guard(reply, () => {
      const p = requireProject(req.params.id)
      return sessions
        .list()
        .filter((s) => s.projectId === p.id && !s.archivedAt)
        .flatMap((s) => s.scheduled.map((item) => ({ ...item, sessionId: s.id, sessionName: s.name })))
        .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
    })
  )

  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>("/api/projects/:id/overview", (req, reply) =>
    guard(reply, () => overview.get(requireProject(req.params.id).id, req.query.refresh === "1"))
  )

  app.get<{ Params: { id: string } }>("/api/projects/:id/archived", (req, reply) =>
    guard(reply, () => db.listArchivedSessions(requireProject(req.params.id).id).map((s) => sessions.view(s)))
  )

  app.post<{ Params: { id: string } }>("/api/projects/:id/review-now", (req, reply) =>
    guard(reply, () => orchestration.reviewNow(requireProject(req.params.id).id))
  )

  app.post<{ Params: { id: string } }>("/api/projects/:id/release", (req, reply) =>
    guard(reply, () => orchestration.forceRelease(requireProject(req.params.id).id))
  )

  app.post<{ Params: { id: string } }>("/api/projects/:id/start-all", (req, reply) =>
    guard(reply, async () => {
      const p = requireProject(req.params.id)
      const list = db.listSessions().filter((s) => s.projectId === p.id)
      await Promise.allSettled(list.map((s) => sessions.start(s.id)))
    })
  )

  app.post<{ Params: { id: string } }>("/api/projects/:id/stop-all", (req, reply) =>
    guard(reply, async () => {
      const p = requireProject(req.params.id)
      const list = db.listSessions().filter((s) => s.projectId === p.id)
      await Promise.allSettled(list.map((s) => sessions.stop(s.id, { manual: true })))
    })
  )

  // ---------------------------------------------------------------- sessions

  app.get<{ Params: { id: string }; Querystring: { before?: string; limit?: string } }>(
    "/api/sessions/:id/events",
    (req, reply) =>
      guard(reply, () => {
        requireSession(req.params.id)
        return db.listEvents(req.params.id, {
          before: req.query.before ? Number(req.query.before) : undefined,
          limit: req.query.limit ? Number(req.query.limit) : undefined,
        })
      })
  )

  app.get<{ Params: { id: string } }>("/api/sessions/:id/reports", (req, reply) =>
    guard(reply, () => {
      requireSession(req.params.id)
      return db.listReports({ sessionId: req.params.id, limit: 50 }).map((r) => orchestration.reportView(r))
    })
  )

  // ------------------------------------------------------------------ cambios de git y editor

  app.get<{ Params: { id: string } }>("/api/sessions/:id/changes", (req, reply) =>
    guard(reply, () => sessionChanges(requireSession(req.params.id).cwd))
  )

  app.post<{ Params: { id: string }; Body: { path?: string; side?: string } }>("/api/sessions/:id/open-file", (req, reply) =>
    guard(reply, () => {
      const s = requireSession(req.params.id)
      return editor.open(s.cwd, String(req.body?.path ?? ""), req.body?.side === "committed" ? "committed" : "uncommitted")
    })
  )

  // Abrir el proyecto (o uno de sus repos o worktrees) en el editor configurado.
  app.post<{ Params: { id: string }; Body: { path?: string } }>("/api/projects/:id/open-in-editor", (req, reply) =>
    guard(reply, async () => {
      const p = requireProject(req.params.id)
      const sessionDirs = db.listSessions().filter((s) => s.projectId === p.id && s.worktree).map((s) => s.cwd)
      const dir = await projectFolder(p.repoPath, req.body?.path, sessionDirs)
      await editor.openFolder(dir)
      return { dir }
    })
  )

  // Rutas a archivos que mencionan las sesiones: cuáles existen (en lote) y abrir una en el editor.
  const refBase = (projectId: string, sessionId?: string) => {
    const p = requireProject(projectId)
    const s = sessionId ? db.getSession(sessionId) : null
    return { projectRoot: p.repoPath, sessionCwd: s && s.projectId === p.id ? s.cwd : undefined }
  }

  app.post<{ Params: { id: string }; Body: { paths?: unknown; sessionId?: string } }>("/api/projects/:id/resolve-paths", (req, reply) =>
    guard(reply, async () => {
      const paths = Array.isArray(req.body?.paths) ? req.body.paths.filter((x): x is string => typeof x === "string") : []
      const found = await fileRefs.resolve(paths, refBase(req.params.id, req.body?.sessionId))
      return { ok: found.map(({ abs: _abs, root: _root, ...r }) => r) }
    })
  )

  app.post<{ Params: { id: string }; Body: { path?: string; sessionId?: string } }>("/api/projects/:id/open-path", (req, reply) =>
    guard(reply, async () => {
      const f = await fileRefs.one(String(req.body?.path ?? ""), refBase(req.params.id, req.body?.sessionId))
      if (f.kind === "dir") await editor.openFolder(f.abs)
      else await editor.openAt(f.root, f.abs, f.line, f.col)
      return { rel: f.rel, kind: f.kind }
    })
  )

  app.get("/api/editor", (_req, reply) => guard(reply, () => editor.settings()))

  app.put<{ Body: Partial<EditorSettings> }>("/api/editor", (req, reply) => guard(reply, () => editor.save(req.body ?? {})))

  app.post<{ Params: { id: string }; Body: { text: string; attachmentIds?: string[]; clientId?: string } }>("/api/sessions/:id/messages", (req, reply) =>
    guard(reply, async () => {
      const s = requireSession(req.params.id)
      const text = req.body.text?.trim() ?? ""
      const files = (req.body.attachmentIds ?? []).map((aid) => {
        const a = attachments.get(aid)
        if (!a || a.sessionId !== s.id) throw new Error("Un adjunto ya no existe: volvé a subirlo")
        return a
      })
      if (!text && !files.length) throw new Error("El mensaje está vacío")
      // Si la sesión no tenía tarea, tu primer mensaje directo pasa a ser su tarea.
      if (s.kind === "worker" && s.taskState === "none" && text)
        sessions.update(s.id, { taskTitle: text.split("\n")[0]!.slice(0, 80), taskState: "assigned" })
      const clientId = typeof req.body.clientId === "string" && req.body.clientId.length <= 100 ? req.body.clientId : undefined
      // Sin uso, el mensaje queda en espera y sale solo al renovarse: la respuesta trae `held` en lugar del evento.
      const opts = { origin: "user" as const, attachments: files, clientId }
      if (!sessions.limits) return sessions.send(s.id, text, opts)
      const sent = await sessions.limits.sendOrHold(s.id, text, opts)
      return "held" in sent ? { held: sent.held, note: sent.note } : sent.event
    })
  )

  // ------------------------------------------------------------- límite de uso

  app.get("/api/settings", () => sessions.limits?.settings() ?? DEFAULT_APP_SETTINGS)

  app.patch<{ Body: Partial<AppSettings> }>("/api/settings", (req, reply) =>
    guard(reply, () => {
      if (!sessions.limits) throw new Error("No disponible")
      return sessions.limits.setSettings({ resumeOnRenewal: typeof req.body?.resumeOnRenewal === "boolean" ? req.body.resumeOnRenewal : undefined })
    })
  )

  /**
   * Reautenticar (o iniciar sesión en) una cuenta de Claude Code desde acá: un job de login con el entorno de la cuenta, el link de
   * OAuth y el código que se pega por /api/clis/jobs/:id/input. Al terminar se consulta de nuevo el estado y, si volvió, las
   * sesiones frenadas siguen (ver login-watch.ts).
   */
  app.post<{ Params: { id: string } }>("/api/accounts/:id/login", (req, reply) =>
    guard(reply, () => {
      const a = requireAccount(req.params.id)
      return startAccountLogin(clis, accounts, a)
    })
  )

  /** «Reintentar ahora» en una cuenta (por ejemplo, si subiste el tope de gasto): da el límite por renovado. */
  app.post<{ Params: { id: string } }>("/api/accounts/:id/limit/retry", (req, reply) =>
    guard(reply, () => {
      const a = requireAccount(req.params.id)
      sessions.limits?.retryAccount(a.id)
      return accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id))
    })
  )

  /** «Reintentar ahora» en una sesión: sigue (o manda lo que tenía en espera) sin esperar a la cuenta. */
  app.post<{ Params: { id: string } }>("/api/sessions/:id/limit/retry", (req, reply) =>
    guard(reply, async () => {
      const s = requireSession(req.params.id)
      await sessions.limits?.retrySession(s.id)
      return sessions.view(db.getSession(s.id)!)
    })
  )

  /** «No retomar» (resume: false) cancela la continuación de la sesión; resume: true la vuelve a pedir. */
  app.patch<{ Params: { id: string }; Body: { resume?: boolean } }>("/api/sessions/:id/limit", (req, reply) =>
    guard(reply, () => {
      const s = requireSession(req.params.id)
      if (typeof req.body?.resume !== "boolean") throw new Error("Falta resume (true o false)")
      sessions.limits?.setResume(s.id, req.body.resume)
      return sessions.view(db.getSession(s.id)!)
    })
  )

  app.delete<{ Params: { id: string; heldId: string } }>("/api/sessions/:id/held/:heldId", (req, reply) =>
    guard(reply, () => {
      const s = requireSession(req.params.id)
      sessions.limits?.cancelHeld(s.id, req.params.heldId)
      return sessions.view(db.getSession(s.id)!)
    })
  )

  app.post<{ Params: { id: string }; Body: { name: string; mime?: string; data: string } }>(
    "/api/sessions/:id/attachments",
    (req, reply) =>
      guard(reply, () => {
        const s = requireSession(req.params.id)
        if (!req.body?.data) throw new Error("El archivo está vacío")
        const rec = attachments.save(s.id, {
          name: req.body.name || "archivo",
          mime: req.body.mime || "application/octet-stream",
          data: Buffer.from(req.body.data, "base64"),
          source: "user",
        })
        return { ...toRef(rec), source: rec.source, createdAt: rec.createdAt, sessionId: rec.sessionId }
      })
  )

  app.get<{ Params: { id: string } }>("/api/sessions/:id/attachments", (req, reply) =>
    guard(reply, () => {
      requireSession(req.params.id)
      return db.listAttachments(req.params.id).map(({ path: _p, ...a }) => a)
    })
  )

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>("/api/attachments/:id", async (req, reply) => {
    const a = attachments.get(req.params.id)
    if (!a || !fs.existsSync(a.path)) return reply.code(404).send({ error: "El adjunto no existe" })
    const inline = !req.query.download && (INLINE_TYPES.has(a.mime) || TEXT_TYPES.test(a.mime))
    const type = INLINE_TYPES.has(a.mime) ? a.mime : TEXT_TYPES.test(a.mime) ? "text/plain; charset=utf-8" : a.mime
    reply
      .header("content-type", type)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "sandbox")
      .header("cache-control", "private, max-age=31536000, immutable")
      .header(
        "content-disposition",
        `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.name)}`
      )
    return reply.send(fs.createReadStream(a.path))
  })

  app.get<{ Params: { id: string } }>("/api/sessions/:id/commands", (req, reply) =>
    guard(reply, () => sessions.commandsFor(requireSession(req.params.id).id))
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/start", (req, reply) =>
    guard(reply, () => sessions.start(requireSession(req.params.id).id))
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/stop", (req, reply) =>
    guard(reply, () => sessions.stop(requireSession(req.params.id).id, { manual: true }))
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/interrupt", (req, reply) =>
    guard(reply, () => sessions.interrupt(requireSession(req.params.id).id))
  )

  // ------------------------------------------------------------ herramientas

  type AccountParams = { Params: { id: string } }
  const pid = (v: unknown) => (typeof v === "string" && v ? v : null)

  app.get<AccountParams & { Querystring: { projectId?: string; refresh?: string } }>("/api/accounts/:id/tools", (req, reply) =>
    guard(reply, () => tools.view(requireAccount(req.params.id).id, pid(req.query.projectId), req.query.refresh === "1"))
  )

  app.get<{ Params: { id: string } }>("/api/sessions/:id/tools", (req, reply) =>
    guard(reply, () => tools.sessionView(requireSession(req.params.id).id))
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/tools/reload", (req, reply) =>
    guard(reply, async () => {
      const id = requireSession(req.params.id).id
      await sessions.control(id, "reload_plugins", {}, 60_000)
      await sessions.control(id, "reload_skills", {}, 60_000).catch(() => null)
      return tools.sessionView(id)
    })
  )

  app.get<AccountParams & { Querystring: { refresh?: string } }>("/api/accounts/:id/plugins/catalog", (req, reply) =>
    guard(reply, () => tools.catalog(requireAccount(req.params.id).id, req.query.refresh === "1"))
  )

  app.post<AccountParams & { Body: { id: string; action: PluginAction; projectId?: string; scope?: string; acceptCommand?: string } }>(
    "/api/accounts/:id/plugins/action",
    (req, reply) =>
      guard(reply, () => {
        const b = req.body
        if (!["enable", "disable", "install", "uninstall", "update"].includes(b.action)) throw new Error("Acción inválida")
        return tools.pluginAction(requireAccount(req.params.id).id, pid(b.projectId), String(b.id ?? ""), b.action, {
          scope: b.scope,
          acceptCommand: b.acceptCommand,
        })
      })
  )

  app.post<AccountParams>("/api/accounts/:id/engram/install", async (req, reply) => {
    if (!accounts.get(req.params.id)) return reply.code(404).send({ error: "La cuenta no existe" })
    const result = await guard(reply, () => tools.installEngram(req.params.id))
    broadcastAccount(req.params.id)
    return result
  })

  app.get<AccountParams>("/api/accounts/:id/marketplaces", (req, reply) =>
    guard(reply, () => tools.marketplaces(requireAccount(req.params.id).id))
  )

  app.post<AccountParams & { Body: { action: "add" | "remove" | "update"; target?: string } }>("/api/accounts/:id/marketplaces", (req, reply) =>
    guard(reply, () => {
      if (!["add", "remove", "update"].includes(req.body.action)) throw new Error("Acción inválida")
      return tools.marketplaceAction(requireAccount(req.params.id).id, req.body.action, req.body.target)
    })
  )

  app.post<AccountParams & { Body: McpInput & { projectId?: string } }>("/api/accounts/:id/mcp", (req, reply) =>
    guard(reply, () => tools.mcpAdd(requireAccount(req.params.id).id, pid(req.body.projectId), req.body))
  )

  app.delete<{ Params: { id: string; name: string }; Querystring: { scope?: McpScope; projectId?: string } }>(
    "/api/accounts/:id/mcp/:name",
    (req, reply) =>
      guard(reply, () => tools.mcpRemove(requireAccount(req.params.id).id, pid(req.query.projectId), req.params.name, req.query.scope ?? "user"))
  )

  app.post<{ Params: { id: string; name: string } }>("/api/accounts/:id/mcp/:name/login", (req, reply) =>
    guard(reply, () => tools.mcpLogin(requireAccount(req.params.id).id, req.params.name))
  )

  app.post<{ Params: { id: string; name: string }; Body: { enabled: boolean } }>("/api/projects/:id/mcp/:name/toggle", (req, reply) =>
    guard(reply, () => {
      const p = requireProject(req.params.id)
      return tools.mcpToggle(accounts.forProject(p.id).id, p.id, req.params.name, Boolean(req.body.enabled))
    })
  )

  app.post<{ Params: { id: string; name: string } }>("/api/sessions/:id/mcp/:name/reconnect", (req, reply) =>
    guard(reply, () => tools.mcpReconnect(requireSession(req.params.id).id, req.params.name))
  )

  app.get<{ Params: { id: string; name: string }; Querystring: { projectId?: string } }>("/api/accounts/:id/skills/:name", (req, reply) =>
    guard(reply, () => tools.readSkill(requireAccount(req.params.id).id, pid(req.query.projectId), req.params.name))
  )

  app.put<{ Params: { id: string; name: string }; Body: { projectId?: string; content: string } }>("/api/accounts/:id/skills/:name", (req, reply) =>
    guard(reply, () => tools.saveSkill(requireAccount(req.params.id).id, pid(req.body.projectId), req.params.name, String(req.body.content ?? "")))
  )

  app.post<AccountParams & { Body: { projectId?: string; scope: "user" | "project"; name: string; description: string; body?: string; content?: string } }>(
    "/api/accounts/:id/skills",
    (req, reply) =>
      guard(reply, () =>
        tools.createSkill(requireAccount(req.params.id).id, pid(req.body.projectId), {
          scope: req.body.scope === "project" ? "project" : "user",
          name: String(req.body.name ?? ""),
          description: String(req.body.description ?? ""),
          body: String(req.body.body ?? ""),
          ...(typeof req.body.content === "string" && req.body.content.trim() ? { content: req.body.content } : {}),
        })
      )
  )

  // ---------------------------------------------------------------- marketplace de skills

  app.get<AccountParams & { Querystring: { projectId?: string } }>("/api/accounts/:id/skill-market", (req, reply) =>
    guard(reply, () => skillMarket.view(requireAccount(req.params.id).id, pid(req.query.projectId)))
  )

  app.post<AccountParams & { Body: { source: string } }>("/api/accounts/:id/skill-market/sources", (req, reply) =>
    guard(reply, async () => {
      requireAccount(req.params.id)
      return skillMarket.addSource(String(req.body.source ?? ""))
    })
  )

  app.post<{ Params: { id: string; sid: string } }>("/api/accounts/:id/skill-market/sources/:sid/update", (req, reply) =>
    guard(reply, () => skillMarket.updateSource(req.params.sid))
  )

  app.delete<{ Params: { id: string; sid: string } }>("/api/accounts/:id/skill-market/sources/:sid", (req, reply) =>
    guard(reply, () => skillMarket.removeSource(req.params.sid))
  )

  app.get<AccountParams & { Querystring: { skill: string } }>("/api/accounts/:id/skill-market/preview", (req, reply) =>
    guard(reply, () => skillMarket.preview(requireAccount(req.params.id).id, String(req.query.skill ?? "")))
  )

  app.post<AccountParams & { Body: { skill: string; scope: "user" | "project"; projectId?: string } }>("/api/accounts/:id/skill-market/install", (req, reply) =>
    guard(reply, () =>
      skillMarket.install(requireAccount(req.params.id).id, pid(req.body.projectId), String(req.body.skill ?? ""), req.body.scope === "project" ? "project" : "user")
    )
  )

  app.post<AccountParams & { Body: { query: string; projectId?: string } }>("/api/accounts/:id/skills/ai-search", (req, reply) =>
    guard(reply, () => skillMarket.aiSearch(requireAccount(req.params.id).id, pid(req.body.projectId), String(req.body.query ?? "")))
  )

  app.post<AccountParams & { Body: { description: string; scope: "user" | "project"; projectId?: string } }>("/api/accounts/:id/skills/ai-draft", (req, reply) =>
    guard(reply, () =>
      skillMarket.aiDraft(requireAccount(req.params.id).id, pid(req.body.projectId), {
        description: String(req.body.description ?? ""),
        scope: req.body.scope === "project" ? "project" : "user",
      })
    )
  )

  app.post<{ Params: { id: string; name: string }; Body: { instruction: string; projectId?: string } }>("/api/accounts/:id/skills/:name/ai-edit", (req, reply) =>
    guard(reply, () => skillMarket.aiEdit(requireAccount(req.params.id).id, pid(req.body.projectId), req.params.name, String(req.body.instruction ?? "")))
  )

  app.delete<{ Params: { id: string; name: string }; Querystring: { projectId?: string } }>("/api/accounts/:id/skills/:name", (req, reply) =>
    guard(reply, () => tools.deleteSkill(requireAccount(req.params.id).id, pid(req.query.projectId), req.params.name))
  )

  app.post<{ Params: { id: string; name: string }; Body: { projectId?: string; state: SkillState; scope: "user" | "local" } }>(
    "/api/accounts/:id/skills/:name/state",
    (req, reply) =>
      guard(reply, () =>
        tools.setSkillState(requireAccount(req.params.id).id, pid(req.body.projectId), req.params.name, req.body.state, req.body.scope === "local" ? "local" : "user")
      )
  )

  // ------------------------------------------------------------ compactación

  app.post<{ Params: { id: string } }>("/api/sessions/:id/compaction/draft", (req, reply) =>
    guard(reply, () => {
      // Tarda (Claude lee toda la conversación): el resultado llega por WebSocket.
      void compaction.draft(requireSession(req.params.id).id)
      return compaction.view(req.params.id)
    })
  )

  app.post<{ Params: { id: string }; Body: CompactionSelection }>("/api/sessions/:id/compaction/apply", (req, reply) =>
    guard(reply, () => {
      const body = req.body
      if (!body || !Array.isArray(body.sections)) throw new Error("Falta la selección")
      const sections = body.sections.map((s) => ({
        title: String(s?.title ?? ""),
        points: (Array.isArray(s?.points) ? s.points : []).map((p) => ({ text: String(p?.text ?? ""), keep: Boolean(p?.keep) })),
      }))
      return compaction.apply(requireSession(req.params.id).id, { sections, extra: typeof body.extra === "string" ? body.extra : undefined })
    })
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/compaction/direct", (req, reply) =>
    guard(reply, () => compaction.direct(requireSession(req.params.id).id))
  )

  // El mensaje no entró por el contexto lleno: compacta y lo reenvía.
  app.post<{ Params: { id: string } }>("/api/sessions/:id/compaction/resend", (req, reply) =>
    guard(reply, () => compaction.compactAndResend(requireSession(req.params.id).id))
  )

  app.delete<{ Params: { id: string } }>("/api/sessions/:id/compaction", (req, reply) =>
    guard(reply, () => compaction.discard(requireSession(req.params.id).id))
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/context", (req, reply) =>
    guard(reply, async () => {
      const id = requireSession(req.params.id).id
      await sessions.refreshContext(id)
      return sessions.contextOf(id)
    })
  )

  app.post<{ Params: { id: string }; Body: { requestId: string; answers: Record<string, string> } }>(
    "/api/sessions/:id/answer",
    (req, reply) =>
      guard(reply, () => sessions.answerQuestion(requireSession(req.params.id).id, req.body.requestId, req.body.answers ?? {}))
  )

  app.post<{ Params: { id: string }; Body: { requestId: string; allow: boolean; message?: string } }>(
    "/api/sessions/:id/permission",
    (req, reply) =>
      guard(reply, () =>
        sessions.respondPermission(requireSession(req.params.id).id, req.body.requestId, Boolean(req.body.allow), req.body.message)
      )
  )

  app.patch<{ Params: { id: string }; Body: { name?: string; role?: string; model?: string | null; effort?: string | null } }>(
    "/api/sessions/:id",
    (req, reply) =>
      guard(reply, async () => {
        const s = requireSession(req.params.id)
        if (req.body.name !== undefined) {
          const name = sanitizeSessionName(req.body.name).toUpperCase()
          if (!name) throw new Error("El nombre no es válido")
          if (name.toLowerCase() !== s.name.toLowerCase()) assertNotReserved(name)
          if (nameTaken(db.listSessions(), s.projectId, name, s.id)) throw new Error(`Ya existe una sesión llamada ${name} en este proyecto`)
          await sessions.rename(s.id, name)
        }
        if (req.body.role !== undefined) sessions.update(s.id, { role: req.body.role.trim() })
        if (req.body.model !== undefined) await sessions.setModel(s.id, req.body.model || null)
        if (req.body.effort !== undefined) await sessions.setEffort(s.id, req.body.effort || null)
        return sessions.view(db.getSession(s.id)!)
      })
  )

  app.delete<{ Params: { id: string }; Querystring: { purge?: string } }>("/api/sessions/:id", (req, reply) =>
    guard(reply, async () => {
      if (req.query.purge) {
        // Eliminar definitivamente: solo sesiones ya archivadas.
        const s = db.getSession(req.params.id)
        if (!s) throw new Error("La sesión no existe")
        if (!s.archivedAt) throw new Error("Primero archivá la sesión")
        db.purgeSession(s.id)
        attachments.removeSession(s.id)
        deps.hub.broadcast({ type: "project", project: orchestration.projectView(db.getProject(s.projectId)!) })
        return { ok: true }
      }
      const s = requireSession(req.params.id)
      if (s.kind === "orchestrator") throw new Error("La orquestadora no se puede archivar sola: archivá el proyecto")
      await sessions.archive(s.id)
    })
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/restore", (req, reply) =>
    guard(reply, () => {
      const s = db.getSession(req.params.id)
      if (!s) throw new Error("La sesión no existe")
      if (nameTaken(db.listSessions(), s.projectId, s.name, s.id)) throw new Error(`Ya hay otra sesión llamada ${s.name} en el proyecto: renombrala antes de restaurar esta`)
      sessions.update(s.id, { archivedAt: null, status: "stopped" })
      sessions.refreshProcessName(s.id)
      return sessions.view(db.getSession(s.id)!)
    })
  )

  // ------------------------------------------------------------------ drafts

  // `force`: enviar igual una propuesta frenada por un login. Sin force y frenada, 409 con code "blocked_by_login".
  app.post<{ Params: { id: string }; Body: (DraftEdits & { name?: string; role?: string; force?: boolean }) | null }>(
    "/api/drafts/:id/send",
    async (req, reply) => {
      try {
        const { force, ...edits } = req.body ?? {}
        return reply.send(await (force === true ? orchestration.sendDraft(req.params.id, edits, false, { force: true }) : orchestration.sendDraft(req.params.id, edits)))
      } catch (err) {
        if (err instanceof LoginBlockedError) return reply.code(409).send({ error: err.message, code: BLOCKED_BY_LOGIN })
        return reply.code(400).send({ error: errorMessage(err) })
      }
    }
  )

  // El usuario dice que un pedido de login ya no hace falta.
  // Pedidos de secretos (request_secrets). El cuerpo de submit lleva los valores: nada lo registra ni lo repite, y desde un dispositivo remoto no existe.
  app.post<{ Params: { id: string }; Body: { values?: unknown } }>("/api/secret-requests/:id/submit", (req, reply) =>
    guard(reply, () => secretRequests.submit(req.params.id, req.body?.values))
  )
  app.post<{ Params: { id: string } }>("/api/secret-requests/:id/dismiss", (req, reply) => guard(reply, () => secretRequests.dismiss(req.params.id)))
  app.post<{ Params: { id: string } }>("/api/login-requests/:id/dismiss", (req, reply) => guard(reply, () => logins.dismiss(req.params.id)))

  app.post<{ Params: { id: string } }>("/api/drafts/:id/discard", (req, reply) =>
    guard(reply, () => orchestration.discardDraft(req.params.id))
  )

  app.patch<{ Params: { id: string }; Body: DraftEdits }>("/api/drafts/:id", (req, reply) =>
    guard(reply, () => orchestration.editDraft(req.params.id, req.body ?? {}))
  )

  // Planes aprobados: pausar, reanudar (retry repite el paso que se frenó, next sigue con el siguiente) y cancelar.
  app.post<{ Params: { id: string } }>("/api/drafts/:id/plan/pause", (req, reply) =>
    guard(reply, () => orchestration.plans.userPause(req.params.id))
  )

  app.post<{ Params: { id: string }; Body: { mode?: "retry" | "next" } | null }>("/api/drafts/:id/plan/resume", (req, reply) =>
    guard(reply, () => orchestration.plans.resume(req.params.id, req.body?.mode === "next" || req.body?.mode === "retry" ? req.body.mode : undefined))
  )

  app.post<{ Params: { id: string } }>("/api/drafts/:id/plan/cancel", (req, reply) =>
    guard(reply, () => orchestration.plans.cancel(req.params.id, "Lo cancelaste.", "user"))
  )

  // ----------------------------------------------------------------- reports

  app.post<{ Params: { id: string } }>("/api/reports/:id/dismiss", (req, reply) =>
    guard(reply, () => orchestration.dismissReport(req.params.id))
  )
}
