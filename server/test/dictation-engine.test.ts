// La descarga y el proceso hijo, contra un server local y archivos chicos: nunca se baja el motor ni el modelo.
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

import { MODEL_PATHS, type Manifest } from "../src/dictation/manifest.ts"
import { Dictation, type DictationOptions } from "../src/dictation/service.ts"
import type { DictationStatus } from "../src/shared/types.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const childScript = path.join(here, "../src/dictation/engine-child.mjs")

/** Un addon de mentira con las funciones que usa el hijo. */
const FAKE_ADDON = `
module.exports = {
  createOfflineRecognizer: (config) => ({ config }),
  createOfflineStream: () => ({}),
  acceptWaveformOffline: (stream, wave) => { stream.wave = wave },
  decodeOfflineStream: (rec, stream) => {
    if (stream.wave.samples.length === 13) process.exit(7)
    if (stream.wave.samples.length === 17) {
      require("node:fs").writeFileSync(__dirname + "/../busy", "")
      for (;;) {}
    }
    stream.text = " " + stream.wave.samples.length + " muestras, " + rec.config.modelConfig.numThreads + " hilos, " + (process.env.LD_LIBRARY_PATH || "sin LD") + " "
  },
  getOfflineStreamResultAsJson: (stream) => JSON.stringify({ text: stream.text }),
  // El detector: hay voz mientras la ventana empieza con algo distinto de cero; la frase termina con la primera que no.
  createVoiceActivityDetector: (config) => ({ window: config.sileroVad.windowSize, fed: 0, start: null, queue: [] }),
  voiceActivityDetectorAcceptWaveform: (d, samples) => {
    if (samples.length !== d.window) process.exit(8)
    if (samples[0]) d.start ??= d.fed
    else if (d.start !== null) module.exports.voiceActivityDetectorFlush(d)
    d.fed += samples.length
  },
  voiceActivityDetectorIsEmpty: (d) => d.queue.length === 0,
  voiceActivityDetectorIsDetected: (d) => d.start !== null,
  voiceActivityDetectorFront: (d) => d.queue[0],
  voiceActivityDetectorPop: (d) => { d.queue.shift() },
  voiceActivityDetectorFlush: (d) => {
    if (d.start !== null) d.queue.push({ start: d.start, samples: new Float32Array(d.fed - d.start) })
    d.start = null
  },
  voiceActivityDetectorReset: (d) => { d.start = null; d.fed = 0 },
  voiceActivityDetectorClear: (d) => { d.queue.length = 0 },
}
`

function tar(entries: [string, Buffer][]): Buffer {
  const blocks: Buffer[] = []
  for (const [name, data] of entries) {
    const header = Buffer.alloc(512)
    header.write(name, 0)
    header.write(data.length.toString(8).padStart(11, "0"), 124)
    header[156] = 0x30
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)])
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex")
const pinned = (b: Buffer) => ({ bytes: b.length, sha256: sha(b) })

const BIG = Buffer.alloc(300_000, "modelo ")
const model: Record<string, Buffer> = {
  [MODEL_PATHS.encoder]: BIG,
  [MODEL_PATHS.decoder]: Buffer.from("decoder"),
  [MODEL_PATHS.joiner]: Buffer.from("joiner"),
  [MODEL_PATHS.tokens]: Buffer.from("tokens"),
  [MODEL_PATHS.vad]: Buffer.from("vad"),
}
const addon = Buffer.from(FAKE_ADDON)
const lib = Buffer.from("una biblioteca")
const tgz = gzipSync(
  tar([
    ["package/engine.cjs", addon],
    ["package/lib.so", lib],
    // Lo que sobra o se quiere escapar de la carpeta se ignora.
    ["package/../../escape.txt", Buffer.from("x")],
    ["../escape.txt", Buffer.from("x")],
    ["package/README.md", Buffer.from("x")],
  ])
)

