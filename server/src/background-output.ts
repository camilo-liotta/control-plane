import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { scrubSecrets } from "./clis.ts"
import type { BackgroundOutput } from "./shared/types.ts"

/** Lo que se devuelve de una vez: la cola de la salida al empezar y cada tramo nuevo al seguirla. */
export const OUTPUT_CHUNK = 64 * 1024
/** Una línea sin terminar se retiene mientras el archivo siga cambiando, para no cortar un secreto por la mitad. */
const PARTIAL_LINE_HOLD_MS = 2000
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/
const MAX_SCAN_DIRS = 300

/**
 * Las carpetas donde Claude Code deja la salida de sus tareas: `<tmp>/claude-<uid>/`. Su tmp es
 * `CLAUDE_CODE_TMPDIR` o, si no está, el del sistema (`os.tmpdir()`). Sin uid (Windows) no se lee nada.
 */
export function claudeTmpRoots(env: NodeJS.ProcessEnv = process.env, opts: { uid?: number | null } = {}): string[] {
  const uid = opts.uid === undefined ? process.getuid?.() : opts.uid
  if (uid === undefined || uid === null) return []
  const bases = [os.tmpdir()]
  if (env.CLAUDE_CODE_TMPDIR) bases.unshift(env.CLAUDE_CODE_TMPDIR)
  return [...new Set(bases.map((b) => path.join(b, `claude-${uid}`)))]
}

/** Cómo nombra Claude Code la carpeta de un proyecto dentro de su tmp: la ruta con todo lo que no es letra o número en guiones. */
export const projectDirName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-")

export interface OutputTarget {
  /** El task_id. */
  id: string
  /** Los ids de conversación que pueden ir en la ruta del archivo (ver BackgroundRecord.claudeSessionIds). */
  claudeSessionIds: string[]
  /** La ruta que informó Claude Code (nunca viene de la web). */
  outputFile: string | null
  cwd: string | null
}

/**
 * El archivo de salida de una tarea, o null si no se puede leer con seguridad. Solo vale un archivo regular,
 * sin symlinks, cuyo realpath quede dentro de la carpeta de Claude Code de este usuario y que sea
 * `<sesión>/tasks/<task_id>.output` de ESTA tarea de ESTA conversación: una ruta distinta (aunque
 * venga de un resultado de herramienta) o el archivo de otra tarea no pasan.
 */
export function resolveOutputFile(target: OutputTarget, roots: string[] = claudeTmpRoots(), uid: number | undefined = process.getuid?.()): string | null {
  const sids = target.claudeSessionIds.filter((s) => SAFE_ID.test(s))
  if (!SAFE_ID.test(target.id) || !sids.length || uid === undefined) return null
  const realRoots: string[] = []
  for (const root of roots) {
    try {
      const st = fs.lstatSync(root)
      // La carpeta de Claude Code es del usuario: si la creó otro (o es un symlink), no se confía.
      if (!st.isDirectory() || st.uid !== uid) continue
      realRoots.push(fs.realpathSync(root))
    } catch {}
  }
  if (!realRoots.length) return null

  const name = `${target.id}.output`
  const check = (file: string): string | null => {
    if (!path.isAbsolute(file) || path.basename(file) !== name) return null
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.uid !== uid) return null
      const real = fs.realpathSync(file)
      const parts = real.split(path.sep)
      if (parts.at(-1) !== name || parts.at(-2) !== "tasks" || !sids.includes(parts.at(-3) ?? "")) return null
      return realRoots.some((r) => real.startsWith(r + path.sep)) ? real : null
    } catch {
      return null
    }
  }

  const guesses: string[] = []
  if (target.outputFile) guesses.push(target.outputFile)
  for (const root of roots) for (const sid of sids) if (target.cwd) guesses.push(path.join(root, projectDirName(target.cwd), sid, "tasks", name))
  for (const g of guesses) {
    const ok = check(g)
    if (ok) return ok
  }
  // Sin la ruta a mano (un Monitor la informa recién al terminar): se busca la carpeta de la conversación entre los proyectos.
  for (const root of roots) {
    let dirs: fs.Dirent[]
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
    } catch {
      continue
    }
    for (const d of dirs.slice(0, MAX_SCAN_DIRS)) {
      for (const sid of sids) {
        const ok = check(path.join(root, d.name, sid, "tasks", name))
        if (ok) return ok
      }
    }
  }
  return null
}

/** Una línea de pie que Claude Code agrega al terminar la tarea ("[exited with code 0]", "[killed]"): no es salida de la tarea. */
const FOOTER = /^\[(exited with code -?\d+|killed|stopped)\]$/

