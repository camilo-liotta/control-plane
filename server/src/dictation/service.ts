// El dictado local: qué hay instalado, el ajuste de limpieza y los tokens para abrir un dictado.
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import type { Db } from "../db.ts"
import type { DictationStatus } from "../shared/types.ts"
import { MANIFEST, type Engine, type Manifest } from "./manifest.ts"

const CLEAN_SETTING = "dictationClean"
const TOKEN_TTL_MS = 60_000
/** Tokens sin usar que se guardan a la vez (cada uno vence solo). */
const MAX_TOKENS = 20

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
}

export class Dictation {
  readonly root: string
  readonly manifest: Manifest
  private readonly engine: Engine | null
  private readonly opts: DictationOptions
  private readonly tokens = new Map<string, { sessionId: string; expires: number }>()

  constructor(opts: DictationOptions) {
    this.opts = opts
    this.manifest = opts.manifest ?? MANIFEST
    this.engine = this.manifest.engines[opts.platform ?? `${process.platform}-${process.arch}`] ?? null
    this.root = path.join(opts.home, "dictation")
  }

  /** La carpeta instalada (solo existe entera: se arma aparte y se renombra). */
  get dir() {
    return path.join(this.root, this.manifest.version)
  }

  status(): DictationStatus {
    const clean = this.clean
    const engine = this.engine
    if (!engine) return unsupportedStatus(clean)
    const downloadBytes = sum(this.manifest.files) + engine.bytes
    const base = { downloadBytes, receivedBytes: 0, error: null, clean }
    if (!this.installed(engine)) return { ...base, state: "missing", diskBytes: 0 }
    return { ...base, state: "ready", diskBytes: sum(this.manifest.files) + sum(engine.files) }
  }

  /** Que estén todos los archivos, con su tamaño. Los hashes se revisan antes de cargarlos. */
  private installed(engine: Engine): boolean {
    const wanted = [...this.manifest.files, ...engine.files.map((f) => ({ path: `engine/${f.name}`, bytes: f.bytes }))]
    return wanted.every((f) => sizeOf(path.join(this.dir, f.path)) === f.bytes)
  }

  get clean(): boolean {
    return this.opts.db.getSetting(CLEAN_SETTING) !== "0"
  }

  setClean(clean: boolean): DictationStatus {
    this.opts.db.setSetting(CLEAN_SETTING, clean ? "1" : "0")
    return this.changed()
  }

  install(): DictationStatus {
    throw new Error("La descarga del motor de voz todavía no está disponible")
  }

  cancelInstall(): DictationStatus {
    return this.status()
  }

  uninstall(): DictationStatus {
    fs.rmSync(this.root, { recursive: true, force: true })
    return this.changed()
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

function sizeOf(file: string): number | null {
  try {
    const s = fs.statSync(file)
    return s.isFile() ? s.size : null
  } catch {
    return null
  }
}
