// El dictado: el micrófono, la conexión con /ws/dictation y dónde queda el texto. Vive fuera del
// composer a propósito: si cambiás de sesión en medio, el audio se suelta enseguida y lo dictado
// llega igual al borrador de la sesión donde empezaste.
import { toast } from "sonner"
import { create } from "zustand"

import { findPlaced, insertion, liveParts, movedCaret, swap, type Placed } from "@shared/dictation-text"
import type { DictationClientMessage, DictationRawReason, DictationServerMessage } from "@shared/types"

import { api } from "./api"
import workletUrl from "./dictation-worklet.js?url&no-inline"
import { drafts } from "./drafts"
import { isMac } from "./nav"
import { inDesktop } from "./notify"
import { useStore } from "./store"

/** starting: abriendo el micrófono; recording; finishing: esperando lo crudo; cleaning: esperando lo limpio. */
export type Phase = "starting" | "recording" | "finishing" | "cleaning"

export interface Active {
  sessionId: string
  phase: Phase
  startedAt: number | null
  committed: string
  pending: string
  /** Hace unos segundos que no entra señal. */
  silent: boolean
}

export type Notice =
  | { kind: "cleaned"; sessionId: string; raw: string; clean: string; showing: "clean" | "raw"; placed: Placed }
  /** Editaste mientras limpiaba: quedó lo crudo y la versión limpia se ofrece. */
  | { kind: "offer"; sessionId: string; clean: string; placed: Placed }
  | { kind: "info"; sessionId: string; text: string }

export interface Problem {
  sessionId: string
  title: string
  hint?: string
}

interface DictationState {
  active: Active | null
  notice: Notice | null
  problem: Problem | null
  /** Para el lector de pantalla. */
  announcement: string
}

export const useDictation = create<DictationState>(() => ({ active: null, notice: null, problem: null, announcement: "" }))

const set = useDictation.setState
const announce = (announcement: string) => set({ announcement })
const patch = (p: Partial<Active>) => set((s) => (s.active ? { active: { ...s.active, ...p } } : {}))

/** Si el navegador puede capturar audio (en http que no es localhost, getUserMedia no existe). */
export const canCapture = () => typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== "undefined"

// ------------------------------------------------------------------ el campo donde escribir

interface Field {
  el: () => HTMLTextAreaElement | null
  /** Lo mismo que tocar el micrófono (la descarga, si falta). */
  press: () => void
}

const fields = new Map<string, Field>()
/** Dónde estaba el cursor al irte de una sesión. */
const carets = new Map<string, { start: number; end: number }>()
/** Mientras escribimos nosotros, el onChange del campo no cuenta como una edición tuya. */
let writing = false

/** El composer de una sesión, mientras está en pantalla. Al irte, el dictado de esa sesión termina. */
export function registerField(sessionId: string, field: Field): () => void {
  fields.set(sessionId, field)
  return () => {
    const el = field.el()
    if (el) carets.set(sessionId, { start: el.selectionStart, end: el.selectionEnd })
    if (fields.get(sessionId) === field) fields.delete(sessionId)
    leave(sessionId)
  }
}

export const fieldFor = (sessionId: string) => fields.get(sessionId)

function read(sessionId: string): { value: string; start: number; end: number } {
  const el = fields.get(sessionId)?.el()
  if (el) return { value: el.value, start: el.selectionStart, end: el.selectionEnd }
  const value = drafts.get(sessionId)
  const caret = carets.get(sessionId)
  return { value, start: Math.min(caret?.start ?? value.length, value.length), end: Math.min(caret?.end ?? value.length, value.length) }
}

/**
 * Cambia [from, to) por `insert`. En pantalla va con execCommand, así Ctrl+Z lo deshace; si no
 * está en pantalla, al borrador. `restoreFocus`: si estabas en otro lado, el foco vuelve ahí.
 */
