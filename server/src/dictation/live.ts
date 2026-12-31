// Un dictado: junta el audio en memoria, lo corta en frases mientras se habla (texto en vivo) y al frenar
// lo transcribe entero. El audio no sale de acá: ni a disco, ni a la base, ni a los logs.
import type { Speech } from "./engine.ts"

export const RATE = 16_000
/** El audio más largo que se le pasa al motor de una vez: lo que se midió (más, gasta mucha memoria). */
const MAX_CHUNK = 25 * RATE
/** Margen a cada lado de una frase. */
const PAD = 0.2 * RATE
/** Cada cuánto audio se vuelve a transcribir la frase en curso. */
const PENDING_EVERY = 0.5 * RATE
/** Cuánto se junta antes de pasárselo al detector de voz. */
const MIN_FEED = 0.1 * RATE
const MAX_FEED = 5 * RATE
/** Menos que esto no es un dictado. */
const MIN_AUDIO = 0.2 * RATE
/** Lo más corto que se le pasa al motor (se completa con silencio): con muy pocas muestras se cae. */
const MIN_PIECE = 0.5 * RATE
/** Tras tantas fallas seguidas se deja de mostrar texto en vivo (el audio se sigue guardando). */
const MAX_FAILURES = 3

export interface Transcriber {
  transcribe(samples: Float32Array): Promise<string>
  speech(type: "vad-reset" | "vad-feed" | "vad-flush", samples?: Float32Array): Promise<Speech>
}

export interface RecordingOptions {
  engine: Transcriber
  maxSamples: number
  onLive: (committed: string, pending: string) => void
}

export class Recording {
  private audio = new Int16Array(30 * RATE)
  private length = 0
  private fed = 0
  private process = 0
  /** En qué muestra empezó el detector de voz (cambia si el motor se tuvo que levantar de nuevo). */
  private base = 0
  /** Las frases cerradas, con su lugar en el audio. */
  private readonly committed: { at: number; text: string }[] = []
  private pending = ""
  private pendingAt = 0
  private lastEnd = 0
  /** El texto definitivo de los tramos ya cerrados de un dictado largo. */
  private readonly chunks: string[] = []
  private chunkStart = 0
  private sent = ""
  private failures = 0
  private pumping: Promise<void> | null = null
  private stopped = false
  private aborted = false
  private readonly opts: RecordingOptions

  constructor(opts: RecordingOptions) {
    this.opts = opts
  }

  /** Carga el motor y deja el detector en cero. Si esto falla no hay dictado. */
  async start() {
    this.pumping = this.retry(() => this.opts.engine.speech("vad-reset")).then((r) => {
      this.process = r.process
    })
    await this.pumping
    this.pumping = null
    this.pump()
  }

  /** PCM Int16 LE mono. Devuelve false cuando se llegó al tope (lo que entra, entra). */
  append(pcm: Buffer): boolean {
    if (this.stopped) return true
    const count = Math.min(pcm.length >> 1, this.opts.maxSamples - this.length)
    if (this.length + count > this.audio.length) {
      const bigger = new Int16Array(Math.min(this.opts.maxSamples, Math.max(this.audio.length * 2, this.length + count)))
      bigger.set(this.audio.subarray(0, this.length))
      this.audio = bigger
    }
    for (let i = 0; i < count; i++) this.audio[this.length + i] = pcm.readInt16LE(i * 2)
    this.length += count
    this.pump()
    return this.length < this.opts.maxSamples
  }

  /** Descarta todo. */
  abort() {
    this.stopped = this.aborted = true
    this.length = 0
    this.audio = new Int16Array(0)
    this.committed.length = 0
    this.chunks.length = 0
    this.pending = ""
  }

  /** Lo que se vio en vivo. */
  private live() {
    return [this.confirmed(), this.pending].filter(Boolean).join(" ")
  }

  /** Lo que quedó firme en vivo, entre dos puntos del audio. */
  private confirmed(from = 0, to = Infinity) {
    return this.committed
      .filter((c) => c.at >= from && c.at < to)
      .map((c) => c.text)
      .join(" ")
  }

  private hear(from: number, to: number): Promise<string> {
    let samples = this.slice(from, to)
    if (!samples.length) return Promise.resolve("")
    if (samples.length < MIN_PIECE) {
      const padded = new Float32Array(MIN_PIECE)
      padded.set(samples)
      samples = padded
    }
    return this.opts.engine.transcribe(samples)
  }

  private slice(from: number, to: number): Float32Array {
    const a = Math.max(0, Math.round(from))
    const b = Math.min(this.length, Math.round(to))
    const out = new Float32Array(Math.max(0, b - a))
    for (let i = 0; i < out.length; i++) out[i] = this.audio[a + i]! / 32768
    return out
  }

  private pump() {
    if (this.pumping || this.stopped || this.failures >= MAX_FAILURES) return
    if (this.length - this.fed < MIN_FEED) return
    this.pumping = this.step()
      .then(
        () => void (this.failures = 0),
        () => void this.failures++
      )
      .finally(() => {
        this.pumping = null
        this.pump()
      })
  }

