import { createContext, useContext, useMemo, useState } from "react"

import { textRefs } from "@shared/file-refs"
import { textIdRefs } from "@shared/refs"

import { RefLink } from "@/components/ref-link"
import { useCan } from "@/lib/access"
import { api } from "@/lib/api"
import { EDITOR_NAMES, useEditor, useEditorStore } from "@/lib/editor"
import { useResolvedRef, type RefScope } from "@/lib/file-refs"
import { failed } from "@/lib/errors"

const ScopeContext = createContext<RefScope | null>(null)

/**
 * Las rutas a archivos que aparecen adentro (en el markdown o en un <RefText>) se buscan en este
 * proyecto y, si hay, en la carpeta de esta sesión. Sin esto, no se linkea nada.
 */
export function FileRefScope({ projectId, sessionId, children }: RefScope & { children: React.ReactNode }) {
  // Sin gestión (desde otro dispositivo) no hay carpetas que abrir: sin alcance, nada se linkea ni se resuelve.
  const manage = useCan("manage")
  const value = useMemo(() => (manage ? { projectId, sessionId } : null), [manage, projectId, sessionId])
  useEditor() // para el nombre del editor en el tooltip, una vez por bloque
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>
}

export const useRefScope = () => useContext(ScopeContext)

/**
 * Una ruta que, si existe en el proyecto, se abre en el editor al hacer clic. Mientras no se sabe (o si
 * no existe) se ve igual que el texto de alrededor.
 */
export function FileRefLink({ input, children }: { input: string; children: React.ReactNode }) {
  const scope = useRefScope()
  const [el, setEl] = useState<HTMLSpanElement | null>(null)
  const ref = useResolvedRef(scope, input, el)
  const kind = useEditorStore((s) => s.settings?.kind)
  if (!scope || !ref) return <span ref={setEl}>{children}</span>
  return (
    <a
      href="#"
      className="file-ref"
      title={`Abrir en ${kind ? EDITOR_NAMES[kind] : "VS Code"}`}
      onClick={(e) => {
        e.preventDefault()
        api.openPath(scope.projectId, input, scope.sessionId).catch(failed("abrir el archivo"))
      }}
    >
      {children}
    </a>
  )
}

/**
 * Texto plano (sin markdown) con las referencias linkeadas: las rutas a archivos (si hay con qué resolverlas) y los pedidos
 * (`[título](cp:id)` o un id suelto de propuesta, plan, tarea o pedido), que se dibujan con su título vivo.
 */
export function RefText({ text }: { text: string }) {
  const scope = useRefScope()
  const parts = useMemo(() => {
    const out: ({ text: string } | { file: string } | { id: string; label: string | null })[] = []
    const files = (chunk: string) => {
      let pos = 0
      for (const r of scope ? textRefs(chunk) : []) {
        if (r.start > pos) out.push({ text: chunk.slice(pos, r.start) })
        out.push({ file: r.input })
        pos = r.end
      }
      if (pos < chunk.length) out.push({ text: chunk.slice(pos) })
    }
    let pos = 0
    for (const r of textIdRefs(text)) {
      if (r.start > pos) files(text.slice(pos, r.start))
      out.push({ id: r.id, label: r.label })
      pos = r.end
    }
    if (pos < text.length) files(text.slice(pos))
    return out
  }, [scope, text])
  if (parts.length === 1 && "text" in parts[0]!) return <>{text}</>
  return (
    <>
      {parts.map((p, i) =>
        "text" in p ? (
          p.text
        ) : "file" in p ? (
          <FileRefLink key={i} input={p.file}>
            {p.file}
          </FileRefLink>
        ) : (
          <RefLink key={i} id={p.id} label={p.label} />
        )
      )}
    </>
  )
}
