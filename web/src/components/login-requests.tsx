import { Check, KeyRound, Lock, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "wouter"

import type { Draft, LoginNeedState, LoginRequest } from "@shared/types"

import { TonePill } from "@/components/status"
// TEMPORAL (ver login-action-shim.tsx): pasa a "@/components/tools/cli-login" cuando entre el PR de TRAY.
import { LoginAction } from "@/components/tools/login-action-shim"
import { STATE } from "@/components/tools/cli-login"
import type { Tone } from "@/lib/status"
import { Button } from "@/components/ui/button"
import { ConfirmAction } from "@/components/ui/confirm-action"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useAccess, useCan } from "@/lib/access"
import { api } from "@/lib/api"
import { failed } from "@/lib/errors"
import { timeAgo } from "@/lib/format"
import { useStore } from "@/lib/store"
import { cn } from "@/lib/utils"

/** "GitHub CLI" o "GitHub CLI · personal" (si el CLI tiene varias credenciales). */
export const needName = (n: Pick<LoginNeedState, "name" | "label">) => (n.label ? `${n.name} · ${n.label}` : n.name)

/** El estado de un login para la pastilla: un CLI que no está instalado no tiene a qué loguearse todavía. */
export const needState = (n: Pick<LoginNeedState, "state" | "installed">): { label: string; tone: Tone } => (n.installed === false ? { label: "No instalado", tone: "idle" } : STATE[n.state])

