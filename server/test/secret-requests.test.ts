import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, afterEach, before, beforeEach, describe, it } from "node:test"

import Fastify from "fastify"

import { snapshot } from "../src/api.ts"
import { Db, defaultSettings, type SessionRecord } from "../src/db.ts"
import type { Hub } from "../src/hub.ts"
import { registerMcp } from "../src/mcp.ts"
import { redactSnapshot } from "../src/remote/redact.ts"
import { cleanOutput, maskValues, runCommand, SecretRequests } from "../src/secret-requests.ts"
import type { SendOptions, SessionManager } from "../src/sessions.ts"
import type { SecretRequest, ServerMessage, TimelineEvent } from "../src/shared/types.ts"
import { harness, type Harness } from "./remote-harness.ts"

const isWin = process.platform === "win32"
const SECRET = "sk_live_Zx9Qp2Lm7Vb4Nc8T-secreto-UNICO-4242"
const SECRET2 = "otro-valor-RARO-77ab"

let counter = 0
function session(projectId: string, name: string, cwd: string): SessionRecord {
  counter++
  return {
    id: `s_${name.toLowerCase()}_${counter}`, projectId, kind: "worker", name, processName: name, role: "", claudeSessionId: `uuid-${counter}`, startedOnce: true,
    mcpToken: `tok-${name}-${counter}`, model: null, effort: null, worktree: true, cwd, status: "idle", taskTitle: null, taskState: "none",
    lastActivity: null, lastActivityAt: null, costUsd: 0, costByModel: {}, tokens: null, context: null, createdAt: 1, archivedAt: null,
  }
}

