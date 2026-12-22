import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"

import { Accounts } from "../src/accounts.ts"
import { AttachmentStore } from "../src/attachments.ts"
import { Db, defaultSettings } from "../src/db.ts"
import { Hub } from "../src/hub.ts"
import { ModelCatalog, parseCatalog, readCatalogs, writeCatalogs } from "../src/model-catalog.ts"
import { normalizeSubagents, Orchestration } from "../src/orchestration.ts"
import { SessionManager } from "../src/sessions.ts"
import { checkModelChoice } from "../src/shared/models.ts"
import type { ModelOption } from "../src/shared/types.ts"

const NEW: ModelOption[] = [
  { value: "default", label: "Default (recommended)", efforts: ["low", "high"], resolved: "claude-opus-9-1" },
  { value: "opus", label: "Opus 9.1", efforts: ["low", "high", "ultra"], resolved: "claude-opus-9-1" },
  { value: "mythos", label: "Mythos 1", efforts: ["low"], resolved: "claude-mythos-1" },
  { value: "claude-opus-9", label: "Opus 9", efforts: [], resolved: "claude-opus-9" },
]
const OLD: ModelOption[] = [{ value: "sonnet", label: "Sonnet 8", efforts: ["low"], resolved: "claude-sonnet-8" }]

let dir: string
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cp-models-")))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe("el catálogo que informa el CLI", () => {
  it("toma nombre, id y esfuerzos; un modelo sin esfuerzos queda sin niveles", () => {
    const list = parseCatalog([
      { value: "sonnet", displayName: "Sonnet 5.6", resolvedModel: "claude-sonnet-5-6", supportsEffort: true, supportedEffortLevels: ["low", "max"] },
      { value: "claude-haiku-4-5", displayName: "Haiku 4.5" },
    ])
    assert.deepEqual(list?.map((m) => [m.value, m.label, m.resolved, m.efforts]), [
      ["sonnet", "Sonnet 5.6", "claude-sonnet-5-6", ["low", "max"]],
      ["claude-haiku-4-5", "Haiku 4.5", undefined, []],
    ])
  })

  it("si el CLI no informa esfuerzos de ninguno, no se sabe", () => {
    assert.equal(parseCatalog([{ value: "sonnet" }])![0]!.efforts, undefined)
  })

  it("sin modelos no hay catálogo", () => {
    for (const raw of [undefined, null, [], [{}], "opus"]) assert.equal(parseCatalog(raw), null)
  })
})

describe("meta.json", () => {
  const file = () => path.join(dir, "meta.json")

  it("el formato viejo (una sola lista, de cualquier cuenta) se descarta", () => {
    fs.writeFileSync(file(), JSON.stringify({ models: OLD }))
    assert.deepEqual(readCatalogs(file()), {})
  })

  it("guarda y lee el catálogo de cada cuenta", () => {
    writeCatalogs(file(), { acc_a: NEW, acc_b: OLD })
    assert.deepEqual(readCatalogs(file()), JSON.parse(JSON.stringify({ acc_a: NEW, acc_b: OLD })))
  })

  it("sin archivo, roto o con entradas que no sirven, arranca sin ellas", () => {
    assert.deepEqual(readCatalogs(file()), {})
    fs.writeFileSync(file(), "{roto")
    assert.deepEqual(readCatalogs(file()), {})
    fs.writeFileSync(file(), "null")
    assert.deepEqual(readCatalogs(file()), {})
    fs.writeFileSync(file(), JSON.stringify({ models: { acc_a: "x", acc_b: [], acc_c: OLD } }))
    assert.deepEqual(Object.keys(readCatalogs(file())), ["acc_c"])
  })
})

