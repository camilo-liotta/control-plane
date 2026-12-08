import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"

import { countKeys, createEnvFile, EnvFileError, listEnvFiles, MAX_BYTES, parseEnvPath, readEnvFile, writeEnvFile } from "../src/env-files.ts"

const isWin = process.platform === "win32"

/** Una carpeta de proyecto de prueba y, al lado, una "de afuera" con un .env que jamás se tiene que tocar. */
let base: string
let root: string
let outside: string
const OUT_SECRET = "FUERA=no-me-toques\n"

const w = (rel: string, text: string | Buffer, mode?: number) => {
  const f = path.join(root, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, text, mode === undefined ? undefined : { mode })
  if (mode !== undefined) fs.chmodSync(f, mode)
}

const fails = async (fn: () => Promise<unknown>, status: number, code?: string) => {
  await assert.rejects(fn, (e: unknown) => {
    assert.ok(e instanceof EnvFileError, `esperaba EnvFileError y llegó ${String(e)}`)
    assert.equal(e.status, status, e.message)
    if (code) assert.equal(e.code, code)
    return true
  })
}

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "cp-envfiles-"))
  root = path.join(base, "proyecto")
  outside = path.join(base, "afuera")
  fs.mkdirSync(root)
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, ".env"), OUT_SECRET)
  fs.writeFileSync(path.join(outside, "config.json"), '{"x":1}')
})
after(() => fs.rmSync(base, { recursive: true, force: true }))

describe("env-files: validación de rutas", () => {
  it("acepta .env y .env.* con carpetas", () => {
    assert.deepEqual(parseEnvPath(".env"), [".env"])
    assert.deepEqual(parseEnvPath("server/.env.local"), ["server", ".env.local"])
    assert.deepEqual(parseEnvPath("a/b/c/d/.env.example"), ["a", "b", "c", "d", ".env.example"])
  })

  for (const [name, input] of [
    ["vacía", ""],
    ["no es texto", 5],
    ["con ..", "../.env"],
    ["con .. en el medio", "a/../.env"],
    ["con . en el medio", "./.env"],
    ["absoluta", "/etc/.env"],
    ["absoluta de Windows", "C:/proyecto/.env"],
    ["con barra invertida", "a\\.env"],
    ["con NUL", ".env\0.png"],
    ["con NUL en una carpeta", "a\0/.env"],
    ["con salto de línea", ".env\n"],
    ["con // doble", "a//.env"],
    ["termina en barra", "a/.env/"],
    ["nombre inválido", "server/config.json"],
    ["nombre parecido", ".environment"],
    ["nombre en mayúsculas", ".ENV"],
    ["sin punto", "env"],
    [".env. vacío", ".env."],
    ["carpeta excluida", "node_modules/pkg/.env"],
    ["carpeta excluida en otra capitalización", "Node_Modules/.env"],
    ["carpeta con punto", ".hidden/.env"],
    [".git", ".git/.env"],
    ["demasiado profunda", "a/b/c/d/e/.env"],
    ["con marca de dirección RTL", ".env.\u202etxt"],
    ["con carácter de control C1", ".env.\u0085x"],
    ["con ancho cero", ".env.\u200bx"],
    ["con separador de línea", ".env.\u2028x"],
    ["demasiado larga", "a/".repeat(600) + ".env"],
  ] as const) {
    it(`rechaza: ${name}`, () => {
      assert.throws(() => parseEnvPath(input), (e: unknown) => e instanceof EnvFileError && e.status === 400)
    })
  }

  it("las carpetas excluidas de la lista no se abren", () => {
    for (const d of ["dist", "build", "out", ".next", ".venv", "venv", "vendor", "target", "coverage", ".turbo", ".cache"])
      assert.throws(() => parseEnvPath(`${d}/.env`), EnvFileError, d)
  })
})

