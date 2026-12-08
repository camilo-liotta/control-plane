import { useEffect } from "react"
import { toast } from "sonner"
import { create } from "zustand"

import type { EditorSettings } from "@shared/types"

import { useCan } from "@/lib/access"
import { api } from "@/lib/api"

export const EDITOR_NAMES: Record<EditorSettings["kind"], string> = {
  code: "VS Code",
  cursor: "Cursor",
  custom: "tu editor",
}

interface EditorState {
  settings: EditorSettings | null
  load: () => Promise<void>
  save: (patch: Partial<EditorSettings>) => Promise<EditorSettings>
}

/** El editor con el que se abren los cambios de una sesión (lo guarda el server, que es quien lo lanza). */
export const useEditorStore = create<EditorState>((set) => ({
  settings: null,
  load: async () => {
    try {
      set({ settings: await api.editor() })
    } catch {}
  },
  save: async (patch) => {
    const settings = await api.saveEditor(patch)
    set({ settings })
    return settings
  },
}))

export function useEditor(): EditorSettings | null {
  const settings = useEditorStore((s) => s.settings)
  const load = useEditorStore((s) => s.load)
  // El editor es de esta máquina: desde otro dispositivo no se pide (el server lo niega).
  const manage = useCan("manage")
  useEffect(() => {
    if (manage && !settings) void load()
  }, [manage, settings, load])
  return settings
}

/**
 * Abrir el proyecto (o una de sus carpetas o un worktree) en el editor de Ajustes. `can` es false desde
 * otro dispositivo: abrir el editor es de esta máquina, así que ahí no se ofrece. Si falla, el toast de siempre.
 */
export function useOpenInEditor(projectId: string) {
  const settings = useEditor()
  const can = useCan("manage")
  const name = settings ? EDITOR_NAMES[settings.kind] : "VS Code"
  const open = async (path?: string) => {
    try {
      await api.openProjectInEditor(projectId, path)
    } catch (err) {
      toast.error("No se pudo abrir en el editor", { description: err instanceof Error ? err.message : String(err) })
    }
  }
  /** Un archivo del proyecto (ruta relativa), no la carpeta. */
  const openFile = async (path: string) => {
    try {
      await api.openPath(projectId, path)
    } catch (err) {
      toast.error("No se pudo abrir en el editor", { description: err instanceof Error ? err.message : String(err) })
    }
  }
  return { open, openFile, can, name, label: `Abrir en ${name}` }
}
