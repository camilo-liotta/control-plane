// Prueba del micrófono en la app del banco (mic.sh up), por el inspector remoto de WebKit.
// Uso: node mic.mjs                 corre los casos sobre la página que esté en la ventana
//      node mic.mjs eval '<js>'     evalúa una expresión (puede devolver una promesa) y la imprime
//
// En el banco no hay cámara ni pantalla que capturar: video y pantalla dan OverconstrainedError antes
// de pedir permiso. Para probar el rechazo de la app, prendé un momento, sin commitear, los
// dispositivos simulados en media.rs (`settings.set_enable_mock_capture_devices(true)`): los tres
// casos tienen que dar NotAllowedError y dejar "Rechacé un pedido de captura" en app.log.
const INSPECTOR = process.env.MIC_INSPECTOR ?? "127.0.0.1:9231"
const TONE = Number(process.env.MIC_TONE ?? 1234)

const ws = new WebSocket(`ws://${INSPECTOR}/socket/1/1/WebPage`)
const pending = new Map()
let target
let seq = 0
const ready = new Promise((ok, no) => {
  ws.onerror = () => no(new Error("no pude conectarme al inspector"))
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (m.method === "Target.targetCreated" && m.params.targetInfo.type === "page") {
      target = m.params.targetInfo.targetId
      ok()
    }
    if (m.method === "Target.dispatchMessageFromTarget") {
      const inner = JSON.parse(m.params.message)
      pending.get(inner.id)?.(inner)
    }
  }
})

function send(expression) {
  const id = ++seq
  return new Promise((ok) => {
    pending.set(id, ok)
    const message = JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, emulateUserGesture: true } })
    ws.send(JSON.stringify({ id, method: "Target.sendMessageToTarget", params: { targetId: target, message } }))
  })
}

/** El protocolo de WebKit no espera promesas: se deja el resultado en `window` y se lo va a buscar. */
async function run(expression, ms = 30000) {
  const key = `__mic${++seq}`
  await send(
    `window.${key} = undefined; Promise.resolve().then(() => (${expression})).then(` +
      `(v) => { window.${key} = JSON.stringify({ ok: v }) }, (e) => { window.${key} = JSON.stringify({ error: e.name, message: e.message }) }); 0`,
  )
  for (let t = 0; t < ms; t += 250) {
    await new Promise((ok) => setTimeout(ok, 250))
    const r = (await send(`window.${key}`)).result?.result?.value
    if (r) return JSON.parse(r)
  }
  return { error: "SinRespuesta", message: `${ms} ms` }
}

/** Corre en la página: captura 2 s por un AudioWorklet y mide el último segundo. */
function capture(constraints, tone, rate) {
  return navigator.mediaDevices.getUserMedia(constraints).then(async (stream) => {
    const ctx = new AudioContext(rate ? { sampleRate: rate } : {})
    const code = `registerProcessor("tap", class extends AudioWorkletProcessor {
      process(inputs) { const c = inputs[0]?.[0]; if (c) this.port.postMessage(c.slice()); return true } })`
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: "text/javascript" })))
    const node = new AudioWorkletNode(ctx, "tap")
    const samples = []
    node.port.onmessage = (e) => samples.push(...e.data)
    ctx.createMediaStreamSource(stream).connect(node)
    node.connect(ctx.destination)
    await ctx.resume()
    await new Promise((ok) => setTimeout(ok, 2500))
    const track = stream.getAudioTracks()[0]
    const label = track.label
    const settings = track.getSettings()
    stream.getTracks().forEach((t) => t.stop())
    await ctx.close()
    const x = samples.slice(-ctx.sampleRate)
    let peak = 0
    let crossings = 0
    x.forEach((v, i) => {
      peak = Math.max(peak, Math.abs(v))
      if (i && x[i - 1] < 0 && v >= 0) crossings++
    })
    // Por ventanas cortas y con la mediana: un salto de fase (un hueco en el buffer) no es otro audio.
    const size = Math.round(ctx.sampleRate / 20)
    const windows = []
    for (let start = 0; start + size <= x.length; start += size) {
      let energy = 0
      let re = 0
      let im = 0
      for (let i = 0; i < size; i++) {
        const v = x[start + i]
        energy += v * v
        re += v * Math.cos((2 * Math.PI * tone * i) / ctx.sampleRate)
        im += v * Math.sin((2 * Math.PI * tone * i) / ctx.sampleRate)
      }
      windows.push(energy ? (2 * (re * re + im * im)) / (size * energy) : 0)
    }
    windows.sort((a, b) => a - b)
    return {
      label,
      sampleRate: ctx.sampleRate,
      trackSampleRate: settings.sampleRate,
      samples: samples.length,
      peak: +peak.toFixed(4),
      cruces: x.length ? Math.round((crossings * ctx.sampleRate) / x.length) : 0,
      // Fracción de la energía que está en la frecuencia del tono: 1 es el tono puro.
      pureza: +(windows[windows.length >> 1] ?? 0).toFixed(4),
    }
  })
}

const gum = (constraints) =>
  `navigator.mediaDevices.getUserMedia(${JSON.stringify(constraints)}).then((s) => { const k = s.getTracks().map((t) => t.kind); s.getTracks().forEach((t) => t.stop()); return k })`

await ready
if (process.argv[2] === "eval") {
  console.log(JSON.stringify(await run(process.argv[3])))
} else {
  const cases = [
    ["página", "({ url: location.href, seguro: isSecureContext, gum: typeof navigator.mediaDevices?.getUserMedia, worklet: typeof AudioWorkletNode })"],
    ["audio: true", `(${capture})({ audio: true }, ${TONE})`],
    [
      "audio sin procesamiento",
      `(${capture})({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }, ${TONE})`,
    ],
    ["audio en un AudioContext de 16 kHz", `(${capture})({ audio: true }, ${TONE}, 16000)`],
    ["video", gum({ video: true })],
    ["audio y video", gum({ audio: true, video: true })],
    ["pantalla", "navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'concedido')"],
    ["enumerateDevices", "navigator.mediaDevices.enumerateDevices().then((d) => d.map((x) => [x.kind, x.label]))"],
  ]
  for (const [name, expression] of cases) console.log(name, "→", JSON.stringify(await run(expression)))
}
ws.close()
