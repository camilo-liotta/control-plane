// La descarga del motor y del modelo. Todo va a una carpeta aparte (<versión>.partial), cada archivo se
// verifica contra el sha256 fijado en el código, y recién con todo verificado se renombra a <versión>.
// Lo que quedó a medias se retoma (Range) en el próximo intento.
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGunzip } from "node:zlib"

import type { Download, Engine, EngineFile, Manifest, Pinned } from "./manifest.ts"

/** El registro de lo instalado: con qué tamaño, fecha e inodo quedó cada archivo al verificarlo. */
export const INSTALLED = "installed.json"
export interface FileStamp {
  bytes: number
  mtimeMs: number
  ctimeMs: number
  ino: number
}
export interface InstalledRecord {
  version: string
  files: Record<string, FileStamp>
}

/** Margen que tiene que sobrar en el disco, además de lo que falta escribir. */
const SPARE_BYTES = 200 * 1024 * 1024
/** Sin recibir nada durante este tiempo, la descarga se da por cortada. */
const STALL_MS = 60_000

export interface InstallOptions {
  root: string
  dir: string
  manifest: Manifest
  engine: Engine
  signal: AbortSignal
  /** Bytes bajados en total (incluye lo que ya estaba de un intento anterior). */
  onProgress?: (received: number) => void
  /** Bytes libres en el disco de `dir` (para los tests). */
  freeBytes?: (dir: string) => number
  stallMs?: number
}

export const partialDir = (dir: string) => `${dir}.partial`

/** El .tgz del motor mientras se baja; se borra al desempacarlo. */
const ENGINE_TGZ = "engine.tgz"

const downloads = (manifest: Manifest, engine: Engine): Download[] => [...manifest.files, { path: ENGINE_TGZ, url: engine.url, bytes: engine.bytes, sha256: engine.sha256 }]

/** Cuánto quedó bajado de un intento anterior (para mostrarlo sin releer los archivos). */
export function partialBytes(dir: string, manifest: Manifest, engine: Engine): number {
  const partial = partialDir(dir)
  return downloads(manifest, engine).reduce((n, d) => {
    const file = path.join(partial, d.path)
    return n + Math.min(d.bytes, sizeOf(file) ?? sizeOf(`${file}.part`) ?? 0)
  }, 0)
}

export async function install(opts: InstallOptions): Promise<void> {
  const { root, dir, manifest, engine, signal } = opts
  const partial = partialDir(dir)
  // Solo para el usuario: de acá se carga código nativo.
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  fs.chmodSync(root, 0o700)
  // Una instalación que dejó de servir (un archivo cambiado) se reaprovecha: lo que verifique no se baja de nuevo.
  if (fs.existsSync(dir) && !fs.existsSync(partial)) fs.renameSync(dir, partial)
  fs.rmSync(path.join(partial, INSTALLED), { force: true })
  fs.mkdirSync(partial, { recursive: true })

  const all = downloads(manifest, engine)
  let received = 0
  const report = (n: number) => {
    received += n
    opts.onProgress?.(received)
  }
  // Cómo estaba cada archivo cuando se lo verificó: si al final no está igual, algo lo cambió.
  const verified = new Map<string, FileStamp>()
  // Lo que ya está entero se vuelve a verificar; lo que está a medias cuenta como bajado.
  const pending: Download[] = []
  for (const d of all) {
    const file = path.join(partial, d.path)
    const seen = await verifiedStamp(file, d, signal)
    if (seen) {
      verified.set(d.path, seen)
      report(d.bytes)
    } else {
      fs.rmSync(file, { force: true })
      const part = sizeOf(`${file}.part`) ?? 0
      if (part > d.bytes) fs.rmSync(`${file}.part`, { force: true })
      else report(part)
      pending.push(d)
    }
  }

  const missing = all.reduce((n, d) => n + d.bytes, 0) - received
  const need = missing + engine.files.reduce((n, f) => n + f.bytes, 0) + SPARE_BYTES
  const free = (opts.freeBytes ?? freeBytes)(root)
  if (free < need) throw new Error(`No hay espacio en el disco: hacen falta ${gb(need)} y hay ${gb(free)} libres en ${root}`)

  for (const d of pending) verified.set(d.path, await download(d, path.join(partial, d.path), opts, report))

  await unpack(path.join(partial, ENGINE_TGZ), path.join(partial, "engine"), engine.files, signal)
  signal.throwIfAborted()

  const record: InstalledRecord = { version: manifest.version, files: {} }
  for (const f of manifest.files) {
    const file = path.join(partial, f.path)
    if (!sameStamp(verified.get(f.path), stampOf(file))) {
      fs.rmSync(file, { force: true })
      throw new Error(`${f.path} cambió mientras se instalaba; se descartó`)
    }
    record.files[f.path] = verified.get(f.path)!
  }
  fs.writeFileSync(path.join(partial, INSTALLED), JSON.stringify(record))
  fs.rmSync(path.join(partial, ENGINE_TGZ), { force: true })
  fs.rmSync(dir, { recursive: true, force: true })
  fs.renameSync(partial, dir)
  // Las versiones anteriores ya no se usan.
  for (const name of fs.readdirSync(root)) {
    if (path.join(root, name) !== dir) fs.rmSync(path.join(root, name), { recursive: true, force: true })
  }
}

