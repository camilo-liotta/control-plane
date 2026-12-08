import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { gitStrict } from "./git.ts"
import { addEnvVar, isValidEnvKey, parseEnv, serializeEnv, setEnvValue } from "./shared/env-file.ts"
import type { EnvFile, EnvFileContent } from "./shared/types.ts"

/**
 * Los `.env` del proyecto: listarlos, leerlos y guardarlos. Son secretos, así que lo único que se
 * toca son archivos llamados `.env` o `.env.<algo>` dentro de la carpeta del proyecto, y nada de lo
 * que contienen sale de acá más que por las rutas de api.ts: ni a logs, ni a mensajes de error
 * (los errores hablan de rutas relativas y de códigos, nunca de texto), ni al snapshot, ni por WS.
 * Las rutas están en `never` en remote/policy.ts: desde un dispositivo remoto no existen.
 */

export const MAX_FILES = 200
export const MAX_BYTES = 256 * 1024
export const MAX_DEPTH = 4
/** Tope de carpetas que se miran al listar (un árbol gigante no cuelga el server). */
const MAX_DIRS = 5000
const MAX_PATH_LENGTH = 1024

/** Carpetas que no se recorren (en minúsculas), y además toda la que empiece con punto. */
const EXCLUDED_DIRS = new Set(["node_modules", "dist", "build", "out", ".next", ".venv", "venv", "vendor", "target", "coverage", ".turbo", ".cache", ".git"])
const ENV_NAME = /^\.env(\..+)?$/
/**
 * El temporal con que se guarda (empieza por `.env.` para que lo tape un `.gitignore` con `.env*`) y el que usaban
 * las versiones anteriores. No son `.env`: ni se listan ni se abren.
 */
const TMP_NAME = /^\.env\.cp-tmp-[0-9a-f]{16}$/
const OLD_TMP_NAME = /^\.cp-env-[0-9a-f]{16}\.tmp$/
/** Un temporal más viejo que esto es de un guardado que no terminó (el proceso murió antes del rename). */
export const STALE_TMP_MS = 10 * 60_000
const TEMPLATE_NAME = /\.(example|sample|template|dist)$/i
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
/** Abrir un FIFO puesto a último momento no tiene que colgar un hilo del server. */
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0
/** macOS y Windows no distinguen mayúsculas en el disco: ahí `a` y `A` son la misma carpeta, no un symlink. */
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32"

/** Un fallo con el código HTTP con el que contesta la ruta. Su mensaje nunca lleva contenido de archivos. */
export class EnvFileError extends Error {
  readonly status: number
  readonly code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const hashOf = (buf: Buffer) => createHash("sha256").update(buf).digest("hex")

const isExcludedDir = (name: string) => name.startsWith(".") || EXCLUDED_DIRS.has(name.toLowerCase())

/** Controles, marcas de formato (RTL, ancho cero…), separadores de línea y, en Windows, `:` (flujos alternativos). */
const BAD_CHARS = process.platform === "win32" ? /[\p{Cc}\p{Cf}\u2028\u2029:]/u : /[\p{Cc}\p{Cf}\u2028\u2029]/u

export const isEnvName = (name: string) => ENV_NAME.test(name) && !TMP_NAME.test(name) && !BAD_CHARS.test(name)

/**
 * Borra de una carpeta ya validada los temporales de guardado de más de 10 minutos (pueden tener el contenido de un
 * `.env`). Solo archivos regulares con el nombre exacto, sin seguir enlaces: un symlink con ese nombre no se toca.
 */
export async function cleanStaleTemps(dir: string, nowMs = Date.now()): Promise<void> {
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (!e.isFile() || !(TMP_NAME.test(e.name) || OLD_TMP_NAME.test(e.name))) continue
    const file = path.join(dir, e.name)
    try {
      const st = await fs.promises.lstat(file)
      if (st.isFile() && nowMs - st.mtimeMs > STALE_TMP_MS) await fs.promises.unlink(file)
    } catch {}
  }
}
export const isTemplateName = (name: string) => isEnvName(name) && TEMPLATE_NAME.test(name)