function write(sessionId: string, from: number, to: number, insert: string, { restoreFocus = false } = {}): string {
  const before = read(sessionId)
  const expected = before.value.slice(0, from) + insert + before.value.slice(to)
  const el = fields.get(sessionId)?.el()
  if (!el) {
    drafts.set(sessionId, expected)
    const end = from + insert.length
    carets.set(sessionId, { start: end, end })
    return expected
  }
  const focused = document.activeElement as HTMLElement | null
  writing = true
  try {
    el.focus({ preventScroll: true })
    el.setSelectionRange(from, to)
    if (insert) document.execCommand("insertText", false, insert)
    else if (to > from) document.execCommand("delete")
    if (el.value !== expected) {
      el.setRangeText(insert, from, to, "end")
      el.dispatchEvent(new Event("input", { bubbles: true }))
    }
  } finally {
    writing = false
  }
  if (restoreFocus && focused && focused !== el && focused !== document.body && focused.isConnected) focused.focus({ preventScroll: true })
  return el.value
}

/** Reemplaza un tramo sin mover tu cursor de donde está. */
function replace(sessionId: string, from: number, to: number, insert: string): string {
  const before = read(sessionId)
  const value = write(sessionId, from, to, insert, { restoreFocus: true })
  const el = fields.get(sessionId)?.el()
  el?.setSelectionRange(movedCaret(before.start, from, to, insert.length), movedCaret(before.end, from, to, insert.length))
  return value
}

/** Pone lo dictado donde está el cursor (o sobre la selección). */
function place(sessionId: string, dictated: string): Placed | null {
  const field = read(sessionId)
  const ins = insertion(field.value, field.start, field.end, dictated)
  if (!ins) return null
  // Si mientras tanto te fuiste a otro lado (la terminal, un diálogo), el foco vuelve ahí.
  const value = write(sessionId, ins.from, ins.to, ins.insert, { restoreFocus: true })
  if (!fields.has(sessionId)) {
    const name = useStore.getState().sessions[sessionId]?.name
    toast(name ? `Lo dictado quedó en el borrador de «${name}»` : "Lo dictado quedó en el borrador de la sesión", { id: "dictation-draft" })
  }
  return { ...ins.placed, value }
}

// ------------------------------------------------------------------ los avisos

let noticeTimer: ReturnType<typeof setTimeout> | undefined
const NOTICE_MS: Record<Notice["kind"], number> = { cleaned: 12_000, info: 9_000, offer: 30_000 }

function showNotice(notice: Notice | null) {
  clearTimeout(noticeTimer)
  set({ notice })
  if (notice) noticeTimer = setTimeout(() => set({ notice: null }), NOTICE_MS[notice.kind])
}

/** Con el puntero o el foco encima, el aviso no se va. */
export function holdNotice(hold: boolean) {
  clearTimeout(noticeTimer)
  const notice = useDictation.getState().notice
  if (!hold && notice) noticeTimer = setTimeout(() => set({ notice: null }), NOTICE_MS[notice.kind])
}

export const dismissNotice = () => showNotice(null)
export const dismissProblem = () => set({ problem: null })

/** El campo cambió: "Ver original" ya no tiene sobre qué volver. */
export function fieldEdited(sessionId: string, value: string) {
  const { notice } = useDictation.getState()
  if (!writing && notice?.sessionId === sessionId && notice.kind === "cleaned" && value !== notice.placed.value) showNotice(null)
}

export function toggleOriginal() {
  const n = useDictation.getState().notice
  if (n?.kind !== "cleaned") return
  const showing = n.showing === "clean" ? "raw" : "clean"
  const s = swap(read(n.sessionId).value, n.placed, showing === "raw" ? n.raw : n.clean)
  if (!s) return showNotice(null)
  const value = replace(n.sessionId, s.from, s.to, s.insert)
  set({ notice: { ...n, showing, placed: { ...s.placed, value } } })
  announce(showing === "raw" ? "Se ve el texto original" : "Se ve el texto limpio")
}

