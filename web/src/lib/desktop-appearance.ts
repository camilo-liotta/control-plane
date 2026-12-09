import { useSyncExternalStore } from "react"

/**
 * La apariencia nativa de la app de escritorio (lienzo translúcido, semáforos de Mac), tal como la
 * pone la app en `window.__CONTROL_PLANE_DESKTOP__`. En el navegador no hay nada de esto y no cambia nada.
 */
export type Translucency = "vibrancy" | "transparent" | null

export interface DesktopAppearance {
  platform: "macos" | "linux" | "windows" | null
  /** Lo activo ahora en esta ventana. */
  translucency: Translucency
  /** El ajuste guardado: puede diferir de `translucency` si hay que reabrir la app. */
  translucencyEnabled: boolean
  /** Px CSS que ocupan los semáforos de Mac superpuestos a la ventana. */
  titleBarInset: { top: number; left: number } | null
  /** La app puede cambiar la transparencia (Mac y Linux). */
  canSetTranslucency: boolean
}

export const APPEARANCE_EVENT = "cp-desktop-appearance"

type Raw = {
  platform?: unknown
  translucency?: unknown
  translucencyEnabled?: unknown
  titleBarInset?: unknown
  setAppearance?: unknown
}

const PLATFORMS = ["macos", "linux", "windows"] as const
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, 200) : 0)

/** Lee el objeto de la app (validado: un valor raro cuenta como "sin eso"). */
export function readDesktopAppearance(raw: Raw | undefined | null = typeof window === "undefined" ? undefined : (window.__CONTROL_PLANE_DESKTOP__ as Raw | undefined)): DesktopAppearance {
  const platform = PLATFORMS.find((p) => p === raw?.platform) ?? null
  const translucency: Translucency = raw?.translucency === "vibrancy" || raw?.translucency === "transparent" ? raw.translucency : null
  const inset = raw?.titleBarInset as { top?: unknown; left?: unknown } | null | undefined
  const titleBarInset = inset && typeof inset === "object" ? { top: num(inset.top), left: num(inset.left) } : null
  return {
    platform,
    translucency,
    translucencyEnabled: raw?.translucencyEnabled === true,
    titleBarInset: titleBarInset && (titleBarInset.top > 0 || titleBarInset.left > 0) ? titleBarInset : null,
    canSetTranslucency: (platform === "macos" || platform === "linux") && typeof raw?.setAppearance === "function",
  }
}

/** Le pasa a la app lo que cambió (tema, transparencia). Sin app, no hace nada. */
export function setDesktopAppearance(a: { theme?: "light" | "dark"; translucency?: boolean }) {
  const desktop = window.__CONTROL_PLANE_DESKTOP__
  if (typeof desktop?.setAppearance !== "function") return
  try {
    // Como método (con `this`): la app puede tenerlo como método del objeto.
    desktop.setAppearance(a)
  } catch {}
}

/** Pone en `<html>` lo que usa el CSS: `data-translucency` y el espacio de los semáforos. */
export function applyDesktopAppearance(a: DesktopAppearance = readDesktopAppearance()) {
  const root = document.documentElement
  if (a.translucency) root.dataset.translucency = a.translucency
  else delete root.dataset.translucency
  if (a.titleBarInset) {
    root.style.setProperty("--cp-inset-top", `${a.titleBarInset.top}px`)
    root.style.setProperty("--cp-inset-left", `${a.titleBarInset.left}px`)
    root.dataset.titlebarInset = "true"
  } else {
    root.style.removeProperty("--cp-inset-top")
    root.style.removeProperty("--cp-inset-left")
    delete root.dataset.titlebarInset
  }
}

let current = readDesktopAppearance()
const same = (a: DesktopAppearance, b: DesktopAppearance) =>
  a.platform === b.platform &&
  a.translucency === b.translucency &&
  a.translucencyEnabled === b.translucencyEnabled &&
  a.canSetTranslucency === b.canSetTranslucency &&
  a.titleBarInset?.top === b.titleBarInset?.top &&
  a.titleBarInset?.left === b.titleBarInset?.left

const listeners = new Set<() => void>()
function refresh() {
  const next = readDesktopAppearance()
  if (!same(current, next)) current = next
  applyDesktopAppearance(current)
  listeners.forEach((l) => l())
}

/** Se llama una vez al arrancar: aplica lo actual (antes de pintar) y escucha los cambios. */
export function installDesktopAppearance() {
  refresh()
  window.addEventListener(APPEARANCE_EVENT, refresh)
}

export function useDesktopAppearance(): DesktopAppearance {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    () => current
  )
}
