// Cómo entra lo dictado en el texto de un campo, y cómo se cambia una versión por otra (cruda ↔
// limpia) sin pisar lo que el usuario escribió en el medio. Es puro: vive en shared para probarse
// desde node:test (la web no tiene corredor de tests).

/** Un tramo de lo dictado dentro del texto: dónde quedó y el texto entero tal como quedó. */
export interface Placed {
  start: number
  text: string
  /** El campo completo justo después de ponerlo: si cambió, el usuario editó. */
  value: string
}

/** Después de estos no hace falta un espacio antes de lo dictado. */
const OPENERS = /[\s([{¿¡"'«“‘\-/]$/u
/** Antes de estos no hace falta un espacio después de lo dictado. */
const CLOSERS = /^[\s.,;:!?)\]}"'»”’]/u

export interface Insertion {
  /** El tramo del campo que se reemplaza (la selección). */
  from: number
  to: number
  /** Lo que se escribe ahí: lo dictado, con los espacios que hagan falta. */
  insert: string
  /** Dónde queda lo dictado dentro del campo nuevo, sin los espacios. */
  placed: Placed
}

/** Lo que hay que escribir para meter `dictated` donde está el cursor o sobre la selección. */
export function insertion(value: string, selStart: number, selEnd: number, dictated: string): Insertion | null {
  const text = dictated.trim()
  if (!text) return null
  const from = clamp(Math.min(selStart, selEnd), value.length)
  const to = clamp(Math.max(selStart, selEnd), value.length)
  const before = value.slice(0, from)
  const after = value.slice(to)
  const lead = before && !OPENERS.test(before) && !/^[.,;:!?)\]}»”’]/u.test(text) ? " " : ""
  const trail = after && !CLOSERS.test(after) ? " " : ""
  const insert = lead + text + trail
  return { from, to, insert, placed: { start: from + lead.length, text, value: before + insert + after } }
}

export interface Swap {
  from: number
  to: number
  insert: string
  placed: Placed
}

/**
 * Cambia lo dictado que está puesto (`placed`) por otra versión. Devuelve null si el campo cambió
 * desde entonces: ahí no se pisa nada.
 */
export function swap(value: string, placed: Placed, next: string): Swap | null {
  if (value !== placed.value) return null
  const from = placed.start
  const to = from + placed.text.length
  if (value.slice(from, to) !== placed.text) return null
  const insert = next.trim()
  return { from, to, insert, placed: { start: from, text: insert, value: value.slice(0, from) + insert + value.slice(to) } }
}

/**
 * Dónde reemplazar cuando el usuario ya editó y pide usar la versión limpia: lo crudo, si todavía
 * está (la aparición más cercana a donde se puso); si no, null y se inserta en el cursor.
 */
export function findPlaced(value: string, placed: Placed): { from: number; to: number } | null {
  if (!placed.text) return null
  let best = -1
  for (let i = value.indexOf(placed.text); i >= 0; i = value.indexOf(placed.text, i + 1)) {
    if (best < 0 || Math.abs(i - placed.start) < Math.abs(best - placed.start)) best = i
  }
  return best < 0 ? null : { from: best, to: best + placed.text.length }
}

/** Dónde queda un cursor después de cambiar el tramo [from, to) por algo de largo `len`. */
export function movedCaret(caret: number, from: number, to: number, len: number): number {
  if (caret <= from) return caret
  if (caret >= to) return caret + (from + len - to)
  return from + len
}

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max))

/** Lo que se muestra en vivo: lo confirmado y lo provisorio, con un solo espacio entre los dos. */
export function liveParts(committed: string, pending: string): { committed: string; pending: string } {
  const c = committed.trim()
  const p = pending.trim()
  return { committed: c, pending: c && p ? " " + p : p }
}

/** "0:07", "1:05", "10:00". */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

/** "684 MB", "1,1 GB": el tamaño de la descarga, como se dice. */
export function megabytes(bytes: number): string {
  const mb = bytes / 1_000_000
  if (mb >= 1000) return `${(mb / 1000).toLocaleString("es-AR", { maximumFractionDigits: 1 })} GB`
  return `${Math.round(mb)} MB`
}