describe("env-files: lectura y symlinks", { skip: isWin && "symlinks en Windows piden permisos" }, () => {
  it("no lee un .env fuera del proyecto por un symlink de archivo", async () => {
    fs.symlinkSync(path.join(outside, ".env"), path.join(root, ".env"))
    await fails(() => readEnvFile(root, ".env"), 400)
    await fails(() => writeEnvFile(root, ".env", "X=1\n", "00"), 400)
    assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUT_SECRET)
    fs.rmSync(path.join(root, ".env"))
  })

  it("no lee un archivo que no es .env aunque el symlink se llame .env (ni uno de adentro)", async () => {
    w("datos/config.json", '{"token":"x"}')
    fs.symlinkSync(path.join(root, "datos", "config.json"), path.join(root, ".env.local"))
    await fails(() => readEnvFile(root, ".env.local"), 400)
    fs.rmSync(path.join(root, ".env.local"))
  })

  it("no lee por un symlink de carpeta, ni hacia afuera ni hacia adentro", async () => {
    fs.symlinkSync(outside, path.join(root, "enlace"))
    await fails(() => readEnvFile(root, "enlace/.env"), 400)
    await fails(() => writeEnvFile(root, "enlace/.env", "X=1\n", "00"), 400)
    await fails(() => createEnvFile(root, "enlace/.env.nuevo"), 400)
    assert.equal(fs.existsSync(path.join(outside, ".env.nuevo")), false)
    w("real/.env", "A=1\n")
    fs.symlinkSync(path.join(root, "real"), path.join(root, "atajo"))
    await fails(() => readEnvFile(root, "atajo/.env"), 400)
    fs.rmSync(path.join(root, "enlace"))
    fs.rmSync(path.join(root, "atajo"))
    fs.rmSync(path.join(root, "real"), { recursive: true })
  })

  it("un symlink de archivo a otro .env del proyecto se lee, y al guardar queda el enlace", async () => {
    w(".env.real", "A=1\n")
    fs.symlinkSync(".env.real", path.join(root, ".env.enlace"))
    const r = await readEnvFile(root, ".env.enlace")
    assert.equal(r.text, "A=1\n")
    await writeEnvFile(root, ".env.enlace", "A=2\n", r.hash)
    assert.ok(fs.lstatSync(path.join(root, ".env.enlace")).isSymbolicLink())
    assert.equal(fs.readFileSync(path.join(root, ".env.real"), "utf8"), "A=2\n")
    fs.rmSync(path.join(root, ".env.enlace"))
    fs.rmSync(path.join(root, ".env.real"))
  })

  it("la carpeta del proyecto puede ser ella misma un symlink", async () => {
    w(".env", "A=1\n")
    const via = path.join(base, "atajo-al-proyecto")
    fs.symlinkSync(root, via)
    assert.equal((await readEnvFile(via, ".env")).text, "A=1\n")
    assert.equal((await listEnvFiles(via)).length, 1)
    fs.rmSync(via)
    fs.rmSync(path.join(root, ".env"))
  })

  it("no existe, no es un archivo, no es UTF-8, es demasiado grande", async () => {
    await fails(() => readEnvFile(root, ".env.nada"), 404)
    await fails(() => readEnvFile(root, "carpeta-que-no-existe/.env"), 404)
    fs.mkdirSync(path.join(root, ".env.dir"))
    await fails(() => readEnvFile(root, ".env.dir"), 400)
    fs.rmdirSync(path.join(root, ".env.dir"))
    w(".env.bin", Buffer.from([0x41, 0x3d, 0xff, 0xfe, 0x0a]))
    await fails(() => readEnvFile(root, ".env.bin"), 415)
    w(".env.nul", Buffer.from("A=1\0\n"))
    await fails(() => readEnvFile(root, ".env.nul"), 415)
    w(".env.grande", "A=" + "x".repeat(MAX_BYTES))
    await fails(() => readEnvFile(root, ".env.grande"), 413)
    await fails(() => writeEnvFile(root, ".env.grande", "A=1", "00"), 413)
    for (const f of [".env.bin", ".env.nul", ".env.grande"]) fs.rmSync(path.join(root, f))
  })

  it("devuelve el texto tal cual: CRLF, BOM y sin salto final", async () => {
    const raw = "\ufeffA=1\r\nB=2"
    w(".env.raro", raw)
    const r = await readEnvFile(root, ".env.raro")
    assert.equal(r.text, raw)
    const r2 = await writeEnvFile(root, ".env.raro", raw + "\r\nC=3", r.hash)
    assert.equal(fs.readFileSync(path.join(root, ".env.raro"), "utf8"), raw + "\r\nC=3")
    assert.equal(r2.text, raw + "\r\nC=3")
    fs.rmSync(path.join(root, ".env.raro"))
  })
})