describe("pedidos de secretos", { skip: isWin && "los comandos van por /bin/sh" }, () => {
  let dir: string
  let project: string
  let wt: string
  let db: Db
  let sr: SecretRequests
  let alfa: SessionRecord
  const messages: ServerMessage[] = []
  const sent: { id: string; text: string; opts: SendOptions }[] = []
  const events: { id: string; event: TimelineEvent }[] = []
  const logs: string[] = []
  const original = { log: console.log, error: console.error, warn: console.warn }

  const p = (rel: string) => path.join(project, rel)
  const read = (rel: string) => fs.readFileSync(p(rel), "utf8")

  /** Crea un pedido y lo devuelve (por el id que dice la herramienta). */
  async function make(fields: unknown[], from = alfa): Promise<SecretRequest> {
    const msg = await sr.request(from, { title: "Claves", why: "para probar", fields })
    const id = /sr_\w+/.exec(msg)![0]
    return db.getSecretRequest(id)!
  }
  const field = (key: string, targets: unknown[], extra: Record<string, unknown> = {}) => ({ key, targets, ...extra })
  const env = (rel: string, extra: Record<string, unknown> = {}) => ({ kind: "env", path: rel, ...extra })
  const cmd = (command: string, extra: Record<string, unknown> = {}) => ({ kind: "command", command, ...extra })

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-secrets-"))
    project = path.join(dir, "proyecto")
    wt = path.join(dir, "worktree")
    fs.mkdirSync(path.join(project, "server"), { recursive: true })
    fs.mkdirSync(wt)
    for (const k of ["log", "error", "warn"] as const) console[k] = (...a: unknown[]) => void logs.push(a.map(String).join(" "))
    db = new Db(path.join(dir, "home", "t.db"))
    db.insertProject({ id: "p1", name: "P1", repoPath: project, settings: defaultSettings, accountId: null, createdAt: 1, archivedAt: null })
    alfa = session("p1", "ALFA", wt)
    db.insertSession(alfa)
    const hub = { broadcast: (m: ServerMessage) => messages.push(m) } as unknown as Hub
    const sessions = {
      async send(id: string, text: string, opts: SendOptions) {
        sent.push({ id, text, opts })
        if (opts.event) events.push({ id, event: opts.event })
        return { id: sent.length, sessionId: id, ts: 1, event: opts.event }
      },
    } as unknown as SessionManager
    sr = new SecretRequests({ db, hub, sessions, timeoutMs: 1500 })
  })
  beforeEach(() => {
    for (const d of [project, wt]) for (const f of fs.readdirSync(d)) if (f !== "server") fs.rmSync(path.join(d, f), { recursive: true, force: true })
    for (const f of fs.readdirSync(p("server"))) fs.rmSync(p(`server/${f}`), { recursive: true, force: true })
  })
  afterEach(() => {
    sent.length = 0
  })
  after(() => {
    Object.assign(console, original)
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  describe("crear", () => {
    it("guarda el pedido sin valores y devuelve el id para la tarjeta", async () => {
      const msg = await sr.request(alfa, {
        title: "Claves de Stripe",
        why: "cobrar",
        fields: [field("STRIPE_SECRET_KEY", [env(".env"), cmd("gh secret set STRIPE_SECRET_KEY")], { label: "Clave secreta", hint: "https://dashboard.stripe.com/apikeys", pattern: "^sk_", generate: false, optional: false })],
      })
      assert.match(msg, /^Pedido sr_\w+: el usuario carga los valores en la tarjeta de tu mensaje y se guardan sin pasar por la conversación\./)
      assert.match(msg, /No le pidas los valores en el chat\.$/)
      const r = db.getSecretRequest(/sr_\w+/.exec(msg)![0])!
      assert.equal(r.status, "pending")
      assert.equal(r.projectId, "p1")
      assert.equal(r.sessionId, alfa.id)
      assert.equal(r.results, null)
      assert.deepEqual(r.fields[0]!.targets, [
        { kind: "env", path: ".env", key: null, base: "project" },
        { kind: "command", command: "gh secret set STRIPE_SECRET_KEY", input: "stdin", cwd: "project" },
      ])
      assert.deepEqual(messages.at(-1), { type: "secret_request", request: r })
      assert.ok(sr.list().some((x) => x.id === r.id))
    })

    it("avisa como una tarea nueva, sin claves ni valores: el Ver lleva al chat de quien pidió", async () => {
      const before = messages.length
      await make([field("TOKEN_SECRETO", [env(".env")])])
      const toast = messages.slice(before).find((m) => m.type === "toast") as { title: string; body: string; event: string; sessionId: string; projectId: string } | undefined
      assert.ok(toast)
      assert.deepEqual([toast.event, toast.sessionId, toast.projectId, toast.title], ["task", alfa.id, "p1", `${alfa.name} te pide datos`])
      assert.ok(!JSON.stringify(toast).includes("TOKEN_SECRETO"))
    })

    it("claves: únicas y con [A-Za-z_][A-Za-z0-9_]*", async () => {
      for (const key of ["1ABC", "A-B", "A B", "", "a.b", "A=B", "A\n"]) await assert.rejects(() => make([field(key, [env(".env")])]), /no es válida/, JSON.stringify(key))
      await assert.rejects(() => make([field("A", [env(".env")]), field("A", [env(".env")])]), /repetida/)
      await make([field("_ok1", [env(".env")]), field("Ok_2", [env(".env")])])
    })

    it("un destino env: nombre de .env válido y adentro del proyecto o de la carpeta de la sesión", async () => {
      for (const bad of ["../.env", "/etc/.env", "config.json", ".environment", "a/../.env", "node_modules/.env", "server/sub/.env", "x\0/.env", ".env\n"])
        await assert.rejects(() => make([field("A", [env(bad)])]), /no sirve/, JSON.stringify(bad))
      await assert.rejects(() => make([field("A", [env(".env", { key: "9mal" })])]), /no es válida/)
      // Una carpeta que no existe (no se crean carpetas) y un symlink de carpeta hacia afuera.
      fs.symlinkSync(os.tmpdir(), p("enlace"))
      await assert.rejects(() => make([field("A", [env("enlace/.env")])]), /no sirve/)
      // Una carpeta del proyecto y una de la sesión: las dos existen.
      await make([field("A", [env("server/.env"), env(".env.local", { base: "session" })])])
      // La carpeta de la sesión no es la del proyecto: server/ no existe en ella.
      await assert.rejects(() => make([field("A", [env("server/.env", { base: "session" })])]), /no sirve/)
    })

    it("un destino env: un symlink de archivo hacia afuera del proyecto no sirve", async () => {
      fs.writeFileSync(path.join(dir, "afuera.env"), "X=1\n")
      fs.symlinkSync(path.join(dir, "afuera.env"), p(".env.enlace"))
      await assert.rejects(() => make([field("A", [env(".env.enlace")])]), /no sirve/)
    })

    it("un comando: no vacío, hasta 2000 caracteres, sin NUL; el destino tiene que ser env o command", async () => {
      await assert.rejects(() => make([field("A", [cmd("   ")])]), /falta el comando/)
      await assert.rejects(() => make([field("A", [cmd("x".repeat(2001))])]), /2000/)
      await assert.rejects(() => make([field("A", [cmd("echo \0")])]), /no es válido/)
      await assert.rejects(() => make([field("A", [{ kind: "ftp" }])]), /"env" o "command"/)
      await make([field("A", [cmd("x".repeat(2000))])])
    })

    it("pattern: tiene que compilar y no ser de los que cuelgan el motor", async () => {
      await assert.rejects(() => make([field("A", [env(".env")], { pattern: "([a-z" })]), /expresión regular/)
      await assert.rejects(() => make([field("A", [env(".env")], { pattern: "(a+)+$" })]), /anidados/)
      await assert.rejects(() => make([field("A", [env(".env")], { pattern: "a".repeat(201) })]), /pasa de/)
      await make([field("A", [env(".env")], { pattern: "^sk_(live|test)_[A-Za-z0-9]+$" })])
    })

    it("campos: entre 1 y 10, cada uno con al menos un destino", async () => {
      await assert.rejects(() => make([]), /al menos un campo/)
      await assert.rejects(() => make(Array.from({ length: 11 }, (_, i) => field(`K${i}`, [env(".env")]))), /Hasta 10/)
      await assert.rejects(() => make([field("A", [])]), /al menos un destino/)
      await make(Array.from({ length: 10 }, (_, i) => field(`K${i}`, [env(".env")])))
      await assert.rejects(() => sr.request(alfa, { title: "  ", fields: [field("A", [env(".env")])] }), /título/)
    })
  })

  describe("cargar", () => {
    it("a un .env que existe: cambia solo esa variable y conserva el resto, y no toca el modo", async () => {
      const original = "# config\nexport PORT=3000\n\nSTRIPE_KEY=viejo # la de prueba\nOTRA=\"con espacios\"\n"
      fs.writeFileSync(p(".env"), original, { mode: 0o640 })
      fs.chmodSync(p(".env"), 0o640)
      const req = await make([field("STRIPE_KEY", [env(".env")]), field("NUEVA", [env(".env")])])
      const done = await sr.submit(req.id, { STRIPE_KEY: SECRET, NUEVA: "con espacio y \"comillas\"" })
      assert.equal(done.status, "done")
      assert.deepEqual(done.results, [
        { field: "STRIPE_KEY", target: 0, ok: true, output: null },
        { field: "NUEVA", target: 0, ok: true, output: null },
      ])
      assert.ok(done.doneAt)
      assert.equal(read(".env"), `# config\nexport PORT=3000\n\nSTRIPE_KEY=${SECRET} # la de prueba\nOTRA="con espacios"\nNUEVA="con espacio y \\"comillas\\""\n`)
      assert.equal(fs.statSync(p(".env")).mode & 0o777, 0o640)
    })

    it("a un .env nuevo: se crea con 0600, y la clave del destino puede ser otra", async () => {
      const req = await make([field("STRIPE_KEY", [env("server/.env.local", { key: "STRIPE_API_KEY" })])])
      assert.equal((await sr.submit(req.id, { STRIPE_KEY: SECRET })).status, "done")
      assert.equal(read("server/.env.local"), `STRIPE_API_KEY=${SECRET}\n`)
      assert.equal(fs.statSync(p("server/.env.local")).mode & 0o777, 0o600)
    })

    it("a la carpeta de la sesión (base session), no a la del proyecto", async () => {
      const req = await make([field("TOKEN", [env(".env", { base: "session" })])])
      await sr.submit(req.id, { TOKEN: SECRET })
      assert.equal(fs.readFileSync(path.join(wt, ".env"), "utf8"), `TOKEN=${SECRET}\n`)
      assert.equal(fs.existsSync(p(".env")), false)
    })

    it("un valor con saltos de línea (un PEM) queda entre comillas y se vuelve a leer igual", async () => {
      const pem = "-----BEGIN KEY-----\nAAAA\nBBBB\n-----END KEY-----"
      const req = await make([field("PEM", [env(".env")])])
      await sr.submit(req.id, { PEM: pem })
      const { parseEnv } = await import("../src/shared/env-file.ts")
      const v = parseEnv(read(".env")).entries.find((e) => e.kind === "var" && e.key === "PEM")
      assert.equal(v && v.kind === "var" ? v.value : null, pem)
    })

    it("un comando recibe el valor por stdin, sin salto de línea y sin que esté en el comando", async () => {
      const req = await make([field("TOKEN", [cmd("cat > salida.txt && echo \"$0 $*\" > args.txt")])])
      const done = await sr.submit(req.id, { TOKEN: SECRET })
      assert.equal(done.status, "done", JSON.stringify(done.results))
      assert.equal(read("salida.txt"), SECRET)
      assert.ok(!db.getSecretRequest(req.id)!.fields[0]!.targets.some((t) => t.kind === "command" && t.command.includes(SECRET)))
    })

    it("un comando recibe el valor en $CP_SECRET (y con stdin no existe esa variable)", async () => {
      const req = await make([field("TOKEN", [cmd('printf %s "$CP_SECRET" > por-env.txt', { input: "env" }), cmd('printf "[%s]" "${CP_SECRET-vacia}" > por-stdin.txt; cat >/dev/null')])])
      assert.equal((await sr.submit(req.id, { TOKEN: SECRET })).status, "done")
      assert.equal(read("por-env.txt"), SECRET)
      assert.equal(read("por-stdin.txt"), "[vacia]")
    })

    it("el comando corre en el proyecto o en la carpeta de la sesión, según cwd", async () => {
      const req = await make([field("T", [cmd("pwd -P > donde.txt; cat >/dev/null"), cmd("pwd -P > donde.txt; cat >/dev/null", { cwd: "session" })])])
      await sr.submit(req.id, { T: "x1y2z3" })
      assert.equal(read("donde.txt").trim(), fs.realpathSync(project))
      assert.equal(fs.readFileSync(path.join(wt, "donde.txt"), "utf8").trim(), fs.realpathSync(wt))
    })

    it("la salida del comando sale sin el valor (literal, escapado o por líneas) y sin tokens conocidos", async () => {
      const req = await make([field("TOKEN", [cmd(`echo "valor: $CP_SECRET"; echo '{"k":"'"$CP_SECRET"'"}' >&2; echo gho_${"a".repeat(30)}`, { input: "env" })])])
      const done = await sr.submit(req.id, { TOKEN: SECRET })
      const out = done.results![0]!.output!
      assert.ok(!out.includes(SECRET), out)
      assert.match(out, /valor: \*\*\*/)
      assert.match(out, /\{"k":"\*\*\*"\}/)
      assert.ok(!out.includes("a".repeat(30)), "scrubSecrets también pasó")
      // También tapa el valor de otro campo del mismo envío.
      const two = await make([field("A", [cmd("cat >/dev/null")]), field("B", [cmd(`echo "B es $CP_SECRET y $OTRO"`, { input: "env" })])])
      const r2 = await sr.submit(two.id, { A: SECRET, B: SECRET2 })
      assert.ok(!JSON.stringify(r2).includes(SECRET2))
      assert.ok(!JSON.stringify(sent).includes(SECRET2) && !JSON.stringify(sent).includes(SECRET))
    })

    it("tapa el valor aunque un carácter UTF-8 llegue partido en dos pedazos, o en base64 o URL", async () => {
      const value = "contraseñaSecreta123"
      const split = `printf 'x contrase\\303'; sleep 0.15; printf '\\261aSecreta123 fin\\n'; printf '%s %s ' "$(printf %s "$CP_SECRET" | base64)" "$(node -e 'process.stdout.write(encodeURIComponent(process.env.CP_SECRET))')"`
      const req = await make([field("T", [cmd(split, { input: "env" })])])
      const out = (await sr.submit(req.id, { T: value })).results![0]!.output!
      assert.ok(!out.includes("Secreta123"), out)
      assert.ok(!out.includes(Buffer.from(value).toString("base64")) && !out.includes(encodeURIComponent(value)), out)
      assert.match(out, /x \*\*\* fin/)
    })

    it("al aviso de la sesión solo pasa la salida de lo que falló", async () => {
      const req = await make([field("T", [cmd("cat >/dev/null; echo anduvo-$((40+2))"), cmd("cat >/dev/null; echo salida-del-que-falló; exit 1")])])
      const done = await sr.submit(req.id, { T: SECRET })
      assert.match(done.results!.find((x) => x.ok)!.output!, /anduvo-42/, "la tarjeta sí la tiene")
      assert.ok(!sent.at(-1)!.text.includes("anduvo-42"))
      assert.match(sent.at(-1)!.text, /salida-del-que-falló/)
    })

    it("un comando que falla deja 'failed' con su salida (recortada y sin valor) y el código", async () => {
      const req = await make([field("TOKEN", [cmd(`echo "error con $CP_SECRET" >&2; yes x | head -c 5000; exit 3`, { input: "env" })])])
      const done = await sr.submit(req.id, { TOKEN: SECRET })
      assert.equal(done.status, "failed")
      assert.equal(done.doneAt, null)
      const r = done.results![0]!
      assert.equal(r.ok, false)
      assert.match(r.output!, /Salió con el código 3/)
      assert.ok(r.output!.length <= 2100, `recortada: ${r.output!.length}`)
      assert.ok(!r.output!.includes(SECRET))
    })

    it("a los 60 s (acá 1,5 s) se corta el comando y todo su grupo de procesos", async () => {
      const req = await make([field("TOKEN", [cmd("sleep 30 & echo $! > hijo.pid; cat >/dev/null; sleep 30")])])
      const t0 = Date.now()
      const done = await sr.submit(req.id, { TOKEN: SECRET })
      assert.ok(Date.now() - t0 < 5000, "no esperó a que termine")
      assert.equal(done.status, "failed")
      assert.match(done.results![0]!.output!, /Tardó más de 2 s y se cortó/)
      const child = Number(read("hijo.pid"))
      await new Promise((r) => setTimeout(r, 200))
      assert.throws(() => process.kill(child, 0), /ESRCH/, "el proceso hijo también murió")
    })

    it("un comando que no existe falla con un mensaje, sin tirar el server", async () => {
      const req = await make([field("TOKEN", [cmd("cp-no-existe-xyz")])])
      const done = await sr.submit(req.id, { TOKEN: SECRET })
      assert.equal(done.status, "failed")
      assert.match(done.results![0]!.output!, /código 127/)
    })

    it("un .env que no se puede escribir falla con su mensaje, sin el valor", async () => {
      const req = await make([field("TOKEN", [env("server/.env")])])
      fs.rmSync(p("server"), { recursive: true })
      const done = await sr.submit(req.id, { TOKEN: SECRET })
      fs.mkdirSync(p("server"))
      assert.equal(done.status, "failed")
      assert.equal(done.results![0]!.ok, false)
      assert.ok(!JSON.stringify(done).includes(SECRET))
    })

    it("reintenta solo los destinos que fallaron", async () => {
      const req = await make([field("TOKEN", [env(".env"), cmd("if [ -f listo.flag ]; then cat > guardado.txt; else cat >/dev/null; echo todavia-no; exit 1; fi")])])
      const first = await sr.submit(req.id, { TOKEN: SECRET })
      assert.equal(first.status, "failed")
      assert.deepEqual(first.results!.map((x) => [x.target, x.ok]), [[0, true], [1, false]])
      assert.equal(read(".env"), `TOKEN=${SECRET}\n`)
      // Alguien edita el .env a mano: el reintento no lo vuelve a escribir.
      fs.writeFileSync(p(".env"), "TOKEN=editado-a-mano\n")
      fs.writeFileSync(p("listo.flag"), "")
      const second = await sr.submit(req.id, { TOKEN: SECRET2 })
      assert.equal(second.status, "done")
      assert.equal(second.doneAt !== null, true)
      assert.deepEqual(second.results!.map((x) => [x.target, x.ok]).sort(), [[0, true], [1, true]])
      assert.equal(read(".env"), "TOKEN=editado-a-mano\n")
      assert.equal(read("guardado.txt"), SECRET2)
      // Ya cargado: no se vuelve a mandar.
      await assert.rejects(() => sr.submit(req.id, { TOKEN: SECRET }), /ya está cargado/)
    })

    it("un reintento no pide de nuevo los campos que ya salieron bien", async () => {
      const req = await make([field("A", [env(".env")]), field("B", [cmd("if [ -f listo.flag ]; then cat > b.txt; else cat >/dev/null; exit 1; fi")])])
      assert.equal((await sr.submit(req.id, { A: SECRET, B: SECRET2 })).status, "failed")
      fs.writeFileSync(p("listo.flag"), "")
      await assert.rejects(() => sr.submit(req.id, {}), /^Error: B: falta el valor$/)
      assert.equal((await sr.submit(req.id, { B: SECRET2 })).status, "done")
    })

    it("valida antes de tocar nada: obligatorios, pattern, tipo y largo; los mensajes no repiten el valor", async () => {
      const req = await make([
        field("A", [env(".env"), cmd("echo hola > corrio.txt")], { pattern: "^sk_live_" }),
        field("B", [env(".env")]),
        field("OPC", [env(".env")], { optional: true }),
      ])
      for (const [values, re] of [
        [{ A: "no-cumple-el-formato-" + SECRET2, B: "x" }, /A: el valor no tiene el formato esperado/],
        [{ A: SECRET }, /B: falta el valor/],
        [{ A: SECRET, B: 5 }, /B: el valor tiene que ser texto/],
        [{ A: SECRET, B: "x".repeat(33 * 1024) }, /B: el valor es demasiado largo/],
        [{ A: SECRET, B: "a\0b" }, /B: el valor tiene un carácter inválido/],
        [null, /Faltan los valores/],
        [[SECRET], /Faltan los valores/],
      ] as const) {
        await assert.rejects(
          () => sr.submit(req.id, values),
          (e: Error) => re.test(e.message) && !e.message.includes(SECRET) && !e.message.includes(SECRET2)
        )
      }
      assert.equal(fs.existsSync(p(".env")), false, "no escribió nada")
      assert.equal(fs.existsSync(p("corrio.txt")), false, "no corrió nada")
      assert.equal(db.getSecretRequest(req.id)!.status, "pending")
      // El opcional vacío se saltea y el pedido igual queda hecho.
      const done = await sr.submit(req.id, { A: SECRET, B: "dos", OPC: "" })
      assert.equal(done.status, "done")
      assert.ok(!read(".env").includes("OPC"))
      assert.match(sent.at(-1)!.text, /Los opcionales sin valor \(OPC\)/)
    })

    it("dos envíos a la vez del mismo pedido: el segundo no entra y se carga una sola vez", async () => {
      fs.writeFileSync(p("cuenta.txt"), "")
      const req = await make([field("T", [cmd("sleep 0.4; echo x >> cuenta.txt; cat >/dev/null")])])
      const [a, b] = await Promise.allSettled([sr.submit(req.id, { T: SECRET }), sr.submit(req.id, { T: SECRET })])
      assert.deepEqual([a.status, b.status].sort(), ["fulfilled", "rejected"])
      assert.match(String((a.status === "rejected" ? a : (b as PromiseRejectedResult)).reason), /se está cargando/)
      assert.equal(read("cuenta.txt"), "x\n")
    })

    it("dos pedidos al mismo .env que ya existe, a la vez y muchas veces, no se pisan ni con el editor", async () => {
      const { writeEnvFile, readEnvFile } = await import("../src/env-files.ts")
      for (let i = 0; i < 40; i++) {
        fs.writeFileSync(p(".env"), "X=0\n")
        const a = await make([field("UNO", [env(".env")])])
        const b = await make([field("DOS", [env(".env")])])
        const cur = await readEnvFile(project, ".env")
        const results = await Promise.allSettled([sr.submit(a.id, { UNO: "1" }), sr.submit(b.id, { DOS: "2" }), writeEnvFile(project, ".env", "X=0\nEDITOR=3\n", cur.hash)])
        const text = read(".env")
        assert.ok(text.includes("UNO=1") && text.includes("DOS=2"), `ronda ${i}: ${JSON.stringify(text)}`)
        // El editor, si llegó con un hash viejo, recibió el 409 en vez de pisar a nadie.
        if (!text.includes("EDITOR=3")) assert.equal(results[2]!.status, "rejected")
      }
    })

    it("dos pedidos distintos al mismo .env a la vez no se pisan", async () => {
      const a = await make([field("UNO", [env(".env")])])
      const b = await make([field("DOS", [env(".env")])])
      await Promise.all([sr.submit(a.id, { UNO: "1" }), sr.submit(b.id, { DOS: "2" })])
      const text = read(".env")
      assert.ok(text.includes("UNO=1") && text.includes("DOS=2"), text)
    })

    it("una regex que se pasa de lista no cuelga el server: el valor no cumple y listo", async () => {
      const req = await make([field("A", [env(".env")], { pattern: "^(\\w|\\d)+$" })])
      const t0 = Date.now()
      await assert.rejects(() => sr.submit(req.id, { A: "1".repeat(60) + "!" }), /no tiene el formato esperado/)
      assert.ok(Date.now() - t0 < 2000, `tardó ${Date.now() - t0} ms`)
      assert.equal((await sr.submit(req.id, { A: "abc123" })).status, "done")
    })

    it("valores con barras invertidas y comillas se guardan y se leen igual, sin agregar variables", async () => {
      const { parseEnv, envVars } = await import("../src/shared/env-file.ts")
      fs.writeFileSync(p(".env"), 'MULTI="a\nb"\n')
      const values = ["abc\\", "C:\\dir\\", "x'\\\"y", "p'\\\"\nEVIL=pwned\nq", '"entre comillas"', "$HOME ${X} `ls`"]
      for (const [i, v] of values.entries()) {
        const req = await make([field(`K${i}`, [env(".env")])])
        await sr.submit(req.id, { [`K${i}`]: v })
      }
      const vars = envVars(parseEnv(read(".env")))
      assert.deepEqual(vars.map((x) => x.key), ["MULTI", ...values.map((_, i) => `K${i}`)])
      values.forEach((v, i) => assert.equal(vars[i + 1]!.value, v, JSON.stringify(v)))
    })

    it("un campo opcional llamado como una propiedad de Object (constructor) se puede dejar vacío", async () => {
      const req = await make([field("constructor", [env(".env")], { optional: true }), field("B", [env(".env")])])
      assert.equal((await sr.submit(req.id, { B: "x" })).status, "done")
    })

    it("no guarda un secreto en una plantilla ni en un archivo que está en git", async () => {
      await assert.rejects(() => make([field("A", [env(".env.example")])]), /plantilla/)
      await assert.rejects(() => make([field("A", [env(".env.sample")])]), /plantilla/)
      const { execFileSync } = await import("node:child_process")
      try {
        execFileSync("git", ["-C", project, "init", "-q"], { stdio: "pipe" })
        fs.writeFileSync(p(".env.development"), "A=1\n")
        execFileSync("git", ["-C", project, "add", ".env.development"], { stdio: "pipe" })
      } catch {
        return
      }
      await assert.rejects(() => make([field("A", [env(".env.development")])]), /está en git/)
      await make([field("A", [env(".env.local")])])
      // Si pasa a estar en git entre el pedido y la carga, tampoco se escribe.
      const req = await make([field("A", [env(".env.local")])])
      fs.writeFileSync(p(".env.local"), "A=1\n")
      execFileSync("git", ["-C", project, "add", ".env.local"], { stdio: "pipe" })
      const done = await sr.submit(req.id, { A: SECRET })
      assert.equal(done.status, "failed")
      assert.equal(read(".env.local"), "A=1\n")
      fs.rmSync(p(".git"), { recursive: true, force: true })
    })

    it("un pedido que se cortó 'en curso' con el server queda para reintentar", async () => {
      const req = await make([field("T", [env(".env")])])
      db.updateSecretRequest(req.id, { status: "running" })
      new SecretRequests({ db, hub: { broadcast() {} } as unknown as Hub, sessions: {} as SessionManager })
      assert.equal(db.getSecretRequest(req.id)!.status, "failed")
    })
  })

  describe("avisar a la sesión y descartar", () => {
    it("el aviso dice qué quedó dónde y qué falló, sin valores, largos ni hashes", async () => {
      const req = await make([field("A", [env(".env"), cmd("cat >/dev/null; echo fallé; exit 2")]), field("B", [env(".env.otro", { key: "B_OTRO", base: "session" })])])
      await sr.submit(req.id, { A: SECRET, B: SECRET2 })
      const s = sent.at(-1)!
      assert.equal(s.id, alfa.id)
      assert.equal(s.opts.origin, "control")
      assert.match(s.text, /^\[control-plane\] El usuario intentó cargar el pedido sr_\w+ «Claves» y algo falló:/)
      assert.match(s.text, /- A → el proyecto: \.env: listo/)
      assert.match(s.text, /- A → comando «cat >\/dev\/null; echo fallé; exit 2»: FALLÓ — fallé Salió con el código 2\./)
      assert.match(s.text, /- B → tu carpeta: \.env\.otro \(como B_OTRO\): listo/)
      assert.match(s.text, /El usuario puede reintentar desde la tarjeta/)
      for (const v of [SECRET, SECRET2]) {
        assert.ok(!s.text.includes(v), "sin el valor")
        assert.ok(!s.text.includes(String(v.length)), "sin el largo")
      }
      assert.ok(!/[0-9a-f]{32}/.test(s.text), "sin hashes")
      fs.writeFileSync(p("x"), "")
      const ok = await make([field("A", [env(".env")])])
      await sr.submit(ok.id, { A: "v" })
      assert.match(sent.at(-1)!.text, /^\[control-plane\] El usuario cargó el pedido sr_\w+ «Claves»:\n- A → el proyecto: \.env: listo\nSi estabas esperando esto, seguí; leé los valores del \.env o del secret manager, no del chat\.$/)
    })

    it("descartar avisa a la sesión; uno ya cargado o descartado no cambia", async () => {
      const req = await make([field("A", [env(".env")])])
      const d = sr.dismiss(req.id)
      assert.equal(d.status, "dismissed")
      assert.ok(d.doneAt)
      assert.match(sent.at(-1)!.text, /descartó el pedido de secretos sr_\w+ «Claves»/)
      assert.equal(sr.dismiss(req.id).status, "dismissed")
      assert.equal(sent.length, 1)
      await assert.rejects(() => sr.submit(req.id, { A: "x" }), /se descartó/)
      const ok = await make([field("A", [env(".env")])])
      await sr.submit(ok.id, { A: "x" })
      assert.equal(sr.dismiss(ok.id).status, "done")
      assert.throws(() => sr.dismiss("sr_noexiste"), /No existe/)
    })

    it("un pedido fallido se puede descartar", async () => {
      const req = await make([field("A", [cmd("cat >/dev/null; exit 1")])])
      assert.equal((await sr.submit(req.id, { A: "x" })).status, "failed")
      assert.equal(sr.dismiss(req.id).status, "dismissed")
    })

    it("los pedidos abiertos y los cerrados hace poco están en el snapshot; los viejos no", async () => {
      const old = await make([field("A", [env(".env")])])
      await sr.submit(old.id, { A: "x" })
      db.updateSecretRequest(old.id, { doneAt: Date.now() - 25 * 3600_000 })
      const recent = await make([field("A", [env(".env")])])
      await sr.submit(recent.id, { A: "x" })
      const open = await make([field("A", [env(".env")])])
      const ids = sr.list().map((x) => x.id)
      assert.ok(!ids.includes(old.id) && ids.includes(recent.id) && ids.includes(open.id))
    })
  })

  describe("los valores no quedan en ningún lado", () => {
    it("ni en la base, el snapshot, WS, los eventos, el aviso, los logs ni archivos del server", async () => {
      const req = await make([field("TOKEN", [env(".env"), cmd(`echo "$CP_SECRET"; cat >/dev/null`, { input: "env" }), cmd("echo $(cat) >&2")])])
      const done = await sr.submit(req.id, { TOKEN: SECRET })
      assert.equal(done.status, "done")
      const snap = JSON.stringify(
        snapshot({
          db,
          sessions: { list: () => [], turns: () => [], usageFor: () => null, meta: {}, isRunning: () => false },
          orchestration: { projectView: (x: unknown) => x, reportView: (x: unknown) => x },
          accounts: { list: () => [], view: () => null },
          compaction: { list: () => [] },
          tasks: { list: () => [] },
          logins: { list: () => [] },
          secretRequests: sr,
          apps: { all: () => [] },
          environments: { list: () => [] },
        } as unknown as Parameters<typeof snapshot>[0])
      )
      assert.ok(snap.includes(req.id), "el pedido está en el snapshot")
      for (const [what, text] of [
        ["snapshot", snap],
        ["mensajes de WS", JSON.stringify(messages)],
        ["eventos de la sesión", JSON.stringify(events)],
        ["lo que se le mandó a la sesión", JSON.stringify(sent)],
        ["el pedido en la base", JSON.stringify(db.getSecretRequest(req.id))],
        ["logs", logs.join("\n")],
      ] as const) assert.ok(!text.includes(SECRET), `sin el valor en ${what}`)
      // Ni un archivo de la carpeta de datos (la base, su WAL) ni de la de la sesión.
      const bad: string[] = []
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name)
          if (e.isDirectory()) walk(f)
          else if (fs.readFileSync(f).includes(SECRET) && !f.startsWith(project)) bad.push(f)
        }
      }
      walk(path.join(dir, "home"))
      walk(wt)
      assert.deepEqual(bad, [])
      // Lo único que lo tiene es el destino que pidió el usuario.
      assert.ok(read(".env").includes(SECRET))
    })

    it("el snapshot que ve un dispositivo remoto no trae ningún pedido", () => {
      const s = redactSnapshot({ projects: [], sessions: [], drafts: [], reports: [], accounts: [], compactions: [], turns: [], tasks: [], loginRequests: [], secretRequests: sr.list(), environments: [], apps: [], dictation: { state: "unsupported", downloadBytes: 0, receivedBytes: 0, diskBytes: 0, error: null, clean: true }, settings: { resumeOnRenewal: true }, meta: { version: "0", claudeVersion: null, models: {}, account: null, homeDir: "" } })
      assert.ok(sr.list().length > 0)
      assert.deepEqual(s.secretRequests, [])
    })
  })

  describe("la herramienta MCP request_secrets", () => {
    it("la sesión la llama, recibe el id, y los errores de validación llegan como error de la herramienta", async () => {
      const app = Fastify()
      registerMcp(app, { db, sessions: { statusOf: () => "idle", contextOf: () => null, list: () => [], isRunning: () => false, turns: () => [], usageFor: () => null, meta: {} } as never, orchestration: {} as never, secretRequests: sr })
      await app.ready()
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await app.inject({
          method: "POST",
          url: `/mcp/${alfa.mcpToken}`,
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        })
        const body = JSON.parse(res.body) as { result?: { content: { text: string }[]; isError?: boolean } }
        return { text: body.result!.content.map((c) => c.text).join("\n"), isError: Boolean(body.result!.isError) }
      }
      const ok = await call("request_secrets", {
        title: "Stripe",
        fields: [{ key: "STRIPE_KEY", label: "Clave", targets: [{ kind: "env", path: ".env" }, { kind: "command", command: "gh secret set STRIPE_KEY", input: "stdin" }] }],
      })
      assert.equal(ok.isError, false, ok.text)
      assert.match(ok.text, /^Pedido sr_\w+:/)
      const r = db.getSecretRequest(/sr_\w+/.exec(ok.text)![0])!
      assert.equal(r.sessionId, alfa.id)
      const bad = await call("request_secrets", { title: "X", fields: [{ key: "9", targets: [{ kind: "env", path: ".env" }] }] })
      assert.equal(bad.isError, true)
      assert.match(bad.text, /no es válida/)
      const outside = await call("request_secrets", { title: "X", fields: [{ key: "A", targets: [{ kind: "env", path: "../../.env" }] }] })
      assert.equal(outside.isError, true)
      await app.close()
    })
  })

  describe("enmascarar", () => {
    it("tapa el valor literal, escapado en JSON, línea por línea y los más largos primero", () => {
      assert.equal(maskValues(`a ${SECRET} b ${SECRET}`, [SECRET]), "a *** b ***")
      assert.equal(maskValues('{"k":"a\\"b"}', ['a"b']), '{"k":"***"}')
      const pem = "-----BEGIN-----\nAAAAAAAA\nBBBBBBBB\n-----END-----"
      assert.ok(!maskValues("linea: AAAAAAAA", [pem]).includes("AAAAAAAA"))
      assert.equal(maskValues("abc abcd", ["abc", "abcd"]), "*** ***")
      assert.equal(cleanOutput("x".repeat(5000), []).length, 2001)
    })

    it("runCommand: el valor no está en el texto del comando ni en sus argumentos", async () => {
      const r = await runCommand(`ps -o args= -p $$ ; cat /proc/$$/cmdline | tr '\\0' ' ' ; cat >/dev/null`, "stdin", dir, SECRET, 5000)
      assert.ok(!r.output.includes(SECRET))
    })
  })

  describe("las rutas", () => {
    let h: Harness
    before(async () => {
      h = await harness({ deps: { db, secretRequests: sr } as never })
    })
    after(async () => {
      await h.close()
    })

    it("submit y dismiss por HTTP; un cuerpo roto no repite el valor", async () => {
      const req = await make([field("A", [env(".env")], { pattern: "^sk_live_" })])
      const bad = await h.local("POST", `/api/secret-requests/${req.id}/submit`, { values: { A: "no-cumple" } })
      assert.equal(bad.status, 400)
      assert.ok(!bad.body.includes("no-cumple"), bad.body)
      const broken = await h.request(h.mainPort, { method: "POST", path: `/api/secret-requests/${req.id}/submit`, headers: { "content-type": "application/json" }, body: `{"values":{"A":"${SECRET}"}, rota` })
      assert.equal(broken.status, 400)
      assert.ok(!broken.body.includes(SECRET), broken.body)
      const ok = await h.local("POST", `/api/secret-requests/${req.id}/submit`, { values: { A: SECRET } })
      assert.equal(ok.status, 200, ok.body)
      assert.equal(JSON.parse(ok.body).status, "done")
      assert.ok(!ok.body.includes(SECRET))
      assert.equal(read(".env"), `A=${SECRET}\n`)
      const again = await h.local("POST", `/api/secret-requests/${req.id}/submit`, { values: { A: SECRET } })
      assert.equal(again.status, 400)
      const other = await make([field("A", [env(".env")])])
      const d = await h.local("POST", `/api/secret-requests/${other.id}/dismiss`)
      assert.equal(JSON.parse(d.body).status, "dismissed")
      assert.equal((await h.local("POST", "/api/secret-requests/sr_nada/submit", { values: {} })).status, 400)
    })

    it("Host y Origin ajenos no pasan", async () => {
      const req = await make([field("A", [env(".env")])])
      for (const extra of [{ host: "evil.example.com" }, { headers: { origin: "http://evil.example.com" } }]) {
        const r = await h.request(h.mainPort, { method: "POST", path: `/api/secret-requests/${req.id}/submit`, headers: { "content-type": "application/json", ...("headers" in extra ? extra.headers : {}) }, host: "host" in extra ? extra.host : undefined, body: JSON.stringify({ values: { A: SECRET } }) })
        assert.equal(r.status, 403)
      }
      assert.equal(db.getSecretRequest(req.id)!.status, "pending")
      assert.equal(fs.existsSync(p(".env")), false)
    })

    it("desde un dispositivo remoto no se puede cargar (never); descartar sí (respond)", async () => {
      await h.enable()
      assert.equal((await h.local("PATCH", "/api/remote/config", { tier: "control", confirm: "control" })).status, 200)
      const dev = await h.pairDevice({ name: "Celu", tier: "control" })
      const req = await make([field("A", [env(".env")])])
      const submit = await h.remoteRequest("POST", `/api/secret-requests/${req.id}/submit`, { cookie: dev.cookie, body: { values: { A: SECRET } } })
      assert.equal(submit.status, 403)
      assert.equal(db.getSecretRequest(req.id)!.status, "pending")
      assert.equal(fs.existsSync(p(".env")), false)
      const viewer = await h.pairDevice({ name: "Solo ver", tier: "read" })
      const denied = await h.remoteRequest("POST", `/api/secret-requests/${req.id}/dismiss`, { cookie: viewer.cookie, body: {} })
      assert.equal(denied.status, 403, "un dispositivo de solo lectura no descarta")
      const ok = await h.remoteRequest("POST", `/api/secret-requests/${req.id}/dismiss`, { cookie: dev.cookie, body: {} })
      assert.equal(ok.status, 200, ok.body)
      assert.equal(db.getSecretRequest(req.id)!.status, "dismissed")
    })
  })
})
