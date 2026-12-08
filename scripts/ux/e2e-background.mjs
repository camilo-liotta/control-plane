// Prueba de "En segundo plano" (tareas que las sesiones dejan corriendo) contra el sembrado (CP_UX_PORT) y su
// navegador (ux.mjs browser). El Claude falso emite los mismos avisos que Claude Code (BG, BGLINE, BGLOT, BGEND).
// Saca capturas en ~/.cache/cp-ux/background (o --out).
//   CP_UX_HOME=~/.cache/cp-ux/background CP_UX_PORT=4725 node scripts/ux/ux.mjs server --reset && ... seed && ... browser
//   CP_UX_HOME=... CP_UX_PORT=4725 node scripts/ux/e2e-background.mjs
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { open, sleep, snapshot } from "./cdp.mjs"
import { CACHE, SERVER_PORT } from "./paths.mjs"

const base = `http://127.0.0.1:${SERVER_PORT}`
const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : path.join(os.homedir(), ".cache", "cp-ux", "background")
const api = async (m, p, body) => {
  const r = await fetch(base + p, { method: m, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined })
  return r.json().catch(() => null)
}
let failed = 0
const check = (name, ok, extra = "") => { console.log(`${ok ? "✔" : "✘"} ${name}${extra ? " · " + extra : ""}`); if (!ok) failed++ }
const until = async (fn, what, tries = 60) => { for (let i = 0; i < tries; i++) { if (await fn()) return true; await sleep(250) } check(what, false); return false }

// ---- los datos: tres tareas en WEB (un comando que sigue, una escucha, un build que terminó, uno que falló) y una escucha en API
let snap = await snapshot(base)
const web = snap.sessions.find((s) => s.name === "WEB")
const projectId = web.projectId
// otra sesión del mismo proyecto que esté quieta (la escucha que no es de WEB)
const apiS = snap.sessions.find((s) => s.projectId === projectId && s.kind === "worker" && s.id !== web.id && s.status === "idle")
const say = async (s, text) => { await api("POST", `/api/sessions/${s.id}/messages`, { text }); await until(async () => (await snapshot(base)).sessions.find((x) => x.id === s.id).status === "idle", `${s.name} vuelve a idle tras: ${text.slice(0, 20)}`, 80) }
if (!(web.backgroundTasks ?? []).length) {
  await say(web, "BG shell servidor de desarrollo|npm run dev -- --port 5173")
  await say(web, "BG monitor logs de la API|tail -F logs/api.log | grep --line-buffered -E 'ERROR|WARN'")
  await say(web, "BG shell build de producción|npm run build && npm run preview")
  await say(web, "BG shell migración de datos|node scripts/migrate.js --from 2024-01-01 --to 2024-12-31")
  await say(web, "BGLOT 1 40 vite dev server: transformando módulo")
  await say(web, "BGLINE 2 ERROR 14:02:11 POST /facturas 500 timeout al llamar a AFIP")
  await say(web, "BGLINE 2 WARN 14:02:40 reintento 1/3 de emitir la factura 0004-00001289")
  await say(web, "BGLOT 3 12 vite build: empaquetando")
  await say(web, "BGEND 3 0")
  await say(web, "BGLOT 4 6 migrando lote")
  await say(web, "BGEND 4 3")
  await say(apiS, "BG monitor cola de pagos|redis-cli subscribe pagos")
  await say(apiS, "BGLINE 1 pago 8841 acreditado")
}
await sleep(1500)

// un .env de mentira en el repo del proyecto, para ver las dos ventanas flotantes juntas
snap = await snapshot(base)
const project = snap.projects.find((p) => p.id === projectId)
fs.writeFileSync(path.join(project.repoPath, ".env"), "DATABASE_URL=postgres://demo:demo@localhost:5432/demo\nPORT=5173\n")
const page = `/p/${projectId}/s/${web.id}`

const task = (s, desc) => (s.backgroundTasks ?? []).find((t) => t.description === desc)
const wsess = snap.sessions.find((s) => s.id === web.id)
check("la sesión trae las tareas y el contador", wsess.backgroundTasks.length === 4 && wsess.backgroundRunning === 2, `running=${wsess.backgroundRunning} total=${wsess.backgroundTasks.length}`)
check("no sale la ruta de la salida", !JSON.stringify(snap).includes("/tasks/"))

