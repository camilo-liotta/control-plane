import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"

import { Accounts } from "../src/accounts.ts"
import { AttachmentStore } from "../src/attachments.ts"
import { Clis } from "../src/clis.ts"
import { Db, defaultSettings } from "../src/db.ts"
import { Hub } from "../src/hub.ts"
import { UsageLimits } from "../src/limit.ts"
import { Restart } from "../src/restart.ts"
import { LoginWatch, loginContinuePrompt, startAccountLogin } from "../src/login-watch.ts"
import { Orchestration } from "../src/orchestration.ts"
import { SessionManager } from "../src/sessions.ts"
import type { ServerMessage } from "../src/shared/types.ts"
import { writeFakeClaude } from "./fake-claude.ts"
import { tmpRunRoot } from "./run-root.ts"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (check: () => boolean, what = "no llegó a tiempo", ms = 12_000) => {
  for (let i = 0; i < ms / 25 && !check(); i++) await sleep(25)
  assert.ok(check(), what)
}

class SpyHub extends Hub {
  sent: ServerMessage[] = []
  override broadcast(msg: ServerMessage) {
    this.sent.push(msg)
  }
  override get size() {
    return 1
  }
}

describe("sin login no se manda nada solo: espera y sale una sola vez al volver", () => {
  let dir: string
  let db: Db
  let bin: string
  let hub: SpyHub
  let sessions: SessionManager
  let accounts: Accounts
  let orch: Orchestration
  let watch: LoginWatch
  let limits: UsageLimits
  let clis: Clis
  let inputLog: string
  const saved: Record<string, string | undefined> = {}

  const create = (name: string, kind: "worker" | "orchestrator" = "worker") => sessions.create({ projectId: "p1", kind, name, role: "", cwd: dir, claudeSessionId: `c-${name}` })
  const events = (id: string) => db.listEvents(id).map((e) => e.event)
  const inputs = () => (fs.existsSync(inputLog) ? fs.readFileSync(inputLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string) : [])
  const continuations = () => inputs().filter((t) => t === loginContinuePrompt())
  const account = () => accounts.get("acc")!
  const expire = () => accounts.markExpired("acc", "Failed to authenticate: OAuth session expired and could not be refreshed")
  /** Un login como el de la UI: pega el código y espera a que termine. */
  async function relogin() {
    const job = startAccountLogin(clis, accounts, account())
    await until(() => clis.job(job.id).urls.length > 0, "salió el link de OAuth")
    clis.answer(job.id, "codigo-de-prueba")
    await until(() => clis.job(job.id).status !== "running")
  }
  const draft = (id: string, target: string, prompt: string) =>
    db.insertDraft({
      id, projectId: "p1", kind: "prompt", targetSessionId: target, newSession: null, title: "Tarea", prompt, state: "ready", createdBy: null, createdAt: 1, updatedAt: 1, decidedAt: null,
      edited: false, revision: 1, subagents: [], fresh: false, model: null, effort: null, steps: [], planState: null, currentStep: null, planNote: null, revises: null, hold: false,
      sentBy: null, needsLogin: [], blockedBy: [],
    })

  beforeEach(() => {
    for (const k of ["FAKE_AUTH", "FAKE_LOG_INPUT"]) saved[k] = process.env[k]
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-gate-"))
    inputLog = path.join(dir, "inputs.log")
    process.env.FAKE_AUTH = "1"
    bin = writeFakeClaude(dir)
    db = new Db(path.join(dir, "t.db"))
    db.insertProject({ id: "p1", name: "P1", repoPath: dir, settings: { ...defaultSettings, batchWindowSec: 0.05 }, accountId: null, createdAt: 1, archivedAt: null })
    db.insertAccount({ id: "acc", name: "Principal", configDir: dir, bin, createdAt: 1 })
    accounts = new Accounts(db, { resolveBin: (b) => b })
    hub = new SpyHub()
    sessions = newManager()
    orch = new Orchestration(db, hub, sessions)
    orch.plans.graceMs = 1
    wire()
    fs.writeFileSync(path.join(dir, ".credentials.json"), "{}")
  })
  const newManager = () =>
    new SessionManager({
      db,
      hub,
      attachments: new AttachmentStore(db),
      mcpUrlFor: () => "http://127.0.0.1/mcp",
      hookUrlFor: () => "http://127.0.0.1/hooks",
      runRoot: tmpRunRoot(),
      launchFor: () => ({ protocol: "", orchestratorCanEdit: false, model: null, effort: null, env: { CLAUDE_CONFIG_DIR: dir, FAKE_LOG_INPUT: inputLog }, bin, accountId: "acc" }),
      accountIdFor: () => "acc",
      meta: { version: "test", claudeVersion: null, models: [], account: null, homeDir: dir },
    })
  /** El límite de uso y el login perdido, enchufados como en index.ts. */
  const wire = () => {
    limits = new UsageLimits({
      db, hub, sessions, orchestration: orch, broadcastAccount: () => {}, accountName: () => "Principal",
      sweepMs: 100, gapMs: 30, announceMs: 40, marginMs: 100, retryMs: 500, probeMs: 150,
      loginExpired: (id) => accounts.expiredInfo(id) !== null,
      adoptLogin: (sid): boolean => watch.adopt(sid),
    })
    watch = new LoginWatch({ db, hub, sessions, orchestration: orch, accounts, broadcastAccount: () => {}, resumeEnabled: () => true, onRestored: (id) => limits.onLoginBack(id), pollMs: 100, gapMs: 30 })
    clis = new Clis({})
    clis.onLoginDone((job) => void watch.onLoginJob(job))
  }
  afterEach(async () => {
    for (const k of ["FAKE_AUTH", "FAKE_LOG_INPUT"]) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    watch.dispose()
    await watch.settled()
    await sleep(150)
    limits.dispose()
    clis.dispose()
    orch.dispose()
    await sessions.shutdown().catch(() => {})
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("una propuesta aprobada (o que sale sola en AFK) espera al login y sale una sola vez; lo que escribís a mano pasa", async () => {
    const w = create("TRABAJADORA")
    expire()
    // El login de verdad está perdido: el Claude falso falla todo turno hasta que se reautentique.
    fs.writeFileSync(path.join(dir, "fake-nologin"), "")
    draft("d1", w.id, "Hacé la tarea")
    await orch.sendDraft("d1", {}, true)
    assert.equal(db.getDraft("d1")!.state, "sent")
    assert.ok(!inputs().some((t) => t.includes("Hacé la tarea")), "no sale con la cuenta sin login")
    const view = sessions.view(db.getSession(w.id)!)
    assert.deepEqual(view.held.map((h) => h.text), ["Hacé la tarea"])
    await assert.rejects(() => sessions.send(w.id, "otro", { origin: "draft" }), /perdió el login/)
    // Lo que el usuario escribe a mano en el composer sí se manda.
    const mine = await limits.sendOrHold(w.id, "probá a ver", { origin: "user" })
    assert.ok("event" in mine, "no queda en espera")
    await until(() => inputs().includes("probá a ver"))
    await sleep(500)
    assert.ok(!inputs().some((t) => t.includes("Hacé la tarea")), "sigue esperando")
    // Vuelve el login: sale una sola vez.
    fs.rmSync(path.join(dir, "fake-nologin"), { force: true })
    await relogin()
    await until(() => inputs().some((t) => t.includes("Hacé la tarea")), "salió al volver")
    await sleep(600)
    assert.equal(inputs().filter((t) => t.includes("Hacé la tarea")).length, 1)
    assert.equal(db.listHeld().length, 0)
  })

  it("el paso siguiente de un plan espera al login (sin pausar el plan) y sale una vez", async () => {
    const orq = create("ORQ", "orchestrator")
    const w = create("BACKEND")
    for (const s of [orq, w]) {
      await sessions.send(s.id, "hola", { origin: "user" })
      await until(() => sessions.statusOf(s.id) === "idle")
    }
    expire()
    orch.plans.propose(db.getSession(orq.id)!, { session: "BACKEND", title: "Modelos", steps: [{ title: "Tipos", prompt: "PASO-UNO", model: "sonnet", effort: "low" }] })
    const plan = () => db.listDrafts({ projectId: "p1" }).find((d) => d.kind === "plan")!
    db.updateDraft(plan().id, { state: "ready" })
    await orch.sendDraft(plan().id, {})
    await sleep(500)
    assert.ok(!inputs().some((t) => t.includes("PASO-UNO")), "el paso espera")
    assert.equal(plan().planState, "running", "el plan no se pausa ni falla")
    fs.rmSync(path.join(dir, "fake-nologin"), { force: true })
    await relogin()
    await until(() => inputs().some((t) => t.includes("PASO-UNO")), "salió el paso")
    await sleep(600)
    assert.equal(inputs().filter((t) => t.includes("PASO-UNO")).length, 1)
  })

  it("reiniciar para actualizar con la cuenta sin login: no se manda el «seguí» del reinicio; la sesión queda marcada y sigue una sola vez con el login", async () => {
    const busy = create("OCUPADA")
    await sessions.send(busy.id, "LARGO", { origin: "user" })
    await until(() => sessions.statusOf(busy.id) === "working")
    const restart = new Restart({ home: dir, version: "9.9.9", sessions, hub, clientWaitMs: 0, retryDelaysMs: [50] })
    restart.prepare("update")
    restart.onShutdown()
    watch.dispose()
    limits.dispose()
    await sessions.shutdown()

    sessions = newManager()
    orch = new Orchestration(db, hub, sessions)
    expire()
    wire()
    const result = await new Restart({ home: dir, version: "9.9.9", sessions, hub, clientWaitMs: 0, retryDelaysMs: [50] }).resumePending()
    assert.equal(result.resumed.length, 1)
    assert.ok(!inputs().some((t) => t.includes("control-plane se reinició para actualizarse y cortó tu turno")))
    assert.equal(db.getSession(busy.id)!.loginLost?.interrupted, true, "queda marcada para seguir con el login")
    assert.ok(events(busy.id).some((e) => e.kind === "notice" && e.text.includes("vuelva el login de Claude Code")))
    watch.start()
    limits.start()
    await relogin()
    await until(() => continuations().length === 1, "siguió con el login")
    await sleep(600)
    assert.equal(continuations().length, 1)
    assert.equal(db.getSession(busy.id)!.loginLost, null)
  })

  it("con el límite de uso y el login perdidos a la vez, lo retenido sale cuando se vuelven a cumplir los dos, una vez", async () => {
    const w = create("TRABAJADORA")
    await sessions.send(w.id, "hola", { origin: "user" })
    await until(() => sessions.statusOf(w.id) === "idle")
    fs.writeFileSync(path.join(dir, "fake-limit.json"), JSON.stringify({ until: Date.now() + 1500, kind: "five_hour", from: 0 }))
    await sessions.send(w.id, "empezá", { origin: "user" })
    await until(() => limits.accountLimit("acc") !== null, "sin uso")
    expire()
    const held = await limits.sendOrHold(w.id, "RETENIDO", { origin: "control" })
    assert.ok("held" in held)
    await until(() => limits.accountLimit("acc") === null, "se renovó el uso")
    await sleep(600)
    assert.ok(!inputs().includes("RETENIDO"), "el login sigue perdido: espera")
    await relogin()
    await until(() => inputs().includes("RETENIDO"), "salió con el login")
    await sleep(500)
    assert.equal(inputs().filter((t) => t === "RETENIDO").length, 1)
  })

  it("la compuerta de la cola de la orquestadora: con la cuenta sin login el lote espera y se entrega al volver", async () => {
    const orq = create("ORQ", "orchestrator")
    const w = create("TRABAJADORA")
    await sessions.send(orq.id, "hola", { origin: "user" })
    await until(() => sessions.statusOf(orq.id) === "idle")
    expire()
    orch.report(db.getSession(w.id)!, { status: "done", summary: "Listo lo mío" })
    await sleep(500)
    assert.ok(!inputs().some((t) => t.includes("Cola de resultados")), "no se entrega")
    assert.equal(db.listReports({ projectId: "p1", states: ["queued"] }).length, 1)
    await assert.rejects(() => orch.reviewNow("p1"), /perdió el login/)
    await relogin()
    await until(() => inputs().some((t) => t.includes("[control-plane] Cola de resultados")), "se entregó", 15_000)
    assert.equal(inputs().filter((t) => t.includes("[control-plane] Cola de resultados")).length, 1)
  })
})
