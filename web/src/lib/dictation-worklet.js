// Corre en el hilo del audio (AudioWorklet): lo que da el micrófono, a PCM Int16 mono de 16 kHz en
// tandas de 50 ms, con el pico de cada tanda para el medidor. El contexto suele ser ya de 16 kHz;
// donde el navegador no deja (Firefox con otra frecuencia en el micrófono), se remuestrea acá.
// Es un archivo suelto y sin imports: así lo carga addModule y lo prueba node:test.

const OUT_RATE = 16000
const CHUNK = OUT_RATE / 20

/** Remuestreo con sinc y ventana de Hann: filtra lo que no entra en 16 kHz antes de bajar. */
class Resampler {
  constructor(inRate) {
    this.ratio = inRate / OUT_RATE
    this.cutoff = Math.min(1, 1 / this.ratio) * 0.92
    this.half = Math.ceil(12 * Math.max(1, this.ratio))
    this.buf = new Array(this.half).fill(0)
    this.t = this.half
  }

  push(input, out) {
    for (let i = 0; i < input.length; i++) this.buf.push(input[i])
    const { half, cutoff, buf } = this
    while (this.t + half < buf.length) {
      const base = Math.floor(this.t)
      let y = 0
      for (let k = base - half + 1; k <= base + half; k++) {
        const x = this.t - k
        const u = Math.PI * cutoff * x
        const sinc = u === 0 ? 1 : Math.sin(u) / u
        y += buf[k] * sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / half))
      }
      out(y * cutoff)
      this.t += this.ratio
    }
    const drop = Math.floor(this.t) - half
    if (drop > 0) {
      buf.splice(0, drop)
      this.t -= drop
    }
  }
}

class DictationCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.resampler = sampleRate === OUT_RATE ? null : new Resampler(sampleRate)
    this.pcm = new Int16Array(CHUNK)
    this.length = 0
    this.peak = 0
    this.done = false
    this.out = (v) => this.sample(v)
    this.port.onmessage = (e) => {
      if (e.data !== "flush") return
      this.emit()
      this.done = true
      this.port.postMessage({ type: "flushed" })
    }
  }

  sample(v) {
    const s = v > 1 ? 1 : v < -1 ? -1 : v
    this.pcm[this.length++] = s < 0 ? s * 32768 : s * 32767
    const level = s < 0 ? -s : s
    if (level > this.peak) this.peak = level
    if (this.length === CHUNK) this.emit()
  }

  emit() {
    if (!this.length) return
    const pcm = this.pcm.slice(0, this.length)
    this.port.postMessage({ type: "chunk", pcm: pcm.buffer, peak: this.peak }, [pcm.buffer])
    this.length = 0
    this.peak = 0
  }

  process(inputs) {
    if (this.done) return false
    const channel = inputs[0] && inputs[0][0]
    if (channel) {
      if (this.resampler) this.resampler.push(channel, this.out)
      else for (let i = 0; i < channel.length; i++) this.sample(channel[i])
    }
    return true
  }
}

registerProcessor("dictation-capture", DictationCapture)