export function applyCleanVersion() {
  const n = useDictation.getState().notice
  if (n?.kind !== "offer") return
  const field = read(n.sessionId)
  const found = findPlaced(field.value, n.placed)
  if (found) write(n.sessionId, found.from, found.to, n.clean)
  else {
    const ins = insertion(field.value, field.start, field.end, n.clean)
    if (ins) write(n.sessionId, ins.from, ins.to, ins.insert)
  }
  showNotice(null)
  announce("Se puso el texto limpio")
}

// ------------------------------------------------------------------ una grabación

interface Run {
  sessionId: string
  dead: boolean
  ctx: AudioContext | null
  stream: MediaStream | null
  /** El micrófono llegó a abrirse: lo que falle después es de la conexión, no de él. */
  opened: boolean
  /** La última vez que llegó algo distinto de cero (silenciado llegan ceros). */
  signalAt: number
  node: AudioWorkletNode | null
  flushed: (() => void) | null
  ws: WebSocket | null
  ready: boolean
  wantStop: boolean
  queue: ArrayBuffer[]
  peak: number
  live: { committed: string; pending: string }
  raw: string | null
  placed: Placed | null
  silence: ReturnType<typeof setInterval> | undefined
  deadline: ReturnType<typeof setTimeout> | undefined
}

let run: Run | null = null
let level = 0

/** El nivel del micrófono ahora (0 a 1), para el medidor. */
export const micLevel = () => level

/** Cuánto esperar sin respuesta del server antes de darse por vencido (él tiene sus propios topes). */
const RAW_TIMEOUT_MS = 30_000
/** El server corta la limpieza a los 60 s: esto es por si no llega ni eso. */
const FINAL_TIMEOUT_MS = 70_000
/** Por debajo de esto no hay señal: silenciado llegan ceros. */
const SILENCE_PEAK = 0.01
const SILENCE_AFTER_MS = 4000

const REASONS: Record<DictationRawReason, string | null> = {
  off: null,
  login: "Sin limpiar: Claude Code perdió el login",
  limit: "Sin limpiar: se acabó el uso",
  offline: "Sin limpiar: no hay conexión con Claude",
  timeout: "Sin limpiar: Claude no contestó a tiempo",
  suspicious: "Sin limpiar: la corrección cambiaba demasiado",
  error: "Sin limpiar: falló la limpieza",
}

function micProblem(err: unknown): { title: string; hint?: string } {
  const name = err instanceof Error ? err.name : ""
  if (name === "NotAllowedError" || name === "SecurityError") {
    const site = "Habilitalo en los permisos del sitio, junto a la barra de direcciones."
    const hint = isMac
      ? `Habilitalo en Ajustes del Sistema → Privacidad y seguridad → Micrófono.${inDesktop() ? "" : " Fijate también el permiso del sitio en el navegador."}`
      : inDesktop()
        ? "Revisá que el sistema le deje usar el micrófono a la app."
        : site
    return { title: "No hay permiso para usar el micrófono", hint }
  }
  // Sin micrófono, WebKitGTK da OverconstrainedError; el estándar, NotFoundError.
  if (name === "NotFoundError" || name === "OverconstrainedError") return { title: "No encontré ningún micrófono", hint: "Conectá uno y probá de nuevo." }
  if (name === "NotReadableError" || name === "AbortError") return { title: "No pude abrir el micrófono", hint: "Puede que otra app lo esté usando." }
  return { title: "No se pudo abrir el micrófono", hint: err instanceof Error ? err.message : String(err) }
}

function releaseMic(r: Run) {
  clearInterval(r.silence)
  for (const t of r.stream?.getTracks() ?? []) {
    t.onended = null
    t.stop()
  }
  if (r.node) {
    r.node.port.onmessage = null
    r.node.disconnect()
  }
  void r.ctx?.close().catch(() => {})
  r.stream = r.node = r.ctx = null
  level = 0
}

/** Termina la grabación: suelta el micrófono y cierra la conexión. */
function end(r: Run) {
  if (r.dead) return
  r.dead = true
  clearTimeout(r.deadline)
  releaseMic(r)
  r.queue = []
  if (r.ws && r.ws.readyState <= WebSocket.OPEN) r.ws.close(1000)
  if (run === r) {
    run = null
    set({ active: null })
  }
}

