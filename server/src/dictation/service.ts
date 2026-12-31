// El dictado local: qué hay instalado, el ajuste de limpieza y los tokens para abrir un dictado.
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import type { Db } from "../db.ts"
import type { DictationStatus } from "../shared/types.ts"
import { errorMessage } from "../util.ts"
import { Engine, EngineError, type EngineOptions, type LoadSpec, type Speech } from "./engine.ts"
import { install, INSTALLED, partialBytes, sizeOf, type InstalledRecord, type InstallOptions } from "./install.ts"
import { MANIFEST, MODEL_PATHS, type Engine as EnginePackage, type Manifest } from "./manifest.ts"

const CLEAN_SETTING = "dictationClean"
const TOKEN_TTL_MS = 60_000
/** Tokens sin usar que se guardan a la vez (cada uno vence solo). */
const MAX_TOKENS = 20
/** Cada cuánto se avisa el avance de una descarga. */
const PROGRESS_MS = 500

/** Lo que ve quien no puede dictar acá (una máquina sin motor o un dispositivo remoto). */
export const unsupportedStatus = (clean = true): DictationStatus => ({
  state: "unsupported",
  downloadBytes: 0,
  receivedBytes: 0,
  diskBytes: 0,
  error: null,
  clean,
})

export interface DictationOptions {
  /** CONTROL_PLANE_HOME: se instala en <home>/dictation/<versión>/. */
  home: string
  db: Pick<Db, "getSetting" | "setSetting">
  /** Cambió el estado (para avisar a la web). */
  onChange?: (status: DictationStatus) => void
  manifest?: Manifest
  /** `${process.platform}-${process.arch}`. */
  platform?: string
  now?: () => number
  /** El archivo del proceso hijo; sin él no se puede transcribir. */
  childScript?: string
  /** Para los tests. */
  freeBytes?: InstallOptions["freeBytes"]
  engine?: Partial<Pick<EngineOptions, "idleMs" | "threads" | "loadTimeoutMs" | "requestTimeoutMs">>
}

export class Dictation {
  readonly root: string
  readonly manifest: Manifest
  private readonly pkg: EnginePackage | null
  private readonly runner: Engine
  /** La descarga en curso, si hay una. */
  private job: { abort: AbortController; done: Promise<void>; received: number } | null = null
  private failure: string | null = null
  /** Con el server apagándose no se vuelve a levantar el motor. */
  private closed = false
  private readonly opts: DictationOptions
  private readonly tokens = new Map<string, { sessionId: string; expires: number }>()

  constructor(opts: DictationOptions) {
    this.opts = opts
    this.manifest = opts.manifest ?? MANIFEST
    this.pkg = this.manifest.engines[opts.platform ?? `${process.platform}-${process.arch}`] ?? null
    this.root = path.join(opts.home, "dictation")
    this.runner = new Engine({ ...opts.engine, script: opts.childScript ?? "", spec: () => this.loadSpec(), onChecked: (files) => this.remember(files) })
  }

  /** La carpeta instalada (solo existe entera: se arma aparte y se renombra). */
  get dir() {
    return path.join(this.root, this.manifest.version)
  }

  status(): DictationStatus {
    const clean = this.clean
    const pkg = this.pkg
    if (!pkg) return unsupportedStatus(clean)
    const base = { downloadBytes: sum(this.manifest.files) + pkg.bytes, receivedBytes: 0, diskBytes: 0, error: null, clean }
    if (this.job) return { ...base, state: "downloading", receivedBytes: this.job.received }
    if (this.installed(pkg)) return { ...base, state: "ready", diskBytes: sum(this.manifest.files) + sum(pkg.files) }
    const receivedBytes = partialBytes(this.dir, this.manifest, pkg)
    if (this.failure) return { ...base, state: "failed", receivedBytes, error: this.failure }
    return { ...base, state: "missing", receivedBytes }
  }

  private wanted(pkg: EnginePackage) {
    return {
      code: pkg.files.map((f) => ({ path: `engine/${f.name}`, bytes: f.bytes, sha256: f.sha256 })),
      data: this.manifest.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
    }
  }

  /** Que se haya terminado de instalar y estén todos los archivos, con su tamaño. Los hashes se revisan antes de cargarlos. */
  private installed(pkg: EnginePackage): boolean {
    const { code, data } = this.wanted(pkg)
    return sizeOf(path.join(this.dir, INSTALLED)) !== null && [...code, ...data].every((f) => sizeOf(path.join(this.dir, f.path)) === f.bytes)
  }

  private loadSpec(): LoadSpec {
    const pkg = this.pkg
    if (!pkg || this.job || !this.installed(pkg)) throw new EngineError("Falta bajar el motor de voz")
    const record = this.record()
    const { code, data } = this.wanted(pkg)
    return { dir: this.dir, addon: this.manifest.addon, model: MODEL_PATHS, code, data: data.map((f) => ({ ...f, seen: record[f.path] })) }
  }

  private record(): InstalledRecord["files"] {
    try {
      return (JSON.parse(fs.readFileSync(path.join(this.dir, INSTALLED), "utf8")) as InstalledRecord).files ?? {}
    } catch {
      // Sin registro, se vuelve a verificar todo.
      return {}
    }
  }