/**
 * Cuenta las líneas de salida nuevas desde `from` (solo las que terminaron con un salto de línea: la última, a medias, espera),
 * sin las vacías ni el pie de Claude Code. `file` ya pasó por resolveOutputFile. Mira hasta `max` bytes por vez.
 */
export function scanLines(file: string, from: number, max = 1024 * 1024): { lines: number; next: number; mtimeMs: number } {
  const noFollow = process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0)
  const nonBlock = process.platform === "win32" ? 0 : (fs.constants.O_NONBLOCK ?? 0)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | nonBlock)
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw new Error("La salida no es un archivo")
    // El archivo se achicó (no debería): se cuenta de nuevo desde el principio.
    const start = from > st.size ? 0 : from
    const buf = Buffer.alloc(Math.min(max, st.size - start))
    const read = buf.length ? fs.readSync(fd, buf, 0, buf.length, start) : 0
    const end = buf.subarray(0, read).lastIndexOf(0x0a) + 1
    if (end === 0) return { lines: 0, next: start, mtimeMs: st.mtimeMs }
    const lines = buf.subarray(0, end).toString("utf8").split("\n").filter((l) => l.trim() !== "" && !FOOTER.test(l.trim())).length
    return { lines, next: start + end, mtimeMs: st.mtimeMs }
  } finally {
    fs.closeSync(fd)
  }
}

/** Cuántos bytes del final de `buf` son el principio de un carácter UTF-8 que todavía no llegó entero. */
function incompleteTail(buf: Buffer, end: number): number {
  for (let back = 1; back <= 3 && back <= end; back++) {
    const b = buf[end - back]!
    if ((b & 0xc0) === 0x80) continue
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
    return need > back ? back : 0
  }
  return 0
}

/**
 * Un tramo de la salida desde `offset` (o, sin offset, la cola: los últimos OUTPUT_CHUNK bytes). `file` ya pasó
 * por resolveOutputFile. Pasa el texto por scrubSecrets. `running`: la tarea sigue y el archivo puede crecer.
 */
export function readOutput(file: string, opts: { offset: number | null; running: boolean; now?: number; max?: number }): BackgroundOutput {
  const max = opts.max ?? OUTPUT_CHUNK
  const now = opts.now ?? Date.now()
  const noFollow = process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0)
  // O_NONBLOCK: si el archivo se cambió por un FIFO justo antes de abrirlo, no se cuelga el server (el fstat lo rechaza).
  const nonBlock = process.platform === "win32" ? 0 : (fs.constants.O_NONBLOCK ?? 0)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow | nonBlock)
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw new Error("La salida no es un archivo")
    const size = st.size
    let start = opts.offset ?? 0
    let reset = false
    let tail = false
    if (opts.offset === null || start > size || start < 0) {
      reset = opts.offset !== null
      tail = true
      start = Math.max(0, size - max)
    }
    const buf = Buffer.alloc(Math.min(max, size - start))
    const read = buf.length ? fs.readSync(fd, buf, 0, buf.length, start) : 0
    let from = 0
    let end = read
    if (tail && start > 0) {
      // Arranca en el medio de algo: sin la media línea (o el medio carácter) del principio.
      const nl = buf.subarray(0, read).indexOf(0x0a)
      from = nl >= 0 ? nl + 1 : 0
      while (nl < 0 && from < read && (buf[from]! & 0xc0) === 0x80) from++
    }
    const more = start + read < size
    const quiet = !opts.running || now - st.mtimeMs > PARTIAL_LINE_HOLD_MS
    const lastNl = buf.subarray(from, read).lastIndexOf(0x0a)
    if (more && lastNl >= 0) {
      // Quedan más tramos: se corta en un salto de línea, así un secreto no queda partido entre dos (y sin tapar).
      end = from + lastNl + 1
    } else if (!more && !quiet && read > 0 && buf[read - 1] !== 0x0a) {
      // El archivo sigue creciendo: la línea sin terminar espera al próximo tramo.
      end = lastNl >= 0 ? from + lastNl + 1 : from
    } else {
      end -= incompleteTail(buf, end)
    }
    const text = scrubSecrets(buf.subarray(from, Math.max(from, end)).toString("utf8"))
    const next = start + Math.max(from, end)
    return {
      text,
      offset: next,
      size,
      truncated: tail && start > 0,
      reset,
      done: !opts.running && next >= size,
    }
  } finally {
    fs.closeSync(fd)
  }
}
