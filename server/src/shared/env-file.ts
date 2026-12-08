/**
 * Parseo y serialización de archivos `.env`, puros (los usa la web por `@shared`).
 *
 * Lo importante: editar una variable cambia solo su línea. El resto —comentarios, líneas en blanco,
 * orden, comillas, `export`, finales de línea (LF o CRLF), valores multilínea entre comillas— se
 * vuelve a escribir tal cual estaba, y una variable que no se tocó conserva su texto original.
 */

export interface EnvOther {
  kind: "other"
  /** La línea tal cual (un comentario o una línea en blanco), sin su final de línea. */
  raw: string
  /** Su final de línea: "\n", "\r\n" o "" (la última línea, si el archivo no termina en salto). */
  eol: string
}

export interface EnvVar {
  kind: "var"
  key: string
  /** El valor ya sin comillas y con los escapes de las comillas dobles resueltos. */
  value: string
  exported: boolean
  quote: "" | '"' | "'"
  /** El texto original (puede tener varias líneas); null si la variable se editó y hay que armarla. */
  raw: string | null
  eol: string
  /** Lo que va antes de la clave (espacios y `export `), entre la clave y el valor (`=`) y después del valor (un comentario). */
  prefix: string
  sep: string
  tail: string
  /** El valor original tenía saltos de línea reales (se vuelven a escribir así, no como `\n`). */
  multiline: boolean
  /** Sus saltos de línea son CRLF: los reales de un valor multilínea se vuelven a escribir así. */
  crlf: boolean
}

export type EnvEntry = EnvOther | EnvVar

export interface EnvDoc {
  entries: EnvEntry[]
}

const VAR_START = /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_.-]*)([ \t]*=[ \t]*)/
const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const SAFE_BARE = /^[A-Za-z0-9_\-.,:/@%+=~?*&()[\]{}!^|<>;]*$/

export const isValidEnvKey = (key: string) => KEY.test(key)

/** Resuelve los escapes de las comillas dobles que entienden los lectores de `.env` más comunes. */
function unescapeDouble(s: string): string {
  return s.replace(/\\(["nrt\\])/g, (_m, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c))
}

function escapeDouble(s: string, multiline: boolean): string {
  let out = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\t/g, "\\t")
  out = multiline ? out : out.replace(/\r/g, "\\r").replace(/\n/g, "\\n")
  return out
}

/** Dónde termina la línea que arranca en `pos`: el índice del salto y el salto mismo. */
function lineEnd(text: string, pos: number): { end: number; eol: string } {
  const nl = text.indexOf("\n", pos)
  if (nl === -1) return { end: text.length, eol: "" }
  return text[nl - 1] === "\r" && nl - 1 >= pos ? { end: nl - 1, eol: "\r\n" } : { end: nl, eol: "\n" }
}

/** El cierre de unas comillas que abren en `from` (la posición del primer carácter del valor, ya adentro). -1 si no cierran. */
function closingQuote(text: string, from: number, q: string): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (q === '"' && c === "\\") i++
    else if (c === q) return i
  }
  return -1
}

export function parseEnv(text: string): EnvDoc {
  const entries: EnvEntry[] = []
  let pos = 0
  while (pos < text.length) {
    const first = lineEnd(text, pos)
    const line = text.slice(pos, first.end)
    const m = VAR_START.exec(line)
    if (!m || line.trimStart().startsWith("#")) {
      entries.push({ kind: "other", raw: line, eol: first.eol })
      pos = first.end + first.eol.length
      continue
    }
    const [head, prefix, key, sep] = m as unknown as [string, string, string, string]
    const valueAt = pos + head.length
    const q = text[valueAt]
    let end = first.end
    let eol = first.eol
    let value: string
    let quote: EnvVar["quote"] = ""
    let tail: string
    let multiline = false
    const close = q === '"' || q === "'" ? closingQuote(text, valueAt + 1, q) : -1
    if (close !== -1) {
      quote = q as '"' | "'"
      const inner = text.slice(valueAt + 1, close)
      // Un valor multilínea se maneja siempre con "\n" (así lo edita un textarea); al armarlo se vuelve a CRLF si hace falta.
      value = (quote === '"' ? unescapeDouble(inner) : inner).replace(/\r\n/g, "\n")
      // El resto de la línea donde cierran las comillas (un comentario, por ejemplo).
      const last = lineEnd(text, close)
      end = last.end
      eol = last.eol
      tail = text.slice(close + 1, end)
      multiline = /[\r\n]/.test(inner)
    } else {
      const rest = text.slice(valueAt, first.end)
      const hash = /[ \t]#/.exec(rest)
      const bare = hash ? rest.slice(0, hash.index) : rest
      value = bare.trimEnd()
      tail = rest.slice(value.length)
    }
    entries.push({ kind: "var", key, value, exported: /export/.test(prefix), quote, raw: text.slice(pos, end), eol, prefix, sep, tail, multiline, crlf: eol === "\r\n" || text.slice(pos, end).includes("\r\n") })
    pos = end + eol.length
  }
  return { entries }
}

