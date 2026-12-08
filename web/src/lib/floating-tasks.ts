import { create } from "zustand"

import { useStore } from "@/lib/store"

/**
 * Las tareas para vos flotantes en las conversaciones: qué proyecto las tiene abiertas y cuáles
 * están fijadas. Fijar se recuerda en este navegador, por proyecto; abrir sin fijar, no.
 */
const KEY = "control-plane:floating-tasks-pinned"

function load(): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as unknown
    return raw && typeof raw === "object" ? (raw as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

interface FloatingTasksState {
  /** Proyecto cuyo panel está abierto sin fijar (se cierra con Esc o al hacer clic afuera). */
  openFor: string | null
  /** Proyectos con el panel fijado: queda abierto al pasar de una sesión a otra. */
  pinned: Record<string, boolean>
  open: (projectId: string) => void
  /** Cierra el panel (y lo suelta si estaba fijado: cerrarlo es no querer verlo más). */
  close: (projectId: string) => void
  pin: (projectId: string, pinned: boolean) => void
}

export const useFloatingTasks = create<FloatingTasksState>((set) => ({
  openFor: null,
  pinned: load(),
  open: (projectId) => set({ openFor: projectId }),
  close: (projectId) =>
    set((s) => {
      const pinned = { ...s.pinned }
      delete pinned[projectId]
      save(pinned)
      return { openFor: s.openFor === projectId ? null : s.openFor, pinned }
    }),
  pin: (projectId, on) =>
    set((s) => {
      const pinned = { ...s.pinned }
      if (on) pinned[projectId] = true
      else delete pinned[projectId]
      save(pinned)
      // Soltarlo lo deja abierto (como estaba): se cierra después, con Esc o al hacer clic afuera.
      return { pinned, openFor: on ? s.openFor : projectId }
    }),
}))

function save(pinned: Record<string, boolean>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(pinned))
  } catch {
    // sin localStorage: se recuerda mientras la pestaña esté abierta
  }
}

/** Si el panel de este proyecto se ve: abierto o fijado. */
export const isFloatingOpen = (s: Pick<FloatingTasksState, "openFor" | "pinned">, projectId: string) => s.openFor === projectId || !!s.pinned[projectId]

/** Esc: cierra el panel si está abierto sin fijar. Devuelve si lo cerró (para que ese Esc no haga otra cosa). */
export function closeFloatingUnpinned(projectId: string): boolean {
  const s = useFloatingTasks.getState()
  if (s.openFor !== projectId || s.pinned[projectId]) return false
  useFloatingTasks.setState({ openFor: null })
  return true
}

/** Cuántas cosas pendientes tiene el proyecto en el chip (las mismas que cuenta FloatingTasks): tareas abiertas, logins por hacer y datos por cargar. */
export function openTaskCount(projectId: string): number {
  const { tasks, loginRequests, secretRequests } = useStore.getState()
  return (
    Object.values(tasks).filter((t) => t.projectId === projectId && t.status === "open").length +
    Object.values(loginRequests).filter((r) => r.projectId === projectId && r.status === "pending").length +
    Object.values(secretRequests).filter((r) => r.projectId === projectId && (r.status === "pending" || r.status === "failed")).length
  )
}