function fail(r: Run, problem: { title: string; hint?: string }) {
  if (r.dead) return
  end(r)
  set({ problem: { sessionId: r.sessionId, ...problem } })
  announce(problem.hint ? `${problem.title}. ${problem.hint}` : problem.title)
}

function info(sessionId: string, text: string) {
  showNotice({ kind: "info", sessionId, text })
  announce(text)
}

/** Se cortó antes de lo crudo: lo que se vio en vivo no se pierde. */
function salvage(r: Run, why: string) {
  if (r.dead) return
  const { committed, pending } = liveParts(r.live.committed, r.live.pending)
  const heard = committed + pending
  if (!heard.trim()) return fail(r, { title: why })
  r.placed = place(r.sessionId, heard)
  end(r)
  info(r.sessionId, `${why}: quedó lo que llegué a escuchar, sin limpiar`)
}

const send = (r: Run, msg: DictationClientMessage) => {
  if (r.ws?.readyState === WebSocket.OPEN) r.ws.send(JSON.stringify(msg))
}

function onMessage(r: Run, msg: DictationServerMessage) {
  if (r.dead) return
  switch (msg.type) {
    case "ready": {
      r.ready = true
      for (const chunk of r.queue) r.ws?.send(chunk)
      r.queue = []
      if (r.wantStop) send(r, { type: "stop" })
      break
    }
    case "live":
      r.live = { committed: msg.committed, pending: msg.pending }
      patch(r.live)
      break
    case "raw": {
      clearTimeout(r.deadline)
      releaseMic(r)
      r.raw = msg.text
      r.placed = place(r.sessionId, msg.text)
      if (!r.placed) {
        end(r)
        info(r.sessionId, "No te escuché: no escribí nada")
        break
      }
      patch({ phase: "cleaning", committed: "", pending: "" })
      announce(useStore.getState().dictation?.clean ? "Texto puesto. Limpiando…" : "Texto puesto")
      r.deadline = setTimeout(() => {
        end(r)
        info(r.sessionId, REASONS.timeout!)
      }, FINAL_TIMEOUT_MS)
      break
    }
    case "final": {
      const placed = r.placed
      end(r)
      if (!msg.cleaned) {
        const reason = msg.reason ? REASONS[msg.reason] : null
        if (reason) info(r.sessionId, reason)
        break
      }
      if (!placed || msg.text.trim() === placed.text) break
      const s = swap(read(r.sessionId).value, placed, msg.text)
      if (!s) {
        showNotice({ kind: "offer", sessionId: r.sessionId, clean: msg.text.trim(), placed })
        announce("Editaste el texto: quedó lo original. La versión limpia está disponible.")
        break
      }
      const value = replace(r.sessionId, s.from, s.to, s.insert)
      showNotice({ kind: "cleaned", sessionId: r.sessionId, raw: placed.text, clean: s.insert, showing: "clean", placed: { ...s.placed, value } })
      // Limpio vacío: la limpieza entendió que era ruido o nada que escribir.
      announce(s.insert ? "Texto limpio" : "No había palabras: saqué el texto")
      break
    }
    case "error": {
      if (msg.code === "too_long") {
        // Manda igual lo crudo y lo limpio de lo que se grabó.
        toast("Llegaste al tope de 10 minutos", { id: "dictation-too-long", description: "El dictado se cortó ahí; queda lo grabado." })
        announce("Llegaste al tope de 10 minutos")
        releaseMic(r)
        patch({ phase: "finishing" })
        break
      }
      if (msg.code === "busy") return fail(r, { title: "Ya hay un dictado en curso", hint: "Puede ser otra pestaña o ventana. Terminalo y probá de nuevo." })
      // Lo crudo ya está puesto y ahí queda: falta lo limpio, y con "engine" quizá el final de lo dicho.
      if (r.raw !== null) {
        end(r)
        info(r.sessionId, msg.message || REASONS.error!)
        break
      }
      salvage(r, msg.message || "Falló el dictado")
      break
    }
  }
}

