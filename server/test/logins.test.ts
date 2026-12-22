import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it, mock } from "node:test"

import { AFK_HEADER } from "../src/afk.ts"
import { Clis, type CliSpec } from "../src/clis.ts"
import { Db, defaultSettings, type SessionRecord } from "../src/db.ts"
import type { Hub } from "../src/hub.ts"
import { BLOCKED_BY_LOGIN, LoginBlockedError, Logins } from "../src/logins.ts"
import { fingerprintNotice } from "../src/fingerprint.ts"
import { toolHashes } from "../src/mcp.ts"
import { Orchestration } from "../src/orchestration.ts"
import type { SendOptions, SessionManager } from "../src/sessions.ts"
import type { CliAuthState, ModelOption, ServerMessage, SessionStatus, TimelineEvent } from "../src/shared/types.ts"
import { UserTasks } from "../src/user-tasks.ts"

const MODELS: ModelOption[] = [{ value: "sonnet", label: "Sonnet 5.5", efforts: ["low", "medium", "high"], resolved: "claude-sonnet-5-5" }]

class FakeHub {
  messages: ServerMessage[] = []
  broadcast(msg: ServerMessage) {
    this.messages.push(msg)
  }
  drafts(id: string) {
    return this.messages.flatMap((m) => (m.type === "draft" && m.draft.id === id ? [m.draft] : []))
  }
  requests(id: string) {
    return this.messages.flatMap((m) => (m.type === "login_request" && m.request.id === id ? [m.request] : []))
  }
}

class FakeSessions extends EventEmitter {
  statuses = new Map<string, SessionStatus>()
  sent: { id: string; text: string; opts: SendOptions }[] = []
  events: { id: string; event: TimelineEvent }[] = []
  meta = { models: { acc: MODELS } }
  db: Db
  constructor(db: Db) {
    super()
    this.db = db
  }
  statusOf(id: string): SessionStatus {
    return this.statuses.get(id) ?? "idle"
  }
  async send(id: string, text: string, opts: SendOptions) {
    this.sent.push({ id, text, opts })
    return { id: this.sent.length, sessionId: id, ts: Date.now(), event: opts.event ?? { kind: "notice", level: "info", text } }
  }
  update(id: string, patch: Partial<SessionRecord>) {
    this.db.updateSession(id, patch)
  }
  async clearConversation() {}
  async start() {}
  async setModel(id: string, model: string | null) {
    this.db.updateSession(id, { model })
  }
  async setEffort(id: string, effort: string | null) {
    this.db.updateSession(id, { effort })
  }
  addEvent(id: string, event: TimelineEvent) {
    this.events.push({ id, event })
  }
  toWorker(id: string) {
    return this.sent.filter((s) => s.id === id)
  }
}

let counter = 0
function session(projectId: string, name: string, kind: "worker" | "orchestrator"): SessionRecord {
  counter++
  return {
    id: `s_${name.toLowerCase()}_${counter}`, projectId, kind, name, processName: name, role: "", claudeSessionId: `uuid-${counter}`, startedOnce: true,
    mcpToken: `tok-${name}-${counter}`, model: null, effort: null, worktree: false, cwd: "/tmp", status: "idle", taskTitle: null, taskState: "none",
    lastActivity: null, lastActivityAt: null, costUsd: 0, costByModel: {}, tokens: null, context: null, createdAt: Date.now(), archivedAt: null,
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Deja pasar lo asíncrono que ya está en curso (incluye lanzar un proceso, que no es instantáneo). */
const flush = () => sleep(120)
/** Espera hasta que se cumpla algo (consultar un CLI lanza procesos). */
async function until(cond: () => boolean, what: string, ms = 4000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) assert.fail(`no pasó: ${what}`)
    await sleep(10)
  }
}

