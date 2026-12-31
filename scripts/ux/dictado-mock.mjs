// Server de mentira del dictado, para probar la interfaz sin el motor: sirve un web/dist delante del
// server sembrado (como proxy.mjs) y contesta él las rutas y el WebSocket del dictado, con estados,
// tiempos y fallas que se eligen por HTTP. Las frases son inventadas.
//   node scripts/ux/dictado-mock.mjs <puerto> <web/dist>     (arriba: el server del :CP_UX_PORT)
//   curl -XPOST :puerto/__mock -d '{"status":{"state":"missing"},"config":{"final":"limit"}}'
//   curl :puerto/__mock                                       estado y qué audio llegó
import fs from "node:fs"
import http from "node:http"
import path from "node:path"

import WebSocket, { WebSocketServer } from "ws"

import { SERVER_PORT } from "./paths.mjs"

const port = Number(process.argv[2])
const dist = path.resolve(process.argv[3] ?? "")
if (!port || !fs.existsSync(path.join(dist, "index.html"))) {
  console.error("Uso: node dictado-mock.mjs <puerto> <carpeta web/dist ya compilada>")
  process.exit(1)
}
const ORIGIN = `http://127.0.0.1:${SERVER_PORT}`
const TOTAL = 684_000_000

export const RAW = "eh, bueno, quería que, que revises el formulario de alta, no, perdón, el formulario de edición"
export const CLEAN = "Quería que revises el formulario de edición."

const status = { state: "ready", downloadBytes: TOTAL, receivedBytes: 0, diskBytes: TOTAL, error: null, clean: true }
const config = {
  /** "clean", "empty" (no había nada que escribir) o el motivo por el que queda sin limpiar. */
  final: "clean",
  rawDelayMs: 300,
  finalDelayMs: 1000,
  readyDelayMs: 200,
  /**
   * "busy" | "not_ready" fallan al empezar; "too_long" y "drop", al segundo de audio. "engine" falla al
   * frenar (lo crudo y después el error) y "engine_start", al segundo, sin nada crudo.
   */
  fail: null,
  /** La descarga: cuánto tarda y con qué motivo falla (a la mitad). */
  downloadMs: 8000,
  downloadError: null,
  /** Ver la web como desde otro dispositivo. */
  remote: false,
  raw: RAW,
  clean: CLEAN,
}
/** Lo que llegó en el último dictado. */
let last = null
const tokens = new Set()
const clients = new Set()
let download

const emit = () => {
  for (const c of clients) if (c.readyState === WebSocket.OPEN) c.send(JSON.stringify({ type: "dictation", status }))
}

function install() {
  clearInterval(download)
  // Lo ya bajado no se baja de nuevo, como el de verdad.
  Object.assign(status, { state: "downloading", error: null })
  emit()
  const step = TOTAL / Math.max(1, config.downloadMs / 250)
  download = setInterval(() => {
    status.receivedBytes = Math.min(TOTAL, status.receivedBytes + step)
    if (config.downloadError && status.receivedBytes >= TOTAL / 2) {
      clearInterval(download)
      Object.assign(status, { state: "failed", error: config.downloadError })
    } else if (status.receivedBytes >= TOTAL) {
      clearInterval(download)
      Object.assign(status, { state: "ready", diskBytes: TOTAL })
    }
    emit()
  }, 250)
}

/** Cancelar deja lo bajado (para seguir); borrar, no. */
const stop = ({ keep = false } = {}) => {
  clearInterval(download)
  Object.assign(status, { state: "missing", diskBytes: 0, error: null, ...(keep ? {} : { receivedBytes: 0 }) })
  emit()
}

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}
const body = (req) =>
  new Promise((done) => {
    let data = ""
    req.on("data", (d) => (data += d))
    req.on("end", () => done(data ? JSON.parse(data) : {}))
  })

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".png": "image/png", ".json": "application/json" }
const fix = (h) => ({ ...h, host: `127.0.0.1:${SERVER_PORT}`, ...(h.origin ? { origin: ORIGIN } : {}), ...(h.referer ? { referer: ORIGIN + "/" } : {}) })

const server = http.createServer(async (req, res) => {
  const url = req.url.split("?")[0]
  if (url === "/__mock") {
    if (req.method === "POST") {
      const patch = await body(req)
      Object.assign(config, patch.config)
      if (patch.status) {
        clearInterval(download)
        Object.assign(status, patch.status)
        emit()
      }
    }
    return json(res, 200, { status, config, last })
  }
  if (url === "/api/dictation" && req.method === "GET") return json(res, 200, status)
  if (url === "/api/dictation/install" && req.method === "POST") return install(), json(res, 200, status)
  if (url === "/api/dictation/install/cancel" && req.method === "POST") return stop({ keep: true }), json(res, 200, status)
  if (url === "/api/dictation/install" && req.method === "DELETE") return stop(), json(res, 200, status)
  if (url === "/api/dictation/settings" && req.method === "PUT") {
    Object.assign(status, { clean: (await body(req)).clean })
    emit()
    return json(res, 200, status)
  }
  if (/^\/api\/sessions\/[^/]+\/dictation$/.test(url) && req.method === "POST") {
    if (status.state !== "ready") return json(res, 400, { error: "El reconocedor no está listo" })
    const token = Math.random().toString(36).slice(2)
    tokens.add(token)
    return json(res, 200, { token })
  }
  if (url === "/api/remote/capabilities" && config.remote)
    return json(res, 200, { mode: "remote-respond", paired: true, device: { id: "d1", name: "Teléfono", tier: "respond" } })
  if (/^\/(api|mcp|hooks)(\/|$)/.test(url)) {
    const up = http.request({ host: "127.0.0.1", port: SERVER_PORT, path: req.url, method: req.method, headers: fix(req.headers) }, (r) => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    })
    up.on("error", () => json(res, 502, { error: "El server sembrado no responde" }))
    return void req.pipe(up)
  }
  let file = path.join(dist, decodeURIComponent(url))
  if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, "index.html")
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" })
  fs.createReadStream(file).pipe(res)
})

