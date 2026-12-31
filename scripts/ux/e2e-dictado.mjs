// El dictado de punta a punta en un navegador headless con micrófono de mentira (un WAV generado
// acá): nunca toca el micrófono de la máquina. El server del dictado es el de mentira
// (dictado-mock.mjs) delante del sembrado; las frases son inventadas.
//   CP_UX_HOME=~/.cache/cp-ux/dictado-ui/bench CP_UX_PORT=4742 node scripts/ux/ux.mjs server --reset
//   CP_UX_HOME=~/.cache/cp-ux/dictado-ui/bench CP_UX_PORT=4742 node scripts/ux/ux.mjs seed
//   env -u NODE_ENV npm run build -w web
//   CP_UX_HOME=~/.cache/cp-ux/dictado-ui/bench CP_UX_PORT=4742 CP_UX_CDP=9345 node scripts/ux/e2e-dictado.mjs
// Capturas en ~/.cache/cp-ux/dictado-ui/shots. Levanta y apaga (por pid) su mock y su navegador.
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { open, sleep, snapshot } from "./cdp.mjs"
import { CACHE, CDP_PORT, REPO } from "./paths.mjs"

const PORT = Number(process.env.CP_UX_MOCK_PORT ?? 4741)
const BASE = `http://127.0.0.1:${PORT}`
const OUT = process.env.CP_UX_SHOTS ?? path.join(os.homedir(), ".cache/cp-ux/dictado-ui/shots")
const WORK = path.join(CACHE, "dictado")
const only = process.argv[2]
fs.mkdirSync(OUT, { recursive: true })
fs.mkdirSync(WORK, { recursive: true })

const RAW = "eh, bueno, quería que, que revises el formulario de alta, no, perdón, el formulario de edición"
const CLEAN = "Quería que revises el formulario de edición."

/** Un WAV de 48 kHz: "habla" es un tono que sube y baja como sílabas; "silencio", ceros. */
function wav(file, gen, secs = 6) {
  const rate = 48000
  const n = rate * secs
  const b = Buffer.alloc(44 + n * 2)
  b.write("RIFF", 0)
  b.writeUInt32LE(36 + n * 2, 4)
  b.write("WAVEfmt ", 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write("data", 36)
  b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(gen(i / rate) * 32767), 44 + i * 2)
  fs.writeFileSync(file, b)
  return file
}
const SPEECH = wav(path.join(WORK, "habla.wav"), (t) => (0.35 * Math.abs(Math.sin(2 * Math.PI * 2.3 * t)) * (Math.sin(2 * Math.PI * 220 * t) + 0.5 * Math.sin(2 * Math.PI * 440 * t))) / 1.5)
const SILENCE = wav(path.join(WORK, "silencio.wav"), () => 0)

const children = []
function start(cmd, args, log) {
  const out = fs.openSync(path.join(WORK, log), "w")
  const child = spawn(cmd, args, { stdio: ["ignore", out, out] })
  children.push(child)
  return child
}

