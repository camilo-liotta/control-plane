import { ClipboardList, FileKey, ListOrdered, KeyRound, Send } from "lucide-react"
import { useLocation } from "wouter"

import { openRef, REF_NOT_AVAILABLE, useRefInfo, type RefIcon } from "@/lib/refs"
import { cn } from "@/lib/utils"

const ICONS: Record<RefIcon, typeof Send> = { proposal: Send, plan: ListOrdered, task: ClipboardList, login: KeyRound, secret: FileKey }

/**
 * Una referencia a una propuesta, plan, tarea o pedido (login o de datos): el título vivo del store, un ícono por tipo y su
 * estado si aporta. Un clic lleva a lo que nombra y lo resalta. Si ya no existe, queda apagada (con el texto del link, si lo
 * había) y el clic lo dice. `label`: el texto que escribió la sesión, solo para cuando ya no está.
 */
export function RefLink({ id, label }: { id: string; label?: string | null }) {
  const info = useRefInfo(id)
  const [location, navigate] = useLocation()
  const go = () => openRef(id, { location, navigate })
  if (!info) {
    return (
      <button
        type="button"
        onClick={go}
        title={REF_NOT_AVAILABLE}
        aria-label={`${label || id}: ${REF_NOT_AVAILABLE.toLowerCase()}`}
        className="cursor-pointer rounded-sm text-left text-muted-foreground/80 underline decoration-dotted underline-offset-2 outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        data-ref-id={id}
        data-ref-gone
      >
        {label || id}
      </button>
    )
  }
  const Icon = ICONS[info.icon]
  return (
    <button
      type="button"
      onClick={go}
      title={`${info.type} · ${info.stateFull}`}
      data-ref-id={id}
      data-ref-kind={info.icon}
      className={cn(
        "cursor-pointer rounded-md bg-muted/70 px-1.5 py-0.5 text-left align-baseline font-medium text-foreground [box-decoration-break:clone] hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
        "box-decoration-clone outline-hidden"
      )}
    >
      <Icon className="mr-1 inline size-3.5 align-[-0.15em] text-muted-foreground" aria-hidden />
      <span className="sr-only">{info.type}: </span>
      {info.title}
      {info.state && <span className="ml-1.5 text-xs font-normal text-muted-foreground">· {info.state}</span>}
    </button>
  )
}
