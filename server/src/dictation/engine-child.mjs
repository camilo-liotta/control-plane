// El proceso hijo que corre el motor de voz. Está aparte porque el código nativo puede tirar abajo su
// proceso (sherpa llama a exit() con una configuración mala): así el server sigue.
//
// Solo usa módulos de Node: se empaqueta suelto, al lado de server.mjs (ver scripts/bundle.mjs).
// Antes de cargar nada nativo verifica los archivos contra los hashes que le pasa el server.
import { createHash } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { Worker } from "node:worker_threads"

// Sin server no queda nada que hacer. "disconnect" solo llega con el hilo libre, y el código nativo lo ocupa
// (o se cuelga): otro hilo mira que el server siga vivo y, si no, mata este proceso.
new Worker(
  `const { workerData: parent } = require("node:worker_threads")
  setInterval(() => {
    try {
      if (process.ppid === parent) return void process.kill(parent, 0)
    } catch (err) {
      if (err.code === "EPERM") return
    }
    process.kill(process.pid, "SIGKILL")
  }, 1000)`,
  { eval: true, workerData: process.ppid }
).unref()

let addon = null
let recognizer = null

function sha256(file) {
  const hash = createHash("sha256")
  const buffer = Buffer.alloc(1 << 20)
  const fd = fs.openSync(file, "r")
  try {
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0; ) hash.update(buffer.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest("hex")
}

const stamp = (s) => ({ bytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, ino: s.ino })
const same = (a, b) => !!a && !!b && a.bytes === b.bytes && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino

/**
 * Los datos se revisan si cambiaron desde que se verificaron; el código nativo, entero en cada carga y al
 * final, justo antes de cargarlo. Devuelve los datos que hubo que volver a revisar (para anotarlos).
 */
function verify({ dir, code, data }) {
  const fail = (file) => {
    throw Object.assign(new Error(`${file} no coincide con el archivo verificado`), { code: "integrity" })
  }
  const checked = {}
  for (const f of data) {
    const file = path.join(dir, f.path)
    const before = stamp(fs.statSync(file))
    if (before.bytes !== f.bytes) fail(f.path)
    if (same(f.seen, before)) continue
    if (sha256(file) !== f.sha256 || !same(before, stamp(fs.statSync(file)))) fail(f.path)
    checked[f.path] = before
  }
  // En la carpeta del motor no puede haber nada más: el sistema busca ahí las bibliotecas que carga el addon.
  const expected = new Set(code.map((f) => path.basename(f.path)))
  for (const name of fs.readdirSync(path.join(dir, "engine"))) if (!expected.has(name)) fail(`engine/${name}`)
  for (const f of code) {
    const file = path.join(dir, f.path)
    if (fs.statSync(file).size !== f.bytes || sha256(file) !== f.sha256) fail(f.path)
  }
  return checked
}

function load(m) {
  const checked = verify(m)
  addon = createRequire(import.meta.url)(path.join(m.dir, "engine", m.addon))
  const file = (p) => path.join(m.dir, p)
  recognizer = addon.createOfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      numThreads: m.threads,
      provider: "cpu",
      modelType: "nemo_transducer",
      tokens: file(m.model.tokens),
      transducer: { encoder: file(m.model.encoder), decoder: file(m.model.decoder), joiner: file(m.model.joiner) },
    },
  })
  if (!recognizer) throw new Error("el motor no pudo cargar el modelo")
  return checked
}

function transcribe(samples) {
  const stream = addon.createOfflineStream(recognizer)
  addon.acceptWaveformOffline(stream, { samples, sampleRate: 16000 })
  addon.decodeOfflineStream(recognizer, stream)
  return JSON.parse(addon.getOfflineStreamResultAsJson(stream)).text.trim()
}

process.on("message", (m) => {
  try {
    if (m.type === "load") {
      const checked = load(m)
      process.send({ type: "loaded", id: m.id, checked })
    } else if (m.type === "transcribe") {
      // Una copia propia: lo que llega del canal puede no estar alineado para el código nativo.
      process.send({ type: "text", id: m.id, text: transcribe(new Float32Array(m.samples)) })
    }
  } catch (err) {
    process.send({ type: "failed", id: m.id, message: err instanceof Error ? err.message : String(err), code: err?.code })
  }
})
// Sin server no queda nada que hacer: nunca queda huérfano.
process.on("disconnect", () => process.exit(0))
