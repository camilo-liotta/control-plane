import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { applyOutput, EMPTY_OUTPUT, eventsText, OUTPUT_KEEP, runningText, sinceText, splitTasks, stateOf, taskTitle } from "../src/shared/background-tasks.ts"
import type { BackgroundOutput, BackgroundTask } from "../src/shared/types.ts"

const task = (over: Partial<BackgroundTask> = {}): BackgroundTask => ({
  id: "t1",
  kind: "shell",
  description: "servidor",
  command: "npm run dev",
  toolUseId: null,
  startedAt: 0,
  endedAt: null,
  status: "running",
  exitCode: null,
  summary: null,
  eventCount: 0,
  lastEventAt: null,
  stopRequestedAt: null,
  hasOutput: true,
  ...over,
})
const out = (over: Partial<BackgroundOutput> = {}): BackgroundOutput => ({ text: "", offset: 0, size: 0, truncated: false, reset: false, done: false, ...over })

describe("En segundo plano: textos y estados", () => {
  it("cada estado, con su código de salida", () => {
    assert.deepEqual(stateOf(task()), { label: "Corriendo", tone: "working" })
    assert.deepEqual(stateOf(task({ stopRequestedAt: 5 })), { label: "Cortando…", tone: "pending" })
    assert.deepEqual(stateOf(task({ status: "completed", exitCode: 0 })), { label: "Terminó · código 0", tone: "done" })
    assert.deepEqual(stateOf(task({ status: "completed", kind: "monitor" })), { label: "Terminó", tone: "done" })
    assert.deepEqual(stateOf(task({ status: "failed", exitCode: 3 })), { label: "Falló · código 3", tone: "error" })
    assert.deepEqual(stateOf(task({ status: "killed" })), { label: "Cortada", tone: "idle" })
    assert.deepEqual(stateOf(task({ status: "lost" })), { label: "Se perdió", tone: "idle" })
  })

  it("separa lo que corre de lo que terminó", () => {
    const { running, finished } = splitTasks([task({ id: "a" }), task({ id: "b", status: "killed" }), task({ id: "c", status: "lost" })])
    assert.deepEqual(running.map((t) => t.id), ["a"])
    assert.deepEqual(finished.map((t) => t.id), ["b", "c"])
  })

  it("qué es la tarea: descripción, o el comando, o el tipo", () => {
    assert.equal(taskTitle(task()), "servidor")
    assert.equal(taskTitle(task({ description: " ", command: "tail -f a.log\nsegunda" })), "tail -f a.log")
    assert.equal(taskTitle(task({ description: "", command: null, kind: "monitor" })), "Escucha")
    assert.equal(taskTitle(task({ description: "", command: null })), "Comando")
  })

  it("cuánto lleva corriendo y cuántos eventos pasó", () => {
    const min = 60_000
    assert.equal(sinceText(0, 30_000), "hace menos de 1 min")
    assert.equal(sinceText(0, 5 * min), "hace 5 min")
    assert.equal(sinceText(0, 70 * min), "hace 1 h 10 min")
    assert.equal(sinceText(0, 120 * min), "hace 2 h")
    assert.equal(sinceText(0, 25 * 60 * min), "hace 1 día")
    assert.equal(eventsText(0), "sin eventos todavía")
    assert.equal(eventsText(1), "1 evento")
    assert.equal(eventsText(12), "12 eventos")
    assert.equal(runningText(1), "1 corriendo en segundo plano")
    assert.equal(runningText(2), "2 corriendo en segundo plano")
  })
})

describe("En segundo plano: la salida que llega de a tramos", () => {
  it("el primer tramo reemplaza; los siguientes se agregan", () => {
    let s = applyOutput(EMPTY_OUTPUT, out({ text: "a\n", offset: 2, truncated: true }))
    assert.deepEqual(s, { text: "a\n", offset: 2, cut: true, done: false })
    s = applyOutput(s, out({ text: "b\n", offset: 4 }))
    assert.equal(s.text, "a\nb\n")
    assert.equal(s.offset, 4)
    assert.equal(s.cut, true, "lo cortado atrás sigue cortado")
    s = applyOutput(s, out({ text: "", offset: 4, done: true }))
    assert.equal(s.done, true)
  })

  it("un reset (el archivo cambió) empieza de nuevo", () => {
    const s = applyOutput({ text: "viejo\n", offset: 6, cut: true, done: false }, out({ text: "nuevo\n", offset: 6, reset: true }))
    assert.deepEqual(s, { text: "nuevo\n", offset: 6, cut: false, done: false })
  })

  it("no guarda más de OUTPUT_KEEP: suelta el principio desde un salto de línea", () => {
    const line = "x".repeat(99) + "\n"
    const big = line.repeat(Math.ceil((OUTPUT_KEEP * 1.5) / line.length))
    const s = applyOutput(EMPTY_OUTPUT, out({ text: big, offset: big.length }))
    assert.ok(s.text.length <= OUTPUT_KEEP)
    assert.ok(s.text.startsWith("xxx") && s.text.endsWith("\n"))
    assert.equal(s.text.length % line.length, 0, "no deja una línea a medias")
    assert.equal(s.cut, true)
  })
})
