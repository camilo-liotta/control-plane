#!/usr/bin/env node
// Prueba de «Datos para cargar» (request_secrets) en las tareas flotantes y en la Bandeja: un server de verdad (otro puerto, otros datos, el Claude
// falso de los tests y un `gh` falso cuyo estado maneja esta prueba) y el navegador headless del banco. No toca el :4700, ~/.control-plane,
// ~/.claude ni los CLIs reales. Capturas en ~/.cache/cp-ux/secret-pending.
//   env -u NODE_ENV npm run build -w web
//   CP_UX_HOME=~/.cache/cp-ux/secret-pending node scripts/ux/ux.mjs browser     # el navegador (CDP :9340)
//   CP_UX_HOME=~/.cache/cp-ux/secret-pending node scripts/ux/e2e-secret-pending.mjs   # CP_E2E_PORT (4742 por defecto)
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { open, sleep } from "./cdp.mjs"
import { CACHE, REPO } from "./paths.mjs"

const ROOT = path.join(CACHE, "run")
const PORT = Number(process.env.CP_E2E_PORT ?? 4742)
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = path.join(CACHE, "shots")
const keep = process.argv.includes("keep") || process.argv.includes("setup")
const setupOnly = process.argv.includes("setup")

fs.rmSync(ROOT, { recursive: true, force: true })
fs.mkdirSync(SHOTS, { recursive: true })
for (const d of ["data", "home/.claude", "repos/demo", "bin"]) fs.mkdirSync(path.join(ROOT, d), { recursive: true })
// Un `gh` falso: "auth status" sale 0 si el archivo de estado dice ok; "auth login" lo deja en ok.
const GH_STATE = path.join(ROOT, "gh-state")
fs.writeFileSync(GH_STATE, "logged_out")
fs.writeFileSync(
  path.join(ROOT, "bin/gh"),
  `#!/bin/sh
case "$1 $2" in
  "auth status") if [ "$(cat "${GH_STATE}")" = "ok" ]; then echo "Logged in to github.com account fakeuser"; exit 0; else echo "You are not logged into any GitHub hosts"; exit 1; fi ;;
  "auth login") sleep 2; echo ok > "${GH_STATE}"; exit 0 ;;
  *) echo "gh version 2.0.0 (fake)"; exit 0 ;;
esac
`,
  { mode: 0o755 }
)
const { writeFakeClaude } = await import(pathToFileURL(path.join(REPO, "server/test/fake-claude.ts")).href)
const fake = writeFakeClaude(ROOT)