/** Un catálogo con dos CLIs (cuyo estado manejan las pruebas) y uno sin login. `ghx` tiene dos credenciales. */
function catalog(state: Record<string, CliAuthState>, calls: string[] = []): CliSpec[] {
  const check = (key: string) => async () => {
    calls.push(key)
    return { state: state[key] ?? "logged_out", account: state[key] === "ok" ? "camilo" : null }
  }
  const base = { description: "", category: "x", bins: ["node"], docs: "", install: {} }
  return [
    { ...base, id: "ghx", name: "GitHub CLI", auth: [{ label: null, check: check("ghx"), login: ["auth", "login"] }] },
    { ...base, id: "gcx", name: "Google Cloud CLI", auth: [{ label: "Tu usuario", check: check("gcx0"), login: ["auth", "login"] }, { label: "Credenciales de aplicación", check: check("gcx1"), login: ["auth", "adc"] }] },
    { ...base, id: "psqlx", name: "psql", auth: [{ label: null, check: check("psqlx"), terminalLogin: "psql" }] },
    { ...base, id: "gone", name: "CLI ausente", bins: ["cp-no-such-binary-xyz"], auth: [{ label: null, check: check("gone"), login: ["login"] }] },
    { ...base, id: "nologin", name: "Sin login", auth: [{ label: null, check: check("nologin") }] },
    { ...base, id: "nocreds", name: "Sin credenciales" },
  ]
}

