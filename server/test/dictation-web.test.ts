// Lo puro del dictado en la web: cómo entra el texto, el atajo y el worklet que arma el PCM.
import assert from "node:assert/strict"
import fs from "node:fs"
import { describe, it } from "node:test"
import vm from "node:vm"

import { clock, findPlaced, insertion, liveParts, megabytes, movedCaret, swap } from "../src/shared/dictation-text.ts"
import { matchShortcut, shortcutText, type KeyLike } from "../src/shared/shortcuts.ts"

/** Aplica una inserción, como la haría el campo. */
const put = (value: string, start: number, end: number, dictated: string) => {
  const ins = insertion(value, start, end, dictated)!
  return { ...ins, value: value.slice(0, ins.from) + ins.insert + value.slice(ins.to) }
}

describe("lo dictado en el campo", () => {
  it("en el campo vacío entra tal cual", () => {
    assert.equal(put("", 0, 0, " Hola. ").value, "Hola.")
  })

  it("pone los espacios que faltan, a los dos lados", () => {
    assert.equal(put("Hola", 4, 4, "mundo").value, "Hola mundo")
    assert.equal(put("Hola mundo", 4, 4, "a todo el").value, "Hola a todo el mundo")
    assert.equal(put("mundo", 0, 0, "Hola").value, "Hola mundo")
  })

  it("no suma espacios donde no van", () => {
    assert.equal(put("Hola ", 5, 5, "mundo").value, "Hola mundo")
    assert.equal(put("Línea\n", 6, 6, "otra").value, "Línea\notra")
    assert.equal(put("(", 1, 1, "nota").value, "(nota")
    assert.equal(put("Listo.", 5, 5, "todo").value, "Listo todo.")
    assert.equal(put("Listo", 5, 5, ", gracias").value, "Listo, gracias")
  })

  it("reemplaza la selección, aunque venga al revés", () => {
    assert.equal(put("uno XXX tres", 4, 7, "dos").value, "uno dos tres")
    assert.equal(put("uno XXX tres", 7, 4, "dos").value, "uno dos tres")
  })

  it("sin palabras no toca nada", () => {
    assert.equal(insertion("algo", 1, 2, "   "), null)
  })

  it("cambia lo crudo por lo limpio solo si no editaste", () => {
    const r = put("Antes. Después.", 6, 6, "eh, medio")
    assert.equal(r.value, "Antes. eh, medio Después.")
    const s = swap(r.value, r.placed, "Medio.")!
    assert.equal(r.value.slice(0, s.from) + s.insert + r.value.slice(s.to), "Antes. Medio. Después.")
    assert.equal(s.placed.value, "Antes. Medio. Después.")
    // Y de vuelta.
    const back = swap(s.placed.value, s.placed, "eh, medio")!
    assert.equal(back.placed.value, r.value)
    assert.equal(swap(r.value + "!", r.placed, "Medio."), null)
  })

  it("ya editado, encuentra lo crudo aunque se haya corrido", () => {
    const r = put("", 0, 0, "lo dicho")
    assert.deepEqual(findPlaced("Antes: lo dicho (y más)", r.placed), { from: 7, to: 15 })
    assert.equal(findPlaced("lo borré", r.placed), null)
  })

  it("el cursor sigue donde estaba al cambiar un tramo", () => {
    assert.equal(movedCaret(2, 5, 9, 1), 2)
    assert.equal(movedCaret(20, 5, 9, 1), 17)
    assert.equal(movedCaret(7, 5, 9, 10), 15)
  })

  it("lo provisorio se separa de lo confirmado con un espacio", () => {
    assert.deepEqual(liveParts("uno dos", "tres"), { committed: "uno dos", pending: " tres" })
    assert.deepEqual(liveParts("", " tres "), { committed: "", pending: "tres" })
    assert.deepEqual(liveParts("uno", ""), { committed: "uno", pending: "" })
  })

  it("el tiempo y el tamaño, como se dicen", () => {
    assert.equal(clock(7_400), "0:07")
    assert.equal(clock(600_000), "10:00")
    assert.equal(megabytes(684_000_000), "684 MB")
    assert.equal(megabytes(1_100_000_000), "1,1 GB")
  })
})

