import { ArrowRight, KeyRound } from "lucide-react"
import { useMemo } from "react"
import { useLocation } from "wouter"

import type { SecretRequest } from "@shared/types"

import { TonePill } from "@/components/status"
import { Button } from "@/components/ui/button"
import { timeAgo } from "@/lib/format"
import { useStore } from "@/lib/store"
import { useUi } from "@/lib/ui"
import { cn } from "@/lib/utils"

/** Los pedidos de datos (request_secrets) que esperan que los cargues (o que falló la carga y se puede reintentar), del más viejo al más nuevo. */
export function usePendingSecrets(projectId: string | null | undefined): SecretRequest[] {
  const all = useStore((s) => s.secretRequests)
  return useMemo(
    () =>
      Object.values(all)
        .filter((r) => (r.status === "pending" || r.status === "failed") && (!projectId || r.projectId === projectId))
        .sort((a, b) => a.createdAt - b.createdAt),
    [all, projectId]
  )
}

/**
 * Un pedido de datos como fila de lista (tareas flotantes, Bandeja): el título, quién lo pidió y qué claves faltan. Nunca
 * hay valores ni formulario acá: «Cargar» lleva a la tarjeta del chat, donde se cargan.
 */
export function SecretRequestRow({ request, className, onGo }: { request: SecretRequest; className?: string; onGo?: () => void }) {
  const asker = useStore((s) => s.sessions[request.sessionId])
  const [, navigate] = useLocation()
  const setUi = useUi((s) => s.set)
  const keys = request.fields.filter((f) => !f.optional).map((f) => f.key)
  const optional = request.fields.length - keys.length
  const go = () => {
    onGo?.()
    setUi({ reveal: { kind: "secret", id: request.sessionId, item: request.id, at: Date.now() } })
    navigate(`/p/${request.projectId}/s/${request.sessionId}`)
  }
  return (
    <li data-secret-request-id={request.id} className={cn("px-4 py-3 sm:px-5", className)}>
      <div className="flex items-start gap-2">
        <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 font-medium">{request.title}</span>
            {request.status === "failed" && <TonePill tone="error">Falló: reintentá</TonePill>}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            lo pidió{" "}
            {asker ? <span className="name text-foreground">{asker.name}</span> : "una sesión"} · {timeAgo(request.createdAt)}
          </p>
          {request.fields.length > 0 && (
            <p className="mt-1 flex flex-wrap gap-1" aria-label="Datos que faltan">
              {request.fields.map((f) => (
                <code key={f.key} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-2xs break-all">
                  {f.key}
                  {f.optional ? " (opcional)" : ""}
                </code>
              ))}
            </p>
          )}
          {keys.length === 0 && optional > 0 && <span className="sr-only">Todos opcionales</span>}
        </div>
        <Button size="xs" variant="outline" className="shrink-0" onClick={go} title="Ir a la tarjeta del chat, donde se cargan los valores">
          Cargar
          <ArrowRight />
        </Button>
      </div>
    </li>
  )
}
