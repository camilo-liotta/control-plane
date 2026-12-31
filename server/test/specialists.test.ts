import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { normalizeSubagents } from "../src/orchestration.ts"
import { defaultSettings, type ProjectRecord, type SessionRecord } from "../src/db.ts"
import { orchestratorProtocol } from "../src/prompts.ts"
import type { ModelOption } from "../src/shared/types.ts"
import { SPECIALIST_KEYS, SPECIALISTS, specialistSpec } from "../src/specialists.ts"

const orq = { name: "ORQ", kind: "orchestrator", role: null } as unknown as SessionRecord
const projectWith = (settings: Partial<typeof defaultSettings>) =>
  ({ name: "P", repoPath: "/r", settings: { ...defaultSettings, ...settings } }) as unknown as ProjectRecord

describe("catálogo de especialistas", () => {
  it("cubre las áreas de una app", () => {
    for (const k of ["appsec", "supply-chain", "privacy", "frontend-web", "ux-a11y", "mobile", "api-backend", "db-datos", "rendimiento", "confiabilidad", "infra-devops", "testing-qa", "docs-dx", "arquitectura", "ia-llm"])
      assert.ok(SPECIALIST_KEYS.includes(k), `falta ${k}`)
  })

  it("cada uno trae checklist verificable, severidades, comandos y cuándo usarlo", () => {
    for (const s of Object.values(SPECIALISTS)) {
      assert.ok(s.checklist.length >= 10, `${s.key}: checklist corta`)
      assert.ok(s.severity.alta && s.severity.media && s.severity.baja, `${s.key}: severidades`)
      assert.ok(s.commands.length >= 3, `${s.key}: comandos`)
      assert.ok(s.when.length > 20 && s.role.length > 20, `${s.key}: when o role`)
      assert.ok(["sonnet", "opus"].includes(s.model))
    }
  })

  it("el subagente es de solo lectura, en paralelo, con adaptación, Engram y formato de salida", () => {
    const spec = specialistSpec("appsec", "Revisá el login nuevo contra main")!
    assert.equal(spec.readOnly, true)
    assert.equal(spec.background, true)
    assert.equal(spec.task, "Revisá el login nuevo contra main")
    assert.ok(spec.rules.some((r) => /Adaptate al proyecto/.test(r)))
    assert.ok(spec.rules.some((r) => /Engram siempre/.test(r)))
    assert.ok(spec.rules.some((r) => /^1\. /.test(r)) && spec.rules.some((r) => /^Severidad ALTA/.test(r)))
    assert.ok(spec.rules.some((r) => /^Salida:/.test(r)))
    assert.equal(specialistSpec("nope"), null)
  })
})