/** Baja un archivo a `<file>.part` (retomando lo que haya), lo verifica y lo renombra. */
async function download(d: Download, file: string, opts: InstallOptions, report: (n: number) => void): Promise<FileStamp> {
  const part = `${file}.part`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let have = sizeOf(part) ?? 0
  if (have < d.bytes) {
    const stall = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const alive = () => {
      clearTimeout(timer)
      timer = setTimeout(() => stall.abort(), opts.stallMs ?? STALL_MS)
    }
    const signal = AbortSignal.any([opts.signal, stall.signal])
    try {
      alive()
      const res = await fetch(d.url, { signal, headers: { "user-agent": "control-plane", "accept-encoding": "identity", ...(have ? { range: `bytes=${have}-` } : {}) } })
      if (!res.ok || !res.body) throw new Error(`no se pudo bajar ${d.path} (${res.status})`)
      // Sin un 206 desde donde pedimos, viene el archivo entero: se empieza de cero.
      if (have && !(res.status === 206 && res.headers.get("content-range")?.startsWith(`bytes ${have}-`))) {
        report(-have)
        have = 0
        if (res.status === 206) throw new Error(`no se pudo retomar ${d.path}`)
      }
      let size = have
      const count = new Transform({
        transform(chunk: Buffer, _enc, done) {
          size += chunk.length
          if (size > d.bytes) return done(new Error(`${d.path} es más grande de lo esperado`))
          alive()
          report(chunk.length)
          done(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), count, fs.createWriteStream(part, { flags: have ? "a" : "w" }), { signal })
      if (size < d.bytes) throw new Error(`se cortó la descarga de ${d.path}`)
    } catch (err) {
      if (opts.signal.aborted) throw opts.signal.reason
      if (stall.signal.aborted) throw new Error(`se cortó la descarga de ${d.path}`)
      // Un archivo que no entra en su tamaño no se puede retomar.
      if ((sizeOf(part) ?? 0) > d.bytes) fs.rmSync(part, { force: true })
      throw new Error(err instanceof TypeError ? `no se pudo conectar para bajar ${d.path}` : (err as Error).message)
    } finally {
      clearTimeout(timer)
    }
  }
  // Al disco antes de darlo por bueno: tras un corte de luz no puede quedar un nombre final sin su contenido.
  await flush(part)
  const hashed = await verifiedStamp(part, d, opts.signal)
  if (!hashed) {
    fs.rmSync(part, { force: true })
    throw new Error(`${d.path} no coincide con el archivo esperado; se descartó`)
  }
  fs.renameSync(part, file)
  // El renombre cambia el ctime; lo demás tiene que seguir igual que al calcular el hash.
  const stamp = stampOf(file)
  if (!stamp || !sameStamp({ ...hashed, ctimeMs: stamp.ctimeMs }, stamp)) throw new Error(`${d.path} cambió mientras se verificaba`)
  return stamp
}

async function flush(file: string) {
  const handle = await fs.promises.open(file, "r+")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** El sello del archivo si tiene el contenido esperado y no cambió mientras se lo leía. */
async function verifiedStamp(file: string, want: Pinned, signal?: AbortSignal): Promise<FileStamp | null> {
  const before = stampOf(file)
  if (!before || !(await matches(file, want, signal))) return null
  return sameStamp(before, stampOf(file)) ? before : null
}

function stampOf(file: string): FileStamp | null {
  try {
    const s = fs.statSync(file)
    return { bytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, ino: s.ino }
  } catch {
    return null
  }
}

const sameStamp = (a: FileStamp | null | undefined, b: FileStamp | null) => !!a && !!b && a.bytes === b.bytes && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino

/** Que el archivo exista con ese tamaño y ese sha256. */
export async function matches(file: string, want: Pinned, signal?: AbortSignal): Promise<boolean> {
  if (sizeOf(file) !== want.bytes) return false
  const hash = createHash("sha256")
  await pipeline(fs.createReadStream(file, { highWaterMark: 1 << 20 }), hash, { signal })
  return hash.digest("hex") === want.sha256
}

/**
 * Saca del .tgz SOLO los archivos pedidos (`package/<nombre>`), por nombre exacto: lo que traiga de más
 * (u otra ruta) se ignora. Cada uno se verifica antes de darlo por bueno.
 */
export async function unpack(tgz: string, into: string, files: EngineFile[], signal?: AbortSignal) {
  const chunks: Buffer[] = []
  await pipeline(fs.createReadStream(tgz), createGunzip(), async (source) => {
    for await (const c of source) chunks.push(c as Buffer)
  }, { signal })
  const tar = Buffer.concat(chunks)
  const wanted = new Map(files.map((f) => [`package/${f.name}`, f]))
  fs.rmSync(into, { recursive: true, force: true })
  fs.mkdirSync(into, { recursive: true })
  for (let o = 0; o + 512 <= tar.length && tar[o]; ) {
    const header = tar.subarray(o, o + 512)
    const name = header.toString("utf8", 0, 100).replace(/\0.*$/, "")
    const size = parseInt(header.toString("ascii", 124, 136).replace(/\0.*$/, "").trim() || "0", 8)
    const type = header[156]
    o += 512
    const file = type === 0 || type === 0x30 ? wanted.get(name) : undefined
    if (file) {
      const data = tar.subarray(o, o + size)
      if (data.length !== file.bytes || createHash("sha256").update(data).digest("hex") !== file.sha256) {
        throw new Error(`${file.name} no coincide con el archivo esperado`)
      }
      fs.writeFileSync(path.join(into, file.name), data, { mode: 0o755, flush: true })
      wanted.delete(name)
    }
    o += Math.ceil(size / 512) * 512
  }
  if (wanted.size) throw new Error(`faltan archivos en el paquete del motor: ${[...wanted.keys()].join(", ")}`)
}

export function sizeOf(file: string): number | null {
  try {
    const s = fs.statSync(file)
    return s.isFile() ? s.size : null
  } catch {
    return null
  }
}

function freeBytes(dir: string) {
  const s = fs.statfsSync(dir)
  return s.bavail * s.bsize
}

const gb = (n: number) => `${(n / 1e9).toFixed(2)} GB`