/** ¿`p` queda estrictamente adentro de `root`? Los dos ya pasaron por realpath. */
function isInside(root: string, p: string) {
  const rel = path.relative(root, p)
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
}

/** Las partes de una ruta relativa ya normalizada (con "/"). */
const parts = (rel: string) => rel.split("/")

/**
 * Valida la sintaxis de una ruta que llega de afuera y devuelve sus partes. Rechaza lo que no sea una
 * ruta relativa, normalizada, con "/", sin NUL ni caracteres de control, que termine en `.env` o
 * `.env.*`, que no pase por una carpeta excluida y que no sea más profunda que el tope.
 */
export function parseEnvPath(input: unknown): string[] {
  if (typeof input !== "string" || input === "") throw new EnvFileError(400, "Falta la ruta del archivo")
  if (input.length > MAX_PATH_LENGTH) throw new EnvFileError(400, "La ruta es demasiado larga")
  if (BAD_CHARS.test(input)) throw new EnvFileError(400, "La ruta no es válida")
  if (input.includes("\\") || /^[a-zA-Z]:/.test(input) || path.isAbsolute(input) || path.posix.isAbsolute(input) || path.win32.isAbsolute(input))
    throw new EnvFileError(400, "La ruta tiene que ser relativa a la carpeta del proyecto")
  const segs = parts(input)
  if (segs.some((s) => s === "" || s === "." || s === "..")) throw new EnvFileError(400, "La ruta no está normalizada")
  const base = segs[segs.length - 1]
  if (!isEnvName(base)) throw new EnvFileError(400, "Solo se abren archivos .env o .env.*")
  const dirs = segs.slice(0, -1)
  if (dirs.some(isExcludedDir)) throw new EnvFileError(400, "La carpeta está excluida")
  if (dirs.length > MAX_DEPTH) throw new EnvFileError(400, "La ruta es demasiado profunda")
  return segs
}

async function realRoot(root: string) {
  try {
    return await fs.promises.realpath(root)
  } catch {
    throw new EnvFileError(404, "La carpeta del proyecto no existe")
  }
}

/**
 * La carpeta del archivo, ya resuelta: tiene que existir, quedar dentro del proyecto y ser exactamente
 * la que dice la ruta (sin symlinks en el camino: ni uno que apunte afuera ni uno que apunte adentro).
 */
async function resolveDir(rootReal: string, dirs: string[]): Promise<string> {
  const given = path.join(rootReal, ...dirs)
  let real: string
  try {
    real = await fs.promises.realpath(given)
  } catch {
    throw new EnvFileError(404, "La carpeta no existe")
  }
  if (dirs.length === 0) return rootReal
  if (!isInside(rootReal, real)) throw new EnvFileError(400, "La carpeta queda fuera del proyecto")
  if (real !== given && !(CASE_INSENSITIVE_FS && real.toLowerCase() === given.toLowerCase())) throw new EnvFileError(400, "La carpeta es un enlace simbólico")
  return real
}

interface Resolved {
  /** Ruta relativa con "/", la misma que llegó. */
  rel: string
  /** El archivo real (si la ruta era un symlink, adonde apunta), ya validado. */
  real: string
  stat: fs.Stats
}

/** El archivo que sale de resolver un symlink o una ruta normal: adentro del proyecto, `.env*`, fuera de carpetas excluidas. */
function checkRealTarget(rootReal: string, real: string) {
  if (!isInside(rootReal, real)) throw new EnvFileError(400, "El archivo queda fuera del proyecto")
  const rel = path.relative(rootReal, real).split(path.sep)
  const base = rel[rel.length - 1]
  if (!isEnvName(base) || rel.slice(0, -1).some((d) => isExcludedDir(d) || BAD_CHARS.test(d))) throw new EnvFileError(400, "El enlace no apunta a un .env del proyecto")
}

