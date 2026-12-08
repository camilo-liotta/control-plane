import { Cog, Radio, Square, SquareTerminal, TextAlignStart } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { Link } from "wouter"

import { eventsText, LOST_TASK_HINT, runningText, sinceText, stateOf, taskTitle } from "@shared/background-tasks"
import type { BackgroundTask, Session } from "@shared/types"

import { TonePill } from "@/components/status"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useCan, useIsRemote } from "@/lib/access"
import { api } from "@/lib/api"
import { openBackgroundPanel, useBackgroundOutput } from "@/lib/background"
import { duration, timeAgo } from "@/lib/format"
import { cn } from "@/lib/utils"

/** Un comando o una escucha (Monitor): el ícono dice cuál es. */
export function TaskIcon({ task, className }: { task: Pick<BackgroundTask, "kind">; className?: string }) {
  const Icon = task.kind === "monitor" ? Radio : task.kind === "shell" ? SquareTerminal : Cog
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", className)} aria-hidden />
}

const kindName = (t: Pick<BackgroundTask, "kind">) => (t.kind === "monitor" ? "Escucha" : t.kind === "shell" ? "Comando" : "Tarea")

/** "Cortar": la tarea se corta con un pedido de control a Claude Code (no mata procesos ni interrumpe el turno). */
function StopControl({ task, session }: { task: BackgroundTask; session: Session }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const stopping = busy || task.stopRequestedAt !== null

  const stop = async () => {
    setConfirming(false)
    setBusy(true)
    try {
      await api.stopBackgroundTask(session.id, task.id)
    } catch (err) {
      toast.error("No se pudo cortar", { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  if (confirming)
    return (
      <span className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="text-muted-foreground">¿Cortar {task.kind === "monitor" ? "la escucha" : "el comando"}?</span>
        <span className="basis-full text-2xs text-muted-foreground">La sesión se entera y puede responder (gasta un turno).</span>
        <Button size="xs" variant="destructive" onClick={() => void stop()}>
          Cortar
        </Button>
        <Button size="xs" variant="ghost" onClick={() => setConfirming(false)}>
          No
        </Button>
      </span>
    )
  return (
    <Button size="xs" variant="outline" disabled={stopping} onClick={() => setConfirming(true)}>
      {stopping ? <Spinner /> : <Square />}
      {stopping ? "Cortando…" : "Cortar"}
    </Button>
  )
}

/**
 * Una tarea que la sesión dejó en segundo plano: qué es, desde cuándo corre (o cómo terminó), cuántos eventos
 * le pasó a la sesión si es una escucha, y "Ver salida" / "Cortar". Las terminadas se ven apagadas.
 */
export function TaskRow({ task, session, now, showSession }: { task: BackgroundTask; session: Session; now: number; showSession?: boolean }) {
  const control = useCan("control")
  const remote = useIsRemote()
  const open = useBackgroundOutput((s) => s.open)
  const watching = useBackgroundOutput((s) => s.target?.sessionId === session.id && s.target.taskId === task.id)
  const running = task.status === "running"
  const state = stateOf(task)
  const title = taskTitle(task)
  const command = task.command?.trim() && task.command.trim() !== title ? task.command.trim() : null
  // La salida no sale por el acceso remoto: ahí no hay botón.
  const canWatch = task.hasOutput && !remote
  const facts = [
    running ? `desde ${sinceText(task.startedAt, now)}` : task.endedAt ? `${task.status === "lost" ? "perdida" : "terminó"} ${timeAgo(task.endedAt, now)}` : null,
    !running && task.endedAt && task.status !== "lost" ? `duró ${duration(task.endedAt - task.startedAt)}` : null,
    task.kind === "monitor" ? eventsText(task.eventCount) : null,
    task.kind === "monitor" && task.lastEventAt ? `el último ${timeAgo(task.lastEventAt, now)}` : null,
  ].filter(Boolean)

  return (
    <li className={cn("py-2.5", !running && "opacity-70")} data-background-task={task.id} data-task-status={task.status}>
      <div className="flex items-start gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="mt-0.5 flex">
              <TaskIcon task={task} />
              <span className="sr-only">{kindName(task)}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent>{task.kind === "monitor" ? "Escucha: corre un comando y le pasa cada línea a la sesión como evento" : kindName(task)}</TooltipContent>
        </Tooltip>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-start gap-2">
            <p className="min-w-0 flex-1 text-xs">
              {showSession && (
                <Link href={`/p/${session.projectId}/s/${session.id}`} className="name mr-1.5 hover:underline">
                  {session.name}
                </Link>
              )}
              <span className="font-medium" title={title}>
                {title}
              </span>
            </p>
            <TonePill tone={state.tone} className="shrink-0" title={task.status === "lost" ? LOST_TASK_HINT : (task.summary ?? undefined)}>
              {state.label}
            </TonePill>
          </div>
          {command && (
            <p className="line-clamp-2 font-mono text-2xs break-all text-muted-foreground" title={command}>
              {command}
            </p>
          )}
          {facts.length > 0 && <p className="text-2xs text-muted-foreground">{facts.join(" · ")}</p>}
          {(canWatch || (running && control)) && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {canWatch && (
                <Button size="xs" variant="outline" aria-pressed={watching} onClick={() => open({ sessionId: session.id, taskId: task.id })}>
                  <TextAlignStart />
                  Ver salida
                </Button>
              )}
              {running && control && <StopControl task={task} session={session} />}
            </div>
          )}
        </div>
      </div>
    </li>
  )
}

/**
 * El indicador de lo que una sesión tiene corriendo en segundo plano: una antena con el número. Al tocarlo
 * abre "En segundo plano" en el panel de la sesión. Con `plain` es solo la marca (dentro de un link, que ya navega).
 */
export function BackgroundBadge({ session, plain, className }: { session: Session; plain?: boolean; className?: string }) {
  const n = session.backgroundRunning ?? 0
  if (n <= 0) return null
  const label = runningText(n)
  const mark = (
    <>
      <Radio className="size-3.5" aria-hidden />
      <span className="tabular-nums">{n}</span>
      <span className="sr-only">{label}</span>
    </>
  )
  if (plain)
    return (
      <span className={cn("inline-flex shrink-0 items-center gap-0.5 text-2xs text-status-working", className)} title={label} onClick={() => openBackgroundPanel(session.id)} data-background-badge>
        {mark}
      </span>
    )
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className={cn("gap-1 px-2 text-xs text-status-working", className)}
          onClick={() => openBackgroundPanel(session.id)}
          aria-label={`${label}: ver en el panel`}
          data-background-badge
        >
          {mark}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