describe("logins: pedidos desde el chat y propuestas frenadas", () => {
  let dir: string
  let db: Db
  let hub: FakeHub
  let sessions: FakeSessions
  let orch: Orchestration
  let clis: Clis
  let tasks: UserTasks
  let logins: Logins
  let orq: SessionRecord
  let w: SessionRecord
  let state: Record<string, CliAuthState>
  let claude: CliAuthState
  let calls: string[]
  const projectId = "p1"

  const boot = (pollMs = 30_000) => {
    hub = new FakeHub()
    sessions = new FakeSessions(db)
    orch = new Orchestration(db, hub as unknown as Hub, sessions as unknown as SessionManager)
    orch.plans.graceMs = 0
    clis = new Clis({ catalog: catalog(state, calls) })
    tasks = new UserTasks({ db, hub: hub as unknown as Hub, sessions: sessions as unknown as SessionManager, clis })
    const accounts = {
      forProject: () => ({ id: "acc1", name: "Principal" }),
      loginState: async () => claude,
      cachedAuth: () => ({ loggedIn: claude === "ok", email: "yo@example.com" }),
    }
    logins = new Logins({ db, hub: hub as unknown as Hub, sessions: sessions as unknown as SessionManager, clis, accounts: accounts as never, tasks, orchestration: orch, pollMs })
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-logins-"))
    db = new Db(path.join(dir, "test.db"))
    db.insertProject({ id: projectId, name: "Demo", repoPath: "/tmp", settings: { ...defaultSettings, batchWindowSec: 0.05 }, accountId: "acc", createdAt: Date.now(), archivedAt: null })
    orq = session(projectId, "ORQ", "orchestrator")
    w = session(projectId, "BACKEND", "worker")
    db.insertSession(orq)
    db.insertSession(w)
    state = {}
    claude = "logged_out"
    calls = []
    boot()
  })

  afterEach(() => {
    mock.timers.reset()
    logins.dispose()
    tasks.dispose()
    clis.dispose()
    orch.dispose()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const setAfk = () => db.updateProject(projectId, { afk: { since: Date.now(), until: null, budgetUsd: null, spentAtStart: 0 } })
  const propose = async (needs: { cli: string; credential?: number }[], extra: { hold?: boolean } = {}) => {
    const text = orch.proposePrompt(orq, { session: w.name, title: "Deploy", prompt: "Hacé el deploy", model: "sonnet", effort: "medium", needsLogin: await logins.needs(projectId, needs), ...extra })
    return /d_\w+/.exec(text)![0]
  }

  describe("validación", () => {
    it("el CLI tiene que estar en el catálogo, tener esa credencial y tener login; claude siempre vale", () => {
      assert.throws(() => logins.resolveNeed({ cli: "nope" }), /no está en el catálogo/)
      assert.throws(() => logins.resolveNeed({ cli: "" }), /Falta el CLI/)
      assert.throws(() => logins.resolveNeed({ cli: "ghx", credential: 3 }), /no tiene la credencial 3/)
      assert.throws(() => logins.resolveNeed({ cli: "nocreds" }), /no tiene la credencial 0/)
      assert.throws(() => logins.resolveNeed({ cli: "nologin" }), /no tiene un login/)
      assert.deepEqual(logins.resolveNeed({ cli: "ghx" }), { cli: "ghx", credential: 0 })
      assert.deepEqual(logins.resolveNeed({ cli: "gcx", credential: 1 }), { cli: "gcx", credential: 1 })
      // Con terminalLogin también se puede pedir (el usuario lo hace en una terminal).
      assert.deepEqual(logins.resolveNeed({ cli: "psqlx" }), { cli: "psqlx", credential: 0 })
      assert.deepEqual(logins.resolveNeed({ cli: "claude", credential: 5 }), { cli: "claude", credential: 0 })
    })

    it("needsLogin valida igual y no admite más de 4", async () => {
      await assert.rejects(logins.needs(projectId, [{ cli: "nope" }]), /catálogo/)
      await assert.rejects(logins.needs(projectId, Array.from({ length: 5 }, () => ({ cli: "ghx" }))), /hasta 4/)
      assert.deepEqual(await logins.needs(projectId, [{ cli: "ghx" }, { cli: "ghx" }]), [{ cli: "ghx", credential: 0 }])
    })

    it("create_user_task acepta cli claude", () => {
      const { task } = tasks.create(projectId, { title: "Loguear Claude Code en la cuenta del proyecto", steps: ["Reautenticá"], cli: { id: "claude" } }, w)
      assert.deepEqual(task.cli, { id: "claude", credential: 0 })
    })
  })

  describe("pedidos (request_login)", () => {
    it("crea el pedido con su id lr_, lo emite y lo deja en el snapshot", async () => {
      const text = await logins.request(w, { cli: "ghx", why: "para el deploy" })
      const id = /lr_\w+/.exec(text)![0]
      assert.match(text, /GitHub CLI/)
      assert.match(text, /Cuando quede logueado te aviso/)
      const r = hub.requests(id).at(-1)!
      assert.deepEqual([r.status, r.need, r.sessionId, r.why, r.doneAt], ["pending", { cli: "ghx", credential: 0 }, w.id, "para el deploy", null])
      assert.deepEqual([r.state.name, r.state.state, r.state.accountId], ["GitHub CLI", "logged_out", null])
      assert.deepEqual(logins.list().map((x) => x.id), [id])
    })

    it("avisa como una tarea nueva: toast con el sonido de tarea, que lleva al chat de quien pidió", async () => {
      await logins.request(w, { cli: "ghx" })
      const toasts = hub.messages.filter((m) => m.type === "toast" && m.event === "task")
      assert.equal(toasts.length, 1)
      const t = toasts[0] as { title: string; body: string; sessionId: string; projectId: string; open?: string }
      assert.deepEqual([t.title, t.body, t.sessionId, t.projectId, t.open], [`${w.name} te pide un login`, "GitHub CLI", w.id, projectId, undefined])
      // Un pedido repetido (el mismo login) no vuelve a avisar.
      await logins.request(orq, { cli: "ghx" })
      assert.equal(hub.messages.filter((m) => m.type === "toast" && m.event === "task").length, 1)
    })

    it("si ya está logueado no crea nada y lo dice", async () => {
      state.ghx = "ok"
      const text = await logins.request(w, { cli: "ghx" })
      assert.match(text, /ya está logueado como camilo/)
      assert.equal(db.listLoginRequests().length, 0)
    })

    it("claude: el pedido trae la cuenta del proyecto", async () => {
      const text = await logins.request(w, { cli: "claude" })
      const r = hub.requests(/lr_\w+/.exec(text)![0]).at(-1)!
      assert.deepEqual([r.state.name, r.state.accountId, r.state.state], ["Claude Code (Principal)", "acc1", "logged_out"])
    })

    it("un CLI con varias credenciales muestra cuál; un pedido de otra credencial es otro pedido", async () => {
      const a = /lr_\w+/.exec(await logins.request(w, { cli: "gcx", credential: 0 }))![0]
      const b = /lr_\w+/.exec(await logins.request(w, { cli: "gcx", credential: 1 }))![0]
      assert.notEqual(a, b)
      assert.equal(hub.requests(b).at(-1)!.state.label, "Credenciales de aplicación")
    })

    it("si el proyecto ya tiene uno pendiente para lo mismo, lo reusa y devuelve ese id", async () => {
      const first = /lr_\w+/.exec(await logins.request(w, { cli: "ghx" }))![0]
      const text = await logins.request(orq, { cli: "ghx" })
      assert.match(text, new RegExp(`Ya hay un pedido de login para eso: ${first}`))
      assert.equal(db.listLoginRequests().length, 1)
      // Las dos sesiones se enteran cuando se loguea.
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      assert.deepEqual([...new Set(sessions.sent.map((s) => s.id))].sort(), [orq.id, w.id].sort())
    })

    it("cuando el login pasa a ok: el pedido queda done y la sesión recibe un solo aviso", async () => {
      const id = /lr_\w+/.exec(await logins.request(w, { cli: "ghx" }))![0]
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      const r = db.getLoginRequest(id)!
      assert.equal(r.status, "done")
      assert.ok(r.doneAt)
      assert.equal(hub.requests(id).at(-1)!.status, "done")
      const told = sessions.toWorker(w.id)
      assert.equal(told.length, 1)
      assert.match(told[0]!.text, new RegExp(`el pedido ${id} está listo`))
      assert.equal(told[0]!.opts.origin, "control")
    })

    it("si el usuario lo descarta, queda dismissed y la sesión recibe una nota corta", async () => {
      const id = /lr_\w+/.exec(await logins.request(w, { cli: "ghx" }))![0]
      const r = logins.dismiss(id)
      await flush()
      assert.equal(r.status, "dismissed")
      assert.match(sessions.toWorker(w.id)[0]!.text, /descartó el pedido de login/)
      // Después, loguearse no lo reabre ni avisa de nuevo.
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      assert.equal(db.getLoginRequest(id)!.status, "dismissed")
      assert.equal(sessions.toWorker(w.id).length, 1)
      assert.throws(() => logins.dismiss("lr_nope"), /No existe/)
    })

    it("lo que quedó logueado antes de pedir no cierra un pedido nuevo con una lectura vieja", async () => {
      // Una lectura "ok" de hace rato, y el login se vence: el pedido nuevo mira de nuevo antes de crearse.
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      state.ghx = "expired"
      const id = /lr_\w+/.exec(await logins.request(w, { cli: "ghx" }))![0]
      await flush()
      assert.equal(db.getLoginRequest(id)!.status, "pending")
      assert.equal(hub.requests(id).at(-1)!.state.state, "expired")
    })
  })

  describe("propuestas frenadas", () => {
    it("una propuesta con needsLogin queda frenada: blockedBy con nombre y estado, y la respuesta lo dice", async () => {
      state.ghx = "logged_out"
      const text = orch.proposePrompt(orq, { session: w.name, title: "Deploy", prompt: "p", model: "sonnet", effort: "medium", needsLogin: await logins.needs(projectId, [{ cli: "ghx" }, { cli: "claude" }]) })
      assert.match(text, /⛔ Frenada: falta loguear GitHub CLI \(sin login\), Claude Code \(Principal\) \(sin login\)/)
      const d = db.getDraft(/d_\w+/.exec(text)![0])!
      assert.deepEqual(d.needsLogin, [{ cli: "ghx", credential: 0 }, { cli: "claude", credential: 0 }])
      assert.deepEqual(d.blockedBy.map((b) => [b.cli, b.name, b.state]), [["ghx", "GitHub CLI", "logged_out"], ["claude", "Claude Code (Principal)", "logged_out"]])
      assert.equal(hub.drafts(d.id).at(-1)!.blockedBy.length, 2)
      // La orquestadora ve el motivo en su lista.
      assert.match(orch.listProposals(projectId), /frenada: falta loguear GitHub CLI/)
    })

    it("unknown también frena; ok no", async () => {
      state.ghx = "unknown"
      const a = await propose([{ cli: "ghx" }])
      assert.equal(db.getDraft(a)!.blockedBy[0]!.state, "unknown")
      state.ghx = "ok"
      const b = await propose([{ cli: "ghx" }])
      assert.deepEqual(db.getDraft(b)!.blockedBy, [])
      assert.deepEqual(db.getDraft(b)!.needsLogin, [{ cli: "ghx", credential: 0 }])
    })

    it("sin force no sale (409 blocked_by_login); con force sale", async () => {
      const id = await propose([{ cli: "ghx" }])
      orch.closeReview(projectId)
      assert.equal(db.getDraft(id)!.state, "ready")
      await assert.rejects(orch.sendDraft(id, {}), (err) => err instanceof LoginBlockedError && err.code === BLOCKED_BY_LOGIN && /Falta loguear GitHub CLI/.test(err.message))
      assert.equal(db.getDraft(id)!.state, "ready")
      assert.equal(sessions.toWorker(w.id).length, 0)
      const sent = await orch.sendDraft(id, {}, false, { force: true })
      assert.equal(sent.state, "sent")
      assert.equal(sent.sentBy, "user")
      assert.equal(sessions.toWorker(w.id).length, 1)
    })

    it("antes de enviar se vuelve a mirar el login: si ya se logueó, sale sin force", async () => {
      const id = await propose([{ cli: "ghx" }])
      orch.closeReview(projectId)
      state.ghx = "ok"
      assert.equal((await orch.sendDraft(id, {})).state, "sent")
    })

    it("el AFK nunca la fuerza, ni con force", async () => {
      const id = await propose([{ cli: "ghx" }])
      orch.closeReview(projectId)
      await assert.rejects(orch.sendDraft(id, {}, true, { force: true }), LoginBlockedError)
    })

    it("en AFK saltea la frenada, sale la libre, y cuando se libera sale sola por el camino del AFK", async () => {
      setAfk()
      const blocked = await propose([{ cli: "ghx" }])
      const free = orch.proposePrompt(orq, { session: w.name, title: "Otra", prompt: "otra cosa", model: "sonnet", effort: "medium" })
      const freeId = /d_\w+/.exec(free)![0]
      orch.closeReview(projectId)
      await flush()
      assert.equal(db.getDraft(freeId)!.state, "sent")
      assert.equal(db.getDraft(freeId)!.sentBy, "afk")
      assert.equal(db.getDraft(blocked)!.state, "ready")
      assert.equal(db.getDraft(blocked)!.sentBy, null)
      // No avisa de "esperando tu aprobación": lo que la frena es el login.
      const toasts = hub.messages.filter((m) => m.type === "toast" && m.event === "proposals")
      assert.deepEqual(toasts.map((t) => (t as { title: string }).title), ["Una propuesta espera que te loguees"])
      // Se loguea: no hace falta que la orquestadora termine otro turno.
      const before = sessions.sent.length
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await until(() => db.getDraft(blocked)!.state === "sent", "sale sola al liberarse")
      const d = db.getDraft(blocked)!
      assert.deepEqual([d.state, d.sentBy, d.blockedBy], ["sent", "afk", []])
      assert.equal(sessions.sent.length, before + 1)
      assert.ok(sessions.sent.at(-1)!.text.startsWith(AFK_HEADER))
    })

    it("en AFK avisa que esperan un login (no que esperan tu aprobación)", async () => {
      setAfk()
      await propose([{ cli: "ghx" }])
      orch.closeReview(projectId)
      const toasts = hub.messages.filter((m) => m.type === "toast" && m.event === "proposals")
      assert.equal(toasts.length, 1)
      assert.match((toasts[0] as { title: string }).title, /espera que te loguees/)
    })

    it("una que ya estaba lista antes de prender el AFK no sale sola al loguearse: la aprueba el usuario", async () => {
      const id = await propose([{ cli: "ghx" }])
      orch.closeReview(projectId)
      await sleep(5)
      setAfk()
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      assert.equal(db.getDraft(id)!.state, "ready")
    })

    it("si el AFK ya intentó mandarla y falló, no la reintenta cada vez que el login va y viene", async () => {
      setAfk()
      const id = await propose([{ cli: "ghx" }])
      orch.closeReview(projectId)
      sessions.send = async () => {
        throw new Error("sin sesión")
      }
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await until(() => hub.messages.some((m) => m.type === "toast" && /No se pudo enviar sola/.test(m.title)), "avisa que no pudo")
      assert.equal(db.getDraft(id)!.state, "ready")
      const toasts = () => hub.messages.filter((m) => m.type === "toast" && /No se pudo enviar sola/.test(m.title)).length
      state.ghx = "unknown"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      assert.equal(toasts(), 1)
    })

    it("en AFK una con hold no sale sola cuando se libera", async () => {
      setAfk()
      const id = await propose([{ cli: "ghx" }], { hold: true })
      orch.closeReview(projectId)
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      assert.equal(db.getDraft(id)!.state, "ready")
    })

    it("sin AFK, al liberarse se re-emite con blockedBy vacío y no se envía sola", async () => {
      const id = await propose([{ cli: "ghx" }])
      orch.closeReview(projectId)
      assert.equal(hub.drafts(id).at(-1)!.blockedBy.length, 1)
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      assert.deepEqual(hub.drafts(id).at(-1)!.blockedBy, [])
      assert.equal(db.getDraft(id)!.state, "ready")
      // Y si se vuelve a desloguear, vuelve a frenarse.
      state.ghx = "expired"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      assert.equal(hub.drafts(id).at(-1)!.blockedBy[0]!.state, "expired")
    })

    it("la compuerta de la cola no se toca: con resultados sin leer, liberarse el login no la manda", async () => {
      setAfk()
      const id = await propose([{ cli: "ghx" }])
      // Llega un resultado: la propuesta sigue en preparación y la cola retenida.
      db.insertReport({ id: "r1", projectId, sessionId: w.id, taskTitle: null, status: "done", summary: "x", details: null, state: "queued", createdAt: Date.now(), deliveredAt: null, reviewedAt: null })
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      await flush()
      assert.equal(db.getDraft(id)!.state, "staged")
      assert.equal(sessions.toWorker(w.id).length, 0)
      // Recién al cerrarse la revisión (cola vacía) sale por el camino de siempre.
      db.updateReport("r1", { state: "reviewed" })
      orch.closeReview(projectId)
      await until(() => db.getDraft(id)!.state === "sent", "sale al cerrarse la revisión")
    })

    it("update_proposal cambia needsLogin (y [] la libera); una enviada ya no está frenada", async () => {
      const id = await propose([{ cli: "ghx" }])
      orch.updateProposal(orq, { id, needsLogin: await logins.needs(projectId, [{ cli: "gcx", credential: 1 }]) })
      assert.deepEqual(db.getDraft(id)!.blockedBy.map((b) => [b.cli, b.credential, b.label]), [["gcx", 1, "Credenciales de aplicación"]])
      orch.updateProposal(orq, { id, needsLogin: [] })
      assert.deepEqual(db.getDraft(id)!.blockedBy, [])
      orch.updateProposal(orq, { id, needsLogin: await logins.needs(projectId, [{ cli: "ghx" }]) })
      orch.closeReview(projectId)
      await orch.sendDraft(id, {}, false, { force: true })
      assert.deepEqual(db.getDraft(id)!.blockedBy, [])
      assert.equal(db.getDraft(id)!.needsLogin.length, 1)
    })

    it("un plan con needsLogin no arranca sin force; propose_session también se frena", async () => {
      const plan = orch.plans.propose(orq, { session: w.name, title: "Plan", steps: [{ title: "Uno", prompt: "hacé uno", model: "sonnet", effort: "medium" }], needsLogin: await logins.needs(projectId, [{ cli: "ghx" }]) })
      const planId = /d_\w+/.exec(plan)![0]
      assert.match(plan, /Frenada/)
      const s = orch.proposeSession(orq, { name: "NUEVA", role: "r", title: "t", prompt: "p", model: "sonnet", effort: "medium", needsLogin: await logins.needs(projectId, [{ cli: "ghx" }]) })
      assert.match(s, /Frenada/)
      orch.closeReview(projectId)
      await assert.rejects(orch.sendDraft(planId, {}), LoginBlockedError)
      assert.equal(db.getDraft(planId)!.state, "ready")
    })
  })

  describe("sondeo", () => {
    it("arranca con algo esperando, consulta cada 30 s solo ese login y se apaga cuando no queda nada", async () => {
      logins.dispose()
      tasks.dispose()
      clis.dispose()
      orch.dispose()
      mock.timers.enable({ apis: ["setInterval"] })
      boot()
      // Nada esperando: no hay sondeo.
      assert.equal(logins.polling, false)
      const id = /lr_\w+/.exec(await logins.request(w, { cli: "ghx" }))![0]
      await flush()
      assert.equal(logins.polling, true)
      const base = calls.length
      mock.timers.tick(30_000)
      await until(() => calls.length === base + 1, "primer sondeo")
      assert.deepEqual(calls.slice(base), ["ghx"])
      mock.timers.tick(30_000)
      await until(() => calls.length === base + 2, "segundo sondeo")
      assert.deepEqual(calls.slice(base), ["ghx", "ghx"])
      assert.equal(db.getLoginRequest(id)!.status, "pending")
      // El usuario se loguea por afuera (la terminal): el próximo sondeo lo ve, cierra el pedido y se apaga.
      state.ghx = "ok"
      mock.timers.tick(30_000)
      await until(() => db.getLoginRequest(id)!.status === "done", "el sondeo ve el login")
      await until(() => !logins.polling, "el sondeo se apaga")
      const after = calls.length
      mock.timers.tick(120_000)
      await flush()
      assert.equal(calls.length, after)
    })

    it("sondea una vez por login aunque lo esperen varios, y nunca dos consultas del mismo a la vez", async () => {
      let running = 0
      let peak = 0
      const spec = catalog(state, calls)
      const gh = spec.find((s) => s.id === "ghx")!
      gh.auth![0]!.check = async () => {
        running++
        peak = Math.max(peak, running)
        calls.push("ghx")
        await new Promise((r) => setTimeout(r, 15))
        running--
        return { state: "logged_out" as const }
      }
      logins.dispose()
      tasks.dispose()
      clis.dispose()
      clis = new Clis({ catalog: spec })
      tasks = new UserTasks({ db, hub: hub as unknown as Hub, sessions: sessions as unknown as SessionManager, clis })
      logins = new Logins({ db, hub: hub as unknown as Hub, sessions: sessions as unknown as SessionManager, clis, accounts: { forProject: () => ({ id: "acc1", name: "P" }), loginState: async () => "ok", cachedAuth: () => null } as never, tasks, orchestration: orch })
      await logins.request(w, { cli: "ghx" })
      await propose([{ cli: "ghx" }])
      tasks.create(projectId, { title: "Reautenticar gh", steps: ["x"], cli: { id: "ghx" } }, w)
      calls.length = 0
      await Promise.all([logins.check(projectId, { cli: "ghx", credential: 0 }), logins.check(projectId, { cli: "ghx", credential: 0 }), logins.refresh(projectId, [{ cli: "ghx", credential: 0 }]), clis.credential("ghx", 0, true)])
      assert.equal(peak, 1)
      assert.ok(calls.length <= 2, `consultas: ${calls.length}`)
      assert.equal([...logins.watched().keys()].length, 1)
    })

    it("una tarea abierta con cli también se sondea y se cierra sola cuando queda ok (también claude)", async () => {
      const gh = tasks.create(projectId, { title: "Reautenticar gh", steps: ["Reautenticá"], cli: { id: "ghx" }, blocking: true }, w).task
      const cl = tasks.create(projectId, { title: "Loguear Claude Code en la cuenta del proyecto", steps: ["Reautenticá"], cli: { id: "claude" } }, w).task
      await flush()
      assert.equal(logins.polling, true)
      assert.equal(tasks.get(gh.id)!.status, "open")
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      assert.equal(tasks.get(gh.id)!.status, "done")
      assert.match(tasks.get(gh.id)!.note ?? "", /Ya quedó logueado/)
      // La tarea bloqueaba a quien la pidió: se le avisa.
      await flush()
      assert.match(sessions.toWorker(w.id).at(-1)!.text, /Reautenticar gh/)
      assert.equal(tasks.get(cl.id)!.status, "open")
      claude = "ok"
      await logins.check(projectId, { cli: "claude", credential: 0 })
      assert.equal(tasks.get(cl.id)!.status, "done")
    })

    it("una tarea creada con el login ya hecho no se cierra sola como si el usuario hubiera hecho algo", async () => {
      state.ghx = "ok"
      const t = tasks.create(projectId, { title: "Loguearte en gh con la cuenta de la org", steps: ["x"], cli: { id: "ghx" }, blocking: true }, w).task
      await flush()
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      assert.equal(tasks.get(t.id)!.status, "open")
      assert.equal(sessions.toWorker(w.id).length, 0)
      // Si después se pierde el login y vuelve, ahí sí.
      state.ghx = "expired"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      state.ghx = "ok"
      await logins.check(projectId, { cli: "ghx", credential: 0 })
      assert.equal(tasks.get(t.id)!.status, "done")
    })

    it("un CLI que no está instalado no se sondea, el estado lo dice, y se vuelve a mirar cuando se instala", async () => {
      const id = await propose([{ cli: "gone" }])
      await flush()
      const d = db.getDraft(id)!
      assert.deepEqual(d.blockedBy.map((b) => [b.cli, b.installed, b.state]), [["gone", false, "logged_out"]])
      assert.equal(logins.watched().size, 0)
      await flush()
      assert.equal(logins.polling === false || logins.watched().size === 0, true)
      // Lo instalan por afuera: el escaneo lo ve (acá, una consulta directa) y lo que esperaba se vuelve a consultar.
      await clis.view(true)
      clis.specs().find((c) => c.id === "gone")!.bins = ["node"]
      state.gone = "ok"
      await clis.credential("gone", 0, true)
      await until(() => db.getDraft(id)!.blockedBy.length === 0, "se libera al instalarse y loguearse")
      assert.equal(hub.drafts(id).at(-1)!.blockedBy.length, 0)
    })

    it("al terminar un job de login se vuelve a mirar enseguida lo que esperaba", async () => {
      const id = /lr_\w+/.exec(await logins.request(w, { cli: "ghx" }))![0]
      await flush()
      state.ghx = "ok"
      // Un job de login de verdad (con node como "gh") termina → onLoginDone → consulta.
      const job = clis.login("ghx", 0)
      await clis.whenDone(job.id)
      await flush()
      assert.equal(db.getLoginRequest(id)!.status, "done")
    })
  })

  it("list_clis: la línea de Claude Code muestra la cuenta del proyecto y su estado", async () => {
    assert.match(await logins.claudeLine(projectId), /claude \(Claude Code, cuenta «Principal».*sin login/)
    claude = "ok"
    assert.match(await logins.claudeLine(projectId), /logueado \(yo@example.com\)/)
  })

  it("request_login lo ven la orquestadora y los workers, y el aviso de actualización nombra lo que cambió", () => {
    const deps = { db: {}, sessions: {}, orchestration: {}, clis: {}, tasks: {}, logins: {} } as unknown as Parameters<typeof toolHashes>[1]
    const orqTools = toolHashes({ kind: "orchestrator" } as SessionRecord, deps)
    const workerTools = toolHashes({ kind: "worker" } as SessionRecord, deps)
    assert.match(orqTools.request_login ?? "", /^[0-9a-f]{12}$/)
    assert.match(workerTools.request_login ?? "", /^[0-9a-f]{12}$/)
    // Una sesión que cargó el esquema viejo (sin request_login y con otro propose_prompt) se entera de las dos cosas.
    const old = { ...orqTools, propose_prompt: "viejo" }
    delete (old as Record<string, string>).request_login
    const notice = fingerprintNotice({ version: "0.9.0", tools: old, sections: {} }, { version: "0.10.0", tools: orqTools, sections: {} })!
    assert.match(notice, /Herramientas nuevas: request_login\./)
    assert.match(notice, /Herramientas que cambiaron: propose_prompt\./)
    assert.match(notice, /select:mcp__control-plane__request_login,mcp__control-plane__propose_prompt/)
  })
})