const BROWSER = [process.env.CP_UX_BROWSER, "/opt/microsoft/msedge/msedge", "/usr/bin/microsoft-edge", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((b) => b && fs.existsSync(b))
let browser
async function launch(audio) {
  if (browser) {
    browser.kill()
    await new Promise((r) => browser.once("exit", r))
    await sleep(500)
  }
  const profile = path.join(WORK, "perfil")
  fs.rmSync(profile, { recursive: true, force: true })
  browser = start(BROWSER, ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, "--remote-allow-origins=*", `--user-data-dir=${profile}`, "--hide-scrollbars", "--no-first-run", "--font-render-hinting=none",
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${audio}`, "about:blank"], "browser.log")
  for (let i = 0; i < 60; i++) {
    if (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then(() => true, () => false)) return
    await sleep(250)
  }
  throw new Error("el navegador no abrió")
}

const mock = (patch) => fetch(BASE + "/__mock", patch ? { method: "POST", body: JSON.stringify(patch) } : {}).then((r) => r.json())
const READY = { state: "ready", downloadBytes: 684_000_000, receivedBytes: 0, diskBytes: 684_000_000, error: null, clean: true }
const DEFAULTS = { final: "clean", rawDelayMs: 300, finalDelayMs: 900, readyDelayMs: 200, fail: null, downloadMs: 6000, downloadError: null, remote: false, raw: RAW, clean: CLEAN }
const reset = () => mock({ status: READY, config: DEFAULTS })

let failures = 0
let passes = 0
function check(name, ok, detail) {
  if (ok) passes++
  else failures++
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok || detail === undefined ? "" : `  → ${JSON.stringify(detail)}`}`)
}

/** Lo que se anota en cada página: los micrófonos abiertos, los errores y lo que se manda. */
const PROBE = `
  window.__streams = []; window.__errors = []; window.__sent = 0; window.__gumError = null
  addEventListener("error", (e) => __errors.push(String(e.message)))
  addEventListener("unhandledrejection", (e) => __errors.push(String(e.reason)))
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (window.__gumError) throw new DOMException("de prueba", window.__gumError)
    const s = await gum(c); __streams.push(s); return s
  }
  const f = window.fetch
  window.fetch = (u, o) => { if (o?.method === "POST" && /\\/messages$/.test(String(u))) __sent++; return f(u, o) }
`

async function page({ width = 1440, height = 900, at, theme = "light" } = {}) {
  const t = await open({ base: BASE, width, height })
  await t.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE })
  await t.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] })
  await t.send("Emulation.setFocusEmulationEnabled", { enabled: true })
  await t.goto(at, 100)
  await t.ev(`localStorage.setItem("theme", ${JSON.stringify(theme)}); Object.keys(localStorage).filter(k => k.startsWith("control-plane:draft:")).forEach(k => localStorage.removeItem(k)); 1`)
  await t.goto(at, 100)
  await until(t, `!!document.querySelector("textarea")`)
  await sleep(400)

  t.box = () => t.ev(`document.querySelector("textarea")?.value`)
  t.text = (sel) => t.ev(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? null`)
  t.click = (sel) => t.ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("no está " + ${JSON.stringify(sel)}); el.click(); return 1 })()`)
  t.button = (label) => t.ev(`(() => { const el = [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === ${JSON.stringify(label)} && b.offsetParent !== null); if (!el) throw new Error("no está el botón " + ${JSON.stringify(label)}); el.click(); return 1 })()`)
  t.has = (label) => t.ev(`[...document.querySelectorAll("button")].some((b) => b.innerText.trim() === ${JSON.stringify(label)} && b.offsetParent !== null)`)
  t.mic = () => t.click("[data-dictation-mic]")
  /** Escribe en el cuadro como el usuario (queda en la pila de deshacer) y deja el cursor o la selección. */
  t.write = (value, start = value.length, end = start) =>
    t.ev(`(() => { const el = document.querySelector("textarea"); el.focus(); el.select(); ${value ? `document.execCommand("insertText", false, ${JSON.stringify(value)})` : `document.execCommand("delete")`}; el.setSelectionRange(${start}, ${end}); return 1 })()`)
  t.press = async (key, { code = key, vk, alt = false, text, type = "both" } = {}) => {
    const base = { key, code, windowsVirtualKeyCode: vk, modifiers: alt ? 1 : 0 }
    if (type !== "up") await t.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", text, ...base })
    if (type !== "down") await t.send("Input.dispatchKeyEvent", { type: "keyUp", ...base })
  }
  t.esc = () => t.press("Escape", { vk: 27 })
  t.enter = () => t.press("Enter", { vk: 13, text: "\r" })
  t.g = (type) => t.press("g", { code: "KeyG", vk: 71, alt: true, type })
  t.nav = async (to) => {
    await t.ev(`history.pushState({}, "", ${JSON.stringify(to)}); 1`)
    await sleep(500)
  }
  /** Ningún micrófono queda prendido. */
  t.released = () => t.ev(`__streams.length > 0 && __streams.every((s) => s.getTracks().every((t) => t.readyState === "ended"))`)
  // Ya hay palabras en vivo (no el texto de espera).
  t.live = () => until(t, `(document.querySelector("[data-dictation-live] p")?.innerText ?? "").includes("quería que")`)
  /** Graba hasta que hay texto en vivo y frena. */
  t.dictate = async () => {
    await t.mic()
    await t.live()
    await t.button("Listo")
  }
  t.settled = () => until(t, `!document.querySelector("[data-dictation-cleaning]") && !document.querySelector("[data-dictation-live]") && !!document.querySelector("[data-dictation-mic]:not([disabled])")`)
  t.errors = () => t.ev(`__errors`)
  return t
}

