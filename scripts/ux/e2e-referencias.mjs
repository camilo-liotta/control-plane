#!/usr/bin/env node
// Prueba de las referencias `[título](cp:id)` y los ids sueltos: se dibujan con el título vivo y un clic lleva a lo que nombran. Un server de verdad (otro puerto, otros datos, el Claude
// falso de los tests y un `gh` falso cuyo estado maneja esta prueba) y el navegador headless del banco. No toca el :4700, ~/.control-plane,
// ~/.claude ni los CLIs reales. Capturas en ~/.cache/cp-ux/referencias.
//   env -u NODE_ENV npm run build -w web
//   CP_UX_HOME=~/.cache/cp-ux/referencias node scripts/ux/ux.mjs browser     # el navegador (CDP :9340)
//   CP_UX_HOME=~/.cache/cp-ux/referencias node scripts/ux/e2e-referencias.mjs   # CP_E2E_PORT (4743 por defecto)
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { open, sleep } from "./cdp.mjs"
import { CACHE, REPO } from "./paths.mjs"

const ROOT = path.join(CACHE, "run")
const PORT = Number(process.env.CP_E2E_PORT ?? 4743)
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = path.join(CACHE, "shots")
const keep = process.argv.includes("keep") || process.argv.includes("setup")
const setupOnly = process.argv.includes("setup")

