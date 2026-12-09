// Las referencias (cp:) en WebKitGTK, el motor de la app en Linux: el clic real lleva a la tarjeta y el pulso empieza cuando el scroll
// frena (aunque el motor no tenga `scrollend`). Necesita el sembrado de scripts/ux/e2e-referencias.mjs (corrido con `keep`: deja el
// server en CP_E2E_PORT, 4743) y el banco interactivo (`bash scripts/ux/webkit/run.sh serve <url>`).
//   CP_UX_HOME=~/.cache/cp-ux/referencias node scripts/ux/e2e-referencias.mjs keep
//   CP_UX_HOME=~/.cache/cp-ux/referencias bash scripts/ux/webkit/run.sh serve http://127.0.0.1:4743/
//   CP_UX_HOME=~/.cache/cp-ux/referencias node scripts/ux/webkit/e2e-referencias.mjs
import { connect, sleep } from "./wk.mjs"

const PORT = Number(process.env.CP_E2E_PORT ?? 4743)
const BASE = `http://127.0.0.1:${PORT}`
const snap = await (await fetch(BASE + "/api/snapshot")).json()
const orq = snap.sessions.find((s) => s.name === "ORQ-DEMO")
const byTitle = (t) => snap.drafts.find((d) => d.title === t)?.id
const dOld = byTitle("Propuesta vieja que hay que cargar")
const dRecent = byTitle("Propuesta reciente")
const tOpen = snap.tasks.find((t) => t.title === "Probar la transparencia en la Mac")?.id
const page = `${BASE}/p/${orq.projectId}/s/${orq.id}`
const out = process.env.CP_UX_HOME ? `${process.env.CP_UX_HOME}/shots` : `${process.env.HOME}/.cache/cp-ux/referencias/shots`

let failed = 0
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "✔" : "✘"} ${name}${extra ? " · " + extra : ""}`)
  if (!ok) failed++
}

const wk = await connect()
try {
  await wk.load(page)
  await sleep(3500)
  console.log("scrollend en este motor:", await wk.js("return 'onscrollend' in window"))
  const target = (id) =>
    wk.js(`const m = [...document.querySelectorAll(".md")].find((m) => m.textContent.startsWith("Referencias")); const el = m && m.querySelector('[data-ref-id="${id}"]'); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }`)
  /** El pulso: cuándo aparece la clase y si el scroll ya había frenado. */
  const pulsed = async (sel, ms = 15000) => {
    const at = Date.now()
    while (Date.now() - at < ms) {
      const top = await wk.js(`const el = document.querySelector(${JSON.stringify(sel)}); return el && el.classList.contains("reveal-flash") ? el.getBoundingClientRect().top : null`)
      if (top !== null) {
        await sleep(300)
        const r = await wk.js(`const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: innerHeight }`)
        return { settled: Math.abs(r.top - top) < 1.5, visible: r.bottom > 0 && r.top < r.h }
      }
      await sleep(40)
    }
    return null
  }
  // una propuesta vieja: hay que traer historia
  let p = await target(dOld)
  await wk.click(p.x, p.y)
  const a = await pulsed(`[data-draft-id="${dOld}"]`)
  check("propuesta vieja: trae historia, baja y resalta cuando el scroll frena", !!a && a.settled && a.visible, JSON.stringify(a))
  await wk.shot(`${out}/webkit-propuesta-vieja.png`)
  // una reciente y una tarea
  await wk.load(page)
  await sleep(3500)
  p = await target(dRecent)
  await wk.click(p.x, p.y)
  const b = await pulsed(`[data-draft-id="${dRecent}"]`)
  check("propuesta lista: pulso con el scroll quieto", !!b && b.settled && b.visible, JSON.stringify(b))
  await wk.load(page)
  await sleep(3500)
  p = await target(tOpen)
  await wk.click(p.x, p.y)
  const c = await pulsed(`[data-floating-tasks-panel] [data-task-id="${tOpen}"]`)
  check("tarea abierta: panel, scroll dentro y pulso", !!c && c.settled && c.visible, JSON.stringify(c))
  await wk.shot(`${out}/webkit-tarea.png`)
} finally {
  wk.close()
}
console.log(failed ? `${failed} fallas` : "todo bien")
process.exit(failed ? 1 : 0)