/** Resuelve un `.env` que ya existe. Todo lo que no sea un archivo regular del proyecto se rechaza. */
async function resolveExisting(root: string, input: unknown): Promise<Resolved> {
  const segs = parseEnvPath(input)
  const rootReal = await realRoot(root)
  const dir = await resolveDir(rootReal, segs.slice(0, -1))
  const file = path.join(dir, segs[segs.length - 1])
  let real: string
  try {
    real = await fs.promises.realpath(file)
  } catch {
    throw new EnvFileError(404, "El archivo no existe")
  }
  checkRealTarget(rootReal, real)
  const stat = await fs.promises.stat(real)
  if (!stat.isFile()) throw new EnvFileError(400, "No es un archivo")
  // Un hardlink a un archivo de afuera se vería igual que un archivo del proyecto: no se abre.
  if (stat.nlink > 1) throw new EnvFileError(400, "El archivo tiene enlaces duros")
  return { rel: segs.join("/"), real, stat }
}

type Opened = { buf: Buffer; stat: fs.Stats }

/**
 * Que lo que se abrió sea lo que se validó: la ruta sigue resolviendo al mismo lugar y a ese mismo
 * archivo (dev/ino). Cierra la carrera en la que una carpeta del camino se cambia por un symlink
 * entre la validación y el open (O_NOFOLLOW solo cuida el último tramo).
 */
async function sameFile(fh: fs.promises.FileHandle, expected: string) {
  const [now, byPath, byFd] = await Promise.all([fs.promises.realpath(expected), fs.promises.lstat(expected), fh.stat()]).catch(() => {
    throw new EnvFileError(409, "El archivo cambió de lugar mientras se abría", "changed_on_disk")
  })
  if (now !== expected || byPath.ino !== byFd.ino || byPath.dev !== byFd.dev)
    throw new EnvFileError(409, "El archivo cambió de lugar mientras se abría", "changed_on_disk")
}

/** Lee un archivo ya validado, sin seguir symlinks en el último tramo y con el tope de tamaño. */
async function readBytes(real: string): Promise<Opened> {
  let fh: fs.promises.FileHandle
  try {
    fh = await fs.promises.open(real, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch {
    throw new EnvFileError(404, "No se pudo abrir el archivo")
  }
  try {
    const stat = await fh.stat()
    if (!stat.isFile()) throw new EnvFileError(400, "No es un archivo")
    if (stat.nlink > 1) throw new EnvFileError(400, "El archivo tiene enlaces duros")
    await sameFile(fh, real)
    if (stat.size > MAX_BYTES) throw new EnvFileError(413, "El archivo es demasiado grande para abrirlo")
    const buf = Buffer.alloc(Math.min(stat.size, MAX_BYTES) + 1)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    if (bytesRead > MAX_BYTES) throw new EnvFileError(413, "El archivo es demasiado grande para abrirlo")
    return { buf: buf.subarray(0, bytesRead), stat }
  } finally {
    await fh.close()
  }
}

/** Texto tal cual (la marca BOM incluida), o 415 si no es UTF-8 válido o tiene bytes NUL. */
function decode(buf: Buffer): string {
  if (buf.includes(0)) throw new EnvFileError(415, "El archivo no es texto UTF-8")
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf)
  } catch {
    throw new EnvFileError(415, "El archivo no es texto UTF-8")
  }
}

/** Cuántas variables define: líneas `KEY=…` o `export KEY=…`, sin comentarios; un valor entre comillas puede seguir en varias líneas. */
export function countKeys(text: string): number {
  let keys = 0
  let open: string | null = null
  /** Dónde cierra la comilla `q` en `s` (desde `from`), o -1; en las dobles, `\"` no cierra. */
  const closeAt = (s: string, q: string, from: number) => {
    for (let i = from; i < s.length; i++) {
      if (s[i] === "\\" && q === '"') i++
      else if (s[i] === q) return i
    }
    return -1
  }
  for (const line of text.split(/\r?\n|\r/)) {
    if (open) {
      if (closeAt(line, open, 0) >= 0) open = null
      continue
    }
    const m = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=(.*)$/.exec(line)
    if (!m) continue
    keys++
    const value = m[1].trimStart()
    const q = value[0]
    if ((q === '"' || q === "'" || q === "`") && closeAt(value, q, 1) < 0) open = q
  }
  return keys
}

