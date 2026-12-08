import { ArrowDown, Copy } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { applyOutput, EMPTY_OUTPUT, OUTPUT_POLL_MS, stateOf, taskTitle, type OutputState } from "@shared/background-tasks"
import type { BackgroundTask } from "@shared/types"

import { TaskIcon } from "@/components/background-tasks"
import { TonePill } from "@/components/status"
import { Button } from "@/components/ui/button"
import { FloatingWindow } from "@/components/ui/floating-window"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useIsRemote } from "@/lib/access"
import { api } from "@/lib/api"
import { useBackgroundOutput, type OutputTarget } from "@/lib/background"
import { reason } from "@/lib/errors"
import { useStore } from "@/lib/store"

/** Cuánto falta del fondo para seguir considerando que el usuario "está al final". */
const AT_END_PX = 24
/** Con la ventana minimizada o la pestaña escondida, se pregunta más de vez en cuando. */
const SLOW_POLL_MS = 6000
const ERROR_POLL_MS = 4000

/**
 * La salida de una tarea, en vivo: pide la cola al abrir y después lo nuevo desde el último offset. Termina de
 * preguntar cuando el server dice que la tarea terminó y se leyó todo.
 */
function useTaskOutput(target: OutputTarget | null, minimized: boolean) {
  const [out, setOut] = useState<OutputState>(EMPTY_OUTPUT)
  const [error, setError] = useState<string | null>(null)
  const slow = useRef(minimized)
  slow.current = minimized

  useEffect(() => {
    let state = EMPTY_OUTPUT
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    setOut(EMPTY_OUTPUT)
    setError(null)
    if (!target) return
    const tick = async () => {
      let next = OUTPUT_POLL_MS
      try {
        const res = await api.backgroundOutput(target.sessionId, target.taskId, state.offset)
        if (cancelled) return
        state = applyOutput(state, res)
        setOut(state)
        setError(null)
        if (state.done) return
        if (slow.current || document.hidden) next = SLOW_POLL_MS
      } catch (err) {
        if (cancelled) return
        setError(reason(err))
        next = ERROR_POLL_MS
      }
      timer = setTimeout(() => void tick(), next)
    }
    void tick()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // `target` entero no: es un objeto nuevo cada vez que se abre (aunque sea la misma tarea).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.sessionId, target?.taskId])

  return { out, error }
}

/** El contenido de la ventana: estado arriba, la salida abajo (monoespaciada, siguiendo el final). */
function OutputBody({ out, error, task }: { out: OutputState; error: string | null; task: BackgroundTask | undefined }) {
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [atEnd, setAtEnd] = useState(true)

  // Siguiendo el final, salvo que el usuario haya scrolleado para arriba.
  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [out.text, error])

  // Al volver de minimizada (estaba escondida: el scroll no se movió) o al cambiar el tamaño, sigue donde estaba.
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    const end = el.scrollHeight - el.scrollTop - el.clientHeight <= AT_END_PX
    stick.current = end
    setAtEnd(end)
  }
  const goEnd = () => {
    const el = scroller.current
    if (!el) return
    stick.current = true
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
    setAtEnd(true)
  }

  const loading = out.offset === null && !error
  const empty = out.offset !== null && out.text === ""

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-1.5 text-2xs text-muted-foreground" data-output-status>
        {task ? (
          <>
            <TonePill tone={stateOf(task).tone}>{stateOf(task).label}</TonePill>
            {task.command && (
              <span className="min-w-0 flex-1 truncate font-mono" title={task.command}>
                {task.command}
              </span>
            )}
          </>
        ) : (
          <span>La tarea ya no está en la lista.</span>
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="Salida de la tarea" className="absolute inset-0 overflow-auto bg-background p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" data-output-scroll>
          {out.cut && <p className="mb-2 text-2xs text-muted-foreground">Se muestra solo el final de la salida.</p>}
          {loading && (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner />
              Abriendo la salida…
            </div>
          )}
          {error && out.offset === null && (
            <p role="alert" className="text-xs text-muted-foreground">
              {error}
            </p>
          )}
          {error && out.offset !== null && <p className="mb-2 text-2xs text-status-pending">No se pudo actualizar la salida: {error}</p>}
          {empty && <p className="text-xs text-muted-foreground">Todavía no escribió nada.</p>}
          {out.text !== "" && (
            <pre className="font-mono text-xs leading-relaxed break-all whitespace-pre-wrap" data-output-text>
              {out.text}
            </pre>
          )}
        </div>
        {!atEnd && (
          <Button size="sm" variant="secondary" className="absolute right-3 bottom-3 shadow-md" onClick={goEnd} data-output-jump>
            <ArrowDown />
            Ir al final
          </Button>
        )}
      </div>
    </>
  )
}

/** La ventana de la salida de una tarea en segundo plano, montada una vez en la app. Desde otro dispositivo no existe (la ruta es solo de esta máquina). */
export function BackgroundOutputHost() {
  const remote = useIsRemote()
  const target = useBackgroundOutput((s) => s.target)
  const minimized = useBackgroundOutput((s) => s.minimized)
  const { setMinimized, close } = useBackgroundOutput.getState()
  const session = useStore((s) => (target ? s.sessions[target.sessionId] : undefined))
  const task = session?.backgroundTasks?.find((t) => t.id === target?.taskId)
  const { out, error } = useTaskOutput(remote ? null : target, minimized)
  if (remote) return null

  const title = task ? taskTitle(task) : "Salida"
  const state = task ? stateOf(task) : null

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(out.text)
      toast.success("Salida copiada")
    } catch {
      toast.error("No se pudo copiar")
    }
  }

  return (
    <FloatingWindow
      open={Boolean(target)}
      title={`Salida: ${title}${session ? ` · ${session.name}` : ""}`}
      heading={
        <span className="flex min-w-0 items-baseline gap-1.5">
          {task && <TaskIcon task={task} className="self-center" />}
          <span className="truncate text-xs font-semibold">{title}</span>
          {session && <span className="name hidden truncate text-xs font-normal text-muted-foreground sm:inline">· {session.name}</span>}
        </span>
      }
      chipLabel={
        <span className="flex items-center gap-1.5">
          {task && <TaskIcon task={task} />}
          <span className="truncate text-xs">{title}</span>
          {state && <span className="shrink-0 text-2xs text-muted-foreground">{state.label}</span>}
        </span>
      }
      minimized={minimized}
      onMinimizedChange={setMinimized}
      onClose={close}
      storageKey="background-output-window"
      defaultSize={{ w: 640, h: 420 }}
      actions={
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label="Copiar la salida" onClick={() => void copy()}>
              <Copy />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Copiar la salida</TooltipContent>
        </Tooltip>
      }
    >
      {target && <OutputBody key={`${target.sessionId}:${target.taskId}`} out={out} error={error} task={task} />}
    </FloatingWindow>
  )
}
