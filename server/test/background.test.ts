import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"

import { BackgroundTasks, exitCodeOf, type BackgroundCall, type BackgroundRecord, type BackgroundStore } from "../src/background.ts"
import { StreamNormalizer, type Action } from "../src/claude/normalize.ts"
import { Db } from "../src/db.ts"
import type { BackgroundTask } from "../src/shared/types.ts"

const fixture = (name: string): Record<string, unknown>[] =>
  fs
    .readFileSync(new URL(`./fixtures/background/${name}.jsonl`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)

class MemoryStore implements BackgroundStore {
  rows = new Map<string, BackgroundRecord>()
  load(sessionId: string) {
    return [...this.rows.entries()].filter(([k]) => k.startsWith(sessionId + "/")).map(([, v]) => structuredClone(v))
  }
  save(sessionId: string, rec: BackgroundRecord) {
    this.rows.set(`${sessionId}/${rec.id}`, structuredClone(rec))
  }
  markLost(sessionId: string | null, at: number) {
    for (const [k, v] of this.rows) if (v.status === "running" && (!sessionId || k.startsWith(sessionId + "/"))) this.rows.set(k, { ...v, status: "lost", endedAt: at })
  }
  prune(before: number) {
    for (const [k, v] of this.rows) if (v.status !== "running" && (v.endedAt ?? 0) < before) this.rows.delete(k)
  }
}

const db0 = (store: MemoryStore) => [...store.rows.values()]

/** Un reloj que avanza 1 s por lectura, desde un origen fijo. */
const ticking = (start = 1_000_000) => {
  let t = start
  return () => (t += 1000)
}

/** Lo que hace el SessionManager con lo que sale del normalizador, sin el resto de la sesión. */
function play(msgs: Record<string, unknown>[], tracker: BackgroundTasks, sessionId = "s1", runtimeStartedAt = 1) {
  const n = new StreamNormalizer(() => false)
  const calls = new Map<string, BackgroundCall>()
  const seen: Action[] = []
  // Como el SessionManager: el id con el que habló el proceso por primera vez.
  let taskSessionId: string | null = null
  for (const msg of msgs) {
    if (msg.sent || msg.type === "control_response") continue
    if (!taskSessionId && typeof msg.session_id === "string") taskSessionId = msg.session_id
    for (const a of n.handle(msg as never)) {
      seen.push(a)
      if (a.type === "event" && a.event.kind === "tool_use" && (a.event.name === "Bash" || a.event.name === "Monitor")) calls.set(a.event.id, { name: a.event.name, input: a.event.input as Record<string, unknown> })
      else if (a.type === "bg_started") {
        const call = a.toolUseId ? calls.get(a.toolUseId) : undefined
        tracker.started(sessionId, a, { runtimeStartedAt, taskSessionId, call })
      } else if (a.type === "bg_updated") tracker.updated(sessionId, a)
      else if (a.type === "bg_ended") tracker.ended(sessionId, a)
      else if (a.type === "bg_list") tracker.list(sessionId, a, { runtimeStartedAt, taskSessionId })
      else if (a.type === "bg_event") tracker.event(sessionId, a.taskId)
    }
  }
  return seen
}

const byDesc = (tasks: BackgroundTask[], d: string) => tasks.find((t) => t.description === d)!

describe("tareas en segundo plano: eventos reales del stream", () => {
  it("el normalizador reconoce el arranque, el final, la lista y los eventos de Monitor", () => {
    const store = new MemoryStore()
    const seen = play(fixture("exit-codes"), new BackgroundTasks({ store, now: ticking() }))
    const started = seen.filter((a) => a.type === "bg_started")
    assert.equal(started.length, 4)
    assert.ok(started.every((a) => a.type === "bg_started" && a.taskType === "local_bash" && a.isBackgrounded))
    const ended = seen.filter((a) => a.type === "bg_ended")
    assert.deepEqual(
      ended.map((a) => a.type === "bg_ended" && a.status).sort(),
      ["completed", "completed", "failed", "killed"]
    )
    assert.ok(seen.some((a) => a.type === "bg_list" && a.tasks.length === 0))
    assert.ok(seen.some((a) => a.type === "bg_event" && a.text === "linea 1"))
    // Las tareas de un subagente no son estas: no se confunden.
    const agent = new StreamNormalizer(() => false).handle({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "toolu_1", description: "revisar", task_type: "local_agent", is_backgrounded: true })
    assert.ok(agent.every((a) => a.type !== "bg_started"))
    assert.equal(agent[0]!.type, "subagent_start")
  })

  it("un Bash con run_in_background: arranca, corre y termina con su código de salida", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    const msgs = fixture("exit-codes")
    // Hasta el primer final: A (exit 3) y B (exit 0) corren; los Monitor todavía no arrancaron.
    play(msgs.slice(0, 7), tracker)
    const early = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.equal(early.length, 2)
    const a0 = byDesc(early, "Run background job A that exits with code 3")
    assert.equal(a0.kind, "shell")
    assert.equal(a0.status, "running")
    assert.match(a0.command!, /^sh -c 'echo salida-a/)
    assert.equal(a0.toolUseId, "toolu_01VCzqRMmLeaajTcUyRXT41H")
    assert.equal(a0.hasOutput, true)

    const tracker2 = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    play(msgs, tracker2)
    const done = tracker2.view("s1", { runtimeStartedAt: 1 })
    const a = byDesc(done, "Run background job A that exits with code 3")
    assert.equal(a.status, "failed")
    assert.equal(a.exitCode, 3)
    assert.match(a.summary!, /failed with exit code 3/)
    assert.ok(a.endedAt && a.endedAt > a.startedAt)
    const b = byDesc(done, "Run background job B")
    assert.equal(b.status, "completed")
    assert.equal(b.exitCode, 0)
  })

  it("un Monitor: se distingue del Bash por su llamada, cuenta eventos y termina por timeout o solo", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    play(fixture("exit-codes"), tracker)
    const tasks = tracker.view("s1", { runtimeStartedAt: 1 })
    const corto = byDesc(tasks, "corto")
    assert.equal(corto.kind, "monitor")
    assert.equal(corto.command, "for i in $(seq 1 100); do echo linea $i; sleep 1; done")
    assert.equal(corto.eventCount, 1)
    assert.ok(corto.lastEventAt)
    // El timeout lo corta Claude Code: llega como "stopped".
    assert.equal(corto.status, "killed")
    const persistente = byDesc(tasks, "persistente")
    assert.equal(persistente.kind, "monitor")
    assert.equal(persistente.status, "completed")
    assert.match(persistente.summary!, /stream ended/)
  })

  it("cortada con stop_task: killed, con su aviso final", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    play(fixture("stop-task"), tracker)
    const tasks = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.equal(tasks.length, 2)
    assert.ok(tasks.every((t) => t.status === "killed" && t.exitCode === null && t.endedAt))
    const monitor = byDesc(tasks, "contador")
    assert.equal(monitor.kind, "monitor")
    assert.equal(monitor.eventCount, 1)
    assert.equal(byDesc(tasks, "Echo marker then sleep 600 in background").kind, "shell")
  })

  it("lo que quedó corriendo cuando terminó el turno -p sigue 'running' y su salida está en la ruta que informó Claude Code", () => {
    const store = new MemoryStore()
    const tracker = new BackgroundTasks({ store, now: ticking() })
    // Solo hasta el final del turno: la tarea de 300 s sigue.
    const msgs = fixture("print-mode")
    const upToResult = msgs.slice(0, msgs.findIndex((m) => m.type === "assistant" && JSON.stringify(m).includes("sleep 15")))
    play(upToResult, tracker)
    const running = tracker.view("s1", { runtimeStartedAt: 1 }).filter((t) => t.status === "running")
    assert.equal(running.length, 2)
    // El Bash en primer plano (sleep 15) no es una tarea en segundo plano.
    play(msgs, new BackgroundTasks({ store: new MemoryStore(), now: ticking() }))
    const all = [...store.rows.values()]
    assert.ok(all.every((r) => r.description !== "Wait 15 seconds"))
    // Nada de la ruta de salida llega a la web.
    for (const t of tracker.view("s1", { runtimeStartedAt: 1 })) {
      assert.ok(!("outputFile" in t) && !("claudeSessionIds" in t) && !("runtimeStartedAt" in t) && !("runId" in t))
    }
  })

  it("un Bash que arranca en primer plano cuenta cuando pasa a segundo plano", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    const n = new StreamNormalizer(() => false)
    const feed = (msg: Record<string, unknown>) => {
      for (const a of n.handle(msg as never)) {
        if (a.type === "bg_started") tracker.started("s1", a, { runtimeStartedAt: 1, taskSessionId: "boot" })
        else if (a.type === "bg_updated") tracker.updated("s1", a)
      }
    }
    feed({ type: "system", subtype: "task_started", task_id: "fg1", description: "build", is_backgrounded: false, task_type: "local_bash", session_id: "c1" })
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 }).length, 0)
    feed({ type: "system", subtype: "task_updated", task_id: "fg1", patch: { is_backgrounded: true } })
    const [t] = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.equal(t!.description, "build")
    assert.equal(t!.status, "running")
  })

  it("tras un /clear, Claude Code deja la salida bajo el id del proceso, no el del stream: se guardan los dos", () => {
    const store = new MemoryStore()
    const tracker = new BackgroundTasks({ store, now: ticking() })
    play(fixture("clear"), tracker)
    const rows = db0(store)
    assert.equal(rows.length, 2)
    for (const r of rows) {
      // La ruta que informó Claude Code está en la carpeta del primer id (el del arranque del proceso).
      const folder = path.basename(path.dirname(path.dirname(r.outputFile!)))
      assert.equal(r.claudeSessionIds[0], folder)
    }
    // La tarea lanzada después del /clear vio el stream con otro id, y también se guarda.
    const after = rows.find((r) => r.claudeSessionIds.length === 2)!
    assert.ok(after)
    assert.notEqual(after.claudeSessionIds[0], after.claudeSessionIds[1])
    assert.ok(tracker.view("s1", { runtimeStartedAt: 1 }).every((t) => t.status === "completed"))
  })

  it("las líneas de la salida de una escucha son sus eventos; el contador del stream deja de sumar", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    const start = { type: "bg_started" as const, taskId: "m1", runId: "r", toolUseId: "u1", taskType: "local_bash", description: "logs", isBackgrounded: true, ambient: false, claudeSessionId: "c1" }
    tracker.started("s1", start, { runtimeStartedAt: 1, taskSessionId: "boot", call: { name: "Monitor", input: { command: "tail -f x" } } })
    // Sin salida leída todavía, vale lo que dice el stream.
    tracker.event("s1", "m1")
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 })[0]!.eventCount, 1)
    assert.equal(tracker.monitorsToScan("s1", 0).length, 1)
    assert.equal(tracker.scanned("s1", "m1", { lines: 5, next: 40, mtimeMs: 123_000 }), true)
    let [m] = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.equal(m!.eventCount, 5)
    assert.equal(m!.lastEventAt, 123_000)
    tracker.event("s1", "m1")
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 })[0]!.eventCount, 5, "no se cuenta dos veces")
    assert.equal(tracker.scanned("s1", "m1", { lines: 2, next: 60, mtimeMs: 150_000 }), true)
    ;[m] = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.equal(m!.eventCount, 7)
    assert.equal(tracker.scanned("s1", "m1", { lines: 0, next: 60, mtimeMs: 150_000 }), false)
    assert.equal(tracker.scanned("s1", "m1", null), false)
    // Las terminadas ya no se miran.
    tracker.ended("s1", { type: "bg_ended", taskId: "m1", toolUseId: null, status: "completed", summary: null, outputFile: null })
    assert.equal(tracker.monitorsToScan("s1", 0).length, 0)
  })

  it("exitCodeOf lee el código del resumen", () => {
    assert.equal(exitCodeOf('Background command "x" completed (exit code 0)'), 0)
    assert.equal(exitCodeOf('Background command "x" failed with exit code 127'), 127)
    assert.equal(exitCodeOf('Monitor "x" stream ended'), null)
    assert.equal(exitCodeOf(null), null)
  })

  it("el comando no muestra secretos conocidos y se recorta", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    const token = "ghp_" + "a".repeat(30)
    tracker.started(
      "s1",
      { type: "bg_started", taskId: "t1", runId: null, toolUseId: "u1", taskType: "local_bash", description: "d", isBackgrounded: true, ambient: false, claudeSessionId: "c1" },
      { runtimeStartedAt: 1, taskSessionId: "boot", call: { name: "Bash", input: { command: `curl -H "Authorization: ${token}" ${"x".repeat(1000)}` } } }
    )
    const [t] = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.ok(!t!.command!.includes(token))
    assert.ok(t!.command!.length <= 400)
  })
})

