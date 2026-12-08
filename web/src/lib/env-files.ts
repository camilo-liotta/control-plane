import { useCallback, useEffect, useRef, useState } from "react"
import { create } from "zustand"

import type { EnvFile } from "@shared/types"

import { api } from "@/lib/api"
import { failed } from "@/lib/errors"

/**
 * La ventana del editor de `.env`: una sola, con el archivo que está abierto. Acá solo viven ids y
 * banderas; el contenido (los valores son secretos) vive en el estado del editor y se va con él al cerrar.
 */
export interface EnvTarget {
  projectId: string
  path: string
}

/** Lo que espera confirmación porque hay cambios sin guardar. */
export type EnvAsk = { kind: "close" } | { kind: "open"; target: EnvTarget }

interface EnvWindowState {
  target: EnvTarget | null
  minimized: boolean
  /** El editor tiene cambios sin guardar. */
  dirty: boolean
  ask: EnvAsk | null
  /** Sube al guardar o crear un archivo: las listas se vuelven a pedir. */
  rev: number
  open: (target: EnvTarget) => void
  requestClose: () => void
  /** Cierra sin preguntar (ya se confirmó o no hay cambios). */
  close: () => void
  setMinimized: (minimized: boolean) => void
  setDirty: (dirty: boolean) => void
  setAsk: (ask: EnvAsk | null) => void
  bump: () => void
}

const same = (a: EnvTarget | null, b: EnvTarget) => a?.projectId === b.projectId && a.path === b.path

export const useEnvWindow = create<EnvWindowState>((set, get) => ({
  target: null,
  minimized: false,
  dirty: false,
  ask: null,
  rev: 0,
  open: (target) => {
    const s = get()
    if (same(s.target, target)) return set({ minimized: false })
    // Con cambios sin guardar, cambiar de archivo pregunta antes.
    if (s.target && s.dirty) return set({ ask: { kind: "open", target }, minimized: false })
    set({ target, minimized: false, dirty: false, ask: null })
  },
  requestClose: () => (get().dirty ? set({ ask: { kind: "close" }, minimized: false }) : get().close()),
  close: () => set({ target: null, minimized: false, dirty: false, ask: null }),
  setMinimized: (minimized) => set({ minimized }),
  setDirty: (dirty) => set((s) => (s.dirty === dirty ? s : { dirty })),
  setAsk: (ask) => set({ ask }),
  bump: () => set((s) => ({ rev: s.rev + 1 })),
}))

/** La carpeta de un `.env` ("" si está en la raíz) y su nombre. */
export function splitEnvPath(path: string) {
  const i = path.lastIndexOf("/")
  return { dir: i === -1 ? "" : path.slice(0, i), name: path.slice(i + 1) }
}

/**
 * Los `.env` de un proyecto. Se piden cuando `active` (la sección está desplegada), al volver el foco a
 * la ventana y cuando se guarda o crea alguno. Una respuesta de un proyecto anterior no pisa a la actual.
 */
export function useEnvFiles(projectId: string, active: boolean) {
  const rev = useEnvWindow((s) => s.rev)
  const [files, setFiles] = useState<EnvFile[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const current = useRef(projectId)
  current.current = projectId

  const load = useCallback(() => {
    const id = projectId
    return api.envFiles(id).then(
      (r) => {
        if (current.current !== id) return
        setFiles(r.files)
        setError(null)
      },
      (err) => {
        if (current.current === id) setError(err)
      }
    )
  }, [projectId])

  useEffect(() => {
    setFiles(null)
    setError(null)
  }, [projectId])

  useEffect(() => {
    if (!active) return
    void load()
    const onFocus = () => document.visibilityState === "visible" && void load()
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onFocus)
    return () => {
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onFocus)
    }
  }, [active, load, rev])

  return { files, error, reload: load }
}

/** Crea un `.env` copiando una plantilla (en su misma carpeta) y lo abre en el editor. */
export async function createEnvFromTemplate(projectId: string, template: EnvFile) {
  const { dir } = splitEnvPath(template.path)
  const path = dir ? `${dir}/.env` : ".env"
  try {
    await api.createEnvFile(projectId, path, template.path)
  } catch (err) {
    failed("crear el .env")(err)
    return
  }
  const { bump, open } = useEnvWindow.getState()
  bump()
  open({ projectId, path })
}