describe("env-files: enlaces duros, mayúsculas y plantillas disfrazadas", { skip: isWin }, () => {
  it("un hardlink a un archivo de afuera no se lee, ni se lista, ni se pisa", async () => {
    fs.linkSync(path.join(outside, "config.json"), path.join(root, ".env.hardlink"))
    await fails(() => readEnvFile(root, ".env.hardlink"), 400)
    await fails(() => writeEnvFile(root, ".env.hardlink", "X=1", "00"), 400)
    assert.ok(!(await listEnvFiles(root)).some((f) => f.path === ".env.hardlink"))
    fs.rmSync(path.join(root, ".env.hardlink"))
  })

  it("una carpeta symlink que solo cambia mayúsculas no pasa por carpeta real (en Linux)", { skip: process.platform !== "linux" }, async () => {
    w("Cfgdir/.env", "A=1\n")
    fs.symlinkSync("Cfgdir", path.join(root, "cfgdir"))
    await fails(() => readEnvFile(root, "cfgdir/.env"), 400)
    assert.equal((await readEnvFile(root, "Cfgdir/.env")).text, "A=1\n")
    fs.rmSync(path.join(root, "cfgdir"))
    fs.rmSync(path.join(root, "Cfgdir"), { recursive: true })
  })

  it("una plantilla que es un symlink a un .env que no es plantilla no se copia", async () => {
    w(".env.produccion2", "DB_PASS=hunter2\n")
    fs.symlinkSync(".env.produccion2", path.join(root, ".env.template"))
    await fails(() => createEnvFile(root, ".env.copiado", ".env.template"), 400)
    assert.equal(fs.existsSync(path.join(root, ".env.copiado")), false)
    fs.rmSync(path.join(root, ".env.template"))
    fs.rmSync(path.join(root, ".env.produccion2"))
  })

  it("los nombres con caracteres raros ni se listan", async () => {
    w(".env.\u202etxt", "A=1\n")
    w(".env.\nx", "A=1\n")
    w("raro\u200b/.env", "A=1\n")
    const paths = (await listEnvFiles(root)).map((f) => f.path)
    assert.ok(!paths.some((p) => /[\u202e\n\u200b]/.test(p)), paths.join(","))
    fs.rmSync(path.join(root, ".env.\u202etxt"))
    fs.rmSync(path.join(root, ".env.\nx"))
    fs.rmSync(path.join(root, "raro\u200b"), { recursive: true })
  })

  it("no abre un FIFO que apareció en el lugar del .env", async () => {
    try {
      const { execFileSync } = await import("node:child_process")
      execFileSync("mkfifo", [path.join(root, ".env.fifo")])
    } catch {
      return
    }
    await fails(() => readEnvFile(root, ".env.fifo"), 400)
    assert.ok(!(await listEnvFiles(root)).some((f) => f.path === ".env.fifo"))
    fs.rmSync(path.join(root, ".env.fifo"))
  })
})

