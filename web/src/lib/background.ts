import { create } from "zustand"

import { usePanelSections } from "@/lib/panel-sections"
import { useUi } from "@/lib/ui"

/**
 * La ventana con la salida de una tarea en segundo plano: una sola, con la tarea que está abierta.
 * Convive con la del editor de `.env` (son dos ventanas distintas, con su propia posición guardada).
 */
export interface OutputTarget {
  sessionId: string
  taskId: string
}

interface OutputWindowState {
  target: OutputTarget | null
  minimized: boolean
  open: (target: OutputTarget) => void
  close: () => void
  setMinimized: (minimized: boolean) => void
}

export const useBackgroundOutput = create<OutputWindowState>((set) => ({
  target: null,
  minimized: false,
  open: (target) => set({ target, minimized: false }),
  close: () => set({ target: null, minimized: false }),
  setMinimized: (minimized) => set({ minimized }),
}))

/**
 * Muestra "En segundo plano" en el panel de la sesión: abre la sección, y en pantallas angostas el panel
 * (que es una hoja). Si la sesión no es la que está abierta, la página la atiende al llegar.
 */
export function openBackgroundPanel(sessionId: string) {
  usePanelSections.getState().reveal("scheduled")
  useUi.getState().set({ panelRequest: { sessionId, at: Date.now() } })
}

/** Baja el panel hasta "En segundo plano" (la instancia que se ve: el panel fijo o el de la hoja). */
export function scrollToBackgroundSection() {
  const sections = [...document.querySelectorAll<HTMLElement>('[data-panel-section="scheduled"]')]
  const visible = sections.find((el) => el.offsetParent !== null) ?? sections[0]
  visible?.scrollIntoView({ block: "nearest", behavior: "smooth" })
}
