import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"

import { Accounts } from "../src/accounts.ts"
import { AttachmentStore } from "../src/attachments.ts"
import { Clis } from "../src/clis.ts"
import { Db, defaultSettings, type SessionRecord } from "../src/db.ts"
import { Hub } from "../src/hub.ts"
import { LoginWatch, loginContinuePrompt, startAccountLogin } from "../src/login-watch.ts"
import { Orchestration } from "../src/orchestration.ts"
import { UserTasks } from "../src/user-tasks.ts"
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

describe("login perdido: reconocerlo, frenar la sesión y retomarla cuando vuelve", () => {
  let dir: string
  let db: Db
  let bin: string
  let hub: SpyHub
  let sessions: SessionManager
  let accounts: Accounts
  let orch: Orchestration
  let watch: LoginWatch
  let clis: Clis
  let resume: boolean
  let inputLog: string
  const saved: Record<string, string | undefined> = {}

  const create = (name: string) => sessions.create({ projectId: "p1", kind: "worker", name, role: "", cwd: dir, claudeSessionId: `c-${name}` })
  const events = (id: string) => db.listEvents(id).map((e) => e.event)
  const inputs = () => (fs.existsSync(inputLog) ? fs.readFileSync(inputLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string) : [])
  const continuations = () => inputs().filter((t) => t === loginContinuePrompt())
  const toasts = () => hub.sent.filter((m): m is Extract<ServerMessage, { type: "toast" }> => m.type === "toast")
  const account = () => accounts.get("acc")!
  /** El login se pierde: el turno de la sesión falla con el error real. */
  async function lose(s: SessionRecord) {
    await sessions.send(s.id, "SINLOGIN hola", { origin: "user" })
    await until(() => db.getSession(s.id)!.loginLost !== null, "la sesión quedó frenada por el login")
  }
  /** Un login como el de la UI: pega el código y espera a que termine. */
  async function relogin() {
    const job = startAccountLogin(clis, accounts, account())
    await until(() => clis.job(job.id).urls.length > 0, "salió el link de OAuth")
    clis.answer(job.id, "codigo-de-prueba")
    await until(() => clis.job(job.id).status !== "running")
    return clis.job(job.id)
  }

  beforeEach(() => {
    for (const k of ["FAKE_AUTH", "FAKE_LOG_INPUT"]) saved[k] = process.env[k]
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-login-"))
    inputLog = path.join(dir, "inputs.log")
    process.env.FAKE_AUTH = "1"
    bin = writeFakeClaude(dir)
    db = new Db(path.join(dir, "t.db"))
    db.insertProject({ id: "p1", name: "P1", repoPath: dir, settings: { ...defaultSettings, batchWindowSec: 0.05 }, accountId: null, createdAt: 1, archivedAt: null })
    db.insertAccount({ id: "acc", name: "Principal", configDir: dir, bin, createdAt: 1 })
    accounts = new Accounts(db, { resolveBin: (b) => b })
    hub = new SpyHub()
    sessions = new SessionManager({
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
    orch = new Orchestration(db, hub, sessions)
    resume = true
    watch = new LoginWatch({ db, hub, sessions, orchestration: orch, accounts, broadcastAccount: () => {}, resumeEnabled: () => resume, pollMs: 100, gapMs: 30 })
    clis = new Clis({})
    clis.onLoginDone((job) => void watch.onLoginJob(job))
    // Con archivo de credenciales, como en Linux y Windows: sin un login nuevo, no cambia.
    fs.writeFileSync(path.join(dir, ".credentials.json"), "{}")
  })
  afterEach(async () => {
    for (const k of ["FAKE_AUTH", "FAKE_LOG_INPUT"]) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    watch.dispose()
    await watch.settled()
    await sleep(150)
    clis.dispose()
    orch.dispose()
    await sessions.shutdown().catch(() => {})
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("el error de autenticación deja la cuenta vencida (aunque auth status diga que sí) y a la sesión frenada, con un solo aviso", async () => {
    const a = create("UNA")
    const idle = create("QUIETA")
    await lose(a)
    assert.equal(accounts.expiredInfo("acc")?.message, "Failed to authenticate: OAuth session expired and could not be refreshed")
    // `claude auth status` sigue diciendo loggedIn: true; manda el vencimiento.
    const auth = await accounts.authStatus(account(), true)
    assert.equal(auth.loggedIn, true)
    assert.equal(await accounts.loginState(account(), true), "expired")
    assert.equal(accounts.view(account(), null).auth?.expired?.since, accounts.expiredInfo("acc")!.since)
    // La sesión: marcada, con el turno cortado, y en lo que ve la web.
    const stored = db.getSession(a.id)!.loginLost!
    assert.deepEqual([stored.accountId, stored.interrupted], ["acc", true])
    const end = events(a.id).filter((e) => e.kind === "turn_end").at(-1)!
    assert.ok(end.kind === "turn_end" && end.ok === false && end.loginLost === true && end.limit === undefined)
    const view = sessions.view(db.getSession(a.id)!)
    assert.deepEqual([view.loginLost?.accountId, view.loginLost?.interrupted, view.loginLost?.willResume], ["acc", true, true])
    assert.equal(view.limited, null, "no es un límite de uso")
    assert.ok(events(a.id).some((e) => e.kind === "notice" && /Claude Code perdió el login de la cuenta Principal\. control-plane la retoma sola/.test(e.text)))
    // Una que no estaba trabajando no queda marcada.
    assert.equal(db.getSession(idle.id)!.loginLost, null)
    assert.equal(toasts().filter((t) => /perdió el login/.test(t.title)).length, 1)
    assert.equal(toasts().find((t) => /perdió el login/.test(t.title))!.level, "error")
  })

  it("sin un login nuevo no vuelve (auth status dice que sí) y no reintenta en bucle; el login de la UI la retoma una sola vez", async () => {
    const a = create("UNA")
    await lose(a)
    const before = inputs().length
    // Varios barridos (cada 100 ms) con auth status loggedIn: true y las credenciales sin cambios: sigue vencida.
    await sleep(700)
    assert.equal(inputs().length, before, "no se mandó nada")
    assert.ok(accounts.expiredInfo("acc"))
    assert.ok(db.getSession(a.id)!.loginLost)

    const job = await relogin()
    assert.equal(job.status, "done")
    assert.equal(job.accountId, "acc")
    await until(() => continuations().length === 1, "la sesión siguió")
    assert.equal(accounts.expiredInfo("acc"), null)
    assert.equal(db.getSession(a.id)!.loginLost, null)
    assert.equal(accounts.cachedAuth("acc")?.expired, undefined)
    assert.ok(events(a.id).some((e) => e.kind === "notice" && e.text.startsWith("Volvió el login de Claude Code: se le pidió que revise")))
    assert.ok(!events(a.id).some((e) => e.kind === "user" && e.text === loginContinuePrompt()), "no se hace pasar por el usuario")
    assert.ok(toasts().some((t) => t.title === "Volvió el login de Principal" && t.body === "Siguen 1 sesión."))
    await sleep(600)
    assert.equal(continuations().length, 1, "una sola vez")
  })

  it("si el login vuelve desde una terminal (el archivo de credenciales cambia), el barrido lo detecta y retoma", async () => {
    const a = create("UNA")
    await lose(a)
    await sleep(300)
    assert.equal(continuations().length, 0)
    fs.rmSync(path.join(dir, "fake-nologin"))
    fs.writeFileSync(path.join(dir, ".credentials.json"), '{"nuevo":1}')
    const t = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(dir, ".credentials.json"), t, t)
    await until(() => continuations().length === 1, "el barrido la retomó")
    assert.equal(accounts.expiredInfo("acc"), null)
    assert.equal(db.getSession(a.id)!.loginLost, null)
  })

  it("con «Retomar solas» apagado, vuelve el login pero la sesión no sigue", async () => {
    resume = false
    const a = create("UNA")
    await lose(a)
    assert.equal(sessions.view(db.getSession(a.id)!).loginLost?.willResume, false)
    await relogin()
    await until(() => db.getSession(a.id)!.loginLost === null, "se soltó la sesión")
    await sleep(300)
    assert.equal(continuations().length, 0)
    assert.equal(accounts.expiredInfo("acc"), null)
  })

  it("un login que falla o se cancela no la retoma, y cancelar mata el proceso", async () => {
    const a = create("UNA")
    await lose(a)
    process.env.FAKE_LOGIN_FAIL = "1"
    try {
      const failed = await relogin()
      assert.equal(failed.status, "failed")
    } finally {
      delete process.env.FAKE_LOGIN_FAIL
    }
    assert.ok(accounts.expiredInfo("acc"), "sigue vencida")
    const job = startAccountLogin(clis, accounts, account())
    await until(() => clis.job(job.id).urls.length > 0)
    clis.cancel(job.id)
    await until(() => clis.job(job.id).status !== "running")
    assert.equal(clis.job(job.id).status, "failed")
    assert.equal(continuations().length, 0)
    assert.ok(accounts.expiredInfo("acc"))
  })

  it("donde no hay archivo de credenciales (llavero), prueba una vez y, si vuelve a fallar, solo vale un login nuevo", async () => {
    fs.rmSync(path.join(dir, ".credentials.json"))
    const a = create("UNA")
    await lose(a)
    // Una prueba: `auth status` dice que sí, así que la sesión sigue… y vuelve a fallar con el mismo error.
    await until(() => continuations().length === 1, "la prueba")
    await until(() => db.getSession(a.id)!.loginLost !== null && accounts.expiredInfo("acc") !== null, "volvió a fallar")
    await sleep(800)
    assert.equal(continuations().length, 1, "no se reintenta en bucle")
    assert.equal(toasts().filter((t) => /perdió el login/.test(t.title)).length, 2, "uno por cada vez que se perdió (la cuenta volvió a vencer)")
    // Ahora solo un login de verdad la arregla.
    await relogin()
    await until(() => continuations().length === 2, "siguió con el login nuevo")
  })

  it("al reiniciar el server la cuenta sigue vencida y se retoma lo que ya volvió", async () => {
    const a = create("UNA")
    await lose(a)
    watch.dispose()
    // Otro server sobre la misma base: nada en memoria.
    const accounts2 = new Accounts(db, { resolveBin: (b) => b })
    const watch2 = new LoginWatch({ db, hub, sessions, orchestration: orch, accounts: accounts2, broadcastAccount: () => {}, resumeEnabled: () => true, pollMs: 100, gapMs: 30 })
    try {
      watch2.start()
      assert.ok(accounts2.expiredInfo("acc"))
      await sleep(400)
      assert.equal(continuations().length, 0, "sin un login nuevo no vuelve")
      fs.rmSync(path.join(dir, "fake-nologin"))
      fs.writeFileSync(path.join(dir, ".credentials.json"), '{"otra":1}')
      const t = new Date(Date.now() + 5000)
      fs.utimesSync(path.join(dir, ".credentials.json"), t, t)
      await until(() => continuations().length === 1, "se retomó")
    } finally {
      watch2.dispose()
    }
  })

  it("si alguien le escribe a mano después de loguear y el turno anda, la sesión se suelta y no recibe otro «seguí»", async () => {
    const a = create("UNA")
    await lose(a)
    // El login vuelve desde una terminal y el usuario le escribe antes de que el barrido lo note.
    fs.rmSync(path.join(dir, "fake-nologin"))
    await sessions.send(a.id, "seguí vos", { origin: "user" })
    await until(() => db.getSession(a.id)!.loginLost === null, "el turno que anduvo la soltó")
    assert.equal(accounts.expiredInfo("acc"), null, "y la cuenta vuelve: un turno anduvo")
    fs.writeFileSync(path.join(dir, ".credentials.json"), '{"terminal":9}')
    await sleep(500)
    assert.equal(continuations().length, 0)
  })

  it("Claude Code reescribe las credenciales (vacías) al fallar: eso no es un login nuevo", async () => {
    const a = create("UNA")
    await lose(a)
    // Un fallo de renovación reescribe el archivo con lo mismo: la huella no cambia.
    fs.writeFileSync(path.join(dir, ".credentials.json"), "{}")
    await sleep(500)
    assert.equal(continuations().length, 0)
    assert.ok(accounts.expiredInfo("acc"))
  })

  it("una tarea para vos con cli «claude» loguea la cuenta del proyecto y se cierra sola si sale bien", async () => {
    const a = create("UNA")
    await lose(a)
    const tasks = new UserTasks({ db, hub, sessions, clis, accounts })
    try {
      const { task } = tasks.create("p1", { title: "Reautenticar Claude Code", steps: ["Tocá el botón"], cli: { id: "claude" } }, db.getSession(a.id)!)
      assert.equal(task.cli?.id, "claude")
      const job = tasks.loginFromTask(task.id)
      assert.deepEqual([job.cliId, job.accountId], ["claude", "acc"])
      await until(() => clis.job(job.id).urls.length > 0)
      clis.answer(job.id, "codigo-de-prueba")
      await until(() => tasks.get(task.id)!.status === "done", "la tarea se cerró sola")
      // La sesión sigue: o con el «seguí» del login o, si la tarea (que le avisa a quien la pidió) llegó antes, con ese aviso. Nunca con los dos.
      await until(() => db.getSession(a.id)!.loginLost === null && accounts.expiredInfo("acc") === null, "y la sesión quedó libre")
      await sleep(600)
      const told = inputs().filter((t) => t.includes("Reautenticar Claude Code")).length
      assert.equal(continuations().length + told >= 1, true, "recibió algo para seguir")
      assert.ok(continuations().length <= 1)
    } finally {
      tasks.dispose()
    }
  })

  it("detener la sesión a mano la saca de la espera, y archivarla la limpia", async () => {
    const a = create("UNA")
    const b = create("OTRA")
    await lose(a)
    await lose(b)
    await sessions.stop(a.id, { manual: true })
    assert.equal(db.getSession(a.id)!.loginLost?.interrupted, false)
    await sessions.archive(b.id)
    assert.equal(db.getSession(b.id)!.loginLost, null)
    await relogin()
    await until(() => accounts.expiredInfo("acc") === null)
    await sleep(500)
    assert.equal(continuations().length, 0, "ni la detenida ni la archivada siguen")
  })
})
