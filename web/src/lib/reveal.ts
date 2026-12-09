/** "Reducir movimiento": sin scroll animado ni pulso (un resaltado fijo en su lugar). */
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

/** Cuánto se espera, como mucho, a que un scroll frene (un smooth largo, o uno que nunca llega a empezar). */
const SETTLE_CAP_MS = 2500
/** Cuánto tiene que estar quieto el elemento entre cuadros para darlo por frenado. */
const STILL_MS = 100

/**
 * Espera a que la vista deje de moverse. No alcanza con `scrollend`: no existe en todos los motores (WebKitGTK, el de la app de
 * escritorio en Linux, puede no tenerlo), no se dispara si ya estaba en su lugar y un scroll anidado manda uno por contenedor. Por eso
 * se compara la posición del elemento entre cuadros (rAF): quieto ~100 ms seguidos es que frenó. Con `scrollend` (si el motor lo
 * manda) alcanza con unos pocos cuadros quietos. Y hay un tope por si nunca frena.
 */
export function whenScrollSettles(el: Element, cb: () => void): () => void {
  let raf = 0
  let done = false
  let ended = false
  let last = el.getBoundingClientRect()
  let stillSince = performance.now()
  const started = stillSince
  const onEnd = () => (ended = true)
  document.addEventListener("scrollend", onEnd, true)
  const finish = () => {
    if (done) return
    done = true
    cancelAnimationFrame(raf)
    document.removeEventListener("scrollend", onEnd, true)
    cb()
  }
  const tick = (now: number) => {
    if (done) return
    const r = el.getBoundingClientRect()
    if (Math.abs(r.top - last.top) > 0.5 || Math.abs(r.left - last.left) > 0.5) {
      last = r
      stillSince = now
    }
    const still = now - stillSince
    if (still >= STILL_MS || (ended && still >= 32) || now - started >= SETTLE_CAP_MS) return finish()
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)
  return () => {
    done = true
    cancelAnimationFrame(raf)
    document.removeEventListener("scrollend", onEnd, true)
  }
}

/** El resaltado: un anillo que se abre y se apaga dos veces; con "reducir movimiento", un resaltado fijo de ~1,5 s. */
export function pulse(el: HTMLElement): () => void {
  const reduced = reducedMotion()
  const cls = reduced ? "reveal-hold" : "reveal-flash"
  el.classList.remove("reveal-flash", "reveal-hold")
  void el.offsetWidth
  el.classList.add(cls)
  const t = window.setTimeout(() => el.classList.remove(cls), reduced ? 1500 : 1700)
  return () => {
    window.clearTimeout(t)
    el.classList.remove(cls)
  }
}

/** El contenedor con scroll vertical más cercano (el chat, el panel de tareas, la página del tablero). */
function scroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if ((o === "auto" || o === "scroll" || o === "overlay") && p.scrollHeight > p.clientHeight + 1) return p
  }
  return null
}

/**
 * Centra el elemento en su contenedor con scroll. No se usa `scrollIntoView`: cuando el elemento no se puede centrar (una tarjeta
 * al final del chat), sigue subiendo por los contenedores de afuera y desplaza el marco de la app (que es `overflow: hidden`).
 */
function centerIn(el: HTMLElement, behavior: ScrollBehavior) {
  const box = scroller(el)
  if (!box) return el.scrollIntoView({ block: "nearest", behavior })
  const r = el.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  const top = box.scrollTop + (r.top + r.height / 2) - (b.top + b.height / 2)
  box.scrollTo({ top: Math.max(0, top), behavior })
}

/**
 * Lleva la vista hasta un elemento y, cuando el scroll frena, lo resalta con un pulso. Es lo único que se usa para llegar a algo
 * (propuestas, tareas, pedidos de login y de datos, avisos). Devuelve cómo cancelarlo.
 */
export function scrollToAndPulse(el: HTMLElement): () => void {
  centerIn(el, reducedMotion() ? "auto" : "smooth")
  let stopPulse: (() => void) | null = null
  const stopWait = whenScrollSettles(el, () => (stopPulse = pulse(el)))
  return () => {
    stopWait()
    stopPulse?.()
  }
}

/** Lleva la vista hasta un elemento y lo marca un momento (al llegar desde un aviso). */
export function reveal(el: HTMLElement) {
  scrollToAndPulse(el)
}