describe("validar modelo y esfuerzo contra el catálogo de la cuenta", () => {
  it("acepta un modelo que el código no conoce, por valor o por id", () => {
    assert.deepEqual(checkModelChoice(NEW, "mythos", "low", null), { model: "mythos", effort: "low" })
    assert.equal(checkModelChoice(NEW, "claude-mythos-1", null, null).model, "mythos")
    assert.equal(checkModelChoice(NEW, "claude-opus-9", null, null).model, "claude-opus-9")
  })

  it("rechaza el que la cuenta no tiene, con las opciones que sí", () => {
    assert.throws(() => checkModelChoice(NEW, "sonnet", null, null), /No existe el modelo "sonnet".*mythos \(Mythos 1/)
  })

  it("los esfuerzos son los de cada modelo, también un nivel nuevo", () => {
    assert.equal(checkModelChoice(NEW, "opus", "ultra", null).effort, "ultra")
    assert.throws(() => checkModelChoice(NEW, "mythos", "high", null), /Mythos 1 no tiene esfuerzo "high"/)
    assert.throws(() => checkModelChoice(NEW, "claude-opus-9", "low", null), /no tiene niveles de esfuerzo/)
    assert.throws(() => checkModelChoice(NEW, null, "enorme", "opus"), /El esfuerzo "enorme" no existe/)
  })

  it("sin catálogo todavía, el modelo pasa tal cual", () => {
    assert.deepEqual(checkModelChoice([], "claude-lo-que-sea", "high", null), { model: "claude-lo-que-sea", effort: "high" })
    assert.throws(() => checkModelChoice([], "default", null, null), /no es un modelo/)
  })

  it("el de un subagente también", () => {
    const model = (m: string, models?: ModelOption[], strict?: boolean) => normalizeSubagents([{ name: "a", task: "t", model: m }], models, strict)[0]!.model
    assert.equal(model("mythos", NEW, true), "mythos")
    assert.equal(model("claude-opus-9-1", NEW, true), "claude-opus-9-1")
    assert.equal(model("lo-que-sea", [], true), "lo-que-sea")
    assert.equal(model("sonnet", NEW), null)
    assert.throws(() => model("sonnet", NEW, true), /No existe el modelo "sonnet" para el subagente a\. Modelos: opus, mythos, claude-opus-9/)
    assert.throws(() => model("default", NEW, true), /No existe el modelo/)
  })

  it("cada proyecto valida contra el de su cuenta", () => {
    const db = new Db(path.join(dir, "o.db"))
    try {
      for (const [id, accountId] of [["p1", "acc_a"], ["p2", "acc_b"]] as const)
        db.insertProject({ id, name: id, repoPath: dir, settings: defaultSettings, accountId, createdAt: 1, archivedAt: null })
      const sessions = { on() {}, meta: { models: { acc_a: NEW, acc_b: OLD } } } as unknown as SessionManager
      const orchestration = new Orchestration(db, new Hub(), sessions)
      assert.equal(orchestration.checkChoice("p1", "mythos", null, null).model, "mythos")
      assert.throws(() => orchestration.checkChoice("p2", "mythos", null, null), /No existe el modelo "mythos"/)
      assert.equal(orchestration.checkChoice("p2", "sonnet", "low", null).model, "sonnet")
    } finally {
      db.close()
    }
  })
})

/** Contesta `auth status` y el `initialize` según el fake.json de su CLAUDE_CONFIG_DIR, y anota lo que recibe. */
const FAKE = `#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"
const home = process.env.CLAUDE_CONFIG_DIR
const state = JSON.parse(fs.readFileSync(path.join(home, "fake.json"), "utf8"))
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: state.loggedIn })); process.exit(0) }
fs.writeFileSync(path.join(home, "args.json"), JSON.stringify(process.argv.slice(2)))
for await (const line of readline.createInterface({ input: process.stdin })) {
  fs.appendFileSync(path.join(home, "stdin.log"), line + "\\n")
  const msg = JSON.parse(line)
  if (state.hang) continue
  process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { models: state.models } } }) + "\\n")
}
`

describe("refrescar sin abrir una sesión", () => {
  let db: Db
  let accounts: Accounts
  let sessions: SessionManager
  let catalogs: ModelCatalog

  const cli = (name: string) => [
    { value: "sonnet", displayName: name, supportsEffort: true, supportedEffortLevels: ["low"], resolvedModel: "claude-" + name },
  ]
  const set = (name: string, state: { loggedIn: boolean; models?: unknown; hang?: boolean }) =>
    fs.writeFileSync(path.join(dir, name, "fake.json"), JSON.stringify(state))
  const labels = (accountId: string) => sessions.modelsFor(accountId).map((m) => m.label)

  beforeEach(() => {
    const bin = path.join(dir, "claude.mjs")
    fs.writeFileSync(bin, FAKE, { mode: 0o755 })
    db = new Db(path.join(dir, "t.db"))
    for (const name of ["a", "b"]) {
      fs.mkdirSync(path.join(dir, name))
      db.insertAccount({ id: `acc_${name}`, name, configDir: path.join(dir, name), bin, createdAt: 1 })
    }
    accounts = new Accounts(db)
    sessions = new SessionManager({
      db,
      hub: new Hub(),
      attachments: new AttachmentStore(db),
      mcpUrlFor: () => "",
      hookUrlFor: () => "",
      runRoot: path.join(dir, "run"),
      launchFor: () => {
        throw new Error("no abre sesiones")
      },
      accountIdFor: () => "acc_a",
      meta: { version: "test", claudeVersion: null, models: {}, account: null, homeDir: dir },
    })
    catalogs = new ModelCatalog({ accounts, sessions, cwd: dir, timeoutMs: 3000 })
  })
  afterEach(() => db.close())

  it("cada cuenta actualiza solo el suyo, solo con el handshake", async () => {
    set("a", { loggedIn: true, models: cli("Cinco") })
    set("b", { loggedIn: true, models: cli("Seis") })
    await catalogs.refresh("acc_a")
    await catalogs.refresh("acc_b")
    assert.deepEqual(labels("acc_a"), ["Cinco"])
    assert.deepEqual(labels("acc_b"), ["Seis"])

    const sent = fs.readFileSync(path.join(dir, "a", "stdin.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    assert.deepEqual(sent.map((m) => [m.type, m.request.subtype]), [["control_request", "initialize"]], "no le mandó ningún mensaje")
    const args = JSON.parse(fs.readFileSync(path.join(dir, "a", "args.json"), "utf8")) as string[]
    for (const flag of ["-p", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(flag), flag)
  })

  it("sin login, sin modelos o si no contesta, queda lo guardado", async () => {
    sessions.setModels("acc_a", OLD)
    for (const state of [{ loggedIn: false, models: cli("Nuevo") }, { loggedIn: true, models: [] }, { loggedIn: true, hang: true }]) {
      set("a", state)
      // La consulta de login queda cacheada: cada caso arranca de cero.
      accounts = new Accounts(db)
      await new ModelCatalog({ accounts, sessions, cwd: dir, timeoutMs: 500 }).refresh("acc_a")
      assert.deepEqual(labels("acc_a"), ["Sonnet 8"])
    }
  })

  it("después de loguearse no se queda con el 'sin login' cacheado", async () => {
    set("a", { loggedIn: false })
    await catalogs.refresh("acc_a")
    set("a", { loggedIn: true, models: cli("Seis") })
    await catalogs.refresh("acc_a")
    assert.deepEqual(labels("acc_a"), ["Seis"])
  })

  it("una cuenta que se quita pierde su catálogo", () => {
    sessions.setModels("acc_a", OLD)
    sessions.setModels("acc_b", NEW)
    sessions.forgetModels("acc_a")
    assert.deepEqual(Object.keys(sessions.meta.models), ["acc_b"])
  })
})
