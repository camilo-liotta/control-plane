import type { SubagentSpec, TeamLevel } from "./shared/types.ts"

/**
 * El equipo de la orquestadora. El implementador es una sesión real (propose_session);
 * el resto son subagentes de solo lectura que el worker lanza cuando termina de implementar.
 */

export const TEAM_LEVELS: readonly TeamLevel[] = ["solo", "medio", "completo"]

export function normalizeTeamLevel(v: unknown): TeamLevel {
  return TEAM_LEVELS.includes(v as TeamLevel) ? (v as TeamLevel) : "solo"
}

/** Reglas que llevan todos los roles: adaptarse al proyecto y usar siempre Engram. */
export const ADAPT_RULE =
  "Adaptate al proyecto: antes de empezar leé su CLAUDE.md, el README y el manifiesto (package.json, pyproject.toml, go.mod, etc.) para saber el stack, las convenciones y cómo se corren los tests. No asumas un stack."
export const ENGRAM_RULE =
  "Usá Engram siempre: al empezar buscá el contexto del proyecto con mem_context y mem_search (decisiones, bugs y convenciones anteriores); al terminar guardá lo que descubriste con mem_save (hallazgos, decisiones, convenciones). Guardar en Engram no cuenta como editar archivos. Si las herramientas de Engram no están disponibles, decilo en tu resultado."
/** La de los judges: leen el contexto, pero no guardan hallazgos (el otro judge los encontraría y dejaría de revisar a ciegas). */
export const ENGRAM_BLIND_RULE =
  "Usá Engram siempre para leer: al empezar buscá el contexto del proyecto con mem_context y mem_search (decisiones, bugs y convenciones anteriores). Como revisás a ciegas, no guardes nada de esta revisión con mem_save: tus hallazgos van solo en tu resultado, porque el otro judge podría leerlos. Si las herramientas de Engram no están disponibles, decilo en tu resultado."
const COMMON_RULES = [ADAPT_RULE, ENGRAM_RULE]

const READ_ONLY_RULES = ["No edites ni crees archivos: solo leés.", "Basate en el diff real (git diff contra la rama base), no en lo que el worker dice que hizo.", ...COMMON_RULES]

const JUDGE_RULES = [
  ...READ_ONLY_RULES.map((r) => (r === ENGRAM_RULE ? ENGRAM_BLIND_RULE : r)),
  "Revisás a ciegas: no mires lo que opine el otro judge; si encontrás en Engram algo de esta misma revisión, ignoralo.",
  "Reportá cada problema con severidad (alta, media, baja), archivo y línea, y por qué es un problema. Si no hay nada grave, decilo.",
]

export const TEAM_ROLES: Record<string, SubagentSpec & { level: Exclude<TeamLevel, "solo"> }> = {
  "judge-a": {
    level: "medio",
    name: "judge-a",
    role: "judge ciego A: revisor adversarial de código",
    task: "Revisá los cambios ya hechos buscando errores de corrección, casos borde, seguridad, rendimiento y desvíos del plan.",
    rules: JUDGE_RULES,
    model: "sonnet",
    background: true,
    readOnly: true,
  },
  "judge-b": {
    level: "medio",
    name: "judge-b",
    role: "judge ciego B: revisor adversarial de código",
    task: "Revisá los cambios ya hechos buscando errores de corrección, casos borde, seguridad, rendimiento y desvíos del plan.",
    rules: JUDGE_RULES,
    model: "sonnet",
    background: true,
    readOnly: true,
  },
  "red-team": {
    level: "completo",
    name: "red-team",
    role: "red team: intenta romper el cambio",
    task: "Atacá los cambios ya hechos: entradas maliciosas o inesperadas, fallas de permisos, fuga de datos, condiciones de carrera y qué pasa cuando algo externo falla. Armá los escenarios concretos y decí cuáles rompen algo.",
    rules: [...READ_ONLY_RULES, "Describí cada ataque con pasos para reproducirlo; no reportes riesgos teóricos sin un escenario."],
    model: "opus",
    background: true,
    readOnly: true,
  },
  verificador: {
    level: "completo",
    name: "verificador",
    role: "verificador: valida el cambio contra lo pedido",
    task: "Verificá que los cambios hechos cumplen lo que pedía el prompt y su criterio de terminado: recorré cada requisito, corré los tests y el typecheck que correspondan, y decí cuáles se cumplen y cuáles no.",
    rules: ["Podés correr comandos de prueba, pero no edites archivos.", "Reportá cada requisito como cumplido, parcial o faltante, con la evidencia (comando y salida).", ...COMMON_RULES],
    model: "sonnet",
    background: true,
    readOnly: true,
  },
  "revisor-calidad": {
    level: "completo",
    name: "revisor-calidad",
    role: "revisor de legibilidad y resiliencia",
    task: "Revisá los cambios hechos en dos ejes: legibilidad (nombres, complejidad, intención, tamaño del cambio) y resiliencia (fallbacks, reintentos, degradación, observabilidad, rollback).",
    rules: READ_ONLY_RULES,
    model: "sonnet",
    background: true,
    readOnly: true,
  },
}

/** Los criterios del proyecto como una regla más ([] si no hay). */
export function projectNotesRule(notes = ""): string[] {
  return notes.trim() ? [`Criterios de este proyecto: ${notes.trim()}`] : []
}

/** Los roles del equipo para un nivel (el medio incluye solo los suyos; el completo, todos). */
export function teamRoles(level: TeamLevel, projectNotes = ""): SubagentSpec[] {
  if (level === "solo") return []
  return Object.values(TEAM_ROLES)
    .filter((r) => level === "completo" || r.level === "medio")
    .map(({ level: _l, ...spec }) => ({ ...spec, rules: [...spec.rules, ...projectNotesRule(projectNotes)] }))
}

/** El revisor de prompts: aprueba o rechaza los prompts de los subagentes contra el plan acordado. */
export const PROMPT_REVIEWER: SubagentSpec = {
  name: "revisor-de-prompts",
  role: "revisor de prompts de subagentes: aprobás o rechazás, no reescribís",
  task: "Recibís el plan de la tarea (el prompt original) y los prompts de los subagentes que se van a lanzar. Para cada subagente decidí APROBADO o RECHAZADO y explicá por qué.",
  rules: [
    "Rechazá un prompt si se sale del alcance del plan, si pide algo que el plan no pide, o si contradice lo que el plan prohíbe.",
    "Rechazá si es un subagente de solo lectura y el prompt le pide editar, instalar o borrar algo.",
    "Rechazá si no se entiende solo (falta contexto, archivos, criterio de terminado o qué tiene que devolver).",
    "Rechazá si el prompt incluye acciones destructivas o que salen afuera (deploy, borrar datos, mandar mensajes a terceros) que el plan no autoriza.",
    "Los «Comandos útiles» de un especialista no son motivo de rechazo: son análisis opcionales que no cambian el repo, aunque alguno consulte reglas o vulnerabilidades públicas.",
    "No reescribas los prompts: si rechazás, decí qué hay que cambiar. Respondé en una línea por subagente: NOMBRE: APROBADO, o NOMBRE: RECHAZADO — motivo.",
    ...COMMON_RULES,
  ],
  model: "sonnet",
  background: false,
  readOnly: true,
}