async function until(t, expr, ms = 8000) {
  for (let i = 0; i < ms / 100; i++) {
    if (await t.ev(expr)) return true
    await sleep(100)
  }
  return false
}

const snap = await snapshot()
const byName = Object.fromEntries(snap.sessions.map((s) => [s.name, s]))
const url = (s) => `/p/${s.projectId}/s/${s.id}`
const WEB = byName.WEB
const API = byName.API // trabajando
const PAGOS = byName.PAGOS

const cases = {
  async "primera vez: bajar, cancelar, fallar y reintentar"() {
    await mock({ status: { ...READY, state: "missing", diskBytes: 0 }, config: { downloadMs: 20000 } })
    const t = await page({ at: url(WEB) })
    await t.mic()
    await sleep(300)
    const card = await t.text("[data-slot=popover-content]")
    check("el cartel dice qué se baja y que el audio no sale", card?.includes("684 MB") && card.includes("El audio no sale de tu máquina; el texto lo corrige Claude"), card)
    await t.shot(`${OUT}/1-cartel-light-1440.png`)
    await t.button("Ahora no")
    await sleep(300)
    check("«Ahora no» lo cierra y el foco vuelve al cuadro", (await t.text("[data-slot=popover-content]")) === null && (await t.ev(`document.activeElement.tagName`)) === "TEXTAREA")
    await t.mic()
    await sleep(200)
    await t.button("Bajar")
    await sleep(2500)
    check("muestra el progreso", /de 684 MB/.test((await t.text("[data-slot=popover-content]")) ?? ""), await t.text("[data-slot=popover-content]"))
    await t.shot(`${OUT}/2-bajando-light-1440.png`)
    await t.esc()
    await t.nav(`/p/${WEB.projectId}`)
    await sleep(800)
    await t.nav(url(PAGOS))
    await until(t, `!!document.querySelector("[data-dictation-mic]")`)
    const label = await t.ev(`document.querySelector("[data-dictation-mic]").getAttribute("aria-label")`)
    check("sigue aunque cambies de página (el botón lleva el avance)", /Bajando el reconocedor de voz: \d+ %/.test(label), label)
    await t.mic()
    await sleep(300)
    await t.button("Cancelar la descarga")
    await sleep(600)
    check("se puede cancelar: queda para seguir desde donde estaba", (await t.has("Seguir bajando")) && (await mock()).status.state === "missing", await t.text("[data-slot=popover-content]"))
    await mock({ config: { downloadMs: 2000, downloadError: "Sin espacio en disco (faltan 300 MB)." } })
    await t.button("Seguir bajando")
    await until(t, `document.body.innerText.includes("No se pudo bajar el reconocedor")`)
    const failed = await t.text("[data-slot=popover-content]")
    check("si falla, dice por qué y ofrece reintentar", failed?.includes("Sin espacio en disco") && (await t.has("Reintentar")), failed)
    await t.shot(`${OUT}/3-fallo-light-1440.png`)
    await mock({ config: { downloadError: null } })
    await t.button("Reintentar")
    await until(t, `document.body.innerText.includes("El reconocedor de voz ya está")`, 6000)
    check("al terminar avisa y cierra el cartel", await until(t, `!document.querySelector("[data-slot=popover-content]")`, 2000))
    check("sin errores en la página", (await t.errors()).length === 0, await t.errors())
    await t.close()
  },

  async "dictar con el cuadro vacío"() {
    const t = await page({ at: url(WEB) })
    await t.mic()
    check("el foco queda en el cuadro", (await t.ev(`document.activeElement.tagName`)) === "TEXTAREA")
    await t.live()
    check("el texto en vivo está arriba, no en el cuadro", (await t.box()) === "")
    const muted = await t.ev(`document.querySelector("[data-dictation-live] p span")?.innerText`)
    check("lo provisorio va apagado aparte", !!muted, muted)
    check("hay nivel, tiempo, Cancelar y Listo", (await t.has("Listo")) && (await t.has("Cancelar")) && /0:0\d/.test(await t.ev(`document.querySelector("[role=timer]")?.innerText`)))
    await mock({ config: { finalDelayMs: 2500 } })
    await t.button("Listo")
    await until(t, `!!document.querySelector("[data-dictation-cleaning]")`)
    check("apenas frena entra lo crudo", (await t.box()) === RAW, await t.box())
    check("el micrófono ya está suelto", await t.released())
    check("marca «limpiando»", /Limpiando/.test((await t.text("[data-dictation-cleaning]")) ?? ""))
    check("Enviar espera", await t.ev(`document.querySelector('button[aria-label="Enviar"]').disabled`))
    await t.enter()
    await sleep(200)
    check("Enter tampoco envía", (await t.ev(`__sent`)) === 0 && (await t.box()) === RAW)
    await t.shot(`${OUT}/5-limpiando-light-1440.png`)
    await t.settled()
    check("se reemplaza por lo limpio", (await t.box()) === CLEAN, await t.box())
    check("ofrece «Ver original»", await t.has("Ver original"))
    check("nunca se envió solo", (await t.ev(`__sent`)) === 0)
    await t.button("Ver original")
    check("«Ver original» vuelve a lo crudo", (await t.box()) === RAW, await t.box())
    await t.button("Ver limpio")
    check("y «Ver limpio», a lo limpio", (await t.box()) === CLEAN, await t.box())
    await t.ev(`document.execCommand("undo")`)
    await t.ev(`document.execCommand("undo")`)
    await t.ev(`document.execCommand("undo")`)
    check("deshacer (Ctrl+Z) vuelve al crudo", (await t.box()) === RAW, await t.box())
    check("sin errores en la página", (await t.errors()).length === 0, await t.errors())
    await t.close()
  },

  async "con texto y con una selección"() {
    const t = await page({ at: url(WEB) })
    await t.write("Antes que nada.")
    await t.dictate()
    await t.settled()
    check("se suma al final con un espacio", (await t.box()) === `Antes que nada. ${CLEAN}`, await t.box())
    await t.write("Hola equipo. XXXX Gracias.", 13, 17)
    await t.dictate()
    await until(t, `!!document.querySelector("[data-dictation-cleaning]")`)
    check("lo crudo reemplaza la selección", (await t.box()) === `Hola equipo. ${RAW} Gracias.`, await t.box())
    await t.settled()
    check("lo limpio queda en el mismo lugar", (await t.box()) === `Hola equipo. ${CLEAN} Gracias.`, await t.box())
    await t.ev(`document.execCommand("undo")`)
    check("un Ctrl+Z vuelve al crudo", (await t.box()) === `Hola equipo. ${RAW} Gracias.`, await t.box())
    await t.ev(`document.execCommand("undo")`)
    check("otro, a lo que había", (await t.box()) === "Hola equipo. XXXX Gracias.", await t.box())
    await t.write("Arranco así y sigo", 11)
    await t.dictate()
    await t.settled()
    check("en el medio, con sus espacios", (await t.box()) === `Arranco así ${CLEAN} y sigo`, await t.box())
    check("el cursor queda después de lo dictado", (await t.ev(`document.querySelector("textarea").selectionStart`)) === 12 + CLEAN.length)
    await t.close()
  },

  async "editar mientras limpia"() {
    await mock({ config: { finalDelayMs: 2500 } })
    const t = await page({ at: url(WEB) })
    await t.dictate()
    await until(t, `!!document.querySelector("[data-dictation-cleaning]")`)
    await t.send("Input.insertText", { text: " (urgente)" })
    await t.settled()
    check("no pisa lo escrito: queda lo crudo", (await t.box()) === `${RAW} (urgente)`, await t.box())
    check("y ofrece la versión limpia", await t.has("Usar la versión limpia"))
    await t.shot(`${OUT}/6-ofrece-light-1440.png`)
    await t.button("Usar la versión limpia")
    check("al usarla, cambia solo lo dictado", (await t.box()) === `${CLEAN} (urgente)`, await t.box())
    await t.close()
  },

  async "cada motivo de «sin limpiar»"() {
    const t = await page({ at: url(WEB) })
    const reasons = { login: "Claude Code perdió el login", limit: "se acabó el uso", offline: "no hay conexión con Claude", timeout: "no contestó a tiempo", suspicious: "cambiaba demasiado", error: "falló la limpieza" }
    for (const [reason, text] of Object.entries(reasons)) {
      await mock({ config: { final: reason } })
      await t.write("")
      await t.dictate()
      await t.settled()
      const notice = await t.text("[data-dictation-notice]")
      check(`${reason}: queda lo crudo y dice «Sin limpiar: …${text}»`, (await t.box()) === RAW && notice?.startsWith("Sin limpiar") && notice.includes(text), notice)
      if (reason === "login") await t.shot(`${OUT}/7-sin-limpiar-light-1440.png`)
    }
    await mock({ status: { clean: false }, config: { final: "clean" } })
    await t.write("")
    await t.dictate()
    await t.settled()
    check("con la limpieza apagada queda lo crudo, sin aviso", (await t.box()) === RAW && (await t.text("[data-dictation-notice]")) === null)
    await t.close()
  },

  async "Esc, Enter y Cancelar"() {
    const t = await page({ at: url(API) })
    check("con la sesión trabajando el micrófono está", await t.ev(`!!document.querySelector("[data-dictation-mic]") && document.body.innerText.includes("Interrumpir")`))
    await t.write("Esto queda.")
    await t.mic()
    await t.live()
    await t.shot(`${OUT}/8-grabando-trabajando-light-1440.png`)
    await t.esc()
    await sleep(400)
    check("Esc cancela: no entra nada", (await t.box()) === "Esto queda." && (await t.text("[data-dictation-live]")) === null)
    check("y suelta el micrófono", await t.released())
    check("y no cuenta para interrumpir", !(await t.ev(`document.body.innerText.includes("Esc otra vez")`)))
    check("el server recibió el cancel", (await mock()).last.cancelled)
    await sleep(1100)
    await t.mic()
    await t.live()
    await t.button("Cancelar")
    await sleep(300)
    check("«Cancelar», igual", (await t.box()) === "Esto queda." && (await t.released()) && (await t.ev(`document.activeElement.tagName`)) === "TEXTAREA")
    await t.mic()
    await t.live()
    await t.enter()
    await t.settled()
    check("Enter grabando es «Listo», no enviar", (await t.box()) === `Esto queda. ${CLEAN}` && (await t.ev(`__sent`)) === 0, await t.box())
    await mock({ config: { finalDelayMs: 4000 } })
    await t.write("")
    await t.dictate()
    await until(t, `!!document.querySelector("[data-dictation-cleaning]")`)
    await t.esc()
    await sleep(300)
    check("Esc mientras limpia: queda lo crudo y se puede enviar", (await t.box()) === RAW && !(await t.ev(`document.querySelector('button[aria-label="Enviar"]').disabled`)))
    check("sin errores en la página", (await t.errors()).length === 0, await t.errors())
    await t.close()
  },

  async "el atajo: un toque o mantenido"() {
    const t = await page({ at: url(WEB) })
    await t.g("both")
    await t.live()
    check("un toque de Alt+G empieza y queda prendido", await t.has("Listo"))
    await t.g("both")
    await t.settled()
    check("otro toque termina", (await t.box()) === CLEAN, await t.box())
    await t.write("")
    await t.g("down")
    await t.live()
    await sleep(600)
    check("mantenido, graba", await t.has("Listo"))
    await t.g("up")
    await t.settled()
    check("al soltar, termina", (await t.box()) === CLEAN && (await t.released()), await t.box())
    await t.ev(`document.querySelector('button[aria-label="Ajustes"]').focus(); 1`)
    await t.ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", code: "Slash", ctrlKey: true, bubbles: true })); 1`)
    await sleep(400)
    const help = await t.text("[role=dialog]")
    check("está en la ayuda de atajos", help?.includes("Dictar"), help?.slice(0, 200))
    await t.shot(`${OUT}/9-atajos-light-1440.png`)
    await t.close()
  },

  async "cambiar de sesión en medio"() {
    const t = await page({ at: url(WEB) })
    await t.write("Borrador de WEB.")
    await t.mic()
    await t.live()
    await t.nav(url(PAGOS))
    await sleep(2500)
    check("el micrófono se suelta", await t.released())
    check("en la otra sesión no entra nada", (await t.box()) === "", await t.box())
    const draft = await t.ev(`localStorage.getItem("control-plane:draft:${WEB.id}")`)
    check("lo dictado queda en el borrador de la sesión donde empezó", draft === `Borrador de WEB. ${CLEAN}`, draft)
    await t.nav(url(WEB))
    check("y al volver está en el cuadro", (await t.box()) === `Borrador de WEB. ${CLEAN}`, await t.box())
    await mock({ config: { rawDelayMs: 1500, finalDelayMs: 1500 } })
    await t.write("")
    await t.mic()
    await t.live()
    await t.nav(url(PAGOS))
    await sleep(200)
    await t.nav(url(WEB))
    await t.settled()
    check("si volvés antes de que llegue, entra en el cuadro y se limpia", (await t.box()) === CLEAN, await t.box())
    await mock({ config: { rawDelayMs: 300, finalDelayMs: 600 } })
    await t.write("Uno. Dos.", 4)
    await t.mic()
    await t.live()
    await t.nav(url(PAGOS))
    await sleep(2000)
    const middle = await t.ev(`localStorage.getItem("control-plane:draft:${WEB.id}")`)
    check("en el borrador entra donde estaba el cursor", middle === `Uno. ${CLEAN} Dos.`, middle)
    await t.nav(url(WEB))
    await t.write("")
    await t.mic()
    await t.live()
    await t.ev(`document.activeElement.blur(); 1`)
    await t.enter()
    await t.settled()
    check("Enter con el foco fuera del cuadro también es «Listo»", (await t.box()) === CLEAN, await t.box())
    check("sin errores en la página", (await t.errors()).length === 0, await t.errors())
    await t.close()
  },

  async "el motor falla al final, o no había palabras"() {
    const t = await page({ at: url(WEB) })
    await mock({ config: { fail: "engine" } })
    await t.dictate()
    await until(t, `!!document.querySelector("[data-dictation-notice]")`)
    const failed = await t.text("[data-dictation-notice]")
    check("falla el motor al frenar: queda lo crudo y dice por qué", (await t.box()) === RAW && failed?.includes("puede faltar el final"), { failed, box: await t.box() })
    check("y se puede enviar", !(await t.ev(`document.querySelector('button[aria-label="Enviar"]').disabled`)))
    await mock({ config: { fail: null, final: "empty" } })
    await t.write("")
    await t.dictate()
    await until(t, `!!document.querySelector('[data-dictation-notice="cleaned"]')`)
    const empty = await t.text("[data-dictation-notice]")
    check("sin palabras: saca lo crudo y lo dice (no «Limpiado»)", (await t.box()) === "" && empty?.includes("No había palabras") && !empty.includes("Limpiado"), { empty, box: await t.box() })
    await t.shot(`${OUT}/13-sin-palabras-light-1440.png`)
    await t.button("Ver original")
    check("«Ver original» trae lo que se había escuchado", (await t.box()) === RAW, await t.box())
    await t.button("Sacarlo")
    check("y «Sacarlo» lo vuelve a sacar", (await t.box()) === "", await t.box())
    check("sin errores en la página", (await t.errors()).length === 0, await t.errors())
    await t.close()
  },

  async "permiso negado, sin micrófono y otros errores"() {
    const t = await page({ at: url(WEB) })
    for (const [name, title] of [["NotAllowedError", "No hay permiso para usar el micrófono"], ["OverconstrainedError", "No encontré ningún micrófono"], ["NotFoundError", "No encontré ningún micrófono"], ["NotReadableError", "No pude abrir el micrófono"]]) {
      await t.ev(`window.__gumError = "${name}"; 1`)
      await t.mic()
      await sleep(300)
      const alert = await t.text("[role=alert]")
      check(`${name}: «${title}»`, alert?.includes(title), alert)
      if (name === "NotAllowedError") await t.shot(`${OUT}/10-sin-permiso-light-1440.png`)
      await t.click('button[aria-label="Cerrar el aviso"]')
    }
    await t.ev(`window.__gumError = null; 1`)
    for (const [fail, expect] of [["busy", "Ya hay un dictado en curso"], ["engine_start", "Se cayó el reconocedor: quedó lo que llegué a escuchar"], ["drop", "Se cortó la conexión del dictado: quedó lo que llegué a escuchar"], ["too_long", "tope de 10 minutos"]]) {
      await mock({ config: { fail } })
      await t.write("")
      await t.mic()
      await sleep(3500)
      const said = fail === "too_long" ? await t.ev(`document.querySelector("[data-sonner-toaster]")?.innerText`) : ((await t.text("[role=alert]")) ?? (await t.text("[data-dictation-notice]")))
      const box = await t.box()
      check(`${fail}: «${expect}»`, said?.includes(expect), { said, box })
      if (fail !== "busy") check(`${fail}: no se pierde lo dictado`, box.length > 0, box)
      check(`${fail}: el micrófono queda suelto`, await t.released())
      if (fail === "busy") await t.click('button[aria-label="Cerrar el aviso"]')
    }
    await t.close()
  },

  async "dónde no se muestra y Ajustes"() {
    await mock({ status: { ...READY, state: "unsupported", downloadBytes: 0, diskBytes: 0 } })
    let t = await page({ at: url(WEB) })
    check("sin motor para la plataforma, no hay micrófono", !(await t.ev(`!!document.querySelector("[data-dictation-mic]")`)))
    await t.close()
    await reset()
    await mock({ config: { remote: true } })
    t = await page({ at: url(WEB) })
    check("desde un dispositivo remoto, tampoco", !(await t.ev(`!!document.querySelector("[data-dictation-mic]")`)))
    await t.close()
    await reset()
    t = await page({ at: url(WEB) })
    await t.click('button[aria-label="Ajustes"]')
    await sleep(500)
    const section = await t.text('section[aria-label="Dictado"]')
    check("Ajustes tiene la sección Dictado con la aclaración y el tamaño", section?.includes("Limpiar lo dictado con Claude") && section.includes("Gasta un poco") && section.includes("684 MB"), section)
    await t.shot(`${OUT}/11-ajustes-light-1440.png`)
    await t.click('button[aria-label="Limpiar lo dictado con Claude"]')
    await sleep(400)
    check("apagar la limpieza se guarda", (await mock()).status.clean === false)
    await t.button("Borrarlo")
    await sleep(400)
    await t.button("Borrarlo")
    await sleep(800)
    check("«Borrarlo» pide confirmar y borra", (await mock()).status.state === "missing")
    await t.close()
  },

  async "anchos y temas"() {
    for (const theme of ["light", "dark"])
      for (const [width, height] of [[1440, 900], [900, 800], [380, 780]]) {
        await reset()
        await mock({ config: { finalDelayMs: 2500 } })
        const t = await page({ at: url(API), width, height, theme })
        const tag = `${theme}-${width}`
        await t.write("Antes que nada.")
        await t.mic()
        await t.live()
        await sleep(400)
        const fits = () => t.ev(`(() => { const box = document.querySelector(".composer").getBoundingClientRect(); return [...document.querySelectorAll(".composer button")].filter((b) => b.offsetParent).every((b) => { const r = b.getBoundingClientRect(); return r.right <= box.right + 0.5 && r.left >= box.left - 0.5 }) && document.documentElement.scrollWidth <= innerWidth })()`)
        check(`${tag} grabando: nada se sale`, await fits())
        await t.shot(`${OUT}/grabando-${tag}.png`)
        await t.button("Listo")
        await until(t, `!!document.querySelector("[data-dictation-cleaning]")`)
        await t.shot(`${OUT}/limpiando-${tag}.png`)
        await t.settled()
        check(`${tag} limpio: nada se sale`, await fits())
        await t.shot(`${OUT}/limpio-${tag}.png`)
        await mock({ config: { final: "login" } })
        await t.dictate()
        await t.settled()
        await t.shot(`${OUT}/sin-limpiar-${tag}.png`)
        await mock({ status: { state: "missing", diskBytes: 0 } })
        await sleep(300)
        await t.mic()
        await sleep(400)
        await t.shot(`${OUT}/cartel-${tag}.png`)
        await t.close()
      }
  },
}

