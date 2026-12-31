import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"

import fastifyWebsocket from "@fastify/websocket"
import Fastify from "fastify"

import type { Db } from "../src/db.ts"
import { MANIFEST, type Manifest } from "../src/dictation/manifest.ts"
import { registerDictation } from "../src/dictation/routes.ts"
import { Dictation } from "../src/dictation/service.ts"
import { localOnly } from "../src/http.ts"
import { redactSnapshot } from "../src/remote/redact.ts"
import { emptySnapshot } from "./remote-harness.ts"

const PORT = 4715
const ORIGIN = `http://127.0.0.1:${PORT}`
const HOST = `127.0.0.1:${PORT}`

const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const SMALL: Manifest = {
  version: "t",
  addon: "engine.node",
  files: [{ path: "model/a.bin", url: "http://127.0.0.1:1/a", bytes: 3, sha256: "x" }],
  engines: { "linux-x64": { url: "http://127.0.0.1:1/e.tgz", bytes: 10, sha256: "x", files: [{ name: "engine.node", bytes: 4, sha256: "x" }] } },
}

function setup(over: { platform?: string; now?: () => number } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cp-dict-"))
  dirs.push(home)
  const settings = new Map<string, string>()
  const db = {
    getSetting: (k: string) => settings.get(k) ?? null,
    setSetting: (k: string, v: string) => void settings.set(k, v),
    getSession: (id: string) => (id === "s1" ? { id, archivedAt: null } : id === "old" ? { id, archivedAt: 1 } : undefined),
  }
  const changes: string[] = []
  const dictation = new Dictation({ home, db, manifest: SMALL, platform: over.platform ?? "linux-x64", now: over.now, onChange: (s) => changes.push(s.state) })
  /** Deja instalados (con el tamaño justo) los archivos del manifiesto. */
  const fakeInstall = () => {
    for (const [file, size] of [["model/a.bin", 3], ["engine/engine.node", 4]] as const) {
      fs.mkdirSync(path.dirname(path.join(dictation.dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dictation.dir, file), "x".repeat(size))
    }
    fs.writeFileSync(path.join(dictation.dir, "installed.json"), JSON.stringify({ version: "t", files: {} }))
  }
  return { home, db: db as unknown as Db, dictation, changes, fakeInstall }
}

async function appFor(s: ReturnType<typeof setup>) {
  const app = Fastify()
  localOnly(app, PORT)
  await app.register(fastifyWebsocket)
  registerDictation(app, { db: s.db, dictation: s.dictation, port: PORT })
  await app.ready()
  return app
}

const headers = { host: HOST, origin: ORIGIN, "content-type": "application/json" }

describe("dictado: estado", () => {
  it("falta, instalado y sin motor para la máquina", () => {
    const s = setup()
    assert.deepEqual(s.dictation.status(), { state: "missing", downloadBytes: 13, receivedBytes: 0, diskBytes: 0, error: null, clean: true })
    s.fakeInstall()
    assert.equal(s.dictation.status().state, "ready")
    assert.equal(s.dictation.status().diskBytes, 7)
    fs.writeFileSync(path.join(s.dictation.dir, "model/a.bin"), "xx")
    assert.equal(s.dictation.status().state, "missing", "un archivo con otro tamaño no sirve")
    assert.equal(setup({ platform: "linux-arm64" }).dictation.status().state, "unsupported")
  })

  it("el manifiesto fija todo: https, sha256 completo y las cuatro plataformas", () => {
    assert.deepEqual(Object.keys(MANIFEST.engines).sort(), ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"])
    const all = [...MANIFEST.files, ...Object.values(MANIFEST.engines).flatMap((e) => [e, ...e.files])]
    for (const f of all) {
      assert.match(f.sha256, /^[0-9a-f]{64}$/)
      assert.ok(f.bytes > 0)
      if ("url" in f) assert.ok(String(f.url).startsWith("https://"), String(f.url))
    }
    for (const e of Object.values(MANIFEST.engines)) assert.ok(e.files.some((f) => f.name === MANIFEST.addon))
  })

  it("a un dispositivo remoto le llega como que no se puede", () => {
    const snap = emptySnapshot()
    snap.dictation = { state: "ready", downloadBytes: 5, receivedBytes: 0, diskBytes: 9, error: "x", clean: false }
    assert.deepEqual(redactSnapshot(snap).dictation, { state: "unsupported", downloadBytes: 0, receivedBytes: 0, diskBytes: 0, error: null, clean: false })
  })
})

describe("dictado: rutas", () => {
  it("bajar, borrar, ajustar y abrir un dictado exigen el Host y el Origin del dashboard", async () => {
    const s = setup()
    s.fakeInstall()
    const app = await appFor(s)
    const routes = [
      ["POST", "/api/dictation/install"],
      ["POST", "/api/dictation/install/cancel"],
      ["DELETE", "/api/dictation/install"],
      ["PUT", "/api/dictation/settings"],
      ["POST", "/api/sessions/s1/dictation"],
    ] as const
    for (const [method, url] of routes) {
      for (const bad of [{ host: HOST }, { host: HOST, origin: "http://evil.example" }, { host: "evil.example", origin: ORIGIN }, { host: HOST, origin: "http://localhost:4701" }]) {
        const res = await app.inject({ method, url, headers: { ...bad, "content-type": "application/json" }, payload: { clean: false } })
        assert.equal(res.statusCode, 403, `${method} ${url} ${JSON.stringify(bad)}`)
      }
    }
    assert.equal(s.dictation.status().state, "ready", "nada se borró")
    assert.equal(s.dictation.clean, true)
    await app.close()
  })

  it("el ajuste se guarda, avisa y solo acepta un booleano", async () => {
    const s = setup()
    const app = await appFor(s)
    const bad = await app.inject({ method: "PUT", url: "/api/dictation/settings", headers, payload: { clean: "no" } })
    assert.equal(bad.statusCode, 400)
    const res = await app.inject({ method: "PUT", url: "/api/dictation/settings", headers, payload: { clean: false } })
    assert.equal(res.json().clean, false)
    assert.deepEqual(s.changes, ["missing"])
    const get = await app.inject({ method: "GET", url: "/api/dictation", headers: { host: HOST } })
    assert.equal(get.json().clean, false)
    await app.close()
  })

  it("el token solo sale con el motor listo, sirve una vez, para esa sesión y vence", async () => {
    let now = 1000
    const s = setup({ now: () => now })
    const app = await appFor(s)
    const ask = (id: string, h: Record<string, string> = headers) => app.inject({ method: "POST", url: `/api/sessions/${id}/dictation`, headers: h, payload: "{}" })
    assert.equal((await ask("s1")).statusCode, 400, "falta bajar el motor")
    s.fakeInstall()
    assert.equal((await ask("nope")).statusCode, 400)
    assert.equal((await ask("old")).statusCode, 400)
    assert.equal((await ask("s1", { ...headers, "content-type": "text/plain" })).statusCode, 415)
    const token = (await ask("s1")).json().token
    assert.equal(typeof token, "string")
    assert.equal(s.dictation.takeToken("s2", token), false)
    assert.equal(s.dictation.takeToken("s1", token), true)
    assert.equal(s.dictation.takeToken("s1", token), false)
    const late = (await ask("s1")).json().token
    now += 60_001
    assert.equal(s.dictation.takeToken("s1", late), false)
    await app.close()
  })

  it("borrar saca todo lo bajado", async () => {
    const s = setup()
    s.fakeInstall()
    const app = await appFor(s)
    const res = await app.inject({ method: "DELETE", url: "/api/dictation/install", headers: { host: HOST, origin: ORIGIN } })
    assert.equal(res.json().state, "missing")
    assert.equal(fs.existsSync(s.dictation.root), false)
    await app.close()
  })
})