describe("env-files: listado", () => {
  before(() => {
    w(".env", "A=1\nB=2\n")
    w(".env.example", "A=\nB=\n")
    w("server/.env.local", "S=1\n")
    w("web/.env.production", "W=1\n")
    w("a/b/c/d/.env", "PROFUNDO=1\n")
    w("a/b/c/d/e/.env", "DEMASIADO=1\n")
    w("node_modules/pkg/.env", "NO=1\n")
    w("dist/.env", "NO=1\n")
    w(".hidden/.env", "NO=1\n")
    w("server/.git/.env", "NO=1\n")
    w("server/config.json", "{}")
    w("server/.environment", "NO=1\n")
    w("server/.envrc", "NO=1\n")
  })

  it("lista solo los .env, la raíz primero y después por ruta, con exclusiones y profundidad", async () => {
    const files = await listEnvFiles(root)
    assert.deepEqual(
      files.map((f) => f.path),
      [".env", ".env.example", "a/b/c/d/.env", "server/.env.local", "web/.env.production"]
    )
    const byPath = Object.fromEntries(files.map((f) => [f.path, f]))
    assert.equal(byPath[".env"].keys, 2)
    assert.equal(byPath[".env"].template, false)
    assert.equal(byPath[".env.example"].template, true)
    assert.equal(byPath[".env"].size, 8)
    assert.ok(byPath[".env"].mtimeMs > 0)
    assert.equal(byPath[".env"].tooLarge, false)
    assert.equal(byPath[".env"].tracked, false)
  })

  it("un symlink de archivo se lista solo si apunta a un .env del proyecto; las carpetas symlink no se siguen", { skip: isWin }, async () => {
    fs.symlinkSync(path.join(outside, ".env"), path.join(root, "server", ".env.fuera"))
    fs.symlinkSync("../.env", path.join(root, "server", ".env.dentro"))
    fs.symlinkSync(path.join(outside, "config.json"), path.join(root, "server", ".env.json"))
    fs.symlinkSync(outside, path.join(root, "carpeta-enlace"))
    fs.symlinkSync(path.join(root, "server"), path.join(root, "web", "atajo"))
    fs.symlinkSync(path.join(root, "nada"), path.join(root, "server", ".env.colgante"))
    const paths = (await listEnvFiles(root)).map((f) => f.path)
    assert.ok(paths.includes("server/.env.dentro"))
    for (const n of ["server/.env.fuera", "server/.env.json", "server/.env.colgante", "carpeta-enlace/.env", "web/atajo/.env.local"])
      assert.ok(!paths.includes(n), n)
    for (const f of [".env.fuera", ".env.dentro", ".env.json", ".env.colgante"]) fs.rmSync(path.join(root, "server", f))
    fs.rmSync(path.join(root, "carpeta-enlace"))
    fs.rmSync(path.join(root, "web", "atajo"))
  })

  it("topes: 200 archivos y 256 KB por archivo", async () => {
    const lote = path.join(base, "lote")
    fs.mkdirSync(lote)
    for (let i = 0; i < 230; i++) {
      fs.mkdirSync(path.join(lote, `d${String(i).padStart(3, "0")}`))
      fs.writeFileSync(path.join(lote, `d${String(i).padStart(3, "0")}`, ".env"), "A=1\n")
    }
    fs.writeFileSync(path.join(lote, ".env.grande"), "A=" + "x".repeat(MAX_BYTES))
    fs.writeFileSync(path.join(lote, ".env.justo"), "A=" + "x".repeat(MAX_BYTES - 2))
    const files = await listEnvFiles(lote)
    assert.equal(files.length, 200)
    assert.deepEqual(files.slice(0, 2).map((f) => f.path), [".env.grande", ".env.justo"])
    assert.equal(files[0].tooLarge, true)
    assert.equal(files[0].keys, 0)
    assert.equal(files[1].tooLarge, false)
    assert.equal(files[1].keys, 1)
    fs.rmSync(lote, { recursive: true })
  })

  it("tracked: los que están en git", async () => {
    const repo = path.join(base, "repo")
    fs.mkdirSync(path.join(repo, "app"), { recursive: true })
    fs.writeFileSync(path.join(repo, ".env.example"), "A=\n")
    fs.writeFileSync(path.join(repo, ".env"), "A=1\n")
    fs.writeFileSync(path.join(repo, "app", ".env.sample"), "A=\n")
    fs.writeFileSync(path.join(repo, "app", ".env.local"), "A=1\n")
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" })
    try {
      git("init", "-q")
      git("add", ".env.example", "app/.env.sample")
    } catch {
      return // sin git en la máquina: lo cubre el resto
    }
    const files = Object.fromEntries((await listEnvFiles(repo)).map((f) => [f.path, f]))
    assert.equal(files[".env.example"].tracked, true)
    assert.equal(files["app/.env.sample"].tracked, true)
    assert.equal(files[".env"].tracked, false)
    assert.equal(files["app/.env.local"].tracked, false)
    // Una subcarpeta del repo como proyecto: las rutas son relativas a ella.
    const sub = Object.fromEntries((await listEnvFiles(path.join(repo, "app"))).map((f) => [f.path, f]))
    assert.equal(sub[".env.sample"].tracked, true)
    assert.equal(sub[".env.local"].tracked, false)
    fs.rmSync(repo, { recursive: true, force: true })
  })

  it("template: example, sample, template y dist", async () => {
    const t = path.join(base, "plantillas")
    fs.mkdirSync(t)
    for (const n of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.local.example", ".env.local", ".env.production", ".env"]) fs.writeFileSync(path.join(t, n), "A=1\n")
    const files = Object.fromEntries((await listEnvFiles(t)).map((f) => [f.path, f.template]))
    assert.deepEqual(files, {
      ".env": false,
      ".env.dist": true,
      ".env.example": true,
      ".env.local": false,
      ".env.local.example": true,
      ".env.production": false,
      ".env.sample": true,
      ".env.template": true,
    })
    fs.rmSync(t, { recursive: true })
  })

  it("la carpeta del proyecto no existe", async () => {
    await fails(() => listEnvFiles(path.join(base, "no-existe")), 404)
  })
})

describe("env-files: contar variables", () => {
  it("ignora comentarios y líneas vacías, y entiende export", () => {
    assert.equal(countKeys("# comentario\n\nA=1\n  # otro\nexport B=2\n  C = 3\nexport   D=4\n"), 4)
    assert.equal(countKeys("#A=1\n# export B=2\n"), 0)
    assert.equal(countKeys("no es una variable\n=vacia\n1A=2\nA B=3\n"), 0)
    assert.equal(countKeys("A=\nB=''\nC=\"\"\n"), 3)
  })

  it("valores entre comillas en varias líneas cuentan una sola variable", () => {
    const text = ['KEY="-----BEGIN-----', "LINEA=falsa", "# no es comentario", '-----END-----"', "OTRA=1", "SIMPLE='a", "B=falsa'", "Z=2"].join("\n")
    assert.equal(countKeys(text), 4)
    assert.equal(countKeys('A="uno \\" dos\nB=falsa"\nC=3'), 2)
    assert.equal(countKeys('A="cerrada"\nB=2'), 2)
    assert.equal(countKeys("A=`multi\nB=falsa`\nC=3"), 2)
    // Una comilla que nunca cierra se come el resto del archivo, sin romper.
    assert.equal(countKeys('A="abierta\nB=2\nC=3'), 1)
  })

  it("acepta CRLF y CR", () => {
    assert.equal(countKeys("A=1\r\nB=2\r\nC=\"x\r\ny\"\r\nD=4"), 4)
  })
})

describe("env-files: guardar", () => {
  it("devuelve el contenido nuevo y exige el hash base", async () => {
    w(".env.guardar", "A=1\n")
    const r = await readEnvFile(root, ".env.guardar")
    assert.match(r.hash, /^[0-9a-f]{64}$/)
    const n = await writeEnvFile(root, ".env.guardar", "A=2\nB=3\n", r.hash)
    assert.equal(n.text, "A=2\nB=3\n")
    assert.notEqual(n.hash, r.hash)
    assert.equal(n.hash, (await readEnvFile(root, ".env.guardar")).hash)
    assert.equal(fs.readFileSync(path.join(root, ".env.guardar"), "utf8"), "A=2\nB=3\n")
    await fails(() => writeEnvFile(root, ".env.guardar", "X=1", undefined), 400)
    await fails(() => writeEnvFile(root, ".env.guardar", 5, n.hash), 400)
    await fails(() => writeEnvFile(root, ".env.guardar", "x".repeat(MAX_BYTES + 1), n.hash), 413)
    await fails(() => writeEnvFile(root, ".env.no-existe", "X=1", n.hash), 404)
    await fails(() => writeEnvFile(root, "../afuera/.env", "X=1", n.hash), 400)
    await fails(() => writeEnvFile(root, "config.json", "X=1", n.hash), 400)
    assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUT_SECRET)
  })

  it("409 changed_on_disk si el archivo cambió desde el hash base, y no lo pisa", async () => {
    w(".env.conflicto", "A=1\n")
    const r = await readEnvFile(root, ".env.conflicto")
    fs.writeFileSync(path.join(root, ".env.conflicto"), "A=otro\n")
    await fails(() => writeEnvFile(root, ".env.conflicto", "A=mio\n", r.hash), 409, "changed_on_disk")
    assert.equal(fs.readFileSync(path.join(root, ".env.conflicto"), "utf8"), "A=otro\n")
    // "Guardar igual": se pide de nuevo el contenido y se reenvía con el hash nuevo.
    const again = await readEnvFile(root, ".env.conflicto")
    await writeEnvFile(root, ".env.conflicto", "A=mio\n", again.hash)
    assert.equal(fs.readFileSync(path.join(root, ".env.conflicto"), "utf8"), "A=mio\n")
    // Sin ningún cambio en el disco, el mismo hash dos veces seguidas falla la segunda.
    await fails(() => writeEnvFile(root, ".env.conflicto", "A=tercero\n", again.hash), 409, "changed_on_disk")
  })

  it("el error de conflicto no lleva contenido", async () => {
    w(".env.secreto", "TOKEN=abc-123-secreto\n")
    const r = await readEnvFile(root, ".env.secreto")
    fs.writeFileSync(path.join(root, ".env.secreto"), "TOKEN=otro-secreto-999\n")
    await assert.rejects(
      () => writeEnvFile(root, ".env.secreto", "TOKEN=nuevo-secreto-777\n", r.hash),
      (e: Error) => !/secreto|abc-123|999|777/.test(e.message + String(e.stack).split("\n")[0])
    )
  })

  it("escritura atómica: conserva el modo, no deja temporales y el archivo nunca queda a medias", { skip: isWin }, async () => {
    w(".env.modo", "A=1\n", 0o640)
    const before = fs.statSync(path.join(root, ".env.modo"))
    const r = await readEnvFile(root, ".env.modo")
    await writeEnvFile(root, ".env.modo", "A=2\n", r.hash)
    const after = fs.statSync(path.join(root, ".env.modo"))
    assert.equal(after.mode & 0o7777, 0o640)
    assert.equal(after.uid, before.uid)
    assert.equal(after.gid, before.gid)
    assert.notEqual(after.ino, before.ino) // reemplazo por rename, no escritura en el lugar
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.includes(".tmp") || n.includes(".cp-tmp-")), [])
    w(".env.estricto", "A=1\n", 0o600)
    const r2 = await readEnvFile(root, ".env.estricto")
    await writeEnvFile(root, ".env.estricto", "A=2\n", r2.hash)
    assert.equal(fs.statSync(path.join(root, ".env.estricto")).mode & 0o7777, 0o600)
  })

  it("si falla, no deja el temporal ni toca el original", { skip: isWin }, async () => {
    w(".env.falla", "A=1\n")
    const r = await readEnvFile(root, ".env.falla")
    const dir = path.join(root, "sin-escritura")
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, ".env"), "A=1\n")
    const rd = await readEnvFile(root, "sin-escritura/.env")
    fs.chmodSync(dir, 0o500)
    try {
      if (process.getuid?.() !== 0) {
        await assert.rejects(() => writeEnvFile(root, "sin-escritura/.env", "A=2\n", rd.hash))
        assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), "A=1\n")
        assert.deepEqual(fs.readdirSync(dir), [".env"])
      }
    } finally {
      fs.chmodSync(dir, 0o700)
    }
    assert.equal((await readEnvFile(root, ".env.falla")).hash, r.hash)
  })
})