  /** Para no volver a calcular el hash de un modelo que solo cambió de fecha (copia, restauración). */
  private remember(files: InstalledRecord["files"]) {
    try {
      const record: InstalledRecord = { version: this.manifest.version, files: { ...this.record(), ...files } }
      fs.writeFileSync(path.join(this.dir, INSTALLED), JSON.stringify(record))
    } catch {
      // Se vuelve a verificar la próxima vez.
    }
  }

  /** Levanta el motor y espera a que esté listo para transcribir. */
  load(): Promise<void> {
    return this.checked(() => this.runner.load())
  }

  /** Audio mono a 16 kHz, en [-1, 1]. */
  transcribe(samples: Float32Array): Promise<string> {
    return this.checked(() => this.runner.transcribe(samples))
  }

  /** El detector de voz (ver Engine.speech). */
  speech(type: "vad-reset" | "vad-feed" | "vad-flush", samples?: Float32Array): Promise<Speech> {
    return this.checked(() => this.runner.speech(type, samples))
  }

  get enginePid(): number | null {
    return this.runner.pid
  }

  /** Si lo instalado no verifica, deja de estar listo (y se ofrece bajarlo de nuevo). */
  private async checked<T>(run: () => Promise<T>): Promise<T> {
    if (this.closed) throw new EngineError("el motor de voz se cerró")
    try {
      return await run()
    } catch (err) {
      if (err instanceof EngineError && err.code === "integrity") {
        fs.rmSync(path.join(this.dir, INSTALLED), { force: true })
        this.failure = "Los archivos del motor de voz no son los que se verificaron: hay que bajarlos de nuevo"
        this.changed()
      }
      throw err
    }
  }

  get clean(): boolean {
    return this.opts.db.getSetting(CLEAN_SETTING) !== "0"
  }

  setClean(clean: boolean): DictationStatus {
    this.opts.db.setSetting(CLEAN_SETTING, clean ? "1" : "0")
    return this.changed()
  }

  /** Empieza a bajar (o retoma). Solo la llama el POST del usuario. */
  install(): DictationStatus {
    const pkg = this.pkg
    if (!pkg) throw new Error("No hay motor de voz para esta máquina")
    if (this.job || this.installed(pkg)) return this.status()
    this.runner.close()
    this.failure = null
    const abort = new AbortController()
    const job = { abort, received: partialBytes(this.dir, this.manifest, pkg), done: Promise.resolve() }
    this.job = job
    let told = 0
    job.done = install({
      root: this.root,
      dir: this.dir,
      manifest: this.manifest,
      engine: pkg,
      signal: abort.signal,
      freeBytes: this.opts.freeBytes,
      onProgress: (received) => {
        job.received = received
        if (this.job === job && this.now() - told >= PROGRESS_MS) {
          told = this.now()
          this.changed()
        }
      },
    })
      .catch((err) => {
        if (!abort.signal.aborted) this.failure = errorMessage(err)
      })
      .finally(() => {
        this.job = null
        this.changed()
      })
    return this.changed()
  }

  /** Frena la descarga; lo bajado queda para retomar. */
  async cancelInstall(): Promise<DictationStatus> {
    this.job?.abort.abort()
    await this.job?.done
    this.failure = null
    return this.changed()
  }

  /** Borra todo lo bajado. */
  async uninstall(): Promise<DictationStatus> {
    await this.cancelInstall()
    this.runner.close()
    // En Windows, las bibliotecas tardan un momento en soltarse después de matar al hijo.
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    return this.changed()
  }

  /** Al apagar el server. */
  async close() {
    this.closed = true
    this.job?.abort.abort()
    await this.job?.done
    this.runner.close()
  }

  private changed(): DictationStatus {
    const status = this.status()
    this.opts.onChange?.(status)
    return status
  }

  /** Token de un solo uso para abrir el websocket de un dictado de esta sesión. */
  issueToken(sessionId: string): string {
    const state = this.status().state
    if (state !== "ready") {
      throw new Error(state === "unsupported" ? "Esta máquina no puede dictar" : "Falta bajar el motor de voz")
    }
    this.prune()
    while (this.tokens.size >= MAX_TOKENS) this.tokens.delete(this.tokens.keys().next().value!)
    const token = randomBytes(32).toString("base64url")
    this.tokens.set(token, { sessionId, expires: this.now() + TOKEN_TTL_MS })
    return token
  }

  /** true una sola vez: el token existe, no venció y es de esa sesión. */
  takeToken(sessionId: string, token: string): boolean {
    this.prune()
    const t = this.tokens.get(token)
    if (!t || t.sessionId !== sessionId) return false
    this.tokens.delete(token)
    return true
  }

  private prune() {
    for (const [token, t] of this.tokens) if (t.expires <= this.now()) this.tokens.delete(token)
  }

  private now() {
    return this.opts.now?.() ?? Date.now()
  }
}

const sum = (files: { bytes: number }[]) => files.reduce((n, f) => n + f.bytes, 0)