/** "GitHub CLI", "GitHub CLI y Google Cloud CLI", "A, B y C" (con «(no instalado)» al que falta instalar). */
export const needList = (needs: Pick<LoginNeedState, "name" | "label" | "installed">[]) => {
  const names = needs.map((n) => (n.installed === false ? `${needName(n)} (no instalado)` : needName(n)))
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} y ${names.at(-1)}`
}

/** Los pedidos de login de un proyecto que siguen pendientes, del más viejo al más nuevo. */
export function usePendingLogins(projectId: string | null | undefined): LoginRequest[] {
  const all = useStore((s) => s.loginRequests)
  return useMemo(
    () =>
      Object.values(all)
        .filter((r) => r.status === "pending" && (!projectId || r.projectId === projectId))
        .sort((a, b) => a.createdAt - b.createdAt),
    [all, projectId]
  )
}

// ------------------------------------------------------------------ el pedido de login (request_login)

/** Lo que dice un pedido pendiente: para qué, el botón de login con su panel y "Ya no hace falta". */
function LoginRequestBody({ request, showAsker }: { request: LoginRequest; showAsker?: boolean }) {
  const respond = useCan("respond")
  const asker = useStore((s) => s.sessions[request.sessionId])
  const [dismissing, setDismissing] = useState(false)
  const dismiss = () => {
    setDismissing(true)
    void api
      .dismissLoginRequest(request.id)
      .catch(failed("descartar el pedido de login"))
      .finally(() => setDismissing(false))
  }
  return (
    <div className="mt-2 space-y-2">
      {request.why && <p className="text-sm text-muted-foreground">{request.why}</p>}
      <LoginAction need={{ cli: request.need.cli, credential: request.need.credential }} projectId={request.projectId} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {showAsker && (
          <span className="text-xs text-muted-foreground">
            lo pidió{" "}
            {asker ? (
              <Link href={`/p/${asker.projectId}/s/${asker.id}`} className="name text-foreground hover:underline">
                {asker.name}
              </Link>
            ) : (
              "una sesión"
            )}
          </span>
        )}
        {respond && (
          <Button size="xs" variant="ghost" className="ml-auto text-muted-foreground" disabled={dismissing} onClick={dismiss} title="Se lo aviso a la sesión que lo pidió">
            <X />
            Ya no hace falta
          </Button>
        )}
      </div>
    </div>
  )
}

/** El pedido en el chat: la tarjeta con el botón mientras está pendiente; después, una línea (logueado o descartado). */
export function LoginRequestCard({ request }: { request: LoginRequest }) {
  const name = needName(request.state)
  if (request.status === "done") {
    return (
      <div data-login-request-id={request.id} data-login-request-status="done" className="flex items-center gap-2 py-1 text-sm text-muted-foreground motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-300">
        <Check className="size-4 shrink-0 text-status-done" aria-hidden />
        <span>
          Logueado en <span className="font-medium text-foreground">{name}</span>
        </span>
        {request.doneAt && <span className="ml-auto text-xs">{timeAgo(request.doneAt)}</span>}
      </div>
    )
  }
  if (request.status === "dismissed") {
    return (
      <div data-login-request-id={request.id} data-login-request-status="dismissed" className="flex items-center gap-2 py-1 text-sm text-muted-foreground/70">
        <KeyRound className="size-4 shrink-0" aria-hidden />
        <span>Pedido de login en {name}: ya no hacía falta</span>
      </div>
    )
  }
  const state = needState(request.state)
  return (
    <article data-login-request-id={request.id} data-login-request-status="pending" className="surface-card p-4">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h3 className="font-medium">Hace falta que te loguees en {name}</h3>
        <TonePill tone={state.tone}>{state.label}</TonePill>
        <span className="ml-auto text-xs text-muted-foreground" title={new Date(request.createdAt).toLocaleString("es-AR")}>
          {timeAgo(request.createdAt)}
        </span>
      </header>
      <LoginRequestBody request={request} />
    </article>
  )
}

/** El pedido como una fila de lista (tareas flotantes, Bandeja): el título, quién lo pidió, el botón y "Ya no hace falta". */
export function LoginRequestRow({ request, className }: { request: LoginRequest; className?: string }) {
  const state = needState(request.state)
  return (
    <li data-login-request-id={request.id} className={cn("px-4 py-3 sm:px-5", className)}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 font-medium">Loguearte en {needName(request.state)}</span>
        <TonePill tone={state.tone}>{state.label}</TonePill>
      </div>
      <LoginRequestBody request={request} showAsker />
    </li>
  )
}

// ------------------------------------------------------------------ propuestas frenadas por un login

/** Si la propuesta está frenada por un login y, cuando se libera, un rato "recién liberada" (para la transición). */
export function useBlocked(draft: Draft) {
  const by = draft.state === "ready" || draft.state === "staged" ? draft.blockedBy : []
  const blocked = by.length > 0
  const [released, setReleased] = useState(false)
  const was = useRef(blocked)
  useEffect(() => {
    if (was.current && !blocked && draft.state === "ready") {
      setReleased(true)
      const t = window.setTimeout(() => setReleased(false), 4000)
      was.current = blocked
      return () => window.clearTimeout(t)
    }
    was.current = blocked
  }, [blocked, draft.state])
  return { blocked, by, released }
}

/** "Frenada: falta loguear X", con el botón de login de cada uno ahí mismo; al liberarse, un aviso que se apaga solo. */
export function BlockedBanner({ draft, blocked, by, released, className }: { draft: Draft } & ReturnType<typeof useBlocked> & { className?: string }) {
  if (released && !blocked) {
    return (
      <p data-draft-released className={cn("mt-3 flex items-center gap-2 text-xs text-status-done motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-300", className)} role="status">
        <Check className="size-3.5 shrink-0" aria-hidden />
        Liberada: ya te logueaste, la propuesta puede salir.
      </p>
    )
  }
  if (!blocked) return null
  return (
    <div data-draft-blocked className={cn("mt-3 rounded-xl border border-status-attention-lamp/40 bg-status-attention-lamp/8 p-3", className)}>
      <p className="flex items-start gap-2 text-sm font-medium text-status-attention">
        <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span>Frenada: falta loguear {needList(by)}</span>
      </p>
      <p className="mt-0.5 pl-5.5 text-xs text-muted-foreground">Se libera sola cuando te loguees.</p>
      <div className="mt-2 space-y-2">
        {by.map((n) => (
          <LoginAction key={`${n.cli}:${n.credential}`} need={{ cli: n.cli, credential: n.credential }} projectId={draft.projectId} className="bg-card" />
        ))}
      </div>
    </div>
  )
}

/** El botón de enviar de una propuesta frenada: deshabilitado, y el tooltip dice por qué. */
export function BlockedSend({ blocked, by, children }: { blocked: boolean; by: LoginNeedState[]; children: React.ReactNode }) {
  if (!blocked) return <>{children}</>
  const why = `Falta loguear ${needList(by)}. Se libera sola cuando te loguees.`
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* El botón deshabilitado no recibe el foco ni el mouse: el que habla es este contenedor. */}
        <span tabIndex={0} className="inline-flex rounded-md outline-hidden focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Enviar, deshabilitado: ${why}`}>
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent>{why}</TooltipContent>
    </Tooltip>
  )
}

/** «Enviar igual»: manda la propuesta frenada con `force`, previa confirmación. No existe desde otro dispositivo. */
export function SendAnyway({ blocked, by, disabled, onSend }: { blocked: boolean; by: LoginNeedState[]; disabled?: boolean; onSend: () => Promise<unknown> | void }) {
  const respond = useCan("respond")
  const local = useAccess((s) => s.caps?.mode === "local")
  if (!blocked || !respond || !local) return null
  return (
    <ConfirmAction
      title="¿Enviarla igual?"
      description={`Falta loguear ${needList(by)}. Si la sesión lo necesita, va a fallar o a quedar esperando. Si querés, esperá: sale sola cuando te loguees.`}
      confirmLabel="Enviar igual"
      destructive={false}
      onConfirm={() => onSend()}
    >
      <Button size="sm" variant="outline" disabled={disabled} className="text-muted-foreground">
        Enviar igual
      </Button>
    </ConfirmAction>
  )
}