describe("env-files: crear", () => {
  it("crea vacío con modo 0600", async () => {
    const n = await createEnvFile(root, "server/.env")
    assert.equal(n.path, "server/.env")
    assert.equal(n.text, "")
    assert.equal(fs.readFileSync(path.join(root, "server", ".env"), "utf8"), "")
    if (!isWin) assert.equal(fs.statSync(path.join(root, "server", ".env")).mode & 0o777, 0o600)
    assert.equal(n.hash, (await readEnvFile(root, "server/.env")).hash)
  })

  it("crea copiando una plantilla, tal cual, y con 0600 aunque la plantilla sea 0644", async () => {
    w("web/.env.example", "API_URL=\n# comentario\r\nKEY=\"a\nb\"\n", 0o644)
    const n = await createEnvFile(root, "web/.env", "web/.env.example")
    assert.equal(n.text, "API_URL=\n# comentario\r\nKEY=\"a\nb\"\n")
    assert.equal(fs.readFileSync(path.join(root, "web", ".env"), "utf8"), n.text)
    if (!isWin) assert.equal(fs.statSync(path.join(root, "web", ".env")).mode & 0o777, 0o600)
  })

  it("409 si existe, sin tocar nada", async () => {
    w(".env.existe", "A=1\n")
    await fails(() => createEnvFile(root, ".env.existe"), 409, "exists")
    assert.equal(fs.readFileSync(path.join(root, ".env.existe"), "utf8"), "A=1\n")
  })

  it("409 aunque exista un symlink (también uno colgante) y no escribe por él", { skip: isWin }, async () => {
    fs.symlinkSync(path.join(outside, "nuevo-afuera"), path.join(root, ".env.colgante"))
    await fails(() => createEnvFile(root, ".env.colgante"), 409, "exists")
    assert.equal(fs.existsSync(path.join(outside, "nuevo-afuera")), false)
    fs.symlinkSync(path.join(outside, ".env"), path.join(root, ".env.enlace"))
    await fails(() => createEnvFile(root, ".env.enlace"), 409, "exists")
    assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUT_SECRET)
    fs.rmSync(path.join(root, ".env.colgante"))
    fs.rmSync(path.join(root, ".env.enlace"))
  })

  it("la carpeta tiene que existir dentro del proyecto; no se crean carpetas", async () => {
    await fails(() => createEnvFile(root, "no/existe/.env"), 404)
    assert.equal(fs.existsSync(path.join(root, "no")), false)
    await fails(() => createEnvFile(root, "../afuera/.env.nuevo"), 400)
    await fails(() => createEnvFile(root, "/tmp/.env.nuevo"), 400)
    await fails(() => createEnvFile(root, "node_modules/.env"), 400)
    await fails(() => createEnvFile(root, "config.json"), 400)
  })

  it("solo se copia desde una plantilla del proyecto", async () => {
    w(".env.produccion", "A=1\n")
    await fails(() => createEnvFile(root, ".env.copia", ".env.produccion"), 400)
    await fails(() => createEnvFile(root, ".env.copia", "../afuera/.env.example"), 400)
    await fails(() => createEnvFile(root, ".env.copia", ".env.no-existe.example"), 404)
    fs.writeFileSync(path.join(outside, ".env.example"), "FUERA=1\n")
    if (!isWin) {
      fs.symlinkSync(path.join(outside, ".env.example"), path.join(root, ".env.dist"))
      await fails(() => createEnvFile(root, ".env.copia", ".env.dist"), 400)
      fs.rmSync(path.join(root, ".env.dist"))
    }
    assert.equal(fs.existsSync(path.join(root, ".env.copia")), false)
  })
})