/** Qué archivos del proyecto están en git (los `.env` rastreados). Si no es un repo o git falla, ninguno. */
async function trackedSet(root: string): Promise<Set<string>> {
  try {
    const out = await gitStrict(root, ["ls-files", "-z", "--", ":(glob)**/.env", ":(glob)**/.env.*"])
    return new Set(out.toString("utf8").split("\0").filter(Boolean))
  } catch {
    return new Set()
  }
}

/** Lista los `.env` del proyecto: la raíz primero y después por ruta. */
export async function listEnvFiles(root: string): Promise<EnvFile[]> {
  const rootReal = await realRoot(root)
  const found: { rel: string; real: string; stat: fs.Stats }[] = []
  let level: { dir: string; rel: string[] }[] = [{ dir: rootReal, rel: [] }]
  let visited = 0
  for (let depth = 0; depth <= MAX_DEPTH && level.length && found.length < MAX_FILES; depth++) {
    const next: typeof level = []
    for (const { dir, rel } of level) {
      if (++visited > MAX_DIRS || found.length >= MAX_FILES) break
      let entries: fs.Dirent[]
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      await cleanStaleTemps(dir)
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!isExcludedDir(e.name) && !BAD_CHARS.test(e.name)) next.push({ dir: path.join(dir, e.name), rel: [...rel, e.name] })
          continue
        }
        if (!isEnvName(e.name) || !(e.isFile() || e.isSymbolicLink())) continue
        if (found.length >= MAX_FILES) break
        const file = path.join(dir, e.name)
        try {
          // Un symlink se lista solo si apunta a un `.env` del proyecto; las carpetas symlink no se siguen.
          const real = e.isSymbolicLink() ? await fs.promises.realpath(file) : file
          if (e.isSymbolicLink()) checkRealTarget(rootReal, real)
          const stat = await fs.promises.stat(real)
          if (stat.isFile() && stat.nlink === 1) found.push({ rel: [...rel, e.name].join("/"), real, stat })
        } catch {}
      }
    }
    level = next
  }
  const tracked = await trackedSet(rootReal)
  const files: EnvFile[] = []
  for (const f of found) {
    const tooLarge = f.stat.size > MAX_BYTES
    let keys = 0
    if (!tooLarge) {
      try {
        keys = countKeys((await readBytes(f.real)).buf.toString("utf8"))
      } catch {}
    }
    files.push({
      path: f.rel,
      size: f.stat.size,
      mtimeMs: f.stat.mtimeMs,
      keys,
      template: TEMPLATE_NAME.test(path.posix.basename(f.rel)),
      tracked: tracked.has(f.rel),
      tooLarge,
    })
  }
  const dirOf = (p: string) => (p.includes("/") ? 1 : 0)
  return files.sort((a, b) => dirOf(a.path) - dirOf(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

async function contentOf(root: string, input: unknown): Promise<{ resolved: Resolved; content: EnvFileContent }> {
  const resolved = await resolveExisting(root, input)
  const { buf, stat } = await readBytes(resolved.real)
  return { resolved, content: { path: resolved.rel, text: decode(buf), mtimeMs: stat.mtimeMs, hash: hashOf(buf) } }
}

export async function readEnvFile(root: string, input: unknown): Promise<EnvFileContent> {
  return (await contentOf(root, input)).content
}

/**
 * Guarda el texto tal cual. Si el archivo ya no es el que leyó quien guarda (su hash cambió), 409
 * `changed_on_disk`. La escritura es atómica: un temporal en la misma carpeta (0600 mientras se llena),
 * con el modo y el dueño del original, y rename. Si la ruta era un symlink a otro `.env` del proyecto,
 * se escribe el destino y el enlace queda como estaba.
 */
export async function writeEnvFile(root: string, input: unknown, text: unknown, baseHash: unknown): Promise<EnvFileContent> {
  return withLock(await lockKey(root, input), () => writeLocked(root, input, text, baseHash))
}

/**
 * Un candado en memoria por archivo: dos escrituras a la vez (el editor y una carga de secretos, o dos cargas)
 * se hacen una detrás de otra. El hash cubre lo que cambia afuera del server; esto cubre lo de adentro, donde
 * entre el chequeo del hash y el rename hay un instante en el que dos escrituras que leyeron lo mismo se pisarían.
 */
const locks = new Map<string, Promise<unknown>>()
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = locks.get(key) ?? Promise.resolve()
  const run = before.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  locks.set(key, tail)
  try {
    return await run
  } finally {
    if (locks.get(key) === tail) locks.delete(key)
  }
}

async function lockKey(root: string, input: unknown): Promise<string> {
  const segs = parseEnvPath(input)
  return path.join(await realRoot(root), ...segs)
}

async function writeLocked(root: string, input: unknown, text: unknown, baseHash: unknown): Promise<EnvFileContent> {
  if (typeof text !== "string") throw new EnvFileError(400, "Falta el texto")
  if (typeof baseHash !== "string" || !baseHash) throw new EnvFileError(400, "Falta el hash base")
  const data = Buffer.from(text, "utf8")
  if (data.length > MAX_BYTES) throw new EnvFileError(413, "El texto es demasiado grande")
  const resolved = await resolveExisting(root, input)
  const current = await readBytes(resolved.real)
  if (hashOf(current.buf) !== baseHash) throw new EnvFileError(409, "El archivo cambió en el disco", "changed_on_disk")

  const dir = path.dirname(resolved.real)
  await cleanStaleTemps(dir)
  const tmp = path.join(dir, `.env.cp-tmp-${randomBytes(8).toString("hex")}`)
  let fh: fs.promises.FileHandle | null = null
  try {
    fh = await fs.promises.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600)
    // Si la carpeta cambió de lugar mientras tanto (un symlink puesto a último momento), no se escribe nada.
    await sameFile(fh, tmp)
    await fh.writeFile(data)
    await fh.chmod(current.stat.mode & 0o7777)
    try {
      await fh.chown(current.stat.uid, current.stat.gid)
    } catch {
      // Sin permiso para cambiar de dueño (no somos el dueño): queda el nuestro.
    }
    await fh.sync()
    await sameFile(fh, tmp)
    await fh.close()
    fh = null
    // Última mirada antes de reemplazar: que nadie lo haya tocado ni cambiado de lugar entre la lectura y ahora.
    const again = await fs.promises.lstat(resolved.real)
    if (!again.isFile() || again.ino !== current.stat.ino || again.dev !== current.stat.dev)
      throw new EnvFileError(409, "El archivo cambió en el disco", "changed_on_disk")
    if (hashOf((await readBytes(resolved.real)).buf) !== baseHash) throw new EnvFileError(409, "El archivo cambió en el disco", "changed_on_disk")
    await fs.promises.rename(tmp, resolved.real)
  } catch (err) {
    if (fh) await fh.close().catch(() => {})
    await fs.promises.unlink(tmp).catch(() => {})
    throw err
  }
  const stat = await fs.promises.stat(resolved.real)
  return { path: resolved.rel, text, mtimeMs: stat.mtimeMs, hash: hashOf(data) }
}