function onClose(r: Run) {
  if (r.dead) return
  if (r.raw !== null) {
    end(r)
    info(r.sessionId, "Sin limpiar: se cortó la conexión")
    return
  }
  salvage(r, "Se cortó la conexión del dictado")
}

async function connect(r: Run) {
  const { token } = await api.dictationStart(r.sessionId)
  if (r.dead) return
  const proto = location.protocol === "https:" ? "wss" : "ws"
  const ws = new WebSocket(`${proto}://${location.host}/ws/dictation?session=${encodeURIComponent(r.sessionId)}&token=${encodeURIComponent(token)}`)
  r.ws = ws
  ws.onopen = () => send(r, { type: "start", sampleRate: 16000 })
  ws.onmessage = (ev) => {
    try {
      onMessage(r, JSON.parse(String(ev.data)) as DictationServerMessage)
    } catch (err) {
      console.error("Mensaje de dictado inválido", err)
    }
  }
  ws.onclose = () => onClose(r)
}

function newContext(): AudioContext {
  try {
    return new AudioContext({ sampleRate: 16000 })
  } catch {
    return new AudioContext()
  }
}

async function openMic(r: Run) {
  // Sin timeout: en la Mac queda en espera mientras el cartel del sistema está abierto.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  })
  if (r.dead) {
    for (const t of stream.getTracks()) t.stop()
    return
  }
  r.stream = stream
  r.opened = true
  r.signalAt = Date.now()
  let source: MediaStreamAudioSourceNode
  try {
    source = r.ctx!.createMediaStreamSource(stream)
  } catch {
    // Firefox no conecta un micrófono a un contexto de otra frecuencia: se remuestrea en el worklet.
    void r.ctx!.close()
    r.ctx = new AudioContext()
    source = r.ctx.createMediaStreamSource(stream)
  }
  const ctx = r.ctx!
  await ctx.audioWorklet.addModule(workletUrl)
  if (r.dead) return
  const node = new AudioWorkletNode(ctx, "dictation-capture")
  r.node = node
  node.port.onmessage = ({ data }) => {
    if (data.type === "flushed") return r.flushed?.()
    r.peak = Math.max(r.peak, data.peak)
    if (data.peak > 0) r.signalAt = Date.now()
    level = Math.max(data.peak, level * 0.7)
    if (r.ready && r.ws?.readyState === WebSocket.OPEN) r.ws.send(data.pcm)
    else r.queue.push(data.pcm)
  }
  source.connect(node)
  node.connect(ctx.destination)
  await ctx.resume()
  if (r.dead) return

  const startedAt = Date.now()
  patch({ phase: "recording", startedAt })
  announce("Grabando. Enter o «Listo» para terminar, Escape para cancelar.")
  const track = stream.getAudioTracks()[0]
  if (track) track.onended = () => finishDictation()
  r.silence = setInterval(() => {
    // Desde el principio sin nada que se oiga, o ceros desde hace rato (lo silenciaron en el medio).
    const now = Date.now()
    const silent = (now - startedAt >= SILENCE_AFTER_MS && r.peak < SILENCE_PEAK) || now - Math.max(r.signalAt, startedAt) >= SILENCE_AFTER_MS
    if (silent !== useDictation.getState().active?.silent) {
      patch({ silent })
      if (silent) announce("No te estoy escuchando: fijate si el micrófono está silenciado")
    }
  }, 500)
  await connect(r)
}