async function silence() {
  console.log("\nsilencio")
  await launch(SILENCE)
  await reset()
  const t = await page({ at: url(WEB) })
  await t.mic()
  await until(t, `document.body.innerText.includes("No te estoy escuchando")`, 7000)
  check("a los segundos sin señal avisa", await t.ev(`document.body.innerText.includes("fijate si el micrófono está silenciado")`))
  await t.shot(`${OUT}/12-silencio-light-1440.png`)
  await t.button("Listo")
  await sleep(1500)
  check("sin nada que escribir, lo dice", ((await t.text("[data-dictation-notice]")) ?? "").includes("No te escuché") && (await t.box()) === "")
  check("y suelta el micrófono", await t.released())
  await t.close()
}

// Si se corta desde afuera (un pipe cerrado, Ctrl+C), que no queden el mock ni el navegador.
process.on("exit", () => children.forEach((c) => c.kill()))
for (const signal of ["SIGINT", "SIGTERM", "SIGPIPE", "SIGHUP"]) process.on(signal, () => process.exit(1))
process.stdout.on("error", () => process.exit(1))
for (const port of [PORT, CDP_PORT])
  if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) {
    console.error(`Ya hay algo en el :${port}: apagalo antes (por pid)`)
    process.exit(1)
  }

try {
  start(process.execPath, [path.join(REPO, "scripts/ux/dictado-mock.mjs"), String(PORT), path.join(REPO, "web/dist")], "mock.log")
  await sleep(800)
  await launch(SPEECH)
  for (const [name, run] of Object.entries(cases)) {
    if (only && !name.includes(only)) continue
    console.log(`\n${name}`)
    await reset()
    try {
      await run()
    } catch (err) {
      check(`${name}: se cortó`, false, String(err?.message ?? err))
    }
  }
  if (!only || "silencio".includes(only)) await silence()
} finally {
  for (const c of children) c.kill()
}
console.log(`\n${passes} bien, ${failures} mal. Capturas en ${OUT}`)
process.exit(failures ? 1 : 0)
