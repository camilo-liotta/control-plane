import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"

import { cleanStaleTemps, isEnvName, listEnvFiles, parseEnvPath, readEnvFile, writeEnvFile } from "../src/env-files.ts"

describe("env-files: temporales de guardado", () => {
  let root: string
  let outside: string
  const age = (f: string, ms: number) => {
    const t = new Date(Date.now() - ms)
    fs.utimesSync(f, t, t)
  }
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-envtmp-"))
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "cp-envtmp-out-"))
    fs.writeFileSync(path.join(root, ".env"), "A=1\n")
  })
  after(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })

  const OLD = ".env.cp-tmp-0123456789abcdef"
  const NEW = ".env.cp-tmp-fedcba9876543210"
  const LEGACY = ".cp-env-0123456789abcdef.tmp"

  it("el temporal no es un .env: ni se lista ni se abre", async () => {
    fs.writeFileSync(path.join(root, NEW), "SECRETO=1\n")
    try {
      assert.equal(isEnvName(NEW), false)
      assert.throws(() => parseEnvPath(NEW), /Solo se abren/)
      assert.deepEqual((await listEnvFiles(root)).map((f) => f.path), [".env"])
      await assert.rejects(readEnvFile(root, NEW))
      // Uno con otro sufijo sigue siendo un .env de verdad.
      assert.equal(isEnvName(".env.cp-tmp-1"), true)
    } finally {
      fs.rmSync(path.join(root, NEW))
    }
  })

  it("al listar se borra el viejo (también el nombre de antes) y el nuevo no", async () => {
    for (const n of [OLD, LEGACY, NEW]) fs.writeFileSync(path.join(root, n), "SECRETO=1\n")
    age(path.join(root, OLD), 11 * 60_000)
    age(path.join(root, LEGACY), 11 * 60_000)
    await listEnvFiles(root)
    assert.equal(fs.existsSync(path.join(root, OLD)), false)
    assert.equal(fs.existsSync(path.join(root, LEGACY)), false)
    assert.equal(fs.existsSync(path.join(root, NEW)), true)
    fs.rmSync(path.join(root, NEW))
  })

  it("al guardar se borran los viejos de esa carpeta, y el guardado no deja temporales", async () => {
    fs.mkdirSync(path.join(root, "api"), { recursive: true })
    fs.writeFileSync(path.join(root, "api/.env"), "B=1\n")
    fs.writeFileSync(path.join(root, "api", OLD), "SECRETO=1\n")
    age(path.join(root, "api", OLD), 30 * 60_000)
    const cur = await readEnvFile(root, "api/.env")
    await writeEnvFile(root, "api/.env", "B=2\n", cur.hash)
    assert.deepEqual(fs.readdirSync(path.join(root, "api")).sort(), [".env"])
    assert.equal(fs.readFileSync(path.join(root, "api/.env"), "utf8"), "B=2\n")
  })

  it("un guardado que falla no deja su temporal", async () => {
    await assert.rejects(writeEnvFile(root, ".env", "X=1\n", "hash-viejo"), /cambió/)
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith(".env.cp-tmp-")), [])
  })

  it("un symlink con ese nombre no se sigue ni se borra su destino; una carpeta tampoco", { skip: process.platform === "win32" }, async () => {
    const target = path.join(outside, "secreto.txt")
    fs.writeFileSync(target, "NO TOCAR")
    const link = path.join(root, OLD)
    fs.symlinkSync(target, link)
    fs.mkdirSync(path.join(root, ".env.cp-tmp-aaaaaaaaaaaaaaaa"))
    const t = new Date(Date.now() - 60 * 60_000)
    fs.lutimesSync(link, t, t)
    await cleanStaleTemps(root)
    await listEnvFiles(root)
    assert.equal(fs.readFileSync(target, "utf8"), "NO TOCAR")
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
    assert.equal(fs.existsSync(path.join(root, ".env.cp-tmp-aaaaaaaaaaaaaaaa")), true)
  })
})
