import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { defaultSettings, type ProjectRecord, type SessionRecord } from "../src/db.ts"
import { orchestratorProtocol, withSubagents } from "../src/prompts.ts"
import { SPECIALISTS, specialistRules } from "../src/specialists.ts"
import { normalizeTeamLevel, PROMPT_REVIEWER, teamRoles } from "../src/team.ts"

const orq = { name: "ORQ", kind: "orchestrator", role: null } as unknown as SessionRecord
const projectWith = (settings: Partial<typeof defaultSettings>) =>
  ({ name: "P", repoPath: "/r", settings: { ...defaultSettings, ...settings } }) as unknown as ProjectRecord

describe("equipo de la orquestadora", () => {
  it("normaliza el nivel: lo desconocido es solo", () => {
    assert.equal(normalizeTeamLevel("completo"), "completo")
    assert.equal(normalizeTeamLevel("medio"), "medio")
    assert.equal(normalizeTeamLevel("xx"), "solo")
    assert.equal(normalizeTeamLevel(undefined), "solo")
  })

  it("cada nivel trae sus roles, todos de solo lectura", () => {
    assert.deepEqual(teamRoles("solo"), [])
    assert.deepEqual(teamRoles("medio").map((r) => r.name), ["judge-a", "judge-b"])
    assert.deepEqual(teamRoles("completo").map((r) => r.name), ["judge-a", "judge-b", "red-team", "verificador", "revisor-calidad"])
    assert.ok(teamRoles("completo").every((r) => r.readOnly))
  })

  it("solo: el protocolo no menciona al equipo (como hoy)", () => {
    assert.doesNotMatch(orchestratorProtocol(projectWith({ teamLevel: "solo" }), orq, []), /## Tu equipo/)
  })

  it("medio y completo suman la sección con sus roles", () => {
    const medio = orchestratorProtocol(projectWith({ teamLevel: "medio" }), orq, [])
    assert.match(medio, /## Tu equipo \(medio\)/)
    assert.match(medio, /judge-a/)
    assert.doesNotMatch(medio, /red-team/)
    const completo = orchestratorProtocol(projectWith({ teamLevel: "completo" }), orq, [])
    assert.match(completo, /## Tu equipo \(completo\)/)
    assert.match(completo, /red-team/)
    assert.match(completo, /verificador/)
  })

  it("la orquestadora es proactiva y pregunta, salvo en AFK", () => {
    const t = orchestratorProtocol(projectWith({}), orq, [])
    assert.match(t, /## Ser proactiva/)
    assert.match(t, /AskUserQuestion/)
    assert.match(t, /Si el usuario está AFK, no preguntes/)
  })
})

describe("revisor de prompts", () => {
  const specs = teamRoles("medio")

  it("apagado, el prompt no pide revisión", () => {
    assert.doesNotMatch(withSubagents("Hacé X.", specs), /revisión de prompts/)
  })

  it("prendido, el worker lanza primero al revisor y solo lo aprobado", () => {
    const t = withSubagents("Hacé X.", specs, { promptReview: true })
    assert.match(t, /revisión de prompts \(obligatoria\)/)
    assert.match(t, new RegExp(`name: "${PROMPT_REVIEWER.name}"`))
    assert.match(t, /Lanzá solo los subagentes que el revisor APRUEBE/)
    assert.ok(t.indexOf("revisión de prompts") < t.indexOf("### 1. judge-a"))
  })

  it("sin subagentes no hay nada que revisar", () => {
    assert.equal(withSubagents("Hacé X.", [], { promptReview: true }), "Hacé X.")
  })
})

describe("el equipo se adapta al proyecto y usa Engram", () => {
  it("todos los roles y el revisor de prompts llevan las reglas de adaptación y de Engram", () => {
    for (const r of [...teamRoles("completo"), PROMPT_REVIEWER]) {
      assert.ok(r.rules.some((x) => /Adaptate al proyecto/.test(x) && /CLAUDE\.md/.test(x)), `${r.name} sin adaptación`)
      assert.ok(r.rules.some((x) => /Engram siempre/.test(x) && /mem_search/.test(x) && /mem_save/.test(x)), `${r.name} sin Engram`)
    }
  })

  it("los judges no guardan hallazgos en Engram: el otro los leería y no revisaría a ciegas", () => {
    for (const r of teamRoles("completo")) {
      const rules = r.rules.join("\n")
      if (r.name.startsWith("judge-")) {
        assert.match(rules, /no guardes nada de esta revisión con mem_save/)
        assert.doesNotMatch(rules, /guardá lo que descubriste/)
      } else assert.match(rules, /guardá lo que descubriste con mem_save/)
    }
  })

  it("el revisor de prompts no rechaza por los comandos útiles del catálogo de especialistas", () => {
    assert.ok(PROMPT_REVIEWER.rules.some((r) => /Comandos útiles.*no son motivo de rechazo/.test(r)))
    assert.ok(specialistRules(SPECIALISTS.appsec!).some((r) => r.startsWith("Comandos útiles") && /no instales nada/.test(r)))
  })

  it("los criterios del proyecto se suman a las reglas de cada rol", () => {
    const roles = teamRoles("medio", "  Es un backend en Go: exigí tests de tabla.  ")
    assert.ok(roles.every((r) => r.rules.at(-1) === "Criterios de este proyecto: Es un backend en Go: exigí tests de tabla."))
    assert.ok(teamRoles("medio").every((r) => !r.rules.some((x) => x.startsWith("Criterios de este proyecto"))))
  })

  it("el protocolo de la orquestadora le pide el mismo criterio al implementador y suma los criterios", () => {
    const t = orchestratorProtocol(projectWith({ teamLevel: "medio", teamInstructions: "Foco en seguridad de pagos" }), orq, [])
    assert.match(t, /usa siempre Engram/)
    assert.match(t, /Pedile lo mismo al implementador/)
    assert.match(t, /Criterios de este proyecto para el equipo.*Foco en seguridad de pagos/)
  })
})

describe("la orquestadora usa Engram para retomar ideas", () => {
  it("busca antes de preguntar y guarda ideas, decisiones y planes, también en solo", () => {
    const t = orchestratorProtocol(projectWith({ teamLevel: "solo" }), orq, [])
    assert.match(t, /## Memoria con Engram/)
    assert.match(t, /mem_context/)
    assert.match(t, /mem_search/)
    assert.match(t, /mem_get_observation/)
    assert.match(t, /mem_save/)
    assert.match(t, /retomemos/)
  })
})
