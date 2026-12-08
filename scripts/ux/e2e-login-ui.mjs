#!/usr/bin/env node
// Prueba de la web de request_login y de las propuestas frenadas por un login: un server de verdad (otro puerto, otros datos, el Claude
// falso de los tests y un `gh` falso cuyo estado maneja esta prueba) y el navegador headless del banco. No toca el :4700, ~/.control-plane,
// ~/.claude ni los CLIs reales. Capturas en ~/.cache/cp-ux/login-ui/shots.
//   env -u NODE_ENV npm run build -w web
//   CP_UX_HOME=~/.cache/cp-ux/login-ui node scripts/ux/ux.mjs browser     # el navegador (CDP :9340)
//   CP_UX_HOME=~/.cache/cp-ux/login-ui node scripts/ux/e2e-login-ui.mjs   # CP_E2E_PORT (4741 por defecto)
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { open, sleep } from "./cdp.mjs"
import { CACHE, REPO } from "./paths.mjs"

const ROOT = path.join(CACHE, "login-ui")
const PORT = Number(process.env.CP_E2E_PORT ?? 4741)
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = path.join(ROOT, "shots")
const keep = process.argv.includes("keep") || process.argv.includes("setup")
const setupOnly = process.argv.includes("setup")

fs.rmSync(ROOT, { recursive: true, force: true })
for (const d of ["data", "home/.claude", "repos/demo", "bin", "shots"]) fs.mkdirSync(path.join(ROOT, d), { recursive: true })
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
  const demo = await api("POST", "/api/projects", { name: "demo-logins", repoPath: path.join(ROOT, "repos/demo"), orchestratorName: "ORQ-DEMO", settings: { batchWindowSec: 1 } })
  const pid = demo.id
  const find = async (name) => (await snap()).sessions.find((s) => s.name === name)
  const orq = await find("ORQ-DEMO")
  const w = await api("POST", `/api/projects/${pid}/sessions`, { name: "W-API", role: "API" })
  for (const s of [orq, w]) { await api("POST", `/api/sessions/${s.id}/start`).catch(() => {}); await idle(s.id) }
  const pageOf = (s) => `/p/${pid}/s/${s.id}`

  // Los datos de la prueba: un pedido de login, dos propuestas frenadas (una se manda igual, la otra espera) y un plan frenado.
  const text = await tool(w.id, "request_login", { cli: "gh", why: "para publicar el PR de la migración" })
  const lr = /lr_\w+/.exec(text)[0]
  // La cuenta de Claude Code: el pedido y una propuesta frenada por ese login (el botón es el de TRAY: AccountLogin)
  const lrClaude = /lr_\w+/.exec(await tool(w.id, "request_login", { cli: "claude", why: "la cuenta perdió el login" }))?.[0]
  const dClaude = /d_\w+/.exec(await tool(orq.id, "propose_prompt", { session: "W-API", title: "Seguir con Claude Code", prompt: "Seguí", model: "sonnet", effort: "medium", needsLogin: [{ cli: "claude" }] }))?.[0]
  const mk = async (title) => /d_\w+/.exec(await tool(orq.id, "propose_prompt", { session: "W-API", title, prompt: `${title}: abrí el PR con gh y avisame.`, model: "sonnet", effort: "medium", needsLogin: [{ cli: "gh" }] }))[0]
  const dSend = await mk("Abrir el PR (se manda igual)")
  const dWait = await mk("Abrir el segundo PR (espera el login)")
  const plan = await tool(orq.id, "propose_plan", {
    session: "W-API", title: "Plan con login", steps: [{ title: "Paso 1", prompt: "Abrí el PR con gh", model: "sonnet", effort: "medium" }, { title: "Paso 2", prompt: "Mergealo", model: "sonnet", effort: "medium" }], needsLogin: [{ cli: "gh" }],
  })
  // Un CLI que no está instalado: la propuesta queda frenada y lo dice (no hay a qué loguearse todavía)
  const dNoInst = /d_\w+/.exec(await tool(orq.id, "propose_prompt", { session: "W-API", title: "Desplegar con gcloud", prompt: "Desplegá con gcloud", model: "sonnet", effort: "medium", needsLogin: [{ cli: "gcloud" }] }))?.[0]
  const dPlan = /d_\w+/.exec(plan)?.[0]
  await until("las propuestas listas", async () => (await snap()).drafts.filter((d) => d.state === "ready").length >= (dPlan ? 5 : 4), 30000)
  console.log("pedido", lr, "· propuestas", dSend, dWait, dPlan ?? "(sin plan)")

  // `setup`: solo deja los datos (pedido pendiente y propuestas frenadas) y el server levantado, para mirarlo a mano o en WebKitGTK.
  if (setupOnly) {
    console.log(`server en ${BASE} (pid ${server.pid}) · chat del pedido ${BASE}${pageOf(w)} · orquestadora ${BASE}${pageOf(orq)}`)
    process.exit(0)
  }

  // ---- Capturas del estado pendiente: 1440 / 900 / 380, claro y oscuro
  for (const theme of ["light", "dark"]) {
    for (const width of [1440, 900, 380]) {
      const t = await open({ base: BASE, width, height: width === 380 ? 760 : 900 })
      await t.goto("/", 800)
      await t.ev(`localStorage.removeItem("control-plane:floating-tasks-pinned"); 1`)
      await t.theme(theme)
      const tag = `${theme}-${width}`
      await t.goto(pageOf(w), 1800)
      check(`${tag}: la tarjeta del pedido está en el chat`, await t.ev(`!!document.querySelector('[data-login-request-id="${lr}"][data-login-request-status="pending"] button')`))
      await t.ev(`document.querySelector('[data-login-request-id="${lr}"]').scrollIntoView({ block: "center" }); 1`)
      await sleep(300)
      await t.shot(`${SHOTS}/${tag}-1-pedido.png`)
      if (lrClaude) {
        check(`${tag}: el pedido de la cuenta de Claude Code trae su botón`, await t.ev(`!!document.querySelector('[data-login-request-id="${lrClaude}"][data-login-request-status="pending"] [data-login-account] button')`))
        await t.ev(`document.querySelector('[data-login-request-id="${lrClaude}"]').scrollIntoView({ block: "center" }); 1`)
        await sleep(300)
        await t.shot(`${SHOTS}/${tag}-1b-pedido-claude.png`)
      }
      // Las tareas flotantes: el chip suma el pedido y el grupo va arriba
      await t.press("[data-floating-tasks-chip]", 600)
      check(`${tag}: el grupo «Logins pendientes» está en las tareas flotantes`, await t.ev(`!!document.querySelector('[data-floating-logins] [data-login-request-id="${lr}"]')`))
      await t.shot(`${SHOTS}/${tag}-2-flotante.png`)
      await t.goto(pageOf(orq), 1800)
      check(`${tag}: la propuesta frenada dice qué falta y no se puede enviar`, await t.ev(`(() => { const a = document.querySelector('[data-draft-id="${dWait}"]'); const b = [...a.querySelectorAll("button")].find(x => x.textContent.trim() === "Enviar"); return !!a.querySelector("[data-draft-blocked]") && b && b.disabled })()`))
      await t.ev(`document.querySelector('[data-draft-id="${dWait}"]').scrollIntoView({ block: "center" }); 1`)
      await sleep(300)
      await t.shot(`${SHOTS}/${tag}-3-propuesta-frenada.png`)
      if (dClaude) {
        check(`${tag}: la propuesta frenada por Claude Code trae su botón`, await t.ev(`!!document.querySelector('[data-draft-id="${dClaude}"] [data-draft-blocked] [data-login-account] button')`))
        await t.ev(`document.querySelector('[data-draft-id="${dClaude}"]').scrollIntoView({ block: "center" }); 1`)
        await sleep(300)
        await t.shot(`${SHOTS}/${tag}-3c-propuesta-claude.png`)
      }
      if (dNoInst) {
        check(`${tag}: un CLI sin instalar se dice en la marca`, await t.ev(`/no instalado/i.test(document.querySelector('[data-draft-id="${dNoInst}"] [data-draft-blocked]')?.textContent ?? "")`))
      }
      if (dPlan) {
        check(`${tag}: el plan frenado dice qué falta y no se puede enviar`, await t.ev(`(() => { const a = document.querySelector('[data-draft-id="${dPlan}"]'); const b = [...a.querySelectorAll("button")].find(x => /^Enviar plan/.test(x.textContent.trim())); return !!a.querySelector("[data-draft-blocked]") && b && b.disabled })()`))
        await t.ev(`document.querySelector('[data-draft-id="${dPlan}"]').scrollIntoView({ block: "center" }); 1`)
        await sleep(300)
        await t.shot(`${SHOTS}/${tag}-4-plan-frenado.png`)
      }
      if (width === 1440 && theme === "light") {
        await t.hover(`[data-draft-id="${dWait}"] span[tabindex="0"]`, 700)
        await t.shot(`${SHOTS}/${tag}-3b-tooltip.png`)
      }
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
  check("la Bandeja muestra «Logins pendientes»", await t.ev(`!!document.querySelector('[role="dialog"] [data-login-request-id="${lr}"]')`))
  await t.shot(`${SHOTS}/bandeja-1440.png`)
  await t.escape()

  // Enviar igual (con confirmación)
  await t.goto(pageOf(orq), 1800)
  await t.ev(`document.querySelector('[data-draft-id="${dSend}"]').scrollIntoView({ block: "center" }); 1`)
  await t.clickText("Enviar igual", { within: `[data-draft-id="${dSend}"]` })
  await sleep(500)
  await t.shot(`${SHOTS}/enviar-igual-confirmacion.png`)
  await t.clickText("Enviar igual", { within: '[role="alertdialog"]' })
  await until("enviada igual", async () => (await snap()).drafts.find((d) => d.id === dSend)?.state === "sent", 15000).catch(() => null)
  const sent = (await snap()).drafts.find((d) => d.id === dSend)
  check("«Enviar igual» manda la propuesta (force)", sent?.state === "sent" && sent.sentBy === "user")
  await t.shot(`${SHOTS}/enviar-igual-enviada.png`)

  // Un 409: enviar sin force desde el server, para ver el toast que arma la web (otro dispositivo o carrera)
  const r409 = await fetch(BASE + `/api/drafts/${dWait}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  check("sin force, 409 blocked_by_login (lo que la web traduce a un toast claro)", r409.status === 409 && (await r409.json()).code === "blocked_by_login")

  // Un pedido nuevo con la página abierta: avisa (toast) y aparece en el chat
  await t.goto(pageOf(w), 1800)
  const lr2Text = await tool(w.id, "request_login", { cli: "gh", credential: 0, why: "otro, de prueba" })
  check("el mismo login reusa el pedido (no avisa de nuevo)", new RegExp(lr).test(lr2Text))

  // Loguear desde la tarjeta: el gh falso tarda 2 s y queda en ok; la tarjeta pasa sola a «Logueado» y la propuesta se libera
  await t.ev(`document.querySelector('[data-login-request-id="${lr}"]').scrollIntoView({ block: "center" }); 1`)
  // Otra pestaña con el chat de la orquestadora, para ver cómo se libera la propuesta en vivo
  const t2 = await open({ base: BASE, width: 1440, height: 900 })
  await t2.goto(pageOf(orq), 1800)
  await t2.ev(`document.querySelector('[data-draft-id="${dWait}"]').scrollIntoView({ block: "center" }); 1`)
  await t.clickText("Loguear gh", { within: `[data-login-request-id="${lr}"]` })
  await sleep(800)
  await t.shot(`${SHOTS}/login-en-curso.png`)
  let sawReleased = false
  const watch = until("la propuesta se libera en vivo", async () => {
    if (await t2.ev(`!!document.querySelector('[data-draft-id="${dWait}"] [data-draft-released]')`)) {
      sawReleased = true
      await t2.shot(`${SHOTS}/propuesta-liberada-en-vivo.png`)
      return true
    }
    return false
  }, 90000).catch(() => false)
  const done = await until("la tarjeta pasa a Logueado", async () => t.ev(`document.querySelector('[data-login-request-id="${lr}"]')?.getAttribute("data-login-request-status") === "done"`), 90000).catch(() => false)
  check("al loguearse, la tarjeta pasa sola a «Logueado»", !!done)
  await t.shot(`${SHOTS}/login-hecho.png`)
  await watch
  check("la propuesta abierta muestra «Liberada» un rato al liberarse", sawReleased)
  await t2.close()
  await t.goto(pageOf(orq), 1800)
  const free = await until("la propuesta se libera", async () => (await snap()).drafts.find((d) => d.id === dWait)?.blockedBy.length === 0, 60000).catch(() => false)
  check("la propuesta frenada se libera sola", !!free)
  await t.ev(`document.querySelector('[data-draft-id="${dWait}"]').scrollIntoView({ block: "center" }); 1`)
  check("…y vuelve a la normalidad (Enviar habilitado, sin marca)", await t.ev(`(() => { const a = document.querySelector('[data-draft-id="${dWait}"]'); const b = [...a.querySelectorAll("button")].find(x => x.textContent.trim() === "Enviar"); return !a.querySelector("[data-draft-blocked]") && b && !b.disabled })()`))
  await t.shot(`${SHOTS}/propuesta-liberada.png`)

  // Descartar un pedido
  await api("POST", "/api/projects/" + pid + "/noop").catch(() => {})
  fs.writeFileSync(GH_STATE, "logged_out")
  await until("el sondeo ve el logout", async () => (await snap()).loginRequests.length >= 1, 5000)
  const lr3Text = await tool(w.id, "request_login", { cli: "gh", why: "para descartar" })
  const lr3 = /lr_\w+/.exec(lr3Text)?.[0]
  await t.goto(pageOf(w), 1800)
  await t.ev(`document.querySelector('[data-login-request-id="${lr3}"]')?.scrollIntoView({ block: "center" }); 1`)
  await t.clickText("Ya no hace falta", { within: `[data-login-request-id="${lr3}"]` })
  await sleep(800)
  check("«Ya no hace falta» descarta el pedido", (await snap()).loginRequests.find((r) => r.id === lr3)?.status === "dismissed" && (await t.ev(`document.querySelector('[data-login-request-id="${lr3}"]')?.getAttribute("data-login-request-status")`)) === "dismissed")
  await t.shot(`${SHOTS}/descartado.png`)
  await t.close()
} catch (err) {
  console.error("✘", err instanceof Error ? err.stack : err)
  failed++
} finally {
  if (!keep) await stop()
  console.log(failed ? `${failed} fallas` : "todo bien", `· logs en ${path.join(ROOT, "server.log")}`)
  process.exit(failed ? 1 : 0)
}
