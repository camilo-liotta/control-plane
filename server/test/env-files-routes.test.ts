import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, afterEach, before, describe, it } from "node:test"

import { Db, defaultSettings } from "../src/db.ts"
import { harness, type Harness, type Res } from "./remote-harness.ts"

const json = (r: Res) => JSON.parse(r.body) as Record<string, any>

describe("rutas de los .env del proyecto", () => {
  let h: Harness
  let dir: string
  let root: string
  let db: Db
  const SECRETO = "TOKEN=super-secreto-12345\n"

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-envroutes-"))
    root = path.join(dir, "proyecto")
    fs.mkdirSync(path.join(root, "server"), { recursive: true })
    fs.writeFileSync(path.join(root, ".env"), SECRETO)
    fs.writeFileSync(path.join(root, ".env.example"), "TOKEN=\n")
    fs.writeFileSync(path.join(root, "server", ".env.local"), "A=1\nB=2\n")
    fs.writeFileSync(path.join(dir, ".env"), "FUERA=1\n")
    db = new Db(path.join(dir, "cp.db"))
    db.insertProject({ id: "p1", name: "P", repoPath: root, settings: defaultSettings, accountId: null, createdAt: 1, archivedAt: null })
    db.insertProject({ id: "viejo", name: "V", repoPath: root, settings: defaultSettings, accountId: null, createdAt: 1, archivedAt: 5 })
    h = await harness({ deps: { db } as never })
  })
  afterEach(() => {
    for (const f of [".env.nuevo", "server/.env"]) fs.rmSync(path.join(root, f), { force: true })
    fs.writeFileSync(path.join(root, ".env"), SECRETO)
  })
  after(async () => {
    await h.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const q = (p: string) => encodeURIComponent(p)

  it("lista, lee, guarda y crea", async () => {
    const list = await h.local("GET", "/api/projects/p1/env-files")
    assert.equal(list.status, 200, list.body)
    assert.deepEqual(json(list).files.map((f: { path: string }) => f.path), [".env", ".env.example", "server/.env.local"])
    assert.ok(!list.body.includes("super-secreto"), "el listado no lleva contenido")

    const read = await h.local("GET", `/api/projects/p1/env-files/content?path=${q(".env")}`)
    assert.equal(read.status, 200)
    assert.equal(json(read).text, SECRETO)
    assert.equal(json(read).path, ".env")

    const put = await h.local("PUT", "/api/projects/p1/env-files/content", { path: ".env", text: "TOKEN=nuevo\n", baseHash: json(read).hash })
    assert.equal(put.status, 200, put.body)
    assert.equal(json(put).text, "TOKEN=nuevo\n")
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "TOKEN=nuevo\n")

    const stale = await h.local("PUT", "/api/projects/p1/env-files/content", { path: ".env", text: "X=1\n", baseHash: json(read).hash })
    assert.equal(stale.status, 409)
    assert.equal(json(stale).code, "changed_on_disk")
    assert.ok(!stale.body.includes("nuevo"), "el 409 no lleva contenido")

    const created = await h.local("POST", "/api/projects/p1/env-files", { path: ".env.nuevo", from: ".env.example" })
    assert.equal(created.status, 200, created.body)
    assert.equal(json(created).text, "TOKEN=\n")
    const again = await h.local("POST", "/api/projects/p1/env-files", { path: ".env.nuevo" })
    assert.equal(again.status, 409)
  })

  it("códigos de error: 400, 404, 413, 415", async () => {
    assert.equal((await h.local("GET", `/api/projects/p1/env-files/content?path=${q("../.env")}`)).status, 400)
    assert.equal((await h.local("GET", `/api/projects/p1/env-files/content?path=${q("/etc/passwd")}`)).status, 400)
    assert.equal((await h.local("GET", `/api/projects/p1/env-files/content?path=${q("server/config.json")}`)).status, 400)
    assert.equal((await h.local("GET", "/api/projects/p1/env-files/content")).status, 400)
    assert.equal((await h.local("GET", `/api/projects/p1/env-files/content?path=${q(".env.no-esta")}`)).status, 404)
    assert.equal((await h.local("GET", "/api/projects/nada/env-files")).status, 404)
    assert.equal((await h.local("GET", "/api/projects/viejo/env-files")).status, 404)
    fs.writeFileSync(path.join(root, ".env.grande"), "A=" + "x".repeat(300 * 1024))
    fs.writeFileSync(path.join(root, ".env.bin"), Buffer.from([0xff, 0xfe, 0x00]))
    try {
      assert.equal((await h.local("GET", `/api/projects/p1/env-files/content?path=${q(".env.grande")}`)).status, 413)
      assert.equal((await h.local("GET", `/api/projects/p1/env-files/content?path=${q(".env.bin")}`)).status, 415)
      const files = json(await h.local("GET", "/api/projects/p1/env-files")).files as { path: string; tooLarge: boolean }[]
      assert.equal(files.find((f) => f.path === ".env.grande")?.tooLarge, true)
    } finally {
      fs.rmSync(path.join(root, ".env.grande"))
      fs.rmSync(path.join(root, ".env.bin"))
    }
    const bad = await h.local("PUT", "/api/projects/p1/env-files/content", { path: ".env", text: 5, baseHash: "x" })
    assert.equal(bad.status, 400)
  })

  it("los errores no repiten el texto enviado (ni siquiera con JSON roto)", async () => {
    const res = await h.request(h.mainPort, {
      method: "PUT",
      path: "/api/projects/p1/env-files/content",
      headers: { "content-type": "application/json" },
      body: '{"path":".env","text":"SECRETO-ENVIADO-999", rota',
    })
    assert.equal(res.status, 400)
    assert.ok(!res.body.includes("SECRETO-ENVIADO-999"), res.body)
  })

  it("Host y Origin: las mismas protecciones que el resto de la API local", async () => {
    const paths = [
      ["GET", "/api/projects/p1/env-files"],
      ["GET", `/api/projects/p1/env-files/content?path=${q(".env")}`],
    ] as const
    for (const [method, p] of paths) {
      assert.equal((await h.request(h.mainPort, { method, path: p, host: "evil.example.com" })).status, 403, `${p} con Host ajeno`)
      assert.equal((await h.request(h.mainPort, { method, path: p, headers: { origin: "http://evil.example.com" } })).status, 403, `${p} con Origin ajeno`)
      assert.equal((await h.request(h.mainPort, { method, path: p, headers: { origin: `http://127.0.0.1:${h.mainPort}` } })).status, 200)
    }
    for (const [method, p, body] of [
      ["PUT", "/api/projects/p1/env-files/content", { path: ".env", text: "X=1\n", baseHash: "00" }],
      ["POST", "/api/projects/p1/env-files", { path: ".env.nuevo" }],
    ] as const) {
      const send = (extra: { host?: string; origin?: string }) =>
        h.request(h.mainPort, {
          method,
          path: p,
          host: extra.host,
          headers: { "content-type": "application/json", ...(extra.origin ? { origin: extra.origin } : {}) },
          body: JSON.stringify(body),
        })
      assert.equal((await send({ host: "evil.example.com" })).status, 403)
      assert.equal((await send({ origin: "http://evil.example.com" })).status, 403)
    }
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), SECRETO)
    assert.equal(fs.existsSync(path.join(root, ".env.nuevo")), false)
  })

  it("desde un dispositivo remoto no se lista, ni se abre, ni se guarda, ni se crea (ni con nivel control)", async () => {
    await h.enable()
    const res = await h.local("PATCH", "/api/remote/config", { tier: "control", confirm: "control" })
    assert.equal(res.status, 200, res.body)
    const dev = await h.pairDevice({ name: "Celu", tier: "control" })
    const calls: [string, string, unknown?][] = [
      ["GET", "/api/projects/p1/env-files"],
      ["GET", `/api/projects/p1/env-files/content?path=${q(".env")}`],
      ["PUT", "/api/projects/p1/env-files/content", { path: ".env", text: "X=1\n", baseHash: "00" }],
      ["POST", "/api/projects/p1/env-files", { path: ".env.nuevo" }],
    ]
    for (const [method, p, body] of calls) {
      const r = await h.remoteRequest(method, p, { cookie: dev.cookie, body })
      assert.equal(r.status, 403, `${method} ${p}`)
      assert.ok(!r.body.includes("super-secreto"))
      const anon = await h.remoteRequest(method, p, { body })
      assert.ok(anon.status === 401 || anon.status === 403, `${method} ${p} sin cookie: ${anon.status}`)
    }
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), SECRETO)
    assert.equal(fs.existsSync(path.join(root, ".env.nuevo")), false)
  })
})
