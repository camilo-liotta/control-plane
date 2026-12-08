#!/usr/bin/env node
// Guarda de WebKitGTK: ningún elemento con `display: -webkit-box` (lo que deja `line-clamp-N`) puede tener además
// `white-space: nowrap` (lo que deja `truncate`). En WebKitGTK esa mezcla recorta el texto al ancho del título de al
// lado: el subtítulo del encabezado salía "…3,4 M toker". Con `sm:truncate` solo, el `display` de `line-clamp` seguía
// puesto: `sm:block sm:truncate` lo suelta. Corre contra un server sembrado (CP_UX_PORT, 4720 por defecto).
//   bash scripts/ux/webkit/run.sh serve && node scripts/ux/webkit/e2e-clamp.mjs
import { connect, sleep } from "./wk.mjs"

const base = `http://127.0.0.1:${process.env.CP_UX_PORT ?? 4720}`
const snap = await (await fetch(base + "/api/snapshot")).json()
const project = snap.projects[0]
const session = snap.sessions.find((s) => s.projectId === project.id && s.kind === "worker")
const pages = ["/", `/p/${project.id}`, `/p/${project.id}/s/${session.id}`, `/p/${project.id}/tools`, "/tools"]

const wk = await connect()
let failed = 0
for (const path of pages) {
  await wk.load(base + path)
  await sleep(2200)
  const bad = await wk.js(`return [...document.querySelectorAll('body *')].filter((e) => { const s = getComputedStyle(e); return s.display === '-webkit-box' && s.whiteSpace === 'nowrap' }).map((e) => e.tagName + '.' + String(e.className).slice(0, 90))`)
  console.log(`${bad.length ? "✘" : "✔"} ${path}${bad.length ? " · " + bad.join(" | ") : ""}`)
  if (bad.length) failed++
}
wk.close()
console.log(failed ? `${failed} páginas con -webkit-box + nowrap` : "todo bien")
process.exit(failed ? 1 : 0)