const sections = { scheduled: true, "project-scheduled": true, "sidebar-env-files": true }
for (const theme of ["light", "dark"]) {
  for (const width of [1440, 900, 380]) {
    const tag = `${theme}-${width}`
    const t = await open({ base, width, height: width === 380 ? 760 : 900 })
    await t.goto("/", 800)
    await t.ev(`localStorage.removeItem("background-output-window"); localStorage.removeItem("env-editor-window"); 1`)
    await t.theme(theme, sections)
    await t.goto(page, 2000)

    // -- indicadores
    check(`${tag}: el indicador del encabezado dice cuántas corren`, await t.ev(`(document.querySelector('header [data-background-badge], [data-background-badge]')?.textContent ?? '').includes('2')`))
    await t.shot(`${out}/${tag}-1-sesion.png`)
    // -- el panel
    if (width < 1024) {
      await t.press('[data-background-badge]', 900)
    }
    const visible = `[data-panel-section="scheduled"]`
    check(`${tag}: la sección se llama "En segundo plano"`, await t.ev(`[...document.querySelectorAll('${visible}')].some(e => e.offsetParent && e.textContent.includes('En segundo plano'))`))
    check(`${tag}: muestra 2 corriendo y 2 terminadas`, await t.ev(`(() => { const s = [...document.querySelectorAll('${visible}')].find(e => e.offsetParent); return s.querySelectorAll('[data-task-status="running"]').length === 2 && s.querySelectorAll('li[data-background-task]:not([data-task-status="running"])').length === 2 })()`))
    await t.shot(`${out}/${tag}-2-panel.png`)

    // -- ver salida
    await t.ev(`(() => { const row = [...document.querySelectorAll('${visible} [data-task-status="running"]')].find(r => r.textContent.includes('servidor de desarrollo')); row.querySelector('button').scrollIntoView({block:'center'}); 1 })()`)
    await t.ev(`[...document.querySelectorAll('${visible} [data-task-status="running"]')].find(r => r.textContent.includes('servidor de desarrollo')).querySelector('button').click(); 1`)
    await sleep(1800)
    check(`${tag}: se abre la ventana con la salida`, await t.ev(`!!document.querySelector('[data-floating-window] [data-output-text]') && document.querySelector('[data-output-text]').textContent.includes('vite dev server')`))
    check(`${tag}: arriba dice Corriendo`, await t.ev(`document.querySelector('[data-output-status]').textContent.includes('Corriendo')`))
    // sigue el final: llegan más líneas y baja solo
    await api("POST", `/api/sessions/${web.id}/messages`, { text: "BGLOT 1 60 vite hmr: actualizado" })
    await until(() => t.ev(`document.querySelector('[data-output-text]').textContent.includes('hmr: actualizado 60')`), `${tag}: llegan las líneas nuevas`, 60)
    await sleep(600)
    const atEnd = await t.ev(`(() => { const e = document.querySelector('[data-output-scroll]'); return e.scrollHeight - e.scrollTop - e.clientHeight < 30 })()`)
    check(`${tag}: sigue el final de la salida en vivo`, atEnd && (await t.ev(`document.querySelector('[data-output-text]').textContent.includes('hmr: actualizado 60')`)))
    await t.shot(`${out}/${tag}-3-salida-siguiendo.png`)
    // scroll para arriba: no lo arrastra y aparece "Ir al final"
    await t.ev(`document.querySelector('[data-output-scroll]').scrollTop = 0; 1`)
    await sleep(400)
    await api("POST", `/api/sessions/${web.id}/messages`, { text: "BGLOT 1 5 vite hmr: tarde" })
    await until(() => t.ev(`document.querySelector('[data-output-text]').textContent.includes('hmr: tarde 5')`), `${tag}: llegan las líneas de después de scrollear`, 60)
    await sleep(600)
    check(`${tag}: si scrolleás para arriba, no te lo mueve y aparece "Ir al final"`, (await t.ev(`document.querySelector('[data-output-scroll]').scrollTop`)) < 5 && (await t.ev(`!!document.querySelector('[data-output-jump]')`)))
    await t.shot(`${out}/${tag}-4-salida-arriba.png`)
    await t.ev(`document.querySelector('[data-output-jump]').click(); 1`)
    await sleep(2500)
    check(`${tag}: "Ir al final" baja y desaparece`, await t.ev(`!document.querySelector('[data-output-jump]')`))

    // -- con la ventana del .env a la vez (no se pisan)
    if (width > 639) {
      await t.ev(`localStorage.removeItem("env-editor-window"); 1`)
      const opened = await t.clickText(".env", { within: "[data-slot=sidebar]", wait: 1500 }).then(() => true, () => false)
      check(`${tag}: se abre el .env desde la barra lateral`, opened)
      if (opened) {
        const rects = await t.ev(`[...document.querySelectorAll('[data-floating-window]')].map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)] })`)
        check(`${tag}: dos ventanas flotantes`, rects.length === 2, JSON.stringify(rects))
        // La segunda va arriba a la derecha (no encima de la primera) y tocar la de abajo la trae al frente.
        if (rects.length === 2) {
          check(`${tag}: la segunda queda arriba a la derecha`, rects[1][1] < rects[0][1] && rects[1][0] > rects[0][0], JSON.stringify(rects))
          const z = () => t.ev(`[...document.querySelectorAll('[data-floating-window]')].map(e => Number(getComputedStyle(e).zIndex))`)
          const before = await z()
          // un punto de la primera que no tapa la segunda: su borde izquierdo, abajo
          await t.ev(`(() => { const e = document.querySelector('[data-floating-window]'); const b = e.getBoundingClientRect(); const el = document.elementFromPoint(b.left + 4, b.bottom - 40); el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); 1 })()`)
          await sleep(200)
          const after = await z()
          check(`${tag}: tocar la de abajo la trae al frente`, before[1] > before[0] && after[0] > after[1], JSON.stringify({ before, after }))
        }
        await t.shot(`${out}/${tag}-5-dos-ventanas.png`)
        await t.ev(`[...document.querySelectorAll('[data-floating-window] button[aria-label="Cerrar"]')].pop()?.click(); 1`)
        await sleep(400)
      }
    }
    await t.shot(`${out}/${tag}-6-salida.png`)
    await t.ev(`document.querySelector('[data-floating-window] button[aria-label="Cerrar"]').click(); 1`)
    await sleep(400)

    await t.close()
  }
}

