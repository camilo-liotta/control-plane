#!/usr/bin/env node
// Prueba de punta a punta de «Reautenticar Claude Code desde control-plane» contra un server de verdad (otro puerto, otros datos,
// el Claude falso de los tests con FAKE_AUTH=1 y su comando SINLOGIN). No toca el :4700, ~/.control-plane ni ~/.claude, y nunca
// corre el `claude auth login` de verdad: el falso imprime lo mismo y acepta cualquier código.
//   node scripts/ux/e2e-login.mjs            # corre todo, saca capturas y muestra la tabla
//   node scripts/ux/e2e-login.mjs keep       # deja el server levantado al final (puerto CP_E2E_PORT, 4734)
//   node scripts/ux/e2e-login.mjs nocap      # sin capturas (no necesita el navegador del banco)
// Datos, logs y capturas en ~/.cache/cp-ux/login. Necesita `npm run build -w web`. El server corre con
// CONTROL_PLANE_LIMIT_FAST=1: el barrido del login es de décimas de segundo en lugar de 30 s.
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { CACHE, REPO } from "./paths.mjs"

const ROOT = path.join(CACHE, "login")
const PORT = Number(process.env.CP_E2E_PORT ?? 4734)
const BASE = `http://127.0.0.1:${PORT}`
const keep = process.argv.includes("keep")
const captures = !process.argv.includes("nocap")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CONFIG = path.join(ROOT, "home/.claude")

fs.rmSync(ROOT, { recursive: true, force: true })
for (const d of ["data", "home/.claude", "repos/demo"]) fs.mkdirSync(path.join(ROOT, d), { recursive: true })
fs.writeFileSync(path.join(CONFIG, ".credentials.json"), "{}")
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
      PATH: process.env.PATH,
      CONTROL_PLANE_PORT: String(PORT),
      CONTROL_PLANE_HOME: path.join(ROOT, "data"),
      CLAUDE_BIN: fake,
      CLAUDE_CONFIG_DIR: CONFIG,
      FAKE_AUTH: "1",
      FAKE_LOG_INPUT: path.join(ROOT, "inputs.log"),
      CONTROL_PLANE_LIMIT_FAST: "1",
      BROWSER: "true",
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
const say = (sid, text) => api("POST", `/api/sessions/${sid}/messages`, { text })
const snap = () => api("GET", "/api/snapshot")
const sess = async (id) => (await snap()).sessions.find((s) => s.id === id)
const account = async () => (await snap()).accounts[0]
const idle = (sid) => until("sesión quieta " + sid, async () => (await sess(sid))?.status === "idle", 60000)
const events = async (sid) => (await api("GET", `/api/sessions/${sid}/events?limit=500`)).map((e) => e.event)

const toasts = []
const listen = () => {
  const ws = new WebSocket(BASE.replace("http", "ws") + "/ws")
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data)
    if (m.type === "toast") toasts.push(m)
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

const LOG = path.join(ROOT, "inputs.log")
const inputs = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
const conts = () => inputs().filter((t) => t.includes("Volvió el login de Claude Code"))

const shots = []
let cdp = null
/** Capturas (claro y oscuro) a los tres anchos con el navegador del banco. `before` prepara la pantalla antes de sacarla. */
const shoot = async (name, route, { widths = [1440], before } = {}) => {
  if (!captures) return
  try {
    cdp ??= await import(pathToFileURL(path.join(REPO, "scripts/ux/cdp.mjs")).href)
    for (const width of widths) {
      for (const theme of ["light", "dark"]) {
        const t = await cdp.open({ base: BASE, width, height: width < 600 ? 800 : 900 })
        try {
          await t.goto(route)
          await t.theme(theme)
          if (before) await before(t)
          const file = path.join(ROOT, `${name}--${theme}-${width}.png`)
          await t.shot(file)
          shots.push(file)
        } finally {
          await t.close()
        }
      }
    }
  } catch (err) {
    console.log("⚠️  sin captura " + name + ": " + (err instanceof Error ? err.message : err))
  }
}