function encodeValue(v: EnvVar): string {
  const value = v.value
  if (v.quote === "'" && !value.includes("'")) return `'${value}'`
  if (v.quote === "" && SAFE_BARE.test(value)) return value
  // Una barra se leería como el comienzo de un escape (o se comería la comilla de cierre): con comillas simples se conserva literal.
  if (!value.includes("'") && value.includes("\\") && !/[\r\n]/.test(value)) return `'${value}'`
  return `"${escapeDouble(value, v.multiline)}"`
}

function build(v: EnvVar): string {
  // Los saltos reales que quedan en lo armado (valores multilínea) siguen el final de línea del archivo.
  const value = v.crlf ? encodeValue(v).replace(/\n/g, "\r\n") : encodeValue(v)
  return `${v.prefix}${v.key}${v.sep}${value}${v.tail}`
}

/** El texto del documento. Lo que no se tocó sale idéntico al original. */
export function serializeEnv(doc: EnvDoc): string {
  const eol = docEol(doc)
  let out = ""
  doc.entries.forEach((e, i) => {
    const last = i === doc.entries.length - 1
    const body = e.kind === "other" ? e.raw : (e.raw ?? build(e))
    // Si se agregó algo después de una última línea sin salto, esa línea ahora lo necesita.
    out += body + (e.eol === "" && !last ? eol : e.eol)
  })
  return out
}

/** El final de línea que usa el archivo (el primero que aparece; "\n" si no hay ninguno). */
export function docEol(doc: EnvDoc): string {
  return doc.entries.find((e) => e.eol !== "")?.eol ?? "\n"
}

export const envVars = (doc: EnvDoc): EnvVar[] => doc.entries.filter((e): e is EnvVar => e.kind === "var")

/** Cuántas variables tiene el texto. */
export const countEnvKeys = (text: string) => envVars(parseEnv(text)).length

const replaceAt = (doc: EnvDoc, index: number, entry: EnvEntry): EnvDoc => ({ entries: doc.entries.map((e, i) => (i === index ? entry : e)) })

/** Cambia el valor de la variable en `index` (el de la lista de `entries`). Conserva su clave, comillas y comentario. */
export function setEnvValue(doc: EnvDoc, index: number, value: string): EnvDoc {
  const e = doc.entries[index]
  if (!e || e.kind !== "var" || e.value === value) return doc
  return replaceAt(doc, index, { ...e, value, raw: null })
}

export function setEnvKey(doc: EnvDoc, index: number, key: string): EnvDoc {
  const e = doc.entries[index]
  if (!e || e.kind !== "var" || e.key === key) return doc
  return replaceAt(doc, index, { ...e, key, raw: null })
}

/** Agrega `KEY=value` al final. */
export function addEnvVar(doc: EnvDoc, key: string, value = ""): EnvDoc {
  const eol = docEol(doc)
  const entry: EnvVar = { kind: "var", key, value, exported: false, quote: "", raw: null, eol, prefix: "", sep: "=", tail: "", multiline: false, crlf: eol === "\r\n" }
  return { entries: [...doc.entries, entry] }
}

export function removeEnvEntry(doc: EnvDoc, index: number): EnvDoc {
  return { entries: doc.entries.filter((_, i) => i !== index) }
}

/** El texto con todos los saltos como "\n": lo que muestra y devuelve un `textarea`, que normaliza CRLF. */
export const toLf = (text: string) => text.replace(/\r\n/g, "\n")

/** El final de línea que predomina (CRLF si hay más CRLF que LF solos; en un empate, el de la primera línea). */
export function dominantEol(text: string): "\n" | "\r\n" {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/\n/g) ?? []).length - crlf
  if (crlf === lf) return /\r?\n/.exec(text)?.[0] === "\r\n" ? "\r\n" : "\n"
  return crlf > lf ? "\r\n" : "\n"
}

/**
 * Aplica a `prev` lo que cambió un `textarea` (`nextLf`, ya con "\n" a secas): lo que no se tocó queda
 * byte a byte como estaba, con sus finales de línea, sea LF, CRLF o una mezcla; lo que se escribió usa el
 * final de línea que predomina en el archivo. Sin cambios, devuelve `prev` tal cual.
 */
export function applyLfEdit(prev: string, nextLf: string): string {
  const prevLf = toLf(prev)
  if (prevLf === nextLf) return prev
  let p = 0
  const max = Math.min(prevLf.length, nextLf.length)
  while (p < max && prevLf[p] === nextLf[p]) p++
  let sfx = 0
  while (sfx < max - p && prevLf[prevLf.length - 1 - sfx] === nextLf[nextLf.length - 1 - sfx]) sfx++
  // Índice en `prev` de la posición `n` del texto con "\n": cada "\r\n" cuenta como un solo carácter.
  const rawIndex = (n: number) => {
    let lf = 0
    let i = 0
    while (lf < n && i < prev.length) {
      i += prev[i] === "\r" && prev[i + 1] === "\n" ? 2 : 1
      lf++
    }
    return i
  }
  const eol = dominantEol(prev)
  const middle = nextLf.slice(p, nextLf.length - sfx)
  return prev.slice(0, rawIndex(p)) + (eol === "\r\n" ? middle.replace(/\n/g, "\r\n") : middle) + prev.slice(rawIndex(prevLf.length - sfx))
}