describe("tareas en segundo plano: estados que no llegan por el stream", () => {
  it("al terminar el proceso, lo que seguía corriendo queda 'lost' y no se muestra como activo", () => {
    const store = new MemoryStore()
    const tracker = new BackgroundTasks({ store, now: ticking() })
    play(fixture("print-mode").slice(0, 9), tracker)
    assert.ok(tracker.view("s1", { runtimeStartedAt: 1 }).some((t) => t.status === "running"))
    tracker.runtimeEnded("s1")
    const after = tracker.view("s1", null)
    assert.ok(after.length > 0 && after.every((t) => t.status === "lost" && t.endedAt))
  })

  it("si el proceso de ahora no es el que la lanzó, se ve 'lost' aunque nadie haya avisado", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    play(fixture("print-mode").slice(0, 9), tracker, "s1", 1)
    assert.ok(tracker.view("s1", { runtimeStartedAt: 1 }).some((t) => t.status === "running"))
    assert.ok(tracker.view("s1", { runtimeStartedAt: 2 }).every((t) => t.status === "lost"))
    assert.ok(tracker.view("s1", null).every((t) => t.status === "lost"))
  })

  it("una tarea que ya no está en la lista de Claude Code y no avisó queda 'lost'; el aviso que llega después la corrige", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    const start = { type: "bg_started" as const, taskId: "t1", runId: "r", toolUseId: "u1", taskType: "local_bash", description: "d", isBackgrounded: true, ambient: false, claudeSessionId: "c1" }
    tracker.started("s1", start, { runtimeStartedAt: 1, taskSessionId: "boot" })
    assert.equal(tracker.list("s1", { type: "bg_list", tasks: [] }, { runtimeStartedAt: 1 }), true)
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 })[0]!.status, "lost")
    tracker.ended("s1", { type: "bg_ended", taskId: "t1", toolUseId: "u1", status: "completed", summary: "Background command \"d\" completed (exit code 0)", outputFile: null })
    const [t] = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.equal(t!.status, "completed")
    assert.equal(t!.exitCode, 0)
  })

  it("una dada por perdida que Claude Code sigue listando (mismo proceso) vuelve a correr", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    const start = { type: "bg_started" as const, taskId: "t1", runId: "r", toolUseId: "u1", taskType: "local_bash", description: "d", isBackgrounded: true, ambient: false, claudeSessionId: "c1" }
    tracker.started("s1", start, { runtimeStartedAt: 1, taskSessionId: "boot" })
    tracker.list("s1", { type: "bg_list", tasks: [] }, { runtimeStartedAt: 1 })
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 })[0]!.status, "lost")
    tracker.list("s1", { type: "bg_list", tasks: [{ taskId: "t1", taskType: "local_bash", description: "d" }] }, { runtimeStartedAt: 1 })
    const [t] = tracker.view("s1", { runtimeStartedAt: 1 })
    assert.equal(t!.status, "running")
    assert.equal(t!.endedAt, null)
    // La de un proceso anterior, no.
    tracker.runtimeEnded("s1")
    tracker.list("s1", { type: "bg_list", tasks: [{ taskId: "t1", taskType: "local_bash", description: "d" }] }, { runtimeStartedAt: 2 })
    assert.equal(tracker.view("s1", { runtimeStartedAt: 2 })[0]!.status, "lost")
  })

  it("una tarea que solo aparece en la lista y no es un comando (mantenimiento, otro tipo) no se registra sola", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    assert.equal(tracker.list("s1", { type: "bg_list", tasks: [{ taskId: "x", taskType: "dream", description: "limpieza" }] }, { runtimeStartedAt: 1 }), false)
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 }).length, 0)
  })

  it("las terminadas se muestran 24 horas; las que corren, siempre", () => {
    let t = 1_000_000
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: () => t })
    const mk = (taskId: string) => ({ type: "bg_started" as const, taskId, runId: null, toolUseId: null, taskType: "local_bash", description: taskId, isBackgrounded: true, ambient: false, claudeSessionId: "c1" })
    tracker.started("s1", mk("viva"), { runtimeStartedAt: 1, taskSessionId: "boot" })
    tracker.started("s1", mk("vieja"), { runtimeStartedAt: 1, taskSessionId: "boot" })
    tracker.ended("s1", { type: "bg_ended", taskId: "vieja", toolUseId: null, status: "completed", summary: null, outputFile: null })
    t += 23 * 3600_000
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 }).length, 2)
    t += 2 * 3600_000
    assert.deepEqual(tracker.view("s1", { runtimeStartedAt: 1 }).map((x) => x.id), ["viva"])
  })

  it("lo ambient (mantenimiento de Claude Code) y los subagentes no se siguen", () => {
    const tracker = new BackgroundTasks({ store: new MemoryStore(), now: ticking() })
    const base = { type: "bg_started" as const, runId: null, toolUseId: null, description: "x", isBackgrounded: true, claudeSessionId: "c1" }
    assert.equal(tracker.started("s1", { ...base, taskId: "a", taskType: "local_bash", ambient: true }, { runtimeStartedAt: 1, taskSessionId: "boot" }), false)
    assert.equal(tracker.started("s1", { ...base, taskId: "b", taskType: "local_agent", ambient: false }, { runtimeStartedAt: 1, taskSessionId: "boot" }), false)
    assert.equal(tracker.view("s1", { runtimeStartedAt: 1 }).length, 0)
  })
})

