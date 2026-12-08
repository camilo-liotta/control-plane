import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"

import { AttachmentStore } from "../src/attachments.ts"
import { Db, defaultSettings } from "../src/db.ts"
import { Hub } from "../src/hub.ts"
import { SessionManager } from "../src/sessions.ts"
import type { ServerMessage, Session } from "../src/shared/types.ts"
import { writeFakeClaude } from "./fake-claude.ts"
import { tmpRunRoot } from "./run-root.ts"

const until = async (check: () => boolean, what = "no llegó a tiempo") => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 50))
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

describe("tareas en segundo plano de una sesión (con el Claude falso)", () => {
  let dir: string
  let tmpRoot: string
  let controlLog: string
  let db: Db
  let hub: SpyHub
  let bin: string
  let sessions: SessionManager
  let managers: SessionManager[]
  let oldTmp: string | undefined

  const manager = () => {
    const m = new SessionManager({
      db,
      hub,
      attachments: new AttachmentStore(db),
      mcpUrlFor: () => "http://127.0.0.1/mcp",
      hookUrlFor: () => "http://127.0.0.1/hooks",
      runRoot: tmpRunRoot(),
      launchFor: () => ({ protocol: "", orchestratorCanEdit: false, model: null, effort: null, env: { CLAUDE_CONFIG_DIR: dir, TMPDIR: tmpRoot, FAKE_LOG_CONTROL: controlLog }, bin, accountId: "acc" }),
      accountIdFor: () => "acc",
      meta: { version: "test", claudeVersion: null, models: [], account: null, homeDir: dir },
    })
    managers.push(m)
    return m
  }
  const view = (id: string): Session => sessions.view(db.getSession(id)!)
  const controls = () =>
    fs.existsSync(controlLog)
      ? fs
          .readFileSync(controlLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { request_id: string; request: { subtype: string; task_id?: string } })
      : []
  const stops = () => controls().filter((c) => c.request.subtype === "stop_task")

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cp-bgs-")))
    tmpRoot = path.join(dir, "tmp")
    fs.mkdirSync(tmpRoot)
    controlLog = path.join(dir, "control.log")
    // El server lee la salida de la carpeta temporal del sistema; el Claude falso la escribe en la misma.
    oldTmp = process.env.TMPDIR
    process.env.TMPDIR = tmpRoot
    bin = writeFakeClaude(dir)
    db = new Db(path.join(dir, "t.db"))
    db.insertProject({ id: "p1", name: "P", repoPath: dir, settings: defaultSettings, accountId: null, createdAt: 1, archivedAt: null })
    hub = new SpyHub()
    managers = []
    sessions = manager()
  })
  afterEach(async () => {
    for (const m of managers) await m.shutdown().catch(() => {})
    db.close()
    if (oldTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = oldTmp
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const create = (name = "BG") => sessions.create({ projectId: "p1", kind: "worker", name, role: "", cwd: dir, claudeSessionId: `c-${name}` })
  const idle = (id: string) => until(() => sessions.statusOf(id) === "idle", "la sesión no quedó en idle")

  /** Una sesión con un Bash y un Monitor en segundo plano. */
  async function withTasks() {
    const s = create()
    await sessions.send(s.id, "BG shell servidor|npm run dev", { origin: "user" })
    await until(() => view(s.id).backgroundTasks.length === 1)
    await idle(s.id)
    await sessions.send(s.id, "BG monitor logs|tail -f app.log", { origin: "user" })
    await until(() => view(s.id).backgroundTasks.length === 2)
    await idle(s.id)
    const tasks = view(s.id).backgroundTasks
    return { s, shell: tasks.find((t) => t.kind === "shell")!, monitor: tasks.find((t) => t.kind === "monitor")! }
  }

  it("se ven con su comando, el contador de corriendo y sin la ruta de la salida", async () => {
    const { s, shell, monitor } = await withTasks()
    assert.equal(shell.status, "running")
    assert.equal(shell.description, "servidor")
    assert.equal(shell.command, "npm run dev")
    assert.equal(monitor.command, "tail -f app.log")
    assert.equal(view(s.id).backgroundRunning, 2)
    assert.ok(!JSON.stringify(view(s.id)).includes(tmpRoot), "la ruta de la salida no sale en la sesión")
    assert.ok(!JSON.stringify(sessions.backgroundTasksOf(s.id)).includes("output"))
    // Llega a la web por el mismo mensaje "session" de siempre.
    await until(() => hub.sent.some((m) => m.type === "session" && m.session.id === s.id && m.session.backgroundRunning === 2))
  })

  it("los eventos de un Monitor se cuentan, y su salida se sigue por offset", async () => {
    const { s, shell, monitor } = await withTasks()
    const first = sessions.backgroundOutput(s.id, monitor.id, null)!
    assert.equal(first.text, "")
    await sessions.send(s.id, "BGLINE 2 compiló bien", { origin: "user" })
    await sessions.send(s.id, "BGLINE 2 error: algo falló", { origin: "user" })
    await until(() => view(s.id).backgroundTasks.find((t) => t.id === monitor.id)!.eventCount === 2)
    const m = view(s.id).backgroundTasks.find((t) => t.id === monitor.id)!
    assert.ok(m.lastEventAt)
    const next = sessions.backgroundOutput(s.id, monitor.id, first.offset)!
    assert.equal(next.text, "compiló bien\nerror: algo falló\n")
    assert.equal(next.done, false)
    assert.equal(sessions.backgroundOutput(s.id, monitor.id, next.offset)!.text, "")
    // Un Bash no cuenta eventos.
    assert.equal(view(s.id).backgroundTasks.find((t) => t.id === shell.id)!.eventCount, 0)
  })

  it("la salida pasa por scrubSecrets", async () => {
    const { s, shell } = await withTasks()
    await sessions.send(s.id, "BGLINE 1 token=ghp_" + "Z".repeat(36), { origin: "user" })
    await idle(s.id)
    const out = sessions.backgroundOutput(s.id, shell.id, null)!
    assert.match(out.text, /ghp_•••/)
    assert.ok(!out.text.includes("Z".repeat(36)))
  })

  it("no lee la salida de una tarea de otra sesión ni de una que no existe", async () => {
    const { s, shell } = await withTasks()
    const other = create("OTRA")
    assert.throws(() => sessions.backgroundOutput(other.id, shell.id, null), /no existe/)
    assert.throws(() => sessions.backgroundOutput(s.id, "../../etc/passwd", null), /no existe/)
  })

  it("cortar manda stop_task con el task_id, sin interrumpir, y la tarea queda cortada", async () => {
    const { s, shell, monitor } = await withTasks()
    const before = controls().length
    const res = await sessions.stopBackgroundTask(s.id, shell.id)
    const sent = controls().slice(before)
    assert.equal(sent.length, 1, "solo el stop_task (ningún interrupt)")
    assert.deepEqual(sent[0]!.request, { subtype: "stop_task", task_id: shell.id })
    assert.match(sent[0]!.request_id, /^req_/)
    assert.equal(res.id, shell.id)
    // El final real llega por el aviso de Claude Code.
    await until(() => view(s.id).backgroundTasks.find((t) => t.id === shell.id)!.status === "killed")
    const killed = view(s.id).backgroundTasks.find((t) => t.id === shell.id)!
    assert.ok(killed.endedAt)
    assert.match(killed.summary!, /stopped/)
    assert.equal(view(s.id).backgroundTasks.find((t) => t.id === monitor.id)!.status, "running", "la otra sigue")
    assert.equal(view(s.id).backgroundRunning, 1)
    // Sin salida nueva pero la que quedó se sigue pudiendo leer, y avisa que terminó.
    const out = sessions.backgroundOutput(s.id, shell.id, null)!
    assert.equal(out.done, true)
    assert.match(out.text, /exited with code/)
  })

  it("cortar una que ya terminó no manda nada", async () => {
    const { s, shell } = await withTasks()
    await sessions.send(s.id, "BGEND 1 0", { origin: "user" })
    await until(() => view(s.id).backgroundTasks.find((t) => t.id === shell.id)!.status === "completed")
    assert.equal(view(s.id).backgroundTasks.find((t) => t.id === shell.id)!.exitCode, 0)
    await assert.rejects(sessions.stopBackgroundTask(s.id, shell.id), /ya terminó/)
    assert.equal(stops().length, 0)
    await assert.rejects(sessions.stopBackgroundTask(s.id, "noexiste"), /no existe/)
    assert.equal(stops().length, 0)
  })

  it("una tarea que falló muestra su código de salida", async () => {
    const { s, shell } = await withTasks()
    await sessions.send(s.id, "BGEND 1 3", { origin: "user" })
    await until(() => view(s.id).backgroundTasks.find((t) => t.id === shell.id)!.status === "failed")
    assert.equal(view(s.id).backgroundTasks.find((t) => t.id === shell.id)!.exitCode, 3)
  })

  it("si la sesión no está viva, dice que no hay nada que cortar y no manda nada; las tareas quedan 'lost'", async () => {
    const { s, shell } = await withTasks()
    await sessions.stop(s.id)
    const v = view(s.id)
    assert.equal(v.backgroundRunning, 0)
    assert.ok(v.backgroundTasks.every((t) => t.status === "lost" && t.endedAt))
    await assert.rejects(sessions.stopBackgroundTask(s.id, shell.id), /no está corriendo|no hay nada que cortar/)
    assert.equal(stops().length, 0)
  })

  it("después de reiniciar el server se arman de la base: lo que corría queda 'lost' y lo que terminó, igual", async () => {
    const { s, shell, monitor } = await withTasks()
    await sessions.send(s.id, "BGEND 1 3", { origin: "user" })
    await until(() => view(s.id).backgroundTasks.find((t) => t.id === shell.id)!.status === "failed")
    const ended = view(s.id).backgroundTasks.find((t) => t.id === shell.id)!
    // El server se corta sin cerrar la sesión (un reinicio brusco).
    const second = manager()
    sessions = second
    const after = view(s.id)
    assert.deepEqual(after.backgroundTasks.find((t) => t.id === shell.id), ended)
    const lost = after.backgroundTasks.find((t) => t.id === monitor.id)!
    assert.equal(lost.status, "lost")
    assert.equal(after.backgroundRunning, 0)
    // Y su salida sigue ahí para verla.
    assert.ok(second.backgroundOutput(s.id, shell.id, null))
    await assert.rejects(second.stopBackgroundTask(s.id, monitor.id), /no está corriendo|no hay nada que cortar/)
  })

  it("una tarea de una conversación anterior al reinicio de la sesión no se corta con el proceso nuevo", async () => {
    const { s, monitor } = await withTasks()
    await sessions.stop(s.id)
    await sessions.start(s.id)
    await idle(s.id)
    await assert.rejects(sessions.stopBackgroundTask(s.id, monitor.id), /no está corriendo|no hay nada que cortar/)
    assert.equal(stops().length, 0)
  })
})
