import { execFile } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import fastifyStatic from "@fastify/static"
import fastifyWebsocket from "@fastify/websocket"
import Fastify from "fastify"

import { Accounts } from "./accounts.ts"
import { snapshot } from "./api.ts"
import { AttachmentStore } from "./attachments.ts"
import { Compaction } from "./compaction.ts"
import { config, repoUrl, version } from "./config.ts"
import { missingClaudeMessage } from "./claude/bin.ts"
import { listLiveSessions, transcriptDir, type LiveSession } from "./claude/local.ts"
import { cleanRunRoot, runRootOf } from "./claude/run-files.ts"
import { Db, type SessionRecord } from "./db.ts"
import { desktopSummary } from "./desktop.ts"
import { cleanupWith } from "./dictation/cleanup.ts"
import { Dictation } from "./dictation/service.ts"
import { Apps } from "./apps.ts"
import { Editor } from "./editor.ts"
import { localOnly } from "./http.ts"
import { acquireLock, LockError } from "./lock.ts"
import { Restart, resumeSummary } from "./restart.ts"
import { sessionChoice } from "./shared/models.ts"
import type { ExternalSession } from "./shared/types.ts"
import { Hub } from "./hub.ts"
import { ModelCatalog, readCatalogs, writeCatalogs } from "./model-catalog.ts"
import { Terminals } from "./terminal/manager.ts"
import { Afk } from "./afk.ts"
import { UsageLimits } from "./limit.ts"
import { LoginWatch } from "./login-watch.ts"
import { Orchestration } from "./orchestration.ts"
import { orchestratorProtocol, workerProtocol } from "./prompts.ts"
import { SessionManager } from "./sessions.ts"
import { Overview } from "./overview.ts"
import { CliUsage } from "./cli-usage.ts"
import { Clis } from "./clis.ts"
import { UserTasks } from "./user-tasks.ts"
import { Logins } from "./logins.ts"
import { SecretRequests } from "./secret-requests.ts"
import { Environments } from "./environments.ts"
import { SkillMarket } from "./skill-market.ts"
import { Tools } from "./tools.ts"
import { registerRemoteHeaders } from "./remote/gate.ts"
import { applyPolicy } from "./remote/policy.ts"
import { createRemote } from "./remote/setup.ts"
import { registerRoutes } from "./routes.ts"
import { defaultRunner, locateTailscale, Tailscale } from "./tailscale.ts"

async function claudeVersion(): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)(config.claudeBin, ["--version"], { timeout: 15_000 })
    return stdout.trim().split(" ")[0] ?? null
  } catch {
    return null
  }
}