// ---- barra lateral y resumen del proyecto
for (const theme of ["light", "dark"]) {
  const t = await open({ base, width: 1440, height: 900 })
  await t.goto("/", 800)
  await t.theme(theme, sections)
  await t.goto(`/p/${projectId}`, 2000)
  check(`${theme}: el resumen del proyecto lista lo que corre en todas sus sesiones`, await t.ev(`(() => { const s = document.querySelector('[data-project-background]'); return !!s && s.textContent.includes('En segundo plano') && s.querySelectorAll('[data-task-status="running"]').length >= 2 })()`))
  check(`${theme}: la barra lateral marca la sesión con tareas corriendo`, await t.ev(`[...document.querySelectorAll('[data-slot=sidebar] [data-background-badge]')].length >= 1`))
  await t.ev(`document.querySelector('[data-project-background]').scrollIntoView({ block: "center" }); 1`)
  await sleep(300)
  await t.shot(`${out}/proyecto-${theme}-1440.png`)
  await t.close()
}

// ---- cortar (al final: es destructivo)
{
  const tag = "light-1440"
  const visible = `[data-panel-section="scheduled"]`
  const t = await open({ base, width: 1440, height: 900 })
  await t.goto("/", 800)
  await t.theme("light", sections)
  await t.goto(page, 2000)
  await t.ev(`(() => { const row = [...document.querySelectorAll('${visible} [data-task-status="running"]')].find(r => r.textContent.includes('logs de la API')); [...row.querySelectorAll('button')].find(b => b.textContent.includes('Cortar')).click(); 1 })()`)
  await sleep(500)
  check(`${tag}: Cortar pide confirmación corta`, await t.ev(`[...document.querySelectorAll('${visible} [data-background-task]')].some(r => r.textContent.includes('¿Cortar la escucha?'))`))
  await t.shot(`${out}/${tag}-7-confirmar-corte.png`)
  await t.ev(`(() => { const row = [...document.querySelectorAll('${visible} [data-background-task]')].find(r => r.textContent.includes('¿Cortar la escucha?')); [...row.querySelectorAll('button')].find(b => b.textContent.trim() === 'Cortar').click(); 1 })()`)
  await until(async () => (await t.ev(`[...document.querySelectorAll('${visible} [data-background-task]')].find(r => r.textContent.includes('logs de la API'))?.dataset.taskStatus`)) === "killed", `${tag}: la escucha pasa a Cortada`, 40)
  await sleep(400)
  check(`${tag}: el contador baja a 1`, await t.ev(`(document.querySelector('[data-background-badge]')?.textContent ?? '').includes('1')`))
  await t.shot(`${out}/${tag}-8-cortada.png`)
  await t.close()
}

console.log(failed ? `\n${failed} fallas` : "\nTodo bien")
process.exit(failed ? 1 : 0)