try {
  launch()
  await waitUp()
  wsConn = listen()
  const demo = await api("POST", "/api/projects", { name: "Demo login", repoPath: path.join(ROOT, "repos/demo"), orchestratorName: "ORQ-DEMO", settings: { batchWindowSec: 2 } })
  const pid = demo.id
  const wA = await api("POST", `/api/projects/${pid}/sessions`, { name: "W-API", role: "API" })
  const wB = await api("POST", `/api/projects/${pid}/sessions`, { name: "W-QUIETA", role: "Web" })
  for (const s of [wA, wB]) { await api("POST", `/api/sessions/${s.id}/start`).catch(() => {}); await idle(s.id) }
  const sessionUrl = `/p/${pid}/s/${wA.id}`

  // 1: la sesión pierde el login a mitad de camino.
  await say(wA.id, "SINLOGIN trabajá en algo")
  await until("la cuenta quedó vencida", async () => (await account()).auth?.expired, 20000)
  const acc1 = await account()
  const sA = await until("la sesión quedó frenada por el login", async () => (await sess(wA.id)).loginLost, 10000).then(() => sess(wA.id))
  check(1, "un turno termina con el error de autenticación: la cuenta queda vencida (aunque `auth status` diga que sí) y la sesión frenada", acc1.auth.loggedIn === true && /Failed to authenticate/.test(acc1.auth.expired.message) && sA.loginLost.interrupted && sA.loginLost.willResume, acc1.auth.expired.message)
  check("1b", "…las demás sesiones no se marcan y hay un solo aviso de login perdido", (await sess(wB.id)).loginLost === null && toasts.filter((t) => /perdió el login/.test(t.title)).length === 1, toasts.map((t) => t.title).join(" | "))
  const before = inputs().length
  await sleep(2500)
  check("1c", "no hay reintentos en bucle: con `auth status` loggedIn y sin credenciales nuevas no se manda nada", inputs().length === before && (await account()).auth.expired !== undefined, `${before} mensajes antes y después`)

  await shoot("sesion-sin-login", sessionUrl, { widths: [1440, 900, 380] })
  await shoot("cuentas-sin-login", "/", {
    widths: [1440, 900, 380],
    before: async (t) => {
      await t.ev(`localStorage.getItem("x"); 1`)
      const open = (await t.ev(`[...document.querySelectorAll("button")].some(b => /Claude Code perdió el login/.test(b.textContent))`))
      if (open) await t.clickText("Claude Code perdió el login", { wait: 900 })
    },
  })

  // 2: reautenticar desde el cartel de la sesión: el botón arranca el job, sale el link y el código se pega ahí.
  if (captures) {
    cdp ??= await import(pathToFileURL(path.join(REPO, "scripts/ux/cdp.mjs")).href)
    // Las capturas del login en curso se sacan a 380 y 900 px, claro y oscuro, con el mismo job (se corta y se vuelve a arrancar);
    // la última pasada, a 1440 px, pega el código en el campo y termina el login desde la web.
    const passes = [[380, "dark"], [380, "light"], [900, "dark"], [900, "light"], [1440, "dark"], [1440, "light"]]
    for (const [width, theme] of passes) {
      const last = width === 1440 && theme === "light"
      const t = await cdp.open({ base: BASE, width, height: width < 600 ? 800 : 900 })
      try {
        await t.goto(sessionUrl)
        await t.theme(theme)
        await t.clickText("Reautenticar", { within: "[data-login-lost]", wait: 1500 })
        const link = await t.ev(`!![...document.querySelectorAll("[data-login-lost] a")].find(a => /claude\\.ai\\/oauth/.test(a.href))`)
        if (last) check(2, "«Reautenticar» en el cartel de la sesión: aparece el link de OAuth entero y el campo del código", link === true)
        const file = path.join(ROOT, `login-en-curso--${theme}-${width}.png`)
        await t.shot(file)
        shots.push(file)
        if (last) {
          await t.ev(`(() => { const i = document.querySelector("[data-login-lost] input"); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(i, "codigo-de-prueba#estado"); i.dispatchEvent(new Event("input", { bubbles: true })); return 1 })()`)
          await t.clickText("Enviar", { within: "[data-login-lost]", wait: 800 })
        } else {
          await t.clickText("Cortar", { within: "[data-login-lost]", wait: 800 })
        }
      } finally {
        await t.close()
      }
    }
  } else {
    const job = await api("POST", `/api/accounts/${acc1.id}/login`)
    await until("el link", async () => (await api("GET", `/api/clis/jobs/${job.id}`)).urls.length)
    await api("POST", `/api/clis/jobs/${job.id}/input`, { text: "codigo-de-prueba#estado" })
  }
  await until("la cuenta volvió", async () => !(await account()).auth?.expired, 20000)
  await until("la sesión siguió", async () => conts().length === 1 && (await sess(wA.id)).loginLost === null, 20000)
  const jobs = (await api("GET", "/api/clis")).jobs.filter((j) => j.cliId === "claude")
  check(3, "el código pegado termina el login: la cuenta vuelve y la sesión sigue sola, una vez", jobs.at(-1)?.status === "done" && jobs.at(-1)?.accountId === acc1.id && conts().length === 1, conts()[0]?.slice(0, 60))
  const evs = await events(wA.id)
  check("3b", "…con un aviso en el chat (no un mensaje del usuario) y un toast de que volvió", evs.some((e) => e.kind === "notice" && /Volvió el login de Claude Code/.test(e.text)) && !evs.some((e) => e.kind === "user" && e.text.includes("Volvió el login")) && toasts.some((t) => /^Volvió el login de/.test(t.title)))
  await idle(wA.id)
  await sleep(1500)
  check("3c", "…y no vuelve a mandar nada ni a marcarla", conts().length === 1 && (await sess(wA.id)).loginLost === null && !(await account()).auth?.expired)

  // 4: el login vuelve desde una terminal (el archivo de credenciales cambia): lo detecta el barrido.
  await say(wA.id, "SINLOGIN otra vez")
  await until("vencida de nuevo", async () => (await account()).auth?.expired, 20000)
  fs.rmSync(path.join(CONFIG, "fake-nologin"), { force: true })
  fs.writeFileSync(path.join(CONFIG, ".credentials.json"), '{"terminal":1}')
  const later = new Date(Date.now() + 5000)
  fs.utimesSync(path.join(CONFIG, ".credentials.json"), later, later)
  await until("volvió sin tocar nada en la web", async () => !(await account()).auth?.expired && conts().length === 2, 20000)
  check(4, "un login hecho desde una terminal se detecta solo (el archivo de credenciales cambió) y la sesión sigue", conts().length === 2)
  await idle(wA.id)

  // 5: «Retomar solas» apagado: vuelve el login pero no se le pide seguir.
  await api("PATCH", "/api/settings", { resumeOnRenewal: false })
  await say(wA.id, "SINLOGIN sin retomar")
  await until("vencida", async () => (await account()).auth?.expired, 20000)
  const noResume = (await sess(wA.id)).loginLost
  fs.rmSync(path.join(CONFIG, "fake-nologin"), { force: true })
  const later2 = new Date(Date.now() + 10000)
  fs.writeFileSync(path.join(CONFIG, ".credentials.json"), '{"terminal":2}')
  fs.utimesSync(path.join(CONFIG, ".credentials.json"), later2, later2)
  await until("volvió", async () => !(await account()).auth?.expired && (await sess(wA.id)).loginLost === null, 20000)
  await sleep(1200)
  check(5, "con «Retomar solas» apagado el login vuelve pero la sesión no sigue sola", noResume.willResume === false && conts().length === 2, `continuaciones: ${conts().length}`)
  await api("PATCH", "/api/settings", { resumeOnRenewal: true })

  // 6: el server se apaga con la cuenta vencida: al levantar, sigue vencida y se retoma cuando vuelve.
  await say(wA.id, "SINLOGIN antes de apagar")
  await until("vencida", async () => (await account()).auth?.expired, 20000)
  await stop()
  launch()
  await waitUp()
  wsConn = listen()
  const acc6 = await until("la cuenta sigue vencida al levantar", async () => (await account()).auth?.expired, 20000).then(account)
  fs.rmSync(path.join(CONFIG, "fake-nologin"), { force: true })
  const later3 = new Date(Date.now() + 15000)
  fs.writeFileSync(path.join(CONFIG, ".credentials.json"), '{"terminal":3}')
  fs.utimesSync(path.join(CONFIG, ".credentials.json"), later3, later3)
  await until("se retomó tras el reinicio", async () => conts().length === 3 && !(await account()).auth?.expired, 30000)
  check(6, "el server se reinicia con la cuenta vencida: sigue vencida y, cuando vuelve el login, la sesión sigue", Boolean(acc6.auth.expired) && conts().length === 3)

  console.log("\n| # | Qué | Resultado |\n|---|---|---|")
  for (const r of rows) console.log(`| ${r.n} | ${r.what} | ${r.ok ? "✅" : "❌"} |`)
  if (shots.length) console.log("\nCapturas:\n" + shots.map((s) => "- " + s).join("\n"))
} catch (err) {
  console.error("❌ " + (err instanceof Error ? err.message : err))
  process.exitCode = 1
} finally {
  try { wsConn?.close() } catch {}
  if (keep && process.exitCode !== 1) console.log(`\nServer levantado: ${BASE} (pid ${server?.pid}). Datos: ${ROOT}. Para bajarlo: kill ${server?.pid}`)
  else await stop()
}