async function main() {
  const cliVersion = await claudeVersion()
  if (!cliVersion) {
    console.error(missingClaudeMessage(config.claudeBin))
    process.exit(1)
  }

  // Antes de abrir la base: dos servers sobre la misma carpeta de datos la pisarían.
  const startedAt = Date.now()
  const lock = await acquireLock(config.home, { pid: process.pid, port: config.port, startedAt })
  process.on("exit", () => lock.release())

  const db = new Db(path.join(config.home, "control-plane.db"))
  const hub = new Hub()
  const attachments = new AttachmentStore(db)
  const accounts = new Accounts(db)
  await accounts.ensureDefault()
  const baseUrl = `http://${config.host}:${config.port}`

  // El catálogo de modelos de cada cuenta, guardado: sirve apenas levanta el server (después se refresca).
  const metaFile = path.join(config.home, "meta.json")
  const savedModels = readCatalogs(metaFile)

  const launchFor = (s: SessionRecord) => {
    const project = db.getProject(s.projectId)
    if (!project) throw new Error("Proyecto inexistente")
    const all = db.listSessions().filter((x) => x.projectId === s.projectId)
    const orch = all.find((x) => x.kind === "orchestrator") ?? null
    const workers = all.filter((x) => x.kind === "worker")
    const account = accounts.forProject(s.projectId)
    return {
      protocol:
        s.kind === "orchestrator"
          ? orchestratorProtocol(project, s, workers)
          : workerProtocol(project, s, orch, workers.filter((w) => w.id !== s.id)),
      orchestratorCanEdit: project.settings.orchestratorCanEdit,
      ...sessionChoice(project.settings, s),
      env: accounts.env(account),
      bin: accounts.bin(account),
      accountId: account.id,
    }
  }

  // Sesiones vivas de Claude Code por cuenta (terminales y segundo plano), con una caché corta.
  const liveCache = new Map<string, { at: number; list: Promise<LiveSession[]> }>()
  const liveFor = (accountId: string) => {
    const hit = liveCache.get(accountId)
    if (hit && Date.now() - hit.at < 5000) return hit.list
    const a = accounts.get(accountId) ?? accounts.defaultAccount()
    const list = listLiveSessions({ bin: accounts.bin(a), env: accounts.env(a), configDir: accounts.dir(a) })
    liveCache.set(accountId, { at: Date.now(), list })
    return list
  }
  // Los archivos con los tokens de cada lanzamiento (0600, ver claude/run-files.ts): ninguna sesión corre
  // todavía, así que lo que haya quedado de antes (un corte, un proceso que no pudo limpiar) sobra.
  const runRoot = runRootOf(config.home)
  cleanRunRoot(runRoot)
  const asExternal = (l: LiveSession): ExternalSession => ({ pid: l.pid ?? null, kind: l.kind === "background" ? "background" : "interactive", id: l.id ?? null })

  const sessions = new SessionManager({
    db,
    hub,
    attachments,
    mcpUrlFor: (token) => `${baseUrl}/mcp/${token}`,
    hookUrlFor: (token) => `${baseUrl}/hooks/${token}`,
    runRoot,
    launchFor,
    accountIdFor: (s) => accounts.forProject(s.projectId).id,
    liveElsewhere: async (s) => {
      liveCache.delete(accounts.forProject(s.projectId).id)
      const live = (await liveFor(accounts.forProject(s.projectId).id)).find((l) => l.sessionId === s.claudeSessionId)
      return live ? asExternal(live) : null
    },
    meta: {
      version,
      repoUrl,
      claudeVersion: cliVersion,
      models: savedModels,
      account: null,
      homeDir: os.homedir(),
    },
  })

  // Comandos por cuenta, guardados para autocompletar aunque no haya sesiones corriendo.
  const commandsFile = path.join(config.home, "commands.json")
  let savedCommands: Record<string, unknown> = {}
  try {
    const raw = JSON.parse(fs.readFileSync(commandsFile, "utf8")) as unknown
    // Formato viejo (una lista sola): es de la cuenta por defecto.
    savedCommands = Array.isArray(raw) ? { [accounts.defaultAccount().id]: raw } : ((raw as Record<string, unknown>) ?? {})
    sessions.seedCommands(savedCommands as Record<string, never[]>)
  } catch {
    // primera vez: se completa cuando arranque una sesión
  }
  sessions.on("commands", (accountId, list) => {
    savedCommands = { ...savedCommands, [accountId]: list }
    try {
      fs.writeFileSync(commandsFile, JSON.stringify(savedCommands))
    } catch {
      // no es grave
    }
  })
  sessions.on("meta", (meta) => {
    try {
      writeCatalogs(metaFile, meta.models)
    } catch {
      // no es grave: se vuelve a completar en el próximo arranque
    }
  })
  sessions.on("account_info", (accountId, info) => {
    accounts.rememberAuth(accountId, info)
    const a = accounts.get(accountId)
    if (a) hub.broadcast({ type: "account", account: accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id)) })
  })
  const catalogs = new ModelCatalog({ accounts, sessions, cwd: config.home })
  // El login de cada cuenta se consulta en segundo plano al arrancar, y con él, sus modelos.
  for (const a of accounts.list()) {
    void accounts.authStatus(a).then(() => {
      hub.broadcast({ type: "account", account: accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id)) })
      return catalogs.refresh(a.id)
    })
  }

  // Cada tanto se mira qué conversaciones del dashboard están abiertas en una terminal, para avisarlo.
  const refreshExternal = async () => {
    const candidates = db.listSessions().filter((s) => !s.archivedAt && s.startedOnce && !sessions.isRunning(s.id))
    const found = new Map<string, ExternalSession>()
    const byAccount = new Map<string, SessionRecord[]>()
    for (const s of candidates) {
      const id = accounts.forProject(s.projectId).id
      byAccount.set(id, [...(byAccount.get(id) ?? []), s])
    }
    for (const [accountId, list] of byAccount) {
      const live = await liveFor(accountId).catch(() => [] as LiveSession[])
      for (const s of list) {
        const hit = live.find((l) => l.sessionId === s.claudeSessionId)
        if (hit) found.set(s.id, asExternal(hit))
      }
    }
    sessions.setExternal(found)
  }
  void refreshExternal()
  const externalTimer = setInterval(() => void refreshExternal().catch(() => {}), 45_000)
  externalTimer.unref()

  const orchestration = new Orchestration(db, hub, sessions, accounts)
  const afk = new Afk({ db, hub, sessions, orchestration })
  // El límite de uso (5 h, semanal, tope de gasto): retiene lo que se manda a una cuenta sin uso y retoma las sesiones cortadas al renovarse.
  const limits = new UsageLimits({
    db,
    hub,
    sessions,
    orchestration,
    broadcastAccount: (id) => {
      const a = accounts.get(id)
      if (a) hub.broadcast({ type: "account", account: accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id)) })
    },
    accountName: (id) => accounts.get(id)?.name ?? "de siempre",
    // Solo para las pruebas de punta a punta (scripts/ux/e2e-limite.mjs): los tiempos de verdad son de minutos.
    loginExpired: (id) => accounts.expiredInfo(id) !== null,
    adoptLogin: (sessionId): boolean => loginWatch.adopt(sessionId),
    ...(process.env.CONTROL_PLANE_LIMIT_FAST === "1" ? { sweepMs: 400, gapMs: 300, announceMs: 300, marginMs: 300, retryMs: 3000, probeMs: 700 } : {}),
  })
  // Claude Code perdió el login de una cuenta: la deja vencida, frena a sus sesiones y las retoma cuando vuelve (ver login-watch.ts).
  const loginWatch = new LoginWatch({
    db,
    hub,
    sessions,
    orchestration,
    accounts,
    broadcastAccount: (id) => {
      const a = accounts.get(id)
      if (a) hub.broadcast({ type: "account", account: accounts.view(a, sessions.usageFor(a.id), sessions.limitFor(a.id)) })
    },
    resumeEnabled: (): boolean => limits.settings().resumeOnRenewal,
    onRestored: (id) => {
      limits.onLoginBack(id)
      void catalogs.refresh(id)
    },
    ...(process.env.CONTROL_PLANE_LIMIT_FAST === "1" ? { pollMs: 400, gapMs: 300 } : {}),
  })
  const compaction = new Compaction({
    db,
    hub,
    sessions,
    launchFor: (s) => {
      const l = launchFor(s)
      return { bin: l.bin, env: l.env, model: sessions.view(s).currentModel ?? l.model }
    },
  })
  const tools = new Tools({ db, sessions, accounts, home: config.home })
  const skillMarket = new SkillMarket({ db, accounts, tools, home: config.home })
  // Qué usan tus sesiones: los transcripts de todas las cuentas (también las de la terminal).
  const usage = new CliUsage({
    dirs: () => {
      const names = new Map(db.listProjects().map((p) => [path.basename(transcriptDir(p.repoPath)), p.name]))
      return accounts.list().flatMap((a) => {
        const root = path.join(accounts.dir(a), "projects")
        let dirs: string[] = []
        try {
          dirs = fs.readdirSync(root)
        } catch {
          return []
        }
        return dirs.map((d) => ({ dir: path.join(root, d), label: names.get(d) ?? d.replace(/^-home-[^-]+-(projects-)?|^-Users-[^-]+-(projects-)?/, "") }))
      })
    },
  })
  const clis = new Clis({ onChange: () => hub.broadcast({ type: "clis_changed" }), usage })
  const tasks = new UserTasks({ db, hub, sessions, clis, accounts })
  // Los logins que piden las sesiones o que frenan propuestas, con el sondeo que los renueva.
  const logins = new Logins({ db, hub, sessions, clis, accounts, tasks, orchestration })
  // Los secretos que piden las sesiones: el usuario los carga en una tarjeta y van a sus destinos sin pasar por la conversación.
  const secretRequests = new SecretRequests({ db, hub, sessions })
  // Un login de Claude Code que termina (bien o mal): se consulta de nuevo la cuenta y, si volvió, las sesiones frenadas siguen.
  clis.onLoginDone((job) => void loginWatch.onLoginJob(job))
  // Con un login nuevo puede cambiar qué modelos ofrece la cuenta.
  clis.onLoginDone((job) => {
    if (job.cliId === "claude" && job.accountId && job.status === "done") void catalogs.refresh(job.accountId)
  })
  // Los entornos toman la URL de su app levantada; si la app se borra, quedan con la suya.
  const apps: Apps = new Apps({ db, hub, home: config.home, onRemove: (a) => environments.appRemoved(a.projectId) })
  const appView = (id: string) => {
    const a = db.getApp(id)
    return a ? apps.view(a) : null
  }
  const environments = new Environments({ db, hub, sessions, app: appView })
  const dictation = new Dictation({ home: config.home, db, childScript: config.dictationChild, onChange: (status) => hub.broadcast({ type: "dictation", status }) })
  const deps = { db, hub, sessions, catalogs, orchestration, afk, attachments, accounts, compaction, tools, overview: new Overview(db), skillMarket, clis, tasks, logins, secretRequests, environments, editor: new Editor({ home: config.home }), apps, dictation }
  // `remote` se crea más abajo: se lee recién al armar cada resumen.
  hub.setSummary(() => desktopSummary({ ...deps, remote: () => remote.control.active }))

  // El listener remoto (solo mientras el acceso remoto está activo) reusa el handler de este Fastify.
  let requestHandler: http.RequestListener | null = null
  const app = Fastify({
    logger: false,
    // Los adjuntos viajan en base64 dentro del JSON: el límite cubre archivos de hasta 30 MB.
    bodyLimit: 45 * 1024 * 1024,
    serverFactory: (handler) => {
      requestHandler = handler as http.RequestListener
      return http.createServer(handler as http.RequestListener)
    },
  })
  const tailscale = new Tailscale({ run: defaultRunner, locate: () => locateTailscale(), mainPort: config.port })
  const remote = createRemote({
    app,
    handler: () => requestHandler!,
    db,
    hub,
    tailscale,
    mainPort: config.port,
    localPort: config.remotePort,
    snapshot: () => snapshot(deps),
    pendingPermission: (sid, rid) => sessions.pendingPermission(sid, rid),
  })

  // Lo que entra por el listener remoto pasa por la puerta de remote/gate.ts; el resto, por el chequeo local de siempre.
  localOnly(app, config.port, config.devOrigins, { isRemote: remote.isRemote, gate: remote.gate })
  registerRemoteHeaders(app, remote.isRemote)
  // Antes de registrar las rutas: cada una lleva su nivel de acceso remoto en config.remote.
  applyPolicy(app)

  // El tope por mensaje: holgado para un pegado en la terminal; el audio del dictado llega en pedazos chicos.
  await app.register(fastifyWebsocket, { options: { maxPayload: 8 * 1024 * 1024 } })
  const terminals = new Terminals({ sessionAlive: (id) => !!db.getSession(id) && !db.getSession(id)!.archivedAt })
  const restart = new Restart({ home: config.home, version, sessions, hub, apps })
  // Cada ruta del server, en un solo lugar (routes.ts): así se pueden enumerar y clasificar (remote/policy.ts).
  registerRoutes(app, {
    ...deps,
    isRemote: remote.isRemote,
    health: { version, port: config.port, startedAt, launchId: config.launchId },
    resuming: () => restart.resuming,
    restart,
    shutdownToken: config.shutdownToken,
    onShutdown: () => void shutdown("desktop"),
    terminals,
    dictationCleanup: cleanupWith({ accounts, blocking: (s) => limits.blocking(s), cwd: path.join(config.home, "dictation-claude") }),
    port: config.port,
    devOrigins: config.devOrigins,
    production: config.production,
    hello: () => ({ type: "hello", snapshot: snapshot(deps) }),
    remote: remote.routes,
    ws: remote.ws,
  })

  if (fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, { root: config.webDist })
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api") && !req.url.startsWith("/mcp")) {
        return reply.sendFile("index.html")
      }
      return reply.code(404).send({ error: "no encontrado" })
    })
  } else if (config.production) {
    console.warn("No encontré web/dist: corré `npm run build` para servir el dashboard.")
  }

  // El apagado va antes de escuchar: la ruta de escritorio y las señales lo comparten.
  let closing = false
  const shutdown = async (signal: string) => {
    if (closing) return
    closing = true
    console.log(`\n${signal}: cerrando sesiones…`)
    // Si la app pidió reiniciar para actualizar, anota qué sesiones retomar antes de cerrarlas.
    const saved = restart.onShutdown()
    if (saved) console.log(`Guardé ${saved.sessions.length} sesiones${saved.apps?.length ? ` y ${saved.apps.length} apps` : ""} para retomar al volver.`)
    // Las apps levantadas desde el dashboard se bajan ordenadas (su comando de bajar, o SIGTERM y SIGKILL).
    await apps.shutdown().catch(() => {})
    orchestration.dispose()
    limits.dispose()
    loginWatch.dispose()
    afk.dispose()
    compaction.dispose()
    clis.dispose()
    tasks.dispose()
    logins.dispose()
    // Corta una descarga (queda para retomar) y mata al motor de voz.
    await dictation.close().catch(() => {})
    hub.dispose()
    // El acceso remoto primero: nadie entra mientras se cierra lo demás (y `enabled` queda guardado para el próximo arranque).
    await remote.control.shutdown().catch(() => {})
    await terminals.closeAll().catch(() => {})
    await sessions.shutdown().catch(() => {})
    await app.close().catch(() => {})
    db.close()
    lock.release()
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown("SIGINT"))
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  // Ctrl+Break es lo más parecido a SIGTERM que hay en Windows.
  if (process.platform === "win32") process.on("SIGBREAK", () => void shutdown("SIGBREAK"))

  await app.listen({ host: config.host, port: config.port })
  // Si el acceso remoto quedó prendido, se retoma ahora (un problema con Tailscale no frena el arranque).
  void remote.control.reconcile()
  const ui = config.production || fs.existsSync(config.webDist) ? baseUrl : "http://localhost:4701"
  console.log(`control-plane ${version} · Claude Code ${cliVersion}`)
  console.log(`Dashboard: ${config.production ? baseUrl : ui}`)
  console.log(`Datos: ${config.home}`)
  // Las que un /clear de antes de 0.4.3 dejó apuntando a una conversación que no existe.
  for (const r of sessions.repairConversations()) console.log(`Recuperé la conversación de ${r.name}: ${r.from} → ${r.to}.`)
  // Las sesiones que estaban vivas antes de reiniciar para actualizar.
  void restart
    .resumePending()
    .then((outcome) => {
      const line = resumeSummary(outcome)
      if (line) console.log(line)
    })
    // Después de retomar las sesiones: los planes que se cortaron entre un paso y el siguiente siguen.
    .finally(() => orchestration.plans.recover())
  // Lo que esperaba el uso se retoma si ya se renovó (la app pudo estar cerrada), sin esperar a que termine el reinicio de arriba.
  limits.start()
  loginWatch.start()
}

main().catch((err) => {
  console.error(err instanceof LockError ? err.message : err)
  process.exit(1)
})
