import { GripHorizontal, Minus, X } from "lucide-react"
import * as React from "react"
import { createPortal } from "react-dom"
import { create } from "zustand"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/**
 * Una ventana flotante que NO es modal: no tapa ni bloquea lo que hay abajo (el chat, el composer).
 *
 * - Se arrastra desde el encabezado (o con las flechas, con el foco en el agarre; Shift = pasos largos),
 *   se redimensiona desde la esquina de abajo a la derecha, se minimiza a un chip y se cierra.
 * - Recuerda su posición y su tamaño en `localStorage[storageKey]` (solo la geometría) y nunca queda
 *   fuera de la ventana del navegador, tampoco si esta se achica.
 * - En angosto (< 640 px) es una hoja a pantalla completa, sin arrastrar ni redimensionar.
 * - Minimizada, sigue montada (el contenido conserva su estado, por ejemplo lo que no se guardó) pero escondida.
 * - Accesibilidad: `role="dialog"` con `aria-modal="false"` y nombre `title`; al abrirla se enfoca y al
 *   cerrarla el foco vuelve a donde estaba; Esc con el foco adentro la cierra (si lo atiende primero
 *   algo de adentro, como un menú, no).
 * - Se dibuja en un portal sobre `document.body` con `z-40`: arriba de la página, abajo de los menús y diálogos (`z-50`).
 *
 * `onClose` no cierra solo: el padre decide (puede pedir confirmación) y deja de montarla con `open={false}`.
 */
export interface FloatingWindowProps {
  open: boolean
  /** El nombre accesible de la ventana (y el texto del encabezado si no se pasa `heading`). */
  title: string
  heading?: React.ReactNode
  onClose: () => void
  minimized: boolean
  onMinimizedChange: (minimized: boolean) => void
  /** Dónde se guardan posición y tamaño. */
  storageKey: string
  defaultSize?: { w: number; h: number }
  minSize?: { w: number; h: number }
  /** Lo que muestra el chip cuando está minimizada (por defecto, `title`). */
  chipLabel?: React.ReactNode
  /** Botones del encabezado, antes de minimizar y cerrar. */
  actions?: React.ReactNode
  className?: string
  children: React.ReactNode
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const MARGIN = 8
const NARROW = "(max-width: 639px)"
/** Cuánto se corre en escalera la tercera ventana (y las que siguen). */
const CASCADE = 36
/** Dónde empieza (de arriba) la segunda ventana: debajo del encabezado de la página. */
const TOP_RIGHT_Y = 84

/** Mete `r` entera dentro de la ventana (`vw` × `vh`), achicándola si hace falta, sin bajar de `min`. */
export function clampRect(r: Rect, vw: number, vh: number, min: { w: number; h: number }): Rect {
  const w = Math.max(Math.min(r.w, vw - MARGIN * 2), Math.min(min.w, vw - MARGIN * 2))
  const h = Math.max(Math.min(r.h, vh - MARGIN * 2), Math.min(min.h, vh - MARGIN * 2))
  return {
    w,
    h,
    x: Math.min(Math.max(r.x, MARGIN), Math.max(MARGIN, vw - w - MARGIN)),
    y: Math.min(Math.max(r.y, MARGIN), Math.max(MARGIN, vh - h - MARGIN)),
  }
}

/**
 * Cuál de las ventanas flotantes está arriba: la que se abrió o tocaste última. Todas van en `z-40`; la de arriba, en `z-[41]`
 * (siguen debajo de los menús y diálogos, `z-50`). Así, con dos ventanas que se pisan, tocar una la trae al frente.
 */
const useFloatingTop = create<{ top: string | null; raise: (id: string) => void }>((set) => ({ top: null, raise: (id) => set({ top: id }) }))

function useNarrow() {
  const [narrow, setNarrow] = React.useState(() => window.matchMedia(NARROW).matches)
  React.useEffect(() => {
    const mq = window.matchMedia(NARROW)
    const on = () => setNarrow(mq.matches)
    mq.addEventListener("change", on)
    return () => mq.removeEventListener("change", on)
  }, [])
  return narrow
}

function loadRect(key: string): Rect | null {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<Rect> | null
    if (raw && [raw.x, raw.y, raw.w, raw.h].every((n) => typeof n === "number" && Number.isFinite(n))) return raw as Rect
  } catch {}
  return null
}