export function startDictation(sessionId: string) {
  if (run || !canCapture()) return
  showNotice(null)
  const r: Run = {
    sessionId,
    dead: false,
    ctx: null,
    stream: null,
    opened: false,
    signalAt: 0,
    node: null,
    flushed: null,
    ws: null,
    ready: false,
    wantStop: false,
    queue: [],
    peak: 0,
    live: { committed: "", pending: "" },
    raw: null,
    placed: null,
    silence: undefined,
    deadline: undefined,
  }
  run = r
  set({ problem: null, active: { sessionId, phase: "starting", startedAt: null, committed: "", pending: "", silent: false } })
  announce("Abriendo el micrófono")
  // El contexto se crea en el mismo gesto que lo pide (si no, algunos navegadores lo dejan suspendido).
  r.ctx = newContext()
  openMic(r).catch((err: unknown) => {
    if (r.opened) salvage(r, err instanceof Error ? err.message : "No se pudo empezar el dictado")
    else fail(r, micProblem(err))
  })
}

/** "Listo": suelta el micrófono y pide el texto. */
export function finishDictation() {
  const r = run
  const active = useDictation.getState().active
  if (!r || !active) return
  if (active.phase === "starting") return void cancelDictation()
  if (active.phase !== "recording") return
  patch({ phase: "finishing", silent: false })
  announce("Transcribiendo")
  r.deadline = setTimeout(() => salvage(r, "El dictado no contestó"), RAW_TIMEOUT_MS)
  // Primero sale lo que quedaba en el worklet; enseguida se suelta el micrófono.
  void new Promise<void>((done) => {
    r.flushed = done
    if (r.node) r.node.port.postMessage("flush")
    setTimeout(done, 250)
  }).then(() => {
    if (r.dead) return
    releaseMic(r)
    if (r.ready) send(r, { type: "stop" })
    else r.wantStop = true
  })
}

/** Enter con el foco fuera de un control (el cuadro lo maneja solo): también es "Listo". */
export function dictationEnter(sessionId: string, e: KeyboardEvent): boolean {
  const active = useDictation.getState().active
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) return false
  if (active?.sessionId !== sessionId || active.phase !== "recording" || e.target !== document.body) return false
  e.preventDefault()
  finishDictation()
  return true
}

/** Escape o "Cancelar": no queda nada. Mientras limpia, queda lo crudo. Dice si había algo que cancelar. */
export function cancelDictation(): boolean {
  const r = run
  if (!r) return false
  send(r, { type: "cancel" })
  end(r)
  announce(r.raw === null ? "Dictado cancelado" : "Quedó el texto sin limpiar")
  return true
}

/** Te fuiste de la sesión: la grabación termina y el texto llega a su borrador. */
function leave(sessionId: string) {
  if (run?.sessionId !== sessionId) return
  finishDictation()
}

// Al cerrar o recargar, que no quede prendida la luz del micrófono.
if (typeof window !== "undefined") window.addEventListener("pagehide", () => void (run && releaseMic(run)))

// ------------------------------------------------------------------ el atajo

/** Mantenido más que esto es "apretar para hablar"; un toque corto queda prendido hasta otro toque. */
const HOLD_MS = 450

/**
 * El atajo apretado (ver shared/shortcuts.ts). Con un toque empieza y termina; mantenido, termina
 * al soltar.
 */
export function dictationKeyDown(sessionId: string, e: KeyboardEvent) {
  if (e.repeat) return
  const active = useDictation.getState().active
  if (active) {
    if (active.sessionId === sessionId) finishDictation()
    return
  }
  const field = fields.get(sessionId)
  if (!field) return
  const code = e.code
  const pressedAt = Date.now()
  field.press()
  if (!run) return
  const release = () => {
    stop()
    // Soltado antes de que abra el micrófono (un cartel de permiso): queda como un toque.
    if (Date.now() - pressedAt >= HOLD_MS && useDictation.getState().active?.phase === "recording") finishDictation()
  }
  // En la Mac, con ⌘ apretado no llega el keyup de la letra: también vale soltar el modificador.
  const up = (ev: KeyboardEvent) => {
    if (ev.code !== code && ev.key !== "Alt" && ev.key !== "Meta") return
    // Firefox abre el menú al soltar Alt solo.
    ev.preventDefault()
    release()
  }
  const stop = () => {
    window.removeEventListener("keyup", up, true)
    window.removeEventListener("blur", release)
  }
  window.addEventListener("keyup", up, true)
  window.addEventListener("blur", release)
}