/**
 * Crea un `.env` nuevo, vacío o con el contenido de la plantilla `from`, con modo 0600 y solo si no
 * existe (O_EXCL: tampoco pisa un symlink, ni uno colgante). La carpeta tiene que existir en el proyecto.
 */
export async function createEnvFile(root: string, input: unknown, from?: unknown): Promise<EnvFileContent> {
  const segs = parseEnvPath(input)
  let seed = Buffer.alloc(0)
  if (from !== undefined && from !== null && from !== "") {
    const t = parseEnvPath(from)
    if (!isTemplateName(t[t.length - 1])) throw new EnvFileError(400, "Solo se copia desde una plantilla (.env.example, .env.sample, .env.template, .env.dist)")
    const source = await contentOf(root, from)
    // También el destino real: un `.env.example` que en verdad es un `.env.production` no es una plantilla.
    if (!isTemplateName(path.basename(source.resolved.real))) throw new EnvFileError(400, "El enlace no apunta a una plantilla")
    seed = Buffer.from(source.content.text, "utf8")
  }
  const rootReal = await realRoot(root)
  const dir = await resolveDir(rootReal, segs.slice(0, -1))
  const file = path.join(dir, segs[segs.length - 1])
  let fh: fs.promises.FileHandle
  try {
    fh = await fs.promises.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new EnvFileError(409, "El archivo ya existe", "exists")
    throw new EnvFileError(400, "No se pudo crear el archivo")
  }
  try {
    // Si una carpeta del camino cambió de lugar justo ahora, el archivo creado puede haber caído afuera: se deshace.
    try {
      await sameFile(fh, file)
    } catch (err) {
      const [byPath, byFd] = await Promise.all([fs.promises.lstat(file), fh.stat()]).catch(() => [null, null] as const)
      if (byPath && byFd && byPath.ino === byFd.ino && byPath.dev === byFd.dev) await fs.promises.unlink(file).catch(() => {})
      throw err
    }
    if (seed.length) await fh.writeFile(seed)
    await fh.chmod(0o600)
    await fh.sync()
  } catch (err) {
    await fh.close().catch(() => {})
    await fs.promises.unlink(file).catch(() => {})
    throw err
  }
  const stat = await fh.stat()
  await fh.close()
  return { path: segs.join("/"), text: seed.toString("utf8"), mtimeMs: stat.mtimeMs, hash: hashOf(seed) }
}