  private async step() {
    const from = this.fed
    const to = Math.min(this.length, from + MAX_FEED)
    this.fed = to
    const heard = await this.opts.engine.speech("vad-feed", this.slice(from, to))
    if (this.aborted) return
    if (heard.process !== this.process) return this.rewind()
    for (const s of heard.segments) {
      if (this.aborted) return
      await this.commit(this.base + s.start, this.base + s.end)
    }
    // La frase en curso: solo si se está al día (si no, primero el audio que falta).
    const caughtUp = this.length - this.fed < MIN_FEED
    if (this.stopped || heard.speechStart === null || !caughtUp || this.fed - this.pendingAt < PENDING_EVERY) return
    this.pendingAt = this.fed
    const text = await this.hear(Math.max(this.lastEnd, this.base + heard.speechStart - PENDING_EVERY, this.fed - MAX_CHUNK), this.fed)
    if (this.aborted) return
    this.pending = text
    this.emit()
  }

  /**
   * El motor se tuvo que levantar de nuevo y su detector arrancó de cero: se le vuelve a pasar desde la última
   * frase cerrada, para no saltear la que estaba a medias (un corte ahí partiría una palabra).
   */
  private async rewind() {
    const r = await this.opts.engine.speech("vad-reset")
    this.process = r.process
    this.fed = this.base = this.lastEnd
  }

  /** Terminó una frase: su texto queda firme. */
  private async commit(start: number, end: number) {
    const text = await this.hear(start - PAD, end + PAD)
    if (this.aborted) return
    if (text) this.committed.push({ at: (start + end) / 2, text })
    this.pending = ""
    this.pendingAt = this.fed
    // Primero se muestra: cerrar un tramo de un dictado largo tarda cerca de un segundo.
    this.emit()
    await this.boundary(start, end)
  }

  /**
   * En un dictado largo, cuando la frase nueva ya no entra en el tramo, se cierra el tramo en el medio del
   * silencio anterior y se transcribe entero (así al frenar solo falta el último).
   */
  private async boundary(start: number, end: number) {
    const previous = this.lastEnd
    this.lastEnd = end
    if (previous > this.chunkStart && end - this.chunkStart > MAX_CHUNK) await this.closeChunk(Math.floor((previous + start) / 2))
  }

  private async closeChunk(cut: number) {
    // Un tramo que no tuvo pausas (o un silencio enorme) se parte igual, sin dejar audio afuera.
    while (this.chunkStart < cut && !this.aborted) {
      const from = this.chunkStart
      const to = Math.min(cut, from + MAX_CHUNK)
      const text = await this.retry(() => this.hear(from, to))
      if (this.aborted) return
      // Cada tramo queda apenas sale: si el siguiente falla, este no se pierde.
      const kept = text || this.confirmed(from, to)
      if (kept) this.chunks.push(kept)
      this.chunkStart = to
    }
  }

  private emit() {
    if (this.stopped) return
    const confirmed = this.confirmed()
    const key = `${confirmed}\n${this.pending}`
    if (key === this.sent) return
    this.sent = key
    this.opts.onLive(confirmed, this.pending)
  }

  /** Un fallo del motor (se cayó) se intenta una vez más: el pedido siguiente lo vuelve a levantar. */
  private async retry<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch {
      return await run()
    }
  }

  /**
   * El texto crudo definitivo. Con `failed`, el motor no pudo: queda lo que se había transcripto hasta ahí
   * (puede faltarle el final). Si el motor no devuelve nada donde en vivo había texto, vale el de en vivo.
   */
  async finish(): Promise<{ raw: string; failed: boolean }> {
    this.stopped = true
    await this.pumping?.catch(() => {})
    if (this.length < MIN_AUDIO) return { raw: "", failed: false }
    try {
      // Corto: entero, como se midió.
      if (this.length <= MAX_CHUNK) return { raw: (await this.retry(() => this.hear(0, this.length))) || this.live(), failed: false }
      await this.rest()
      await this.closeChunk(this.length)
      return { raw: this.chunks.join(" ") || this.live(), failed: false }
    } catch {
      return { raw: [...this.chunks, this.confirmed(this.chunkStart), this.pending].filter(Boolean).join(" "), failed: true }
    }
  }

  /** Los cortes en el audio que el detector todavía no vio. Si falla, se parte por largo. */
  private async rest() {
    try {
      while (this.fed < this.length) {
        const from = this.fed
        const to = Math.min(this.length, from + MAX_FEED)
        const heard = await this.opts.engine.speech("vad-feed", this.slice(from, to))
        this.fed = to
        if (heard.process !== this.process) {
          await this.rewind()
          continue
        }
        for (const s of heard.segments) await this.boundary(this.base + s.start, this.base + s.end)
      }
      if (this.aborted) return
      const last = await this.opts.engine.speech("vad-flush")
      if (last.process === this.process) for (const s of last.segments) await this.boundary(this.base + s.start, this.base + s.end)
    } catch {
      // closeChunk parte igual lo que quede.
    }
  }
}