// ------------------------------------------------------------------ el server de descargas

const serve: Record<string, Buffer> = { "/engine.tgz": tgz, ...Object.fromEntries(Object.entries(model).map(([p, b]) => [`/${p}`, b])) }
let requests: { url: string; range?: string }[] = []
/** Qué hacer con el próximo pedido del archivo grande. */
let trouble: "cut" | "hang" | "no-range" | "corrupt" | null = null
/** Corre una vez, antes de contestar el pedido de esa ruta. */
let meanwhile: { url: string; run: () => void } | null = null
let base = ""
const server = http.createServer((req, res) => {
  requests.push({ url: req.url!, range: req.headers.range })
  const change = meanwhile?.url === req.url ? meanwhile : null
  if (change) {
    meanwhile = null
    change.run()
  }
  let body = serve[req.url!]
  if (!body) return void res.writeHead(404).end()
  const big = req.url === `/${MODEL_PATHS.encoder}`
  if (big && trouble === "corrupt") body = Buffer.alloc(body.length, "z")
  let from = 0
  const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "")
  if (match && !(big && trouble === "no-range")) from = Number(match[1])
  res.writeHead(from ? 206 : 200, { "content-length": body.length - from, ...(from ? { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` } : {}) })
  if (big && (trouble === "cut" || trouble === "hang")) {
    // Con un respiro antes de cortar: si no, a veces se pierde lo que el cliente todavía no leyó.
    res.write(body.subarray(from, from + 100_000), () => trouble === "cut" && void setTimeout(() => res.destroy(), 100))
    return
  }
  res.end(body.subarray(from))
})

const dirs: string[] = []
const open: Dictation[] = []
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => {
  for (const d of open) await d.close()
  server.closeAllConnections()
  server.close()
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }))
})

const manifest = (): Manifest => ({
  version: "t",
  addon: "engine.cjs",
  files: Object.entries(model).map(([p, b]) => ({ path: p, url: `${base}/${p}`, ...pinned(b) })),
  engines: {
    test: { url: `${base}/engine.tgz`, ...pinned(tgz), files: [{ name: "engine.cjs", ...pinned(addon) }, { name: "lib.so", ...pinned(lib) }] },
  },
})

function setup(over: Partial<DictationOptions> = {}) {
  requests = []
  trouble = null
  meanwhile = null
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cp-dict-"))
  dirs.push(home)
  const settings = new Map<string, string>()
  const changes: DictationStatus[] = []
  const dictation = new Dictation({
    home,
    db: { getSetting: (k) => settings.get(k) ?? null, setSetting: (k, v) => void settings.set(k, v) },
    manifest: manifest(),
    platform: "test",
    childScript,
    onChange: (s) => changes.push(s),
    freeBytes: () => 1e12,
    ...over,
  })
  open.push(dictation)
  return { home, dictation, changes }
}

async function until(check: () => boolean, what: string) {
  const end = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > end) throw new Error(`no llegó: ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function installed(d: Dictation) {
  d.install()
  await until(() => d.status().state !== "downloading", "fin de la descarga")
  return d.status()
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const total = () => Object.values(model).reduce((n, b) => n + b.length, 0) + tgz.length

describe("dictado: descarga", () => {
  it("nada se baja sin pedirlo; al instalar queda todo verificado y nada fuera de la carpeta", async () => {
    const { home, dictation, changes } = setup()
    dictation.status()
    assert.equal(requests.length, 0)
    assert.equal(dictation.install().state, "downloading")
    await until(() => dictation.status().state === "ready", "ready")
    assert.equal(changes.at(-1)!.state, "ready")
    assert.equal(changes.at(-1)!.downloadBytes, total())
    assert.deepEqual(fs.readdirSync(dictation.root), ["t"])
    assert.deepEqual(fs.readdirSync(path.join(dictation.dir, "engine")).sort(), ["engine.cjs", "lib.so"])
    assert.deepEqual(fs.readdirSync(dictation.dir).sort(), ["engine", "installed.json", "model"])
    assert.equal(fs.existsSync(path.join(home, "escape.txt")), false)
    assert.equal(fs.existsSync(path.join(dictation.root, "escape.txt")), false)
    const before = requests.length
    dictation.install()
    assert.equal(requests.length, before, "instalado no se vuelve a bajar")
  })

  it("si se corta, queda lo bajado y el próximo intento sigue desde ahí", async () => {
    const { dictation } = setup()
    trouble = "cut"
    const failed = await installed(dictation)
    assert.equal(failed.state, "failed")
    assert.ok(failed.error)
    assert.ok(failed.receivedBytes >= 100_000 && failed.receivedBytes < total(), String(failed.receivedBytes))
    assert.equal(fs.existsSync(dictation.dir), false, "a medias no se usa")
    trouble = null
    requests = []
    assert.equal((await installed(dictation)).state, "ready")
    assert.equal(requests.find((r) => r.url === `/${MODEL_PATHS.encoder}`)!.range, "bytes=100000-")
  })

  it("si el server no respeta el Range, empieza ese archivo de cero", async () => {
    const { dictation } = setup()
    trouble = "cut"
    await installed(dictation)
    trouble = "no-range"
    assert.equal((await installed(dictation)).state, "ready")
    assert.equal(fs.statSync(path.join(dictation.dir, MODEL_PATHS.encoder)).size, BIG.length)
  })

  it("sin datos por un rato, la da por cortada", async () => {
    const { dictation } = setup()
    // El tope es por archivo y sin recibir nada: chico solo para el test.
    const real = setTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => real(fn, ms === 60_000 ? 100 : ms)) as typeof setTimeout
    try {
      trouble = "hang"
      const s = await installed(dictation)
      assert.equal(s.state, "failed")
      assert.match(s.error!, /se cortó/)
    } finally {
      globalThis.setTimeout = real
    }
  })

  it("cancelar frena y deja lo bajado", async () => {
    const { dictation } = setup()
    trouble = "hang"
    dictation.install()
    // El progreso cuenta lo recibido, que puede no estar todavía en el disco: lo que queda al cancelar es lo escrito.
    const part = path.join(`${dictation.dir}.partial`, `${MODEL_PATHS.encoder}.part`)
    await until(() => fs.existsSync(part) && fs.statSync(part).size >= 100_000, "algo escrito")
    const s = await dictation.cancelInstall()
    assert.equal(s.state, "missing")
    assert.equal(s.error, null)
    assert.ok(s.receivedBytes >= 100_000)
    trouble = null
    assert.equal((await installed(dictation)).state, "ready")
  })

  it("un archivo que no coincide con su sha256 se descarta", async () => {
    const { dictation } = setup()
    trouble = "corrupt"
    const s = await installed(dictation)
    assert.equal(s.state, "failed")
    assert.match(s.error!, /no coincide/)
    assert.equal(fs.existsSync(dictation.dir), false)
    const partial = `${dictation.dir}.partial`
    assert.equal(fs.existsSync(path.join(partial, MODEL_PATHS.encoder)), false)
    assert.equal(fs.existsSync(path.join(partial, `${MODEL_PATHS.encoder}.part`)), false)
  })

  it("un archivo cambiado después de verificado y antes de terminar no queda instalado", async () => {
    const { dictation } = setup()
    const file = path.join(`${dictation.dir}.partial`, MODEL_PATHS.encoder)
    // El encoder ya se verificó cuando se pide el decoder.
    meanwhile = { url: `/${MODEL_PATHS.decoder}`, run: () => fs.writeFileSync(file, Buffer.alloc(BIG.length, "z")) }
    const s = await installed(dictation)
    assert.equal(s.state, "failed")
    assert.match(s.error!, /cambió mientras se instalaba/)
    assert.equal(fs.existsSync(dictation.dir), false)
    assert.equal((await installed(dictation)).state, "ready")
    assert.equal(sha(fs.readFileSync(path.join(dictation.dir, MODEL_PATHS.encoder))), sha(BIG))
  })

  it("sin espacio en disco no baja nada", async () => {
    const { dictation } = setup({ freeBytes: () => 1000 })
    const s = await installed(dictation)
    assert.equal(s.state, "failed")
    assert.match(s.error!, /espacio/)
    assert.equal(requests.length, 0)
  })

  it("borrar corta la descarga y saca todo", async () => {
    const { dictation } = setup()
    trouble = "hang"
    dictation.install()
    await until(() => dictation.status().receivedBytes >= 100_000, "algo bajado")
    const s = await dictation.uninstall()
    assert.equal(s.state, "missing")
    assert.equal(s.receivedBytes, 0)
    assert.equal(fs.existsSync(dictation.root), false)
  })
})

describe("dictado: el proceso hijo", () => {
  it("carga al pedirlo, transcribe con 4 hilos o menos y sin heredar LD_LIBRARY_PATH", async () => {
    const before = process.env.LD_LIBRARY_PATH
    process.env.LD_LIBRARY_PATH = "/tmp/otra"
    try {
      const { dictation } = setup()
      await installed(dictation)
      assert.equal(dictation.enginePid, null, "instalar no levanta el motor")
      const threads = Math.min(4, os.availableParallelism())
      assert.equal(await dictation.transcribe(new Float32Array(1600)), `1600 muestras, ${threads} hilos, sin LD`)
      assert.notEqual(dictation.enginePid, null)
    } finally {
      if (before === undefined) delete process.env.LD_LIBRARY_PATH
      else process.env.LD_LIBRARY_PATH = before
    }
  })

  it("corta en frases por ventanas enteras, aunque el audio llegue partido", async () => {
    const { dictation } = setup()
    await installed(dictation)
    const process = (await dictation.speech("vad-reset")).process
    const audio = new Float32Array(512 * 4)
    audio.fill(0.5, 0, 512 * 3)
    // 700 muestras: una ventana y un resto, que se completa con lo que sigue.
    assert.deepEqual(await dictation.speech("vad-feed", audio.subarray(0, 700)), { segments: [], speechStart: 0, process })
    assert.deepEqual(await dictation.speech("vad-feed", audio.subarray(700)), { segments: [{ start: 0, end: 1536 }], speechStart: null, process })
    await dictation.speech("vad-reset")
    assert.equal((await dictation.speech("vad-feed", audio.subarray(0, 1024))).speechStart, 0)
    assert.deepEqual((await dictation.speech("vad-flush")).segments, [{ start: 0, end: 1024 }])
  })

  it("si se cae, falla ese pedido y el siguiente lo vuelve a levantar", async () => {
    const { dictation } = setup({ engine: { threads: 2 } })
    await installed(dictation)
    await dictation.load()
    const first = dictation.enginePid!
    await assert.rejects(dictation.transcribe(new Float32Array(13)), /se cerró solo/)
    assert.equal(await dictation.transcribe(new Float32Array(5)), "5 muestras, 2 hilos, sin LD")
    const second = dictation.enginePid!
    assert.notEqual(second, first)
    process.kill(second, "SIGKILL")
    await until(() => dictation.enginePid === null, "se entera de que murió")
    assert.equal(await dictation.transcribe(new Float32Array(6)), "6 muestras, 2 hilos, sin LD")
    assert.equal(dictation.status().state, "ready", "una caída no invalida lo instalado")
  })

  it("se apaga sin uso y al cerrar", async () => {
    const { dictation } = setup({ engine: { idleMs: 200 } })
    await installed(dictation)
    await dictation.load()
    const pid = dictation.enginePid!
    await until(() => dictation.enginePid === null && !alive(pid), "apagado por inactivo")
    await dictation.load()
    const other = dictation.enginePid!
    await dictation.close()
    await until(() => !alive(other), "muerto al cerrar")
    await assert.rejects(dictation.transcribe(new Float32Array(5)), /se cerró/)
    assert.equal(dictation.enginePid, null, "cerrado no vuelve a levantarse")
  })

  for (const [what, change] of [
    ["el addon", (dir: string) => fs.appendFileSync(path.join(dir, "engine/engine.cjs"), "// otro")],
    ["una biblioteca, con el mismo tamaño", (dir: string) => fs.writeFileSync(path.join(dir, "engine/lib.so"), Buffer.alloc(lib.length, "z"))],
    ["un archivo de más en el motor", (dir: string) => fs.writeFileSync(path.join(dir, "engine/otra.dll"), "z")],
    ["el modelo, con el mismo tamaño", (dir: string) => fs.writeFileSync(path.join(dir, MODEL_PATHS.encoder), Buffer.alloc(BIG.length, "z"))],
  ] as const) {
    it(`no carga si cambió ${what}, y se puede volver a bajar`, async () => {
      const { dictation } = setup()
      await installed(dictation)
      change(dictation.dir)
      await assert.rejects(dictation.load(), /no coincide|verificados|Falta bajar/)
      assert.equal(dictation.enginePid, null)
      const s = dictation.status()
      assert.notEqual(s.state, "ready")
      requests = []
      assert.equal((await installed(dictation)).state, "ready")
      // Lo que seguía bien no se baja de nuevo (el .tgz sí: se borra al instalar).
      const unchanged = `/${MODEL_PATHS.decoder}`
      assert.equal(requests.some((r) => r.url === unchanged), false)
      await dictation.load()
    })
  }

  it("si solo cambió la fecha del modelo, se vuelve a verificar una vez y se anota", async () => {
    const { dictation } = setup()
    await installed(dictation)
    const record = () => JSON.parse(fs.readFileSync(path.join(dictation.dir, "installed.json"), "utf8")).files[MODEL_PATHS.encoder]
    const before = record()
    fs.utimesSync(path.join(dictation.dir, MODEL_PATHS.encoder), new Date(), new Date(Date.now() - 100_000))
    await dictation.load()
    assert.notEqual(record().mtimeMs, before.mtimeMs)
    assert.equal(dictation.status().state, "ready")
  })

  for (const [when, samples] of [["sin hacer nada", null], ["colgado adentro del código nativo", 17]] as const) it(`si el server muere de golpe con el hijo ${when}, no queda huérfano`, async () => {
    const { home, dictation } = setup()
    await installed(dictation)
    const script = path.join(home, "parent.mjs")
    const spec = {
      dir: dictation.dir,
      addon: "engine.cjs",
      model: MODEL_PATHS,
      code: [["engine/engine.cjs", addon], ["engine/lib.so", lib]].map(([p, b]) => ({ path: p, ...pinned(b as Buffer) })),
      data: [],
    }
    fs.writeFileSync(
      script,
      `import { Engine } from ${JSON.stringify(new URL("../src/dictation/engine.ts", import.meta.url).href)}
const engine = new Engine({ script: ${JSON.stringify(childScript)}, spec: () => (${JSON.stringify(spec)}) })
await engine.load()
${samples ? `engine.transcribe(new Float32Array(${samples})).catch(() => {})` : ""}
process.send(engine.pid)
setInterval(() => {}, 1000)
`
    )
    const parent = fork(script, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] })
    const pid = await new Promise<number>((r) => parent.once("message", (m) => r(m as number)))
    assert.ok(alive(pid))
    if (samples) await until(() => fs.existsSync(path.join(dictation.dir, "busy")), "el hijo ocupado")
    parent.kill("SIGKILL")
    await until(() => !alive(pid), "el hijo terminó solo")
  })
})
