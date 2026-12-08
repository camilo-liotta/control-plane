// Cliente del banco WebKitGTK interactivo (serve.py): `const wk = await connect()` y después
// `wk.load(url)`, `wk.js("return document.title")`, `wk.key("ctrl+s")`, `wk.type("hola")`,
// `wk.mouse("down", x, y)`, `wk.drag(x0, y0, x1, y1)`, `wk.clip("texto")`, `wk.clipGet()`, `wk.shot(png)`.
// Los eventos son Gdk reales (no KeyboardEvent sintéticos). Ver run.sh serve.
import net from "node:net"
import os from "node:os"
import path from "node:path"

export const sock = () => path.join(process.env.CP_WK_BASE ?? path.join(process.env.CP_UX_HOME ?? path.join(os.homedir(), ".cache", "cp-ux"), "webkit"), "xdg", "cp-wk.sock")
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function connect() {
  const s = net.connect(sock())
  await new Promise((res, rej) => { s.once("connect", res); s.once("error", rej) })
  let id = 0, buf = ""
  const pending = new Map()
  s.on("data", (d) => {
    buf += d
    let i
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      const m = JSON.parse(line)
      pending.get(m.id)?.(m); pending.delete(m.id)
    }
  })
  const call = (req, timeout = 20000) => new Promise((res, rej) => {
    const n = ++id
    const t = setTimeout(() => { pending.delete(n); rej(new Error("timeout: " + JSON.stringify(req).slice(0, 120))) }, timeout)
    pending.set(n, (m) => { clearTimeout(t); m.ok === false ? rej(new Error(m.error)) : res(m) })
    s.write(JSON.stringify({ ...req, id: n }) + "\n")
  })
  const wk = {
    call,
    close: () => s.destroy(),
    ping: () => call({ op: "ping" }),
    load: (url) => call({ op: "load", url }),
    /** Cuerpo de una función async con `return`; devuelve el valor ya parseado. */
    js: async (code) => (await call({ op: "js", code })).value,
    key: (keys) => call({ op: "key", keys }),
    type: (text) => call({ op: "type", text }),
    mouse: (type, x, y, button = 1) => call({ op: "mouse", type, x, y, button }),
    click: async (x, y) => { await wk.mouse("move", x, y); await wk.mouse("down", x, y); await wk.mouse("up", x, y) },
    /** Arrastre con puntero de verdad, en pasos. */
    drag: async (x0, y0, x1, y1, steps = 8) => {
      await wk.mouse("move", x0, y0); await sleep(40)
      await wk.mouse("down", x0, y0); await sleep(40)
      for (let i = 1; i <= steps; i++) { await wk.mouse("move", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps); await sleep(20) }
      await wk.mouse("up", x1, y1)
    },
    clip: (text) => call({ op: "clip_set", text }),
    clipGet: async () => (await call({ op: "clip_get" })).text,
    clipClear: () => call({ op: "clip_clear" }),
    shot: (path, rect) => call({ op: "shot", path, rect }),
    resize: (w, h) => call({ op: "resize", w, h }),
    focus: () => call({ op: "focus" }),
    /** Centro (en px de la ventana) de un elemento por selector. */
    center: async (sel) => wk.js(`const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } : null`),
    waitFor: async (code, ms = 8000) => {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) { const v = await wk.js(code).catch(() => null); if (v) return v; await sleep(150) }
      throw new Error("waitFor: " + code.slice(0, 100))
    },
  }
  return wk
}
