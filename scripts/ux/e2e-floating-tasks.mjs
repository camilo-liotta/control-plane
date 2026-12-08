// Prueba de las tareas para vos flotantes en las conversaciones, contra el sembrado (CP_UX_PORT) y su
// navegador (ux.mjs browser). Saca capturas en ~/.cache/cp-ux/floating-tasks (o --out).
//   CP_UX_HOME=~/.cache/cp-ux/floating CP_UX_PORT=4740 node scripts/ux/ux.mjs server --reset && ... seed && ... browser
//   CP_UX_HOME=... CP_UX_PORT=4740 node scripts/ux/e2e-floating-tasks.mjs
import os from "node:os"
import path from "node:path"

import { open, sleep, snapshot } from "./cdp.mjs"
import { SERVER_PORT } from "./paths.mjs"

const base = `http://127.0.0.1:${SERVER_PORT}`
const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : path.join(os.homedir(), ".cache", "cp-ux", "floating-tasks")
const snap = await snapshot(base)
const projectId = snap.tasks[0].projectId
const worker = snap.sessions.find((s) => s.projectId === projectId && s.kind === "worker" && s.name === "WEB")
const orch = snap.sessions.find((s) => s.projectId === projectId && s.kind === "orchestrator")
const page = (s) => `/p/${s.projectId}/s/${s.id}`
const alt = (t, code, key, extra = 0) => async () => {
  for (const type of ["keyDown", "keyUp"]) await t.send("Input.dispatchKeyEvent", { type, key, code, modifiers: 1 | extra, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) })
  await sleep(400)
}
let failed = 0
const check = (name, ok, extra = "") => { console.log(`${ok ? "✔" : "✘"} ${name}${extra ? " · " + extra : ""}`); if (!ok) failed++ }

