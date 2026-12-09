// Las referencias a propuestas, planes, tareas y pedidos (de login o de datos) que las sesiones le nombran al usuario.
// La sintaxis es un link de markdown con esquema propio: `[Probar la transparencia](cp:t_yxURNfhH)`. La web lo dibuja con
// el título vivo del pedido y lo lleva ahí con un clic. En texto crudo se lee bien; un id suelto (lo viejo, o una sesión que
// se olvidó) también se reconoce.

export type RefKind = "draft" | "task" | "login" | "secret"

const PREFIX: Record<string, RefKind> = { d: "draft", t: "task", lr: "login", sr: "secret" }

/** Un id de propuesta o plan (d_), tarea (t_), pedido de login (lr_) o de datos (sr_). */
export const REF_ID_SOURCE = "(?:d|t|lr|sr)_[A-Za-z0-9]{6,}"
const REF_ID = new RegExp(`^${REF_ID_SOURCE}$`)

export function isRefId(id: string): boolean {
  return REF_ID.test(id)
}

export function refKind(id: string): RefKind | null {
  return isRefId(id) ? (PREFIX[id.slice(0, id.indexOf("_"))] ?? null) : null
}

/** El id de un href `cp:<id>` válido, o null (cualquier otra cosa no es una referencia). */
export function cpHref(href: string | undefined | null): string | null {
  if (!href || !href.startsWith("cp:")) return null
  const id = href.slice(3)
  return isRefId(id) ? id : null
}

export interface IdRef {
  start: number
  end: number
  id: string
  /** El texto del link `[label](cp:id)`; null si es un id suelto. */
  label: string | null
}

// `[label](cp:id)` o un id suelto. `\b` evita los pedazos de palabras más largas (list_user_tasks, d_config_file).
const FIND = new RegExp(`\\[([^\\]\\n]{0,200})\\]\\(cp:(${REF_ID_SOURCE})\\)|\\b(${REF_ID_SOURCE})\\b`, "g")

/** Las referencias de un texto plano, en orden: links `cp:` e ids sueltos. */
export function textIdRefs(text: string): IdRef[] {
  const out: IdRef[] = []
  for (const m of text.matchAll(FIND)) {
    const start = m.index!
    out.push({ start, end: start + m[0].length, id: (m[2] ?? m[3])!, label: m[2] ? (m[1] ?? "") : null })
  }
  return out
}

/** Un link de referencia para el texto de una sesión o del server: el título (sin corchetes que lo rompan) y el id. */
export function refLink(id: string, title: string): string {
  const label = title.replace(/[[\]\n\r]+/g, " ").replace(/\s+/g, " ").trim() || id
  return `[${label}](cp:${id})`
}