describe("el atajo del dictado", () => {
  const key = (p: Partial<KeyLike>): KeyLike => ({ key: "g", code: "KeyG", ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...p })
  const linux = { mac: false, editable: true, terminal: false }
  const mac = { mac: true, editable: true, terminal: false }

  it("Alt G en Linux y ⌥⌘G en la Mac, también desde el composer", () => {
    assert.equal(matchShortcut(key({ altKey: true }), linux), "dictate")
    assert.equal(matchShortcut(key({ key: "©", altKey: true, metaKey: true }), mac), "dictate")
    assert.equal(shortcutText("dictate", false), "Alt+G")
    assert.equal(shortcutText("dictate", true), "⌥⌘G")
  })

  it("no en la terminal, ni con AltGr, ni ⌥ sola en la Mac (escribe un carácter)", () => {
    assert.equal(matchShortcut(key({ altKey: true }), { ...linux, terminal: true }), null)
    assert.equal(matchShortcut(key({ altKey: true, ctrlKey: true }), linux), null)
    assert.equal(matchShortcut(key({ altKey: true }), mac), null)
    assert.equal(matchShortcut(key({}), linux), null)
  })
})

/** Carga el worklet con un hilo de audio de mentira a la frecuencia pedida. */
function worklet(sampleRate: number) {
  const messages: { type: string; pcm?: ArrayBuffer; peak?: number }[] = []
  let Processor: any
  class FakeProcessor {
    port = { postMessage: (m: any) => messages.push(m), onmessage: null as null | ((e: { data: string }) => void) }
  }
  const code = fs.readFileSync(new URL("../../web/src/lib/dictation-worklet.js", import.meta.url), "utf8")
  vm.runInNewContext(code, { sampleRate, AudioWorkletProcessor: FakeProcessor, registerProcessor: (_: string, p: unknown) => (Processor = p) })
  const node = new Processor()
  /** Manda un tono de `secs` segundos en bloques de 128, como el navegador. */
  const tone = (hz: number, secs: number, amp = 0.5) => {
    const total = Math.round(sampleRate * secs)
    for (let at = 0; at < total; at += 128) {
      const block = new Float32Array(Math.min(128, total - at))
      for (let i = 0; i < block.length; i++) block[i] = amp * Math.sin((2 * Math.PI * hz * (at + i)) / sampleRate)
      node.process([[block]])
    }
  }
  const flush = () => node.port.onmessage!({ data: "flush" })
  const pcm = () => {
    const out: number[] = []
    for (const m of messages) if (m.pcm) out.push(...new Int16Array(m.pcm))
    return out
  }
  return { node, tone, flush, pcm, messages }
}

/** La frecuencia dominante, contando cruces por cero. */
const hertz = (x: number[]) => x.reduce((n, v, i) => n + (i && x[i - 1]! < 0 && v >= 0 ? 1 : 0), 0) / (x.length / 16000)

describe("el worklet del micrófono", () => {
  it("a 16 kHz pasa igual, en tandas de 50 ms con su pico", () => {
    const w = worklet(16000)
    w.tone(440, 1)
    const chunks = w.messages.filter((m) => m.type === "chunk")
    assert.equal(chunks.length, 20)
    assert.ok(chunks.every((c) => c.pcm!.byteLength === 1600))
    assert.ok(Math.abs(chunks[3]!.peak! - 0.5) < 0.01)
    assert.ok(Math.abs(hertz(w.pcm()) - 440) <= 2)
  })

  it("al soltar manda lo que quedaba y deja de procesar", () => {
    const w = worklet(16000)
    w.tone(440, 0.075)
    w.flush()
    assert.equal(w.pcm().length, 1200)
    assert.equal(w.messages.at(-1)!.type, "flushed")
    assert.equal(w.node.process([[new Float32Array(128)]]), false)
  })

  it("remuestrea de 48 kHz y 44,1 kHz a 16 kHz sin cambiar el tono", () => {
    for (const rate of [48000, 44100]) {
      const w = worklet(rate)
      w.tone(1000, 1)
      w.flush()
      const x = w.pcm()
      assert.ok(Math.abs(x.length - 16000) < 40, `${rate}: ${x.length} muestras`)
      assert.ok(Math.abs(hertz(x.slice(200)) - 1000) <= 3, `${rate}: ${hertz(x)} Hz`)
      const peak = Math.max(...x.slice(200).map(Math.abs)) / 32768
      assert.ok(Math.abs(peak - 0.5) < 0.03, `${rate}: pico ${peak}`)
    }
  })

  it("lo que no entra en 16 kHz se filtra en vez de volver como otro tono", () => {
    const w = worklet(48000)
    w.tone(12000, 0.5)
    w.flush()
    const x = w.pcm().slice(200)
    assert.ok(Math.max(...x.map(Math.abs)) / 32768 < 0.02)
  })

  it("lo que satura se recorta sin dar la vuelta", () => {
    const w = worklet(16000)
    w.node.process([[new Float32Array([2, -2, 1, -1])]])
    w.flush()
    assert.deepEqual(w.pcm(), [32767, -32768, 32767, -32768])
  })
})