describe("tareas en segundo plano: reconstruidas tras reiniciar el server", () => {
  let dir: string
  let db: Db
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-bg-"))
    db = new Db(path.join(dir, "t.db"))
  })
  afterEach(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const storeOf = (): BackgroundStore => ({
    load: (id) => db.loadBackgroundTasks(id),
    save: (id, rec) => db.saveBackgroundTask(id, rec),
    markLost: (id, at) => db.markBackgroundLost(id, at),
    prune: (before) => db.pruneBackgroundTasks(before),
  })

  it("las terminadas vuelven iguales; las que corrían quedan 'lost'", () => {
    const first = new BackgroundTasks({ store: storeOf(), now: ticking() })
    play(fixture("exit-codes"), first)
    play(fixture("print-mode").slice(0, 9), first, "s2")
    const before = first.view("s1", { runtimeStartedAt: 1 })
    assert.ok(before.length === 4)
    // Reinicio: el server nuevo marca lo que corría como perdido y arma todo de la base.
    db.markBackgroundLost(null, 5_000_000)
    const second = new BackgroundTasks({ store: storeOf(), now: ticking(6_000_000) })
    assert.deepEqual(second.view("s1", null), before)
    const lost = second.view("s2", null)
    assert.ok(lost.length > 0 && lost.every((t) => t.status === "lost" && t.endedAt === 5_000_000))
  })

  it("la ruta de salida y el id de la conversación sobreviven (y el contador del Monitor)", () => {
    const first = new BackgroundTasks({ store: storeOf(), now: ticking() })
    play(fixture("stop-task"), first)
    const rows = db.loadBackgroundTasks("s1")
    assert.equal(rows.length, 2)
    for (const r of rows) {
      assert.match(r.outputFile!, /\/tasks\/[a-z0-9]+\.output$/)
      assert.match(r.claudeSessionIds[0]!, /^[0-9a-f-]{36}$/)
    }
    const monitor = new BackgroundTasks({ store: storeOf(), now: ticking(2_000_000) }).view("s1", null).find((t) => t.kind === "monitor")!
    assert.equal(monitor.eventCount, 1)
  })

  it("borrar la sesión borra sus tareas, y prune saca las viejas", () => {
    const tr = new BackgroundTasks({ store: storeOf(), now: ticking() })
    play(fixture("stop-task"), tr)
    db.pruneBackgroundTasks(1)
    assert.equal(db.loadBackgroundTasks("s1").length, 2)
    db.pruneBackgroundTasks(99_999_999_999)
    assert.equal(db.loadBackgroundTasks("s1").length, 0)
  })
})
