import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"

import { claudeTmpRoots, OUTPUT_CHUNK, projectDirName, readOutput, resolveOutputFile, scanLines } from "../src/background-output.ts"

const uid = process.getuid!()
const SID = "11111111-2222-3333-4444-555555555555"

describe("salida de las tareas en segundo plano: qué archivo se lee", () => {
  let tmp: string
  let root: string
  let cwd: string
  let tasks: string
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cp-bgout-")))
    root = path.join(tmp, `claude-${uid}`)
    cwd = "/work/mi proyecto"
    tasks = path.join(root, projectDirName(cwd), SID, "tasks")
    fs.mkdirSync(tasks, { recursive: true })
    fs.writeFileSync(path.join(tasks, "t1.output"), "hola\n")
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const target = (over: Partial<Parameters<typeof resolveOutputFile>[0]> = {}) => ({ id: "t1", claudeSessionIds: [SID], outputFile: path.join(tasks, "t1.output"), cwd, ...over })
  const resolve = (t = target(), roots = [root], u = uid) => resolveOutputFile(t, roots, u)

  it("la ruta que informó Claude Code, adentro de su carpeta temporal", () => {
    assert.equal(resolve(), path.join(tasks, "t1.output"))
  })

  it("sin la ruta (un Monitor la informa recién al terminar), la arma con la carpeta del proyecto o la busca", () => {
    assert.equal(resolve(target({ outputFile: null })), path.join(tasks, "t1.output"))
    // El nombre de la carpeta no coincide con el cwd (por ejemplo, un worktree): se busca entre los proyectos.
    assert.equal(resolve(target({ outputFile: null, cwd: "/otro/lado" })), path.join(tasks, "t1.output"))
  })

  it("una ruta afuera de la carpeta temporal de Claude Code no se lee, aunque exista", () => {
    const outside = path.join(tmp, "afuera", SID, "tasks")
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, "t7.output"), "secreto")
    // Este id solo existe afuera: no hay nada que devolver.
    assert.equal(resolve(target({ id: "t7", outputFile: path.join(outside, "t7.output"), cwd: null })), null)
    assert.equal(resolve(target({ id: "passwd", outputFile: "/etc/passwd", cwd: null })), null)
    assert.equal(resolve(target({ id: "t7", outputFile: path.join(tasks, "..", "..", "..", "..", "afuera", SID, "tasks", "t7.output"), cwd: null })), null)
    // Una ruta mala no la reemplaza por otra: si el archivo de la tarea está en su lugar, se lo encuentra ahí y no en la ruta que vino.
    assert.equal(resolve(target({ outputFile: path.join(outside, "t7.output"), cwd: null })), path.join(tasks, "t1.output"))
  })

  it("un symlink que apunta afuera no se sigue", () => {
    const secret = path.join(tmp, "secreto.txt")
    fs.writeFileSync(secret, "token")
    fs.symlinkSync(secret, path.join(tasks, "t2.output"))
    assert.equal(resolve(target({ id: "t2", outputFile: path.join(tasks, "t2.output") })), null)
    // Tampoco la carpeta `tasks` como symlink a otra parte.
    const other = path.join(tmp, "otra", "tasks")
    fs.mkdirSync(other, { recursive: true })
    fs.writeFileSync(path.join(other, "t3.output"), "otra")
    const sid2 = "99999999-2222-3333-4444-555555555555"
    fs.mkdirSync(path.join(root, "-p2", sid2), { recursive: true })
    fs.symlinkSync(other, path.join(root, "-p2", sid2, "tasks"))
    assert.equal(resolve(target({ id: "t3", claudeSessionIds: [sid2], outputFile: path.join(root, "-p2", sid2, "tasks", "t3.output") })), null)
  })

  it("un symlink a otro archivo de la misma carpeta (de otra tarea) tampoco: tiene que ser el de ESTA tarea", () => {
    fs.writeFileSync(path.join(tasks, "t9.output"), "de otra tarea")
    fs.symlinkSync(path.join(tasks, "t9.output"), path.join(tasks, "t2.output"))
    assert.equal(resolve(target({ id: "t2", outputFile: path.join(tasks, "t2.output") })), null)
  })

  it("el archivo de otra tarea o de otra conversación no pasa", () => {
    fs.writeFileSync(path.join(tasks, "t2.output"), "otra tarea")
    // La ruta es de t2 pero se pide t6, que no existe.
    assert.equal(resolve(target({ id: "t6", outputFile: path.join(tasks, "t2.output"), cwd: null })), null)
    // Otra conversación (mismo proyecto): el id de la conversación no es el de la tarea.
    const sid2 = "99999999-2222-3333-4444-555555555555"
    fs.mkdirSync(path.join(root, projectDirName(cwd), sid2, "tasks"), { recursive: true })
    fs.writeFileSync(path.join(root, projectDirName(cwd), sid2, "tasks", "t8.output"), "de otra sesión")
    assert.equal(resolve(target({ id: "t8", outputFile: path.join(root, projectDirName(cwd), sid2, "tasks", "t8.output"), cwd: null })), null)
    // El mismo task_id con el id de conversación de otra: no está en esa carpeta.
    assert.equal(resolve(target({ claudeSessionIds: ["00000000-0000-0000-0000-000000000000"], outputFile: null })), null)
  })

  it("lo que no es un archivo (una carpeta) o no existe, no se lee", () => {
    fs.mkdirSync(path.join(tasks, "t4.output"))
    assert.equal(resolve(target({ id: "t4", outputFile: path.join(tasks, "t4.output") })), null)
    assert.equal(resolve(target({ id: "t5", outputFile: path.join(tasks, "t5.output"), cwd: null })), null)
  })

  it("ids raros (con ../ o vacíos) se rechazan antes de tocar el disco", () => {
    assert.equal(resolve(target({ id: "../t1" })), null)
    assert.equal(resolve(target({ id: "" })), null)
    assert.equal(resolve(target({ claudeSessionIds: ["../x"] })), null)
    assert.equal(resolve(target({ claudeSessionIds: [] })), null)
  })

  it("la carpeta de Claude Code tiene que ser del usuario y no un symlink", () => {
    assert.equal(resolve(target(), [root], uid + 1), null)
    const link = path.join(tmp, `claude-link`)
    fs.symlinkSync(root, link)
    assert.equal(resolve(target({ outputFile: path.join(link, projectDirName(cwd), SID, "tasks", "t1.output") }), [link]), null)
    assert.equal(resolve(target(), []), null)
  })

  it("las carpetas permitidas: CLAUDE_CODE_TMPDIR si está, y el tmp del sistema; sin uid ninguna", () => {
    assert.deepEqual(claudeTmpRoots({ CLAUDE_CODE_TMPDIR: "/x/y" }, { uid: 1000 }), ["/x/y/claude-1000", path.join(os.tmpdir(), "claude-1000")])
    assert.deepEqual(claudeTmpRoots({}, { uid: 501 }), [path.join(os.tmpdir(), "claude-501")])
    assert.deepEqual(claudeTmpRoots({}, { uid: null }), [])
  })
})

