// El lado del server del motor: levanta el proceso hijo cuando se lo necesita, lo apaga tras un rato sin
// uso y, si se cae, lo vuelve a levantar en el pedido siguiente.
import { fork, type ChildProcess } from "node:child_process"
import os from "node:os"

import type { FileStamp } from "./install.ts"

/** Qué cargar y contra qué verificarlo. */
export interface LoadSpec {
  dir: string
  addon: string
  model: { encoder: string; decoder: string; joiner: string; tokens: string; vad: string }
  code: { path: string; bytes: number; sha256: string }[]
  data: { path: string; bytes: number; sha256: string; seen?: FileStamp }[]
}

export class EngineError extends Error {
  /** "integrity": lo instalado no es lo que se verificó. */
  readonly code: string | undefined
  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

export interface EngineOptions {
  /** engine-child.mjs (en el bundle, dictation-engine.mjs al lado de server.mjs). */
  script: string
  spec: () => LoadSpec
  /** Datos que el hijo tuvo que volver a verificar (cambió su fecha o inodo, pero el contenido es el mismo). */
  onChecked?: (files: Record<string, FileStamp>) => void
  idleMs?: number
  threads?: number
  loadTimeoutMs?: number
  requestTimeoutMs?: number
}

const IDLE_MS = 5 * 60_000
export const defaultThreads = () => Math.max(1, Math.min(4, os.availableParallelism()))

interface Running {
  generation: number
  child: ChildProcess
  loaded: Promise<unknown>
  pending: Map<number, { resolve: (value: Reply) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>
  stderr: string
}

type Reply = { type: "loaded" | "text" | "vad" | "failed"; id: number; text?: string; message?: string; code?: string; checked?: Record<string, FileStamp> } & Partial<Speech>

export interface Speech {
  /** Frases terminadas, en muestras desde el último reinicio del detector. */
  segments: { start: number; end: number }[]
  /** Dónde empezó la voz que todavía no terminó (null: silencio). */
  speechStart: number | null
  /** Qué proceso contestó: si cambió, el detector empezó de cero. */
  process: number
}

/** Lo que no tiene que heredar el hijo: cambiaría qué código nativo (o JS) se carga. Sin distinguir mayúsculas (Windows). */
const DROPPED_ENV = /^(LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|OPENSSL_CONF)$/i

export class Engine {
  private running: Running | null = null
  private idle: NodeJS.Timeout | undefined
  private seq = 0
  private generation = 0
  private readonly opts: EngineOptions

  constructor(opts: EngineOptions) {
    this.opts = opts
  }

  /** El pid del hijo, si está levantado. */
  get pid(): number | null {
    return this.running?.child.pid ?? null
  }

  /** Levanta el motor (si no estaba) y espera a que el modelo esté cargado. */
  async load(): Promise<void> {
    const running = this.running ?? this.start()
    this.touch()
    await running.loaded
  }

  /** Audio mono a 16 kHz, en [-1, 1]. */
  async transcribe(samples: Float32Array): Promise<string> {
    return (await this.ask({ type: "transcribe", samples })).reply.text ?? ""
  }

  /** El detector de voz: reiniciarlo, pasarle audio o cerrar la frase en curso. */
  async speech(type: "vad-reset" | "vad-feed" | "vad-flush", samples?: Float32Array): Promise<Speech> {
    const { reply, generation } = await this.ask({ type, ...(samples ? { samples } : {}) })
    return { segments: reply.segments ?? [], speechStart: reply.speechStart ?? null, process: generation }
  }

  private async ask(message: Record<string, unknown>) {
    const running = this.running ?? this.start()
    this.touch()
    await running.loaded
    const reply = await this.request(running, message, this.opts.requestTimeoutMs ?? 60_000)
    this.touch()
    return { reply, generation: running.generation }
  }

  close() {
    this.kill(this.running, "el motor de voz se cerró")
  }

  private start(): Running {
    // Antes de levantar nada: si no hay qué cargar, no hay proceso.
    const spec = this.opts.spec()
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !DROPPED_ENV.test(name)))
    const child = fork(this.opts.script, [], { env, execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"] })
    const running: Running = { generation: ++this.generation, child, loaded: Promise.resolve(), pending: new Map(), stderr: "" }
    this.running = running
    child.stderr?.on("data", (d) => (running.stderr = (running.stderr + d).slice(-2000)))
    child.on("message", (m: Reply) => {
      const p = running.pending.get(m.id)
      if (!p) return
      running.pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.type === "failed") p.reject(new EngineError(m.message ?? "el motor de voz falló", m.code))
      else p.resolve(m)
    })
    const gone = (why: string) => {
      const detail = running.stderr.trim().split("\n").pop()
      this.kill(running, `el motor de voz se cerró solo (${why}${detail ? `: ${detail}` : ""})`)
    }
    child.on("error", (err) => gone(err.message))
    // "close" y no "exit": así ya llegó todo lo que escribió en stderr.
    child.on("close", (code, signal) => gone(signal ?? `código ${code}`))
    running.loaded = this.request(running, { type: "load", threads: this.opts.threads ?? defaultThreads(), ...spec }, this.opts.loadTimeoutMs ?? 60_000).then((reply) => {
      if (reply.checked && Object.keys(reply.checked).length) this.opts.onChecked?.(reply.checked)
    }, (err) => {
      this.kill(running, err.message)
      throw err
    })
    // Quien espere `loaded` se entera del error; sin nadie esperando no tiene que tumbar el server.
    running.loaded.catch(() => {})
    return running
  }

  private request(running: Running, message: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.kill(running, "el motor de voz no respondió"), timeoutMs)
      running.pending.set(id, { resolve, reject, timer })
      running.child.send({ ...message, id }, (err) => {
        if (err) this.kill(running, `no se pudo hablar con el motor de voz (${err.message})`)
      })
    })
  }

  /** Cuenta el tiempo sin uso desde el último pedido (nunca con uno en curso). */
  private touch() {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => {
      if (this.running && !this.running.pending.size) this.close()
      else this.touch()
    }, this.opts.idleMs ?? IDLE_MS)
    this.idle.unref()
  }

  private kill(running: Running | null, why: string) {
    if (!running) return
    if (this.running === running) {
      this.running = null
      clearTimeout(this.idle)
    }
    if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill("SIGKILL")
    for (const p of running.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new EngineError(why))
    }
    running.pending.clear()
  }
}