function saveRect(key: string, r: Rect) {
  try {
    localStorage.setItem(key, JSON.stringify(r))
  } catch {}
}

/**
 * Abajo a la izquierda del área principal (al lado de la barra lateral), un poco arriba del composer del chat.
 * Si ya hay otra ventana flotante a la vista (la del `.env`, la de una salida), la nueva va arriba a la derecha,
 * debajo del encabezado de la página: así las dos barras de título quedan a la vista y se pueden mover por separado.
 * Una tercera se corre en escalera desde ahí.
 */
function defaultRect(size: { w: number; h: number }): Rect {
  const left = document.querySelector('[data-slot="sidebar-inset"]')?.getBoundingClientRect().left ?? 0
  const others = [...document.querySelectorAll<HTMLElement>("[data-floating-window]")].filter((el) => getComputedStyle(el).display !== "none").length
  if (others === 0) return { x: left + 12, y: window.innerHeight - size.h - 112, ...size }
  const step = (others - 1) * CASCADE
  return { x: window.innerWidth - size.w - 12 - step, y: TOP_RIGHT_Y + step, ...size }
}

export function FloatingWindow({
  open,
  title,
  heading,
  onClose,
  minimized,
  onMinimizedChange,
  storageKey,
  defaultSize = { w: 560, h: 460 },
  minSize = { w: 360, h: 280 },
  chipLabel,
  actions,
  className,
  children,
}: FloatingWindowProps) {
  const narrow = useNarrow()
  const ref = React.useRef<HTMLDivElement>(null)
  const chipRef = React.useRef<HTMLButtonElement>(null)
  const titleId = React.useId()
  const raise = useFloatingTop((s) => s.raise)
  const isTop = useFloatingTop((s) => s.top === titleId)
  const [rect, setRect] = React.useState<Rect | null>(null)
  const rectRef = React.useRef<Rect | null>(null)
  rectRef.current = rect

  const fit = React.useCallback((r: Rect) => clampRect(r, window.innerWidth, window.innerHeight, minSize), [minSize])

  // Al abrirse: la geometría guardada (o la de por defecto), ya metida en la ventana; y el foco adentro.
  const returnTo = React.useRef<HTMLElement | null>(null)
  React.useEffect(() => {
    if (!open) return
    setRect(fit(loadRect(storageKey) ?? defaultRect(defaultSize)))
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => {
      const back = returnTo.current
      if (back?.isConnected) back.focus()
    }
    // Solo al abrir y cerrar: cambiar `defaultSize` o `minSize` en el aire no la mueve.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, storageKey])

  // Al achicar el navegador, que no quede afuera (la guardada no se pisa: al agrandarlo, vuelve donde estaba).
  React.useEffect(() => {
    if (!open) return
    const on = () => setRect((r) => (r ? fit(r) : r))
    window.addEventListener("resize", on)
    return () => window.removeEventListener("resize", on)
  }, [open, fit])

  // La que se abre, o se restaura, queda arriba.
  React.useEffect(() => {
    if (open && !minimized) raise(titleId)
  }, [open, minimized, raise, titleId])

  // Enfocar al abrirse y al volver de minimizada (si el foco no estaba ya adentro).
  React.useEffect(() => {
    if (!open || minimized || !rect) return
    const el = ref.current
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true })
    // `rect` recién se calcula al abrir: la primera vez que existe, se enfoca.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, minimized, rect === null])

  const commit = (r: Rect) => {
    const next = fit(r)
    setRect(next)
    return next
  }

  const startDrag = (e: React.PointerEvent) => {
    if (narrow || e.button !== 0 || (e.target as HTMLElement).closest("button, a, input, select, textarea")) return
    const start = rectRef.current
    if (!start) return
    e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const ox = e.clientX - start.x
    const oy = e.clientY - start.y
    let last = start
    const move = (ev: PointerEvent) => {
      last = fit({ ...start, x: ev.clientX - ox, y: ev.clientY - oy })
      setRect(last)
    }
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      el.removeEventListener("pointercancel", up)
      saveRect(storageKey, last)
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
    el.addEventListener("pointercancel", up)
  }

  const startResize = (e: React.PointerEvent) => {
    const start = rectRef.current
    if (narrow || e.button !== 0 || !start) return
    e.preventDefault()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    let last = start
    const move = (ev: PointerEvent) => {
      last = fit({ ...start, w: start.w + ev.clientX - e.clientX, h: start.h + ev.clientY - e.clientY })
      setRect(last)
    }
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      el.removeEventListener("pointercancel", up)
      saveRect(storageKey, last)
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
    el.addEventListener("pointercancel", up)
  }

  const nudge = (e: React.KeyboardEvent) => {
    const r = rectRef.current
    const step = e.shiftKey ? 64 : 16
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key]
    if (!r || !d || narrow) return
    e.preventDefault()
    saveRect(storageKey, commit({ ...r, x: r.x + d[0]!, y: r.y + d[1]! }))
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Los eventos de un portal (un menú abierto desde adentro) también burbujean por React: esos no cuentan.
    if (e.key !== "Escape" || e.defaultPrevented || !ref.current?.contains(e.target as Node)) return
    e.preventDefault()
    e.stopPropagation()
    onClose()
  }

  if (!open || !rect) return null

  const restore = () => {
    onMinimizedChange(false)
  }
  const minimize = () => {
    onMinimizedChange(true)
    // El foco no puede quedar en lo que se esconde.
    requestAnimationFrame(() => chipRef.current?.focus())
  }

  return createPortal(
    <>
      <div
        ref={ref}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onPointerDownCapture={() => raise(titleId)}
        style={narrow ? undefined : { left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
        className={cn(
          minimized ? "hidden" : "flex",
          isTop ? "z-[41]" : "z-40",
          "fixed flex-col overflow-hidden bg-popover text-popover-foreground shadow-xl outline-none",
          narrow ? "inset-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]" : "rounded-xl border border-border ring-1 ring-foreground/5",
          className
        )}
        data-floating-window=""
      >
        <div
          onPointerDown={startDrag}
          className={cn("flex shrink-0 items-center gap-1 border-b border-border bg-muted/40 py-1 pr-1.5 pl-1", !narrow && "cursor-grab touch-none select-none active:cursor-grabbing")}
        >
          {!narrow && (
            <button
              type="button"
              onKeyDown={nudge}
              aria-label="Mover la ventana (flechas; con Shift, más)"
              title="Mover la ventana"
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <GripHorizontal className="size-4" />
            </button>
          )}
          <div id={titleId} className={cn("min-w-0 flex-1 truncate text-ui font-medium", narrow && "pl-2")}>
            {heading ?? title}
          </div>
          {actions}
          <Button size="icon-sm" variant="ghost" onClick={minimize} aria-label="Minimizar" title="Minimizar">
            <Minus />
          </Button>
          <Button size="icon-sm" variant="ghost" onClick={onClose} aria-label="Cerrar" title="Cerrar (Esc)">
            <X />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        {!narrow && (
          <div
            onPointerDown={startResize}
            aria-hidden
            className="absolute right-0 bottom-0 z-10 size-4 cursor-nwse-resize touch-none after:absolute after:right-1 after:bottom-1 after:size-2 after:rounded-br-[3px] after:border-r-2 after:border-b-2 after:border-muted-foreground/50"
          />
        )}
      </div>
      {minimized && (
        <div
          className="fixed z-40 flex items-center overflow-hidden rounded-full border border-border bg-popover text-ui shadow-lg"
          style={narrow ? { left: 12, bottom: 12 } : { left: rect.x, top: Math.max(MARGIN, rect.y + rect.h - 36) }}
        >
          <button
            ref={chipRef}
            type="button"
            onClick={restore}
            aria-label={`Restaurar: ${title}`}
            className="flex h-9 max-w-64 items-center gap-1.5 pr-1 pl-3.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <span className="truncate">{chipLabel ?? title}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            title="Cerrar"
            className="flex size-9 items-center justify-center text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}
    </>,
    document.body
  )
}