fs.rmSync(ROOT, { recursive: true, force: true })
fs.mkdirSync(SHOTS, { recursive: true })
for (const d of ["data", "home/.claude", "repos/demo", "repos/otro", "bin"]) fs.mkdirSync(path.join(ROOT, d), { recursive: true })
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
// El Claude falso del banco (el de los tests más ECO, DEMO…): arma ~/.cache/cp-ux/referencias/claude.mjs.
const fake = execFileSync(process.execPath, [path.join(REPO, "scripts/ux/fake-claude.mjs")], { env: { ...process.env, CP_UX_HOME: CACHE }, encoding: "utf8" }).trim().split("\n").at(-1)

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
  const A = await api("POST", "/api/projects", { name: "demo-referencias", repoPath: path.join(ROOT, "repos/demo"), orchestratorName: "ORQ-DEMO", settings: { batchWindowSec: 1 } })
  const B = await api("POST", "/api/projects", { name: "otro-proyecto", repoPath: path.join(ROOT, "repos/otro"), orchestratorName: "ORQ-OTRO", settings: { batchWindowSec: 1 } })
  const find = async (name) => (await snap()).sessions.find((s) => s.name === name)
  const orq = await find("ORQ-DEMO")
  const w = await api("POST", `/api/projects/${A.id}/sessions`, { name: "W-API", role: "API" })
  for (const s of [orq, w]) { await api("POST", `/api/sessions/${s.id}/start`).catch(() => {}); await idle(s.id) }
  const pageOf = (s) => `/p/${s.projectId}/s/${s.id}`
  const evCount = async (sid) => (await events(sid)).length
  const say = async (sid, text) => {
    const n = await evCount(sid)
    await api("POST", `/api/sessions/${sid}/messages`, { text })
    await until("turno", async () => (await evCount(sid)) >= n + 2 && (await snap()).sessions.find((s) => s.id === sid)?.status === "idle", 30000)
  }

  // ---- Los datos: una propuesta vieja (queda más atrás de lo que se carga), 330 eventos después, y todo lo demás
  const draftId = async (text) => /d_\w+/.exec(text)?.[0]
  const dOld = await draftId(await tool(orq.id, "propose_prompt", { session: "W-API", title: "Propuesta vieja que hay que cargar", prompt: "Hacé algo", model: "sonnet", effort: "medium" }))
  await until("la vieja lista", async () => (await snap()).drafts.find((d) => d.id === dOld)?.state === "ready", 20000)
  console.log("llenando el chat de la orquestadora (≈110 turnos)…")
  for (let i = 0; i < 110; i++) await say(orq.id, `ECO relleno ${i}`)
  const dRecent = await draftId(await tool(orq.id, "propose_prompt", { session: "W-API", title: "Propuesta reciente", prompt: "Hacé otra cosa", model: "sonnet", effort: "medium" }))
  const dPlan = await draftId(await tool(orq.id, "propose_plan", { session: "W-API", title: "Plan de varios pasos", steps: [{ title: "Paso 1", prompt: "Uno", model: "sonnet", effort: "medium" }, { title: "Paso 2", prompt: "Dos", model: "sonnet", effort: "medium" }] }))
  await until("las listas", async () => (await snap()).drafts.filter((d) => [dRecent, dPlan].includes(d.id) && d.state === "ready").length === 2, 30000)
  const task = (projectId, body) => api("POST", `/api/projects/${projectId}/tasks`, body)
  const tOpen = (await task(A.id, { title: "Probar la transparencia en la Mac", steps: ["`echo hola`", "Mirar el borde de la ventana"], why: "Para cerrar la v0.11" })).id
  const tDone = (await task(A.id, { title: "Subir el certificado", steps: ["Subirlo"] })).id
  await api("PATCH", `/api/tasks/${tDone}`, { status: "done" })
  const tOther = (await task(B.id, { title: "Cargar el diccionario", steps: ["Cargarlo"] })).id
  const lr = /lr_\w+/.exec(await tool(w.id, "request_login", { cli: "gh", why: "para publicar el PR" }))?.[0]
  const sr = /sr_\w+/.exec(await tool(w.id, "request_secrets", { title: "Claves de Stripe", fields: [{ key: "STRIPE_SECRET_KEY", targets: [{ kind: "env", path: ".env" }] }] }))?.[0]
  console.log({ dOld, dRecent, dPlan, tOpen, tDone, tOther, lr, sr })
  const msg =
    `Referencias: [título viejo](cp:${dRecent}), el plan [otro título](cp:${dPlan}), la tarea [x](cp:${tOpen}), una hecha [y](cp:${tDone}), otra de otro proyecto [z](cp:${tOther}), el login [l](cp:${lr}) y los datos [s](cp:${sr}).\n\n` +
    `Ids sueltos: **${tOpen}**, \`${dRecent}\` y ${dOld}.\n\nQue no existen: d_zzzzzzzz1 y [roto](cp:t_noexiste99).\n\n\`\`\`\nbloque con ${tOpen} y [a](cp:${dRecent})\n\`\`\``
  await say(orq.id, "ECO " + msg)

  // ---- helpers de navegador
  const refIn = (t, id) => t.ev(`(() => { document.querySelectorAll("[data-e2e]").forEach((e) => e.removeAttribute("data-e2e")); const m = [...document.querySelectorAll(".md")].find((m) => m.textContent.startsWith("Referencias")); const el = m && [...m.querySelectorAll('[data-ref-id="${id}"]')].at(0); if (!el) return false; el.setAttribute("data-e2e", "1"); return true })()`)
  // Un clic real (eventos de puntero) en la referencia. Sin scrollIntoView(block: center): eso puede desplazar el marco de la app (overflow: hidden).
  const click = async (t, id) => {
    if (!(await refIn(t, id))) throw new Error("no hay referencia a " + id)
    const p = await t.ev(`(() => { const el = document.querySelector("[data-e2e]"); el.scrollIntoView({ block: "nearest" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } })()`)
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await t.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 })
  }
  /** El marco de la app (overflow: hidden) no se desplazó: un scrollIntoView mal usado lo corre y deja huecos arriba y abajo. */
  const shellOk = (t) => t.ev(`[document.documentElement, document.body, ...document.querySelectorAll('#root, [data-slot="sidebar-wrapper"], [data-slot="sidebar-inset"]')].every((e) => e.scrollTop === 0 && e.scrollLeft === 0)`)
  /** Espera a que `sel` tenga el pulso; devuelve si el scroll ya había frenado (mismo lugar 300 ms después) y si está a la vista. */
  const pulsed = async (t, sel, cls = "reveal-flash", ms = 20000) => {
    const at = Date.now()
    for (;;) {
      const top = await t.ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el && el.classList.contains(${JSON.stringify(cls)}) ? el.getBoundingClientRect().top : null })()`)
      if (top !== null) {
        await sleep(300)
        const r = await t.ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: innerHeight } })()`)
        return { settled: !!r && Math.abs(r.top - top) < 1.5, visible: !!r && r.bottom > 0 && r.top < r.h }
      }
      if (Date.now() - at > ms) return null
      await sleep(40)
    }
  }
  const fresh = async (t, theme, width) => {
    await t.goto("/", 800)
    await t.ev(`localStorage.removeItem("control-plane:floating-tasks-pinned"); 1`)
    await t.theme(theme)
    await t.goto(pageOf(orq), 2200)
  }

  // ---- 1440, claro: lo que se ve
  const t = await open({ base: BASE, width: 1440, height: 900 })
  await fresh(t, "light", 1440)
  await t.ev(`[...document.querySelectorAll(".md")].find((m) => m.textContent.startsWith("Referencias")).scrollIntoView({ block: "nearest" }); 1`)
  await sleep(300)
  const info = await t.ev(`(() => { const m = [...document.querySelectorAll(".md")].find((m) => m.textContent.startsWith("Referencias")); const q = (s) => [...m.querySelectorAll(s)]; return { kinds: q("[data-ref-kind]").map((e) => e.dataset.refKind), text: m.textContent, gone: q("[data-ref-gone]").map((e) => [e.textContent, e.title]), inPre: q("pre [data-ref-id]").length, preText: m.querySelector("pre")?.textContent ?? "", strong: !!m.querySelector('strong [data-ref-id="${tOpen}"]'), codeRef: q('[data-ref-id="${dRecent}"]').length } })()`)
  check("1. cada tipo de link cp: se dibuja con su ícono (propuesta, plan, tarea ×3, login, datos)", ["proposal", "plan", "task", "task", "task", "login", "secret"].every((k) => info.kinds.includes(k)), info.kinds.join(","))
  check("2. el título es el vivo del store, no el que escribió la sesión", info.text.includes("Probar la transparencia en la Mac") && info.text.includes("Propuesta reciente") && info.text.includes("Plan de varios pasos") && !info.text.includes("título viejo") && !info.text.includes("otro título"))
  check("3. el estado aporta: «lista», «hecha»", /Propuesta reciente\s*· lista/.test(info.text) && /Subir el certificado\s*· hecha/.test(info.text), info.text.slice(0, 200))
  check("4. ids sueltos (en negrita, en código inline y en el texto) se dibujan como referencia", info.strong && info.codeRef >= 2)
  check("5. un id o un cp: que no existe queda apagado, con «Ya no está disponible»", info.gone.length >= 2 && info.gone.every(([, title]) => title === "Ya no está disponible"), JSON.stringify(info.gone))
  check("6. dentro de un bloque de código no se toca nada", info.inPre === 0 && info.preText.includes(tOpen) && info.preText.includes(`(cp:${dRecent})`))
  await t.shot(`${SHOTS}/1440-light-1-mensaje.png`)

  // ---- el clic: una propuesta vieja que hay que cargar
  const before = await evCount(orq.id)
  const loadedBefore = await t.ev(`document.querySelectorAll('[data-draft-id="${dOld}"]').length`)
  await click(t, dOld)
  const p1 = await pulsed(t, `[data-draft-id="${dOld}"]`)
  check("7. propuesta vieja: trae historia hasta encontrar su tarjeta y la resalta", loadedBefore === 0 && !!p1 && p1.visible, JSON.stringify(p1))
  check("8. …y el pulso empieza recién cuando el scroll frenó", !!p1?.settled)
  await t.shot(`${SHOTS}/1440-light-2-propuesta-vieja.png`)
  // ---- una propuesta lista y un plan
  await fresh(t, "light", 1440)
  await click(t, dRecent)
  const p2 = await pulsed(t, `[data-draft-id="${dRecent}"]`)
  check("9. propuesta lista: scroll hasta la tarjeta y pulso, sin correr el marco de la app", !!p2 && p2.visible && p2.settled && (await shellOk(t)), JSON.stringify(p2))
  await click(t, dPlan)
  const p3 = await pulsed(t, `[data-draft-id="${dPlan}"]`)
  check("10. plan: lo mismo", !!p3 && p3.visible && p3.settled)
  // ---- tarea abierta, desde una conversación: el panel flotante
  await fresh(t, "light", 1440)
  await click(t, tOpen)
  const p4 = await pulsed(t, `[data-floating-tasks-panel] [data-task-id="${tOpen}"]`)
  check("11. tarea abierta: abre el panel flotante, baja hasta ella y la resalta", !!p4 && p4.visible && p4.settled, JSON.stringify(p4))
  check("11b. …y el marco de la app no se corrió", await shellOk(t))
  check("12. …y la despliega", await t.ev(`!!document.querySelector('[data-floating-tasks-panel] [data-task-id="${tOpen}"] button[aria-expanded="true"]')`))
  await t.shot(`${SHOTS}/1440-light-3-tarea.png`)
  // ---- una tarea cerrada: el tablero, en las cerradas
  await fresh(t, "light", 1440)
  await click(t, tDone)
  const p5 = await pulsed(t, `[data-task-id="${tDone}"]`)
  check("13. tarea cerrada: lleva al tablero, a las cerradas, resaltada", !!p5 && p5.visible && (await t.ev("location.pathname")) === `/p/${A.id}`, JSON.stringify(p5))
  await t.shot(`${SHOTS}/1440-light-4-tarea-cerrada.png`)
  // ---- una tarea de otro proyecto
  await fresh(t, "light", 1440)
  await click(t, tOther)
  const p6 = await pulsed(t, `[data-task-id="${tOther}"]`)
  check("14. tarea de otro proyecto: navega a ese proyecto y la resalta", !!p6 && p6.visible && (await t.ev("location.pathname")) === `/p/${B.id}`, JSON.stringify(p6))
  // ---- login y datos
  await fresh(t, "light", 1440)
  await click(t, lr)
  const p7 = await pulsed(t, `[data-login-request-id="${lr}"]`)
  check("15. pedido de login: a su tarjeta en el chat de quien lo pidió", !!p7 && p7.visible && (await t.ev("location.pathname")) === pageOf(w), JSON.stringify(p7))
  await t.shot(`${SHOTS}/1440-light-5-login.png`)
  await fresh(t, "light", 1440)
  await click(t, sr)
  const p8 = await pulsed(t, `#secret-request-${sr}`)
  check("16. pedido de datos: a su tarjeta", !!p8 && p8.visible && (await t.ev("location.pathname")) === pageOf(w), JSON.stringify(p8))
  // ---- lo que no existe: un toast, nunca un clic mudo
  await fresh(t, "light", 1440)
  await t.ev(`[...document.querySelectorAll(".md")].find((m) => m.textContent.startsWith("Referencias")).scrollIntoView({ block: "nearest" }); 1`)
  await t.ev(`document.querySelector("[data-ref-gone]").setAttribute("data-e2e", "1"); 1`)
  await t.press("[data-e2e]", 500)
  check("17. una referencia que ya no existe avisa con un toast", await t.ev(`!!document.querySelector("[data-sonner-toast]")`))

  // ---- con «reducir movimiento»: sin scroll animado y un resaltado fijo
  await fresh(t, "light", 1440)
  await t.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  await click(t, dRecent)
  const p9 = await pulsed(t, `[data-draft-id="${dRecent}"]`, "reveal-hold")
  check("18. reducir movimiento: resaltado fijo (reveal-hold), sin pulso", !!p9 && p9.visible && !(await t.ev(`document.querySelector('[data-draft-id="${dRecent}"]').classList.contains("reveal-flash")`)))
  await sleep(1900)
  check("19. …y se apaga solo (~1,5 s)", await t.ev(`!document.querySelector('[data-draft-id="${dRecent}"]').classList.contains("reveal-hold")`))
  await t.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
  await t.close()

  // ---- 380 px y oscuro: la hoja de tareas, la propuesta y el mensaje
  for (const [theme, width] of [["dark", 1440], ["dark", 380], ["light", 380]]) {
    const m = await open({ base: BASE, width, height: width === 380 ? 760 : 900 })
    await fresh(m, theme, width)
    const tag = `${width}-${theme}`
    await m.ev(`[...document.querySelectorAll(".md")].find((m) => m.textContent.startsWith("Referencias")).scrollIntoView({ block: "nearest" }); 1`)
    await sleep(300)
    await m.shot(`${SHOTS}/${tag}-mensaje.png`)
    await click(m, tOpen)
    const q = await pulsed(m, `[data-floating-tasks-panel] [data-task-id="${tOpen}"], [data-floating-tasks-sheet] [data-task-id="${tOpen}"]`)
    check(`20. ${tag}: la tarea abierta se abre en el panel (hoja en angosto), a la vista y resaltada`, !!q && q.visible && q.settled, JSON.stringify(q))
    await m.shot(`${SHOTS}/${tag}-tarea.png`)
    await m.goto(pageOf(orq), 2000)
    await click(m, dRecent)
    const q2 = await pulsed(m, `[data-draft-id="${dRecent}"]`)
    check(`21. ${tag}: la propuesta lista se resalta`, !!q2 && q2.visible && q2.settled, JSON.stringify(q2))
    await m.shot(`${SHOTS}/${tag}-propuesta.png`)
    await m.close()
  }
} catch (err) {
  console.error("✘", err instanceof Error ? err.stack : err)
  failed++
} finally {
  if (!keep) await stop()
  console.log(failed ? `${failed} fallas` : "todo bien", `· logs en ${path.join(ROOT, "server.log")}`)
  process.exit(failed ? 1 : 0)
}
