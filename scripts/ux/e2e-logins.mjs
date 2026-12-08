#!/usr/bin/env node
// Prueba de punta a punta de request_login y de las propuestas frenadas por un login, contra un server de
// verdad (otro puerto, otros datos, el Claude falso de los tests y un `gh` falso en el PATH cuyo estado
// maneja esta prueba). No toca el :4700, ~/.control-plane, ~/.claude ni los CLIs reales.
//   node scripts/ux/e2e-logins.mjs         # corre todo y muestra la tabla (tarda ~1 min: espera al sondeo de 30 s)
//   node scripts/ux/e2e-logins.mjs keep    # deja el server levantado al final (puerto CP_E2E_PORT, 4725)
// Datos y logs en ~/.cache/cp-ux/logins.
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { CACHE, REPO } from "./paths.mjs"

const ROOT = path.join(CACHE, "logins")
const PORT = Number(process.env.CP_E2E_PORT ?? 4725)
const BASE = `http://127.0.0.1:${PORT}`
const keep = process.argv.includes("keep")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

fs.rmSync(ROOT, { recursive: true, force: true })
for (const d of ["data", "home/.claude", "repos/demo", "bin"]) fs.mkdirSync(path.join(ROOT, d), { recursive: true })
// Un `gh` falso: "auth status" sale 0 si el archivo de estado dice ok; "auth login" lo deja en ok.
const GH_STATE = path.join(ROOT, "gh-state")
fs.writeFileSync(GH_STATE, "logged_out")
fs.writeFileSync(
  path.join(ROOT, "bin/gh"),
  `#!/bin/sh
case "$1 $2" in
  "auth status") if [ "$(cat "${GH_STATE}")" = "ok" ]; then echo "Logged in to github.com account fakeuser"; exit 0; else echo "You are not logged into any GitHub hosts"; exit 1; fi ;;
  "auth login") echo ok > "${GH_STATE}"; exit 0 ;;
  *) echo "gh version 2.0.0 (fake)"; exit 0 ;;
esac
`,
  { mode: 0o755 }
)
const setGh = (s) => fs.writeFileSync(GH_STATE, s)
const { writeFakeClaude } = await import(pathToFileURL(path.join(REPO, "server/test/fake-claude.ts")).href)
const fake = writeFakeClaude(ROOT)

let server = null
const launch = () => {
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
}
const stop = async () => {
  if (!server) return
  process.kill(server.pid, "SIGTERM")
  for (let i = 0; i < 60; i++) {
    try { process.kill(server.pid, 0) } catch { server = null; return }
    await sleep(250)
  }
  process.kill(server.pid, "SIGKILL")
  server = null
}
const waitUp = async () => {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + "/api/health")).ok) return } catch {}
    await sleep(250)
  }
  throw new Error("el server no levantó (mirá " + path.join(ROOT, "server.log") + ")")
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
const events = async (sid) => (await api("GET", `/api/sessions/${sid}/events?limit=500`)).map((e) => e.event)
const say = (sid, text) => api("POST", `/api/sessions/${sid}/messages`, { text })
const snap = () => api("GET", "/api/snapshot")
const idle = (sid) => until("sesión quieta " + sid, async () => (await snap()).sessions.find((s) => s.id === sid)?.status === "idle", 60000)
/** Una herramienta de control-plane por el MCP de la sesión; devuelve lo que contestó. */
const tool = async (sid, name, input) => {
  const n = (await events(sid)).length
  await say(sid, `MCP ${name} ${JSON.stringify(input)}`)
  await until("turno de " + name, async () => (await events(sid)).length > n && (await snap()).sessions.find((s) => s.id === sid)?.status === "idle", 30000)
  const evs = await events(sid)
  const use = [...evs].reverse().find((e) => e.kind === "tool_use" && e.name === "mcp__control-plane__" + name)
  const res = use && evs.find((e) => e.kind === "tool_result" && e.toolUseId === use.id)
  return res ? String(res.content) : ""
}
const notices = async (sid) => (await events(sid)).filter((e) => e.kind === "notice").map((e) => e.text)
const drafts = async () => (await snap()).drafts
const project = async (pid) => (await snap()).projects.find((p) => p.id === pid)

// Los avisos que llegan por el WS (el toast que ve la web y el que muestra el escritorio).
const toasts = []
const loginEvents = []
const draftEvents = []
const listen = () => {
  const ws = new WebSocket(BASE.replace("http", "ws") + "/ws")
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data)
    if (m.type === "toast") toasts.push(m)
    if (m.type === "login_request") loginEvents.push(m.request)
    if (m.type === "draft") draftEvents.push(m.draft)
  })
  return ws
}
let wsConn = null

const rows = []
const check = (n, what, ok, detail = "") => {
  rows.push({ n, what, ok, detail })
  console.log(`${ok ? "✅" : "❌"} ${n}. ${what}${detail ? " — " + detail : ""}`)
  if (!ok) process.exitCode = 1
}