/**
 * Para validar un destino antes de pedir nada: la ruta es de un `.env` válido, su carpeta existe en el
 * proyecto y, si el archivo ya existe, es uno que se puede abrir. El archivo puede no existir todavía.
 */
export async function checkEnvTarget(root: string, input: unknown): Promise<void> {
  const segs = parseEnvPath(input)
  const rootReal = await realRoot(root)
  const dir = await resolveDir(rootReal, segs.slice(0, -1))
  try {
    await fs.promises.lstat(path.join(dir, segs[segs.length - 1]))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw new EnvFileError(400, "No se pudo mirar el archivo")
  }
  await resolveExisting(root, input)
}

/**
 * Pone `KEY=value` en un `.env`: cambia solo esa línea (la última, si la clave está repetida) o la agrega al
 * final, y deja el resto como estaba. Si el archivo no existe lo crea con 0600. Si alguien lo cambia mientras
 * tanto, vuelve a leerlo y reintenta. Nunca lleva el valor a un error.
 */
export async function upsertEnvValue(root: string, input: unknown, key: string, value: string): Promise<void> {
  if (!isValidEnvKey(key)) throw new EnvFileError(400, "La clave no es válida")
  // Leer, cambiar y escribir es una sola operación para quien más escriba este archivo desde acá.
  return withLock(await lockKey(root, input), () => upsertLocked(root, input, key, value))
}

async function upsertLocked(root: string, input: unknown, key: string, value: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let cur: EnvFileContent
    try {
      cur = await readEnvFile(root, input)
    } catch (err) {
      if (!(err instanceof EnvFileError) || err.status !== 404) throw err
      try {
        cur = await createEnvFile(root, input)
      } catch (e) {
        if (e instanceof EnvFileError && e.code === "exists") continue
        throw e
      }
    }
    const doc = parseEnv(cur.text)
    let last = -1
    doc.entries.forEach((e, i) => {
      if (e.kind === "var" && e.key === key) last = i
    })
    const text = serializeEnv(last >= 0 ? setEnvValue(doc, last, value) : addEnvVar(doc, key, value))
    if (text === cur.text) return
    try {
      await writeLocked(root, input, text, cur.hash)
      return
    } catch (err) {
      if (err instanceof EnvFileError && err.code === "changed_on_disk") continue
      throw err
    }
  }
  throw new EnvFileError(409, "El archivo no paró de cambiar", "changed_on_disk")
}

/** ¿Está el archivo en git? Lo que se guarde ahí se commitea. Sin git o fuera de un repo, no. */
export async function isTracked(root: string, input: unknown): Promise<boolean> {
  const segs = parseEnvPath(input)
  try {
    const out = await gitStrict(await realRoot(root), ["ls-files", "-z", "--", `:(literal)${segs.join("/")}`])
    return out.length > 0
  } catch {
    return false
  }
}