describe("expansión desde la propuesta", () => {
  it("con specialist alcanza con name y task: se completa rol, reglas y modelo", () => {
    const [s] = normalizeSubagents([{ name: "appsec", specialist: "appsec", task: "Revisá el cambio de auth" }])
    assert.equal(s!.name, "appsec")
    assert.equal(s!.model, "opus")
    assert.equal(s!.readOnly, true)
    assert.equal(s!.background, true)
    assert.ok(s!.rules.length > 12)
    assert.match(s!.role, /seguridad/)
  })

  it("sin task, revisa los cambios de su área", () => {
    const [s] = normalizeSubagents([{ name: "testing-qa", specialist: "testing-qa" }])
    assert.match(s!.task, /Testing y QA/)
  })

  it("también se expande por el nombre si no trae rol ni reglas", () => {
    const [s] = normalizeSubagents([{ name: "db-datos", task: "Revisá la migración" }])
    assert.ok(s!.rules.length > 12)
  })

  it("lo que el usuario ya editó no se vuelve a expandir ni se duplica", () => {
    const [first] = normalizeSubagents([{ name: "appsec", specialist: "appsec", task: "X" }])
    const [again] = normalizeSubagents([first])
    assert.deepEqual(again!.rules, first!.rules)
  })

  it("si la cuenta no tiene el modelo del especialista, queda con el del worker", () => {
    const models = [{ value: "sonnet", label: "Sonnet" }] as ModelOption[]
    const model = (key: string) => normalizeSubagents([{ name: key, specialist: key, task: "X" }], models, true)[0]!.model
    assert.equal(model("appsec"), null)
    assert.equal(model("testing-qa"), "sonnet")
  })

  it("respeta el modelo, el nombre y las reglas extra pedidos", () => {
    const [s] = normalizeSubagents([{ name: "sec-pagos", specialist: "appsec", task: "X", model: "sonnet", rules: ["Foco en pagos"] }])
    assert.equal(s!.name, "sec-pagos")
    assert.equal(s!.model, "sonnet")
    assert.equal(s!.rules.at(-1), "Foco en pagos")
  })

  it("de la orquestadora, una clave que no existe es un error que lista las válidas", () => {
    for (const specialist of ["apsec", "constructor"])
      assert.throws(() => normalizeSubagents([{ name: "seg", specialist, task: "X" }], [], true), (e: Error) => e.message.includes(`No existe el especialista "${specialist}"`) && /appsec, supply-chain/.test(e.message))
  })

  it("de la orquestadora, uno desactivado en el proyecto es un error, también si lo pide por el nombre", () => {
    const team = { teamSpecialists: ["testing-qa"], teamInstructions: "" }
    for (const s of [{ name: "seg", specialist: "appsec", task: "X" }, { name: "appsec", task: "X" }])
      assert.throws(() => normalizeSubagents([s], [], true, team), /"appsec" está desactivado en este proyecto.*activos: testing-qa\./)
    assert.equal(normalizeSubagents([{ name: "testing-qa", specialist: "testing-qa", task: "X" }], [], true, team).length, 1)
    // Uno común, con su propio rol, no es un especialista aunque se llame igual.
    assert.equal(normalizeSubagents([{ name: "appsec", role: "mi revisor", task: "X" }], [], true, team)[0]!.role, "mi revisor")
  })

  it("los criterios del proyecto se suman a sus reglas, una sola vez", () => {
    const team = { teamSpecialists: [], teamInstructions: " Lo crítico son los pagos. " }
    const [s] = normalizeSubagents([{ name: "appsec", specialist: "appsec", task: "X", rules: ["Foco en cupones"] }], [], true, team)
    assert.deepEqual(s!.rules.slice(-2), ["Criterios de este proyecto: Lo crítico son los pagos.", "Foco en cupones"])
    const [again] = normalizeSubagents([s], [], false, team)
    assert.deepEqual(again!.rules, s!.rules)
  })

  it("en una edición del usuario, una clave que no existe se trata como un subagente común", () => {
    const [s] = normalizeSubagents([{ name: "otro", specialist: "nope", role: "r", task: "t" }])
    assert.equal(s!.role, "r")
    assert.deepEqual(s!.rules, [])
  })
})

describe("protocolo con especialistas", () => {
  it("solo: no los menciona", () => {
    assert.doesNotMatch(orchestratorProtocol(projectWith({ teamLevel: "solo" }), orq, []), /## Especialistas por área/)
  })

  it("medio y completo los listan con cuándo usarlos", () => {
    const t = orchestratorProtocol(projectWith({ teamLevel: "medio" }), orq, [])
    assert.match(t, /## Especialistas por área/)
    assert.match(t, /specialist: "<clave>"/)
    for (const k of SPECIALIST_KEYS) assert.ok(t.includes(`- ${k} (`), `falta ${k}`)
  })

  it("solo lista los activos del proyecto", () => {
    const t = orchestratorProtocol(projectWith({ teamLevel: "completo", teamSpecialists: ["appsec", "testing-qa"] }), orq, [])
    assert.match(t, /- appsec \(/)
    assert.match(t, /- testing-qa \(/)
    assert.doesNotMatch(t, /- mobile \(/)
  })
})

describe("etiquetas compartidas con la web", () => {
  it("coinciden con las claves del catálogo", async () => {
    const { SPECIALIST_LABELS } = await import("../src/shared/specialist-labels.ts")
    assert.deepEqual(Object.keys(SPECIALIST_LABELS).sort(), [...SPECIALIST_KEYS].sort())
  })
})