try {
  launch()
  await waitUp()
  wsConn = listen()
  const demo = await api("POST", "/api/projects", { name: "Demo logins", repoPath: path.join(ROOT, "repos/demo"), orchestratorName: "ORQ-DEMO", settings: { batchWindowSec: 1 } })
  const pid = demo.id
  const find = async (name) => (await snap()).sessions.find((s) => s.name === name)
  const orq = await find("ORQ-DEMO")
  const wApi = await api("POST", `/api/projects/${pid}/sessions`, { name: "W-API", role: "API" })
  for (const s of [orq, wApi]) { await api("POST", `/api/sessions/${s.id}/start`).catch(() => {}); await idle(s.id) }

  // 1: validación (cli que no existe, credencial que no existe) y la herramienta nueva en el esquema.
  const bad = await tool(wApi.id, "request_login", { cli: "nope" })
  const bad2 = await tool(wApi.id, "request_login", { cli: "gh", credential: 4 })
  check(1, "request_login valida el CLI y la credencial", /no está en el catálogo/.test(bad) && /no tiene la credencial 4/.test(bad2), `${bad.slice(0, 50)} | ${bad2}`)

  // 2: un request_login con gh sin login llega al store: el pedido tiene su id, sale por el WS y está en el snapshot.
  const text = await tool(wApi.id, "request_login", { cli: "gh", why: "para publicar el PR" })
  const id = /lr_\w+/.exec(text)?.[0]
  const inSnap = id && (await snap()).loginRequests.find((r) => r.id === id)
  check(2, "request_login crea el pedido (id lr_, WS y snapshot)", Boolean(id) && inSnap?.status === "pending" && inSnap.state.name === "GitHub CLI" && inSnap.state.state === "logged_out" && loginEvents.some((r) => r.id === id), text.slice(0, 110))
  const again = await tool(orq.id, "request_login", { cli: "gh" })
  check(3, "otro pedido para lo mismo reusa el pendiente", new RegExp(`Ya hay un pedido de login para eso: ${id}`).test(again), again.slice(0, 100))

  // 4: una propuesta con needsLogin queda frenada, no sale sin force (409) y con force sí.
  const rBlocked = await tool(orq.id, "propose_prompt", { session: "W-API", title: "Abrir el PR", prompt: "Abrí el PR con gh", model: "sonnet", effort: "medium", needsLogin: [{ cli: "gh" }] })
  const dId = /d_\w+/.exec(rBlocked)?.[0]
  await until("la propuesta lista", async () => (await drafts()).find((d) => d.id === dId)?.state === "ready", 20000)
  const d1 = (await drafts()).find((d) => d.id === dId)
  check(4, "la propuesta con needsLogin queda frenada (blockedBy)", d1.blockedBy.length === 1 && d1.blockedBy[0].cli === "gh" && /Frenada/.test(rBlocked), rBlocked.slice(0, 120))
  const res409 = await fetch(BASE + `/api/drafts/${dId}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  const body409 = await res409.json()
  check(5, "enviar sin force es 409 blocked_by_login", res409.status === 409 && body409.code === "blocked_by_login" && /Falta loguear GitHub CLI/.test(body409.error), `${res409.status} ${body409.error}`)
  const forced = await api("POST", `/api/drafts/${dId}/send`, { force: true })
  check(6, "con force sale (sentBy user)", forced.state === "sent" && forced.sentBy === "user")
  await idle(wApi.id)

  // 7: AFK. La frenada se saltea; cuando el login queda en ok sale sola, sin que la orquestadora haga nada.
  await api("POST", `/api/projects/${pid}/afk`, { budgetUsd: 50 })
  const rAfk = await tool(orq.id, "propose_prompt", { session: "W-API", title: "Mergear el PR", prompt: "Mergeá el PR con gh", model: "sonnet", effort: "medium", needsLogin: [{ cli: "gh" }] })
  const aId = /d_\w+/.exec(rAfk)?.[0]
  await until("la propuesta lista", async () => (await drafts()).find((d) => d.id === aId)?.state === "ready", 20000)
  await sleep(2500)
  const waiting = (await drafts()).find((d) => d.id === aId)
  check(7, "en AFK la frenada espera (no sale sola)", waiting.state === "ready" && waiting.blockedBy.length === 1 && waiting.sentBy === null)
  // El usuario se loguea "por la terminal": solo cambia el estado del gh falso. El sondeo (30 s) lo ve.
  const t0 = Date.now()
  setGh("ok")
  const released = await until("la propuesta sale sola al liberarse", async () => (await drafts()).find((d) => d.id === aId && d.state === "sent"), 60000)
  check(8, "al loguearse sale sola por el camino del AFK", released.sentBy === "afk" && released.blockedBy.length === 0, `${Math.round((Date.now() - t0) / 1000)} s después`)
  const wsFree = draftEvents.filter((d) => d.id === aId).some((d) => d.state === "ready" && d.blockedBy.length === 0) || released.state === "sent"
  check(9, "el pedido de login se cierra (done), por el WS, y la sesión que lo pidió recibe el aviso", (await snap()).loginRequests.find((r) => r.id === id)?.status === "done" && loginEvents.some((r) => r.id === id && r.status === "done") && wsFree)
  await until("aviso en el chat de quien lo pidió", async () => (await notices(wApi.id)).some((t) => /Quedó logueado GitHub CLI/.test(t)), 20000).catch(() => {})
  const told = (await events(wApi.id)).some((e) => (e.kind === "user" || e.kind === "user_message" || e.kind === "notice") && /el pedido .* está listo|Quedó logueado/.test(JSON.stringify(e)))
  check(10, "la sesión se entera de que ya quedó logueado", told)

  // 11: ya logueado, request_login no crea nada.
  const noop = await tool(wApi.id, "request_login", { cli: "gh" })
  check(11, "ya logueado no crea nada", /ya está logueado como fakeuser/.test(noop), noop)
  await api("DELETE", `/api/projects/${pid}/afk`).catch(() => {})
} catch (err) {
  console.error("❌", err instanceof Error ? err.stack : err)
  process.exitCode = 1
} finally {
  wsConn?.close()
  if (!keep) await stop()
  console.log(`\n${rows.filter((r) => r.ok).length}/${rows.length} ok. Logs: ${path.join(ROOT, "server.log")}`)
}