for (const theme of ["light", "dark"]) {
  for (const width of [1440, 900, 380]) {
    const t = await open({ base, width, height: width === 380 ? 760 : 900 })
    await t.goto("/", 800)
    await t.ev(`localStorage.removeItem("control-plane:floating-tasks-pinned"); localStorage.setItem("control-plane:terminal-open", "{}"); 1`)
    await t.theme(theme)
    await t.goto(page(worker), 1800)
    const tag = `${theme}-${width}`
    const chip = '[data-floating-tasks-chip]'
    check(`${tag}: el chip está`, await t.ev(`!!document.querySelector('${chip}')`))
    await t.shot(`${out}/${tag}-1-chip.png`)
    await t.press(chip, 600)
    await t.shot(`${out}/${tag}-2-abierto.png`)
    if (width > 639) {
      check(`${tag}: la tarjeta se abre y tiene el foco`, await t.ev(`document.activeElement === document.querySelector('[data-floating-tasks-panel]')`))
      const r = await t.ev(`(() => { const p = document.querySelector('[data-floating-tasks-panel]').getBoundingClientRect(); const c = document.querySelector('textarea')?.closest('form,div')?.getBoundingClientRect(); return { w: p.width, top: p.top, bottom: p.bottom, composerTop: c ? c.top : null } })()`)
      check(`${tag}: no tapa el composer`, r.composerTop === null || r.bottom <= r.composerTop + 1, JSON.stringify(r))
      // Con la terminal abierta
      await t.ev(`localStorage.setItem("control-plane:terminal-open", JSON.stringify({ ${JSON.stringify(worker.id)}: true })); 1`)
      await t.goto(page(worker), 1800)
      if (!(await t.ev(`!!document.querySelector('[data-floating-tasks-panel]')`))) await t.press(chip, 500)
      await t.shot(`${out}/${tag}-3-con-terminal.png`)
      const r2 = await t.ev(`(() => { const p = document.querySelector('[data-floating-tasks-panel]')?.getBoundingClientRect(); const term = document.querySelector('[data-terminal]')?.closest('section,div[class*=terminal],div')?.getBoundingClientRect(); const ta = document.querySelector('textarea')?.getBoundingClientRect(); return { p: p && [p.top, p.bottom], ta: ta && [ta.top, ta.bottom] } })()`)
      check(`${tag}: con la terminal, termina antes del composer`, !r2.p || !r2.ta || r2.p[1] <= r2.ta[0], JSON.stringify(r2))
    }
    await t.close()
  }
}
// ---- Interacciones (1440, claro)
{
  const busy = snap.sessions.find((s) => s.projectId === projectId && s.name === "API")
  const other = snap.sessions.find((s) => s.projectId === projectId && s.name === "PAGOS")
  const empty = snap.sessions.find((s) => s.kind === "orchestrator" && s.projectId !== projectId)
  const t = await open({ base, width: 1440, height: 900 })
  const chip = "[data-floating-tasks-chip]"
  const panel = "[data-floating-tasks-panel]"
  const has = (sel) => t.ev(`!!document.querySelector(${JSON.stringify(sel)})`)
  const pinnedKey = () => t.ev(`localStorage.getItem("control-plane:floating-tasks-pinned")`)
  await t.goto("/", 800)
  await t.ev(`localStorage.removeItem("control-plane:floating-tasks-pinned"); localStorage.setItem("control-plane:terminal-open", "{}"); 1`)
  await t.theme("light")

  // Esc cierra la tarjeta sin fijar y no cuenta para interrumpir (la sesión está trabajando)
  await t.goto(page(busy), 1800)
  await t.press(chip, 500)
  check("abre con el chip", await has(panel))
  check("aria: el chip dice que está expandido", (await t.ev(`document.querySelector("${chip}").getAttribute("aria-expanded")`)) === "true")
  await t.escape()
  check("Esc la cierra", !(await has(panel)))
  check("…y el foco vuelve al chip", await t.ev(`document.activeElement === document.querySelector("${chip}")`))
  check("…y ese Esc no arma el de interrumpir", !(await has("[data-sonner-toast]")))

  // clic afuera
  await t.press(chip, 500)
  await t.press("textarea", 500)
  check("un clic afuera la cierra", !(await has(panel)))

  // atajo Alt+P (abrir y cerrar), también con el foco en el composer
  await alt(t, "KeyP", "p")()
  check("Alt+P abre", await has(panel))
  await alt(t, "KeyP", "p")()
  check("Alt+P cierra", !(await has(panel)))

  // fijar: sobrevive a Esc, a pasar a otra sesión y a recargar
  await t.press(chip, 500)
  await t.clickText("Fijar", { within: panel })
  check("fijar se guarda por proyecto", (await pinnedKey())?.includes(projectId))
  await t.shot(`${out}/pinned-1440.png`)
  await t.escape()
  check("fijada, Esc no la cierra", await has(panel))
  await t.press(`a[href="${page(other)}"]`, 1500)
  check("fijada, queda abierta al pasar a otra sesión", await has(panel) && (await t.ev("location.pathname")) === page(other))
  await t.goto(page(other), 1800)
  check("…y al recargar", await has(panel))
  check("…sin quitarle el foco al composer", !(await t.ev(`document.activeElement === document.querySelector("${panel}")`)))
  await alt(t, "KeyP", "p")()
  check("Alt+P la cierra y la suelta", !(await has(panel)) && !(await pinnedKey())?.includes(projectId))

  // marcar una hecha: baja la cuenta (con el Deshacer de 5 s)
  await t.press(chip, 500)
  const before = await t.ev(`document.querySelectorAll("${panel} li[data-task-id]:not([hidden])").length`)
  await t.press(`${panel} li[data-task-id] button[aria-label^="Marcar hecha"]`, 800)
  const after = await t.ev(`document.querySelectorAll("${panel} li[data-task-id]:not([hidden])").length`)
  check("marcar hecha esconde la fila", after === before - 1, `${before} → ${after}`)
  await sleep(6500)
  check("…y el chip cuenta una menos", (await t.ev(`document.querySelector("${chip}").textContent`)).includes(String(before - 1)))

  // una tarea nueva: el chip lo anuncia
  await t.escape()
  await fetch(`${base}/api/projects/${projectId}/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Una tarea que llegó recién", steps: ["`echo hola`"] }) })
  await sleep(800)
  check("llega una tarea: ping y anuncio", (await has(".task-chip-ping")) && (await t.ev(`document.querySelector('[role="status"].sr-only').textContent`)).includes("llegó recién"))
  await t.shot(`${out}/arrival-1440.png`)

  // el tablero no lo tiene; un proyecto sin tareas, tampoco
  await t.goto(`/p/${projectId}`, 1500)
  check("en el tablero no hay chip", !(await has(chip)))
  await t.goto(page(empty), 1500)
  check("sin tareas abiertas no hay chip", !(await has(chip)))
  await t.close()
}
console.log(failed ? `${failed} fallas` : "todo bien")
process.exit(failed ? 1 : 0)