/** El dictado: cuenta el audio y va soltando la frase; al frenar, lo crudo y lo limpio. */
function dictate(ws) {
  const words = config.raw.split(" ")
  const session = { sampleRate: null, bytes: 0, peak: 0, stopped: false, cancelled: false, closed: false }
  last = session
  const send = (msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg))
  const later = (ms, fn) => setTimeout(() => ws.readyState === WebSocket.OPEN && fn(), ms)
  let shown = 0
  let failed = false
  const finish = () => {
    const heard = session.peak > 0.01
    const raw = heard ? config.raw : ""
    later(config.rawDelayMs, () => {
      send({ type: "raw", text: raw })
      if (config.fail === "engine") {
        send({ type: "error", code: "engine", message: "El motor de voz falló: puede faltar el final de lo que dijiste" })
        return ws.close(1000)
      }
      later(config.finalDelayMs, () => {
        const empty = config.final === "empty"
        const reason = !status.clean ? "off" : config.final === "clean" || empty ? null : config.final
        send({ type: "final", text: reason || !raw ? raw : empty ? "" : config.clean, cleaned: !reason, reason })
        ws.close(1000)
      })
    })
  }
  ws.on("message", (data, binary) => {
    if (binary) {
      session.bytes += data.length
      for (let i = 0; i + 1 < data.length; i += 2) session.peak = Math.max(session.peak, Math.abs(data.readInt16LE(i)) / 32768)
      // Una palabra cada 250 ms de audio con señal; las dos últimas todavía pueden cambiar.
      const n = session.peak > 0.01 ? Math.min(words.length, Math.floor(session.bytes / 8000)) : 0
      if (n !== shown) {
        shown = n
        const cut = Math.max(0, n - 3)
        send({ type: "live", committed: words.slice(0, cut).join(" "), pending: words.slice(cut, n).join(" ") })
      }
      if (!failed && session.bytes >= 32000 && (config.fail === "engine_start" || config.fail === "too_long" || config.fail === "drop")) {
        failed = true
        if (config.fail === "drop") return ws.terminate()
        if (config.fail === "engine_start") {
          send({ type: "error", code: "engine", message: "Se cayó el reconocedor" })
          return ws.close(1000)
        }
        send({ type: "error", code: "too_long", message: "El dictado llegó al tope de 10 minutos" })
        finish()
      }
      return
    }
    const msg = JSON.parse(String(data))
    if (msg.type === "start") {
      session.sampleRate = msg.sampleRate
      if (config.fail === "busy" || config.fail === "not_ready") {
        send({ type: "error", code: config.fail, message: config.fail === "busy" ? "Hay otro dictado en curso" : "El reconocedor no está listo" })
        return ws.close(1000)
      }
      later(config.readyDelayMs, () => send({ type: "ready" }))
    } else if (msg.type === "stop") {
      session.stopped = true
      finish()
    } else if (msg.type === "cancel") {
      session.cancelled = true
      ws.close(1000)
    }
  })
  ws.on("close", () => (session.closed = true))
}

const wss = new WebSocketServer({ noServer: true })
server.on("upgrade", (req, sock, head) => {
  const url = new URL(req.url, "http://x")
  wss.handleUpgrade(req, sock, head, (ws) => {
    if (url.pathname === "/ws/dictation") {
      if (!tokens.delete(url.searchParams.get("token"))) return ws.close(1008)
      return dictate(ws)
    }
    // El resto pasa al server sembrado; al snapshot se le suma el dictado.
    const up = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}${req.url}`, { headers: { origin: ORIGIN } })
    if (url.pathname === "/ws") clients.add(ws)
    const queue = []
    up.on("open", () => queue.splice(0).forEach(([d, b]) => up.send(d, { binary: b })))
    up.on("message", (data, binary) => {
      let out = data
      if (!binary && url.pathname === "/ws") {
        const msg = JSON.parse(String(data))
        if (msg.type === "hello") out = JSON.stringify({ ...msg, snapshot: { ...msg.snapshot, dictation: status } })
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(out, { binary })
    })
    ws.on("message", (d, b) => (up.readyState === WebSocket.OPEN ? up.send(d, { binary: b }) : queue.push([d, b])))
    ws.on("close", () => (clients.delete(ws), up.close()))
    up.on("close", () => ws.close())
    up.on("error", () => ws.close())
  })
})
server.listen(port, "127.0.0.1", () => console.log(`mock del dictado en :${port} → ${dist} (API del :${SERVER_PORT})`))