let server = null
const log = fs.openSync(path.join(ROOT, "server.log"), "a")
server = spawn(process.execPath, [path.join(REPO, "server/src/index.ts")], {
  cwd: path.join(REPO, "server"),
  detached: true,
  stdio: ["ignore", log, log],
  env: {
    HOME: path.join(ROOT, "home"),
    PATH: `${path.join(ROOT, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    CONTROL_PLANE_PORT: String(PORT),
    CONTROL_PLANE_HOME: path.join(ROOT, "data"),
    CLAUDE_BIN: fake,
    CLAUDE_CONFIG_DIR: path.join(ROOT, "home/.claude"),
  },
})
server.unref()
fs.writeFileSync(path.join(ROOT, "server.pid"), String(server.pid))
const stop = async () => {
  try { process.kill(server.pid, "SIGTERM") } catch {}
  for (let i = 0; i < 40; i++) {
    try { process.kill(server.pid, 0) } catch { return }
    await sleep(250)
  }
  try { process.kill(server.pid, "SIGKILL") } catch {}
}
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(BASE + "/api/health")).ok) break } catch {}
  await sleep(250)
}
const api = async (method, url, body) => {
  const res = await fetch(BASE + url, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`)
  return text ? JSON.parse(text) : null
}
const until = async (what, fn, ms = 30000) => {
  const t = Date.now()
  while (Date.now() - t < ms) {
    const v = await fn()
    if (v) return v
    await sleep(200)
  }
  throw new Error("Se esperaba: " + what)
}
const snap = () => api("GET", "/api/snapshot")
const events = async (sid) => (await api("GET", `/api/sessions/${sid}/events?limit=500`)).map((e) => e.event)
const idle = (sid) => until("sesión quieta", async () => (await snap()).sessions.find((s) => s.id === sid)?.status === "idle", 60000)
/** Una herramienta de control-plane por el MCP de la sesión (el Claude falso); devuelve lo que contestó. */
const tool = async (sid, name, input) => {
  const n = (await events(sid)).length
  await api("POST", `/api/sessions/${sid}/messages`, { text: `MCP ${name} ${JSON.stringify(input)}` })
  await until("turno de " + name, async () => (await events(sid)).length > n && (await snap()).sessions.find((s) => s.id === sid)?.status === "idle", 30000)
  const evs = await events(sid)
  const use = [...evs].reverse().find((e) => e.kind === "tool_use" && e.name === "mcp__control-plane__" + name)
  const res = use && evs.find((e) => e.kind === "tool_result" && e.toolUseId === use.id)
  return res ? String(res.content) : ""
}

let failed = 0
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "✔" : "✘"} ${name}${extra ? " · " + extra : ""}`)
  if (!ok) failed++
}

try {
  const demo = await api("POST", "/api/projects", { name: "demo-secretos", repoPath: path.join(ROOT, "repos/demo"), orchestratorName: "ORQ-DEMO", settings: { batchWindowSec: 1 } })
  const pid = demo.id
  const find = async (name) => (await snap()).sessions.find((s) => s.name === name)
  const orq = await find("ORQ-DEMO")
  const w = await api("POST", `/api/projects/${pid}/sessions`, { name: "W-API", role: "API" })
  for (const s of [orq, w]) { await api("POST", `/api/sessions/${s.id}/start`).catch(() => {}); await idle(s.id) }
  const pageOf = (s) => `/p/${pid}/s/${s.id}`
  const toasts = []
  const ws = new WebSocket(BASE.replace("http", "ws") + "/ws")
  ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.type === "toast") toasts.push(m) })

  const ask = async (who, input) => /sr_\w+/.exec(await tool(who.id, "request_secrets", input))?.[0]
  const okId = await ask(w, { title: "Claves de Stripe", why: "para cobrar", fields: [
    { key: "STRIPE_SECRET_KEY", label: "Clave secreta", targets: [{ kind: "env", path: ".env" }] },
    { key: "STRIPE_WEBHOOK_SECRET", label: "Secreto del webhook", optional: true, targets: [{ kind: "env", path: ".env" }] }] })
  const failId = await ask(orq, { title: "Token del registro de paquetes", fields: [{ key: "REGISTRY_TOKEN", targets: [{ kind: "command", command: "false", input: "stdin" }] }] })
  console.log("pedidos", okId, failId)
  check("el pedido nuevo avisa (toast tipo tarea, sin claves)", toasts.some((t) => t.event === "task" && /te pide datos/.test(t.title) && !JSON.stringify(t).includes("STRIPE_SECRET_KEY")))
  if (process.argv.includes("setup")) { console.log(`server en ${BASE} (pid ${server.pid}) · ${BASE}${pageOf(w)}`); process.exit(0) }

  for (const theme of ["light", "dark"]) {
    for (const width of [1440, 380]) {
      const t = await open({ base: BASE, width, height: width === 380 ? 760 : 900 })
      await t.goto("/", 800)
      await t.ev(`localStorage.removeItem("control-plane:floating-tasks-pinned"); 1`)
      await t.theme(theme)
      const tag = `${theme}-${width}`
      await t.goto(pageOf(w), 1800)
      await t.press("[data-floating-tasks-chip]", 600)
      check(`${tag}: el grupo «Datos para cargar» está con sus pedidos (el del proyecto, de las dos sesiones)`, await t.ev(`document.querySelectorAll('[data-floating-secrets] [data-secret-request-id]').length === 2`))
      check(`${tag}: las filas muestran las claves y nunca un campo para escribir`, await t.ev(`(() => { const g = document.querySelector('[data-floating-secrets]'); return g.textContent.includes("STRIPE_SECRET_KEY") && !g.querySelector("input, textarea") })()`))
      check(`${tag}: el chip está en alerta y cuenta los 2`, await t.ev(`(() => { const c = document.querySelector("[data-floating-tasks-chip]"); return c.dataset.tone === "attention" && c.textContent.includes("2") })()`))
      await t.shot(`${SHOTS}/${tag}-1-flotante.png`)
      await t.close()
    }
  }

  const t = await open({ base: BASE, width: 1440, height: 900 })
  await t.goto("/", 800)
  await t.theme("light")
  // La Bandeja
  await t.goto(pageOf(orq), 1800)
  await t.clickText("Bandeja", { within: "body" }).catch(() => {})
  await sleep(700)
  check("la Bandeja muestra «Datos para cargar» con los dos pedidos", await t.ev(`document.querySelectorAll('[role="dialog"] [data-secret-request-id]').length === 2`))
  await t.shot(`${SHOTS}/bandeja-1440.png`)
  // «Cargar» desde la Bandeja: lleva al chat de quien lo pidió y baja a la tarjeta
  await t.clickText("Cargar", { within: `[role="dialog"] [data-secret-request-id="${okId}"]` })
  await sleep(700)
  check("«Cargar» (Bandeja) lleva a la sesión del pedido", (await t.ev("location.pathname")) === pageOf(w))
  check("…y baja hasta la tarjeta y la resalta", await t.ev(`(() => { const el = document.getElementById("secret-request-${okId}"); if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && el.classList.contains("reveal-flash") })()`))
  await t.shot(`${SHOTS}/cargar-tarjeta.png`)
  // «Cargar» desde el panel flotante
  await t.goto(pageOf(orq), 1800)
  await t.press("[data-floating-tasks-chip]", 600)
  await t.clickText("Cargar", { within: `[data-floating-secrets] [data-secret-request-id="${okId}"]` })
  await sleep(1500)
  check("«Cargar» (panel) también lleva a la tarjeta", (await t.ev("location.pathname")) === pageOf(w) && (await t.ev(`!!document.getElementById("secret-request-${okId}")`)))

  // Un pedido que falla sigue; uno que sale bien desaparece
  await api("POST", `/api/secret-requests/${failId}/submit`, { values: { REGISTRY_TOKEN: "valor-de-prueba" } }).catch(() => {})
  await api("POST", `/api/secret-requests/${okId}/submit`, { values: { STRIPE_SECRET_KEY: "sk_test_prueba" } })
  await until("estados", async () => { const r = (await snap()).secretRequests; return r.find((x) => x.id === okId)?.status === "done" && r.find((x) => x.id === failId)?.status === "failed" }, 20000)
  await t.goto(pageOf(w), 1800)
  await t.press("[data-floating-tasks-chip]", 600)
  check("el pedido hecho desaparece del grupo y el que falló sigue (con su marca)", await t.ev(`(() => { const g = document.querySelector('[data-floating-secrets]'); return !!g && !g.querySelector('[data-secret-request-id="${okId}"]') && !!g.querySelector('[data-secret-request-id="${failId}"]') && /Falló/.test(g.textContent) })()`))
  await t.shot(`${SHOTS}/fallado-sigue.png`)
  await t.close()
  ws.close()
} catch (err) {
  console.error("✘", err instanceof Error ? err.stack : err)
  failed++
} finally {
  if (!keep) await stop()
  console.log(failed ? `${failed} fallas` : "todo bien", `· logs en ${path.join(ROOT, "server.log")}`)
  process.exit(failed ? 1 : 0)
}