describe("salida de las tareas en segundo plano: leer el archivo", () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-bgread-"))
    file = path.join(dir, "t1.output")
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("sin offset devuelve la cola: los últimos 64 KB, desde el principio de una línea", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `línea ${i} ${"x".repeat(20)}`)
    fs.writeFileSync(file, lines.join("\n") + "\n")
    const size = fs.statSync(file).size
    assert.ok(size > OUTPUT_CHUNK)
    const out = readOutput(file, { offset: null, running: false })
    assert.equal(out.truncated, true)
    assert.equal(out.size, size)
    assert.equal(out.offset, size)
    assert.ok(Buffer.byteLength(out.text) <= OUTPUT_CHUNK)
    assert.ok(out.text.startsWith("línea ") && out.text.endsWith("x\n"))
    assert.ok(out.text.includes("línea 4999"))
    assert.equal(out.done, true)
    assert.equal(out.reset, false)
  })

  it("un secreto no queda partido entre dos tramos: se corta en un salto de línea", () => {
    const token = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUV"
    // El token empieza justo antes del límite del primer tramo.
    const head = "x\n".repeat(Math.floor((OUTPUT_CHUNK - 12) / 2))
    fs.writeFileSync(file, head + `TOKEN=${token}\n` + "y\n".repeat(60_000))
    let offset = 0
    let all = ""
    for (let i = 0; i < 10; i++) {
      const out = readOutput(file, { offset, running: false })
      all += out.text
      assert.ok(out.text === "" || out.text.endsWith("\n"), "cada tramo termina en una línea entera")
      offset = out.offset
      if (out.done) break
    }
    assert.ok(all.includes("TOKEN=ghp_•••"))
    assert.ok(!all.includes("ABCDEFGHIJ"))
    assert.equal(offset, fs.statSync(file).size)
  })

  it("un archivo chico se devuelve entero y no está truncado", () => {
    fs.writeFileSync(file, "uno\ndos\n")
    const out = readOutput(file, { offset: null, running: true, now: Date.now() })
    assert.deepEqual({ ...out }, { text: "uno\ndos\n", offset: 8, size: 8, truncated: false, reset: false, done: false })
  })

  it("con offset sigue desde ahí y solo trae lo nuevo", () => {
    fs.writeFileSync(file, "uno\n")
    const a = readOutput(file, { offset: null, running: true })
    fs.appendFileSync(file, "dos\ntres\n")
    const b = readOutput(file, { offset: a.offset, running: true })
    assert.equal(b.text, "dos\ntres\n")
    assert.equal(b.offset, 13)
    const c = readOutput(file, { offset: b.offset, running: true })
    assert.equal(c.text, "")
    assert.equal(c.offset, 13)
    assert.equal(readOutput(file, { offset: 13, running: false }).done, true)
  })

  it("un offset mayor al tamaño (el archivo cambió) arranca de nuevo con reset", () => {
    fs.writeFileSync(file, "nuevo\n")
    const out = readOutput(file, { offset: 5000, running: false })
    assert.equal(out.reset, true)
    assert.equal(out.text, "nuevo\n")
  })

  it("un tramo tiene tope y se corta en un salto de línea; una línea más larga que el tope se corta igual", () => {
    fs.writeFileSync(file, "a".repeat(10) + "\n" + "b".repeat(30) + "\n" + "c".repeat(200) + "\n")
    const a = readOutput(file, { offset: 0, running: false, max: 50 })
    assert.equal(a.text, "a".repeat(10) + "\n" + "b".repeat(30) + "\n")
    assert.equal(a.done, false)
    let text = a.text
    let offset = a.offset
    for (let i = 0; i < 10 && offset < a.size; i++) {
      const n = readOutput(file, { offset, running: false, max: 50 })
      assert.ok(Buffer.byteLength(n.text) <= 50)
      text += n.text
      offset = n.offset
    }
    assert.equal(text, fs.readFileSync(file, "utf8"))
  })

  it("la línea sin terminar espera mientras el archivo sigue cambiando, y sale cuando para o termina la tarea", () => {
    fs.writeFileSync(file, "completa\nmedia")
    const now = fs.statSync(file).mtimeMs + 100
    const held = readOutput(file, { offset: 0, running: true, now })
    assert.equal(held.text, "completa\n")
    assert.equal(held.offset, 9)
    const quiet = readOutput(file, { offset: held.offset, running: true, now: now + 5000 })
    assert.equal(quiet.text, "media")
    assert.equal(readOutput(file, { offset: 0, running: false, now }).text, "completa\nmedia")
  })

  it("no parte un carácter UTF-8 entre dos tramos", () => {
    fs.writeFileSync(file, "ñandú ✓\n")
    const bytes = fs.readFileSync(file)
    const a = readOutput(file, { offset: 0, running: false, max: 6 })
    assert.equal(a.text, "ñand")
    const b = readOutput(file, { offset: a.offset, running: false, max: 100 })
    assert.equal(a.text + b.text, bytes.toString("utf8"))
  })

  it("la cola no empieza en medio de un carácter", () => {
    fs.writeFileSync(file, "✓".repeat(40))
    const out = readOutput(file, { offset: null, running: false, max: 50 })
    assert.ok(!out.text.includes("�"))
    assert.ok(out.truncated)
  })

  it("pasa por scrubSecrets antes de devolver", () => {
    const gh = "ghp_" + "A".repeat(36)
    fs.writeFileSync(file, `export GH_TOKEN=${gh}\nsk_live_${"b".repeat(24)}\n`)
    const out = readOutput(file, { offset: null, running: false })
    assert.ok(!out.text.includes(gh))
    assert.ok(!out.text.includes("b".repeat(24)))
    assert.match(out.text, /ghp_•••/)
  })

  it("cuenta las líneas nuevas desde un offset, sin las vacías, el pie de Claude Code ni la última a medias", () => {
    fs.writeFileSync(file, "uno\ndos\n\ntres")
    const a = scanLines(file, 0)
    assert.equal(a.lines, 2)
    assert.equal(a.next, 9, "la línea sin terminar (\"tres\") espera")
    fs.appendFileSync(file, "\ncuatro\n")
    const b = scanLines(file, a.next)
    assert.equal(b.lines, 2)
    assert.equal(scanLines(file, b.next).lines, 0)
    fs.appendFileSync(file, "\n[exited with code 0]\n")
    const c = scanLines(file, b.next)
    assert.equal(c.lines, 0, "el pie no es una línea de la escucha")
    assert.ok(c.mtimeMs > 0)
    // Un archivo que se achicó se cuenta de nuevo.
    fs.writeFileSync(file, "a\n")
    assert.equal(scanLines(file, 1000).lines, 1)
  })

  it("un archivo de otro usuario no se lee", () => {
    fs.mkdirSync(path.join(dir, "root", "-p", SID, "tasks"), { recursive: true })
    fs.writeFileSync(path.join(dir, "root", "-p", SID, "tasks", "t1.output"), "x")
    assert.equal(resolveOutputFile({ id: "t1", claudeSessionIds: [SID], outputFile: path.join(dir, "root", "-p", SID, "tasks", "t1.output"), cwd: null }, [path.join(dir, "root")], process.getuid!() + 1), null)
  })

  it("no abre un symlink aunque se lo pasen", () => {
    fs.writeFileSync(file, "datos")
    const link = path.join(dir, "link.output")
    fs.symlinkSync(file, link)
    assert.throws(() => readOutput(link, { offset: null, running: false }))
  })
})
