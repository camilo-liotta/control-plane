import { ClipboardList, ExternalLink, Pin, X } from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { Link } from "wouter"

import type { LoginRequest, SecretRequest } from "@shared/types"
import { shortcutText } from "@shared/shortcuts"
import { taskUrgent } from "@shared/task-order"

import { LoginRequestRow, usePendingLogins } from "@/components/login-requests"
import { SecretRequestRow, usePendingSecrets } from "@/components/secret-pending"
import { OpenTaskList, useProjectTasks, type ProjectTasks } from "@/components/user-tasks"
import { Button, buttonVariants } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { isFloatingOpen, useFloatingTasks } from "@/lib/floating-tasks"
import { isMac } from "@/lib/nav"
import { reveal } from "@/lib/reveal"
import { useStore } from "@/lib/store"
import { useUi } from "@/lib/ui"
import { cn } from "@/lib/utils"

/** En 380 px la tarjeta no entra al lado del chat: se abre como hoja desde abajo. */
const NARROW = "(max-width: 639px)"
const subscribeNarrow = (cb: () => void) => {
  const mql = window.matchMedia(NARROW)
  mql.addEventListener("change", cb)
  return () => mql.removeEventListener("change", cb)
}
const useNarrow = () => useSyncExternalStore(subscribeNarrow, () => window.matchMedia(NARROW).matches, () => false)

/** La hora, cada minuto: "vence pronto" cambia con el reloj. */
function useMinute() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(id)
  }, [])
  return now
}

/** Algo abierto encima (diálogo, menú, lista): un clic o un Esc ahí no es "afuera" del panel. */
const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-sonner-toaster]'

/**
 * Las tareas para vos del proyecto, flotando en las conversaciones: un chip arriba a la derecha del
 * chat (si hay tareas abiertas) y, al tocarlo, una tarjeta no modal con las mismas tareas y acciones
 * que el tablero. Va adentro del área de mensajes (`relative`): no tapa el composer, la terminal ni
 * el panel de la sesión, y se acomoda sola al alto que queda.
 */
export function FloatingTasks({ projectId }: { projectId: string }) {
  const view = useProjectTasks(projectId)
  const now = useMinute()
  const narrow = useNarrow()
  const open = useFloatingTasks((s) => isFloatingOpen(s, projectId))
  const pinned = useFloatingTasks((s) => !!s.pinned[projectId])
  const { open: openPanel, close, pin } = useFloatingTasks.getState()
  // Los logins que pidieron las sesiones (request_login) van arriba, como un grupo, y suman a la cuenta.
  const logins = usePendingLogins(projectId)
  const stuck = useStore((s) => Object.values(s.drafts).some((d) => d.projectId === projectId && d.blockedBy.length > 0))
  const secrets = usePendingSecrets(projectId)
  const count = view.shownOpen.length + logins.length + secrets.length
  // Alerta: algo frena a una sesión, vence pronto o una propuesta espera un login.
  const urgent = [...view.shownOpen.filter((t) => taskUrgent(t, now)), ...(stuck || secrets.length > 0 ? [null] : [])]
  const waiting = view.shownOpen.filter((t) => t.blocking).length
  const panelId = useId()
  const chip = useRef<HTMLButtonElement>(null)
  const card = useRef<HTMLElement>(null)

  // Sin tareas abiertas no hay chip ni tarjeta, y una apertura vieja no puede reaparecer con la próxima tarea.
  useEffect(() => {
    if (count === 0 && useFloatingTasks.getState().openFor === projectId) useFloatingTasks.setState({ openFor: null })
  }, [count, projectId])

  // En la hoja (angosto) no se fija: es modal y taparía el chat para siempre.
  const sheetOpen = useFloatingTasks((s) => s.openFor === projectId)
  const shown = count > 0 && (narrow ? sheetOpen : open)
  const card_ = shown && !narrow

  // El foco va a la tarjeta cuando la abrís vos (no al volver a una sesión con el panel fijado) y,
  // si lo tenía ahí adentro, vuelve al chip cuando se cierra.
  const wasShown = useRef(card_)
  const focusInside = useRef(false)
  useEffect(() => {
    if (card_ && !wasShown.current) requestAnimationFrame(() => card.current?.focus({ preventScroll: true }))
    if (!card_ && wasShown.current && focusInside.current) {
      focusInside.current = false
      requestAnimationFrame(() => chip.current?.focus({ preventScroll: true }))
    }
    wasShown.current = card_
  }, [card_])

  // Sin fijar, un clic afuera la cierra. (Esc: lo maneja GlobalShortcuts, que ya sabe de diálogos y de la terminal.)
  useEffect(() => {
    if (!card_ || pinned) return
    const onDown = (e: PointerEvent) => {
      const el = e.target
      if (!(el instanceof Element)) return
      if (card.current?.contains(el) || chip.current?.contains(el) || el.closest(OVERLAY)) return
      useFloatingTasks.setState({ openFor: null })
    }
    document.addEventListener("pointerdown", onDown, true)
    return () => document.removeEventListener("pointerdown", onDown, true)
  }, [card_, pinned])

  // Una tarea nueva: el chip aparece (o se anima) y el lector de pantalla la anuncia.
  const items = useMemo(
    () => [...view.shownOpen.map((t) => ({ id: t.id, title: t.title })), ...logins.map((r) => ({ id: r.id, title: `loguearte en ${r.state.name}` })), ...secrets.map((r) => ({ id: r.id, title: `cargar datos: ${r.title}` }))],
    [view.shownOpen, logins, secrets]
  )
  const seen = useRef(new Set(items.map((t) => t.id)))
  const [arrival, setArrival] = useState<{ n: number; title: string }>({ n: 0, title: "" })
  useEffect(() => {
    const fresh = items.filter((t) => !seen.current.has(t.id))
    seen.current = new Set(items.map((t) => t.id))
    if (fresh.length) setArrival((a) => ({ n: a.n + 1, title: fresh[0]!.title }))
  }, [items])

  // Una referencia a una tarea (cp:t_…) desde el chat: abre el panel, baja dentro de él hasta la tarea, la despliega y la resalta.
  const pendingReveal = useUi((s) => s.reveal)
  const setUi = useUi((s) => s.set)
  const [revealItem, setRevealItem] = useState<string | null>(null)
  const clearTag = useRef(view.setTag)
  clearTag.current = view.setTag
  useEffect(() => {
    if (pendingReveal?.kind !== "floating-task" || pendingReveal.id !== projectId || !pendingReveal.item) return
    const item = pendingReveal.item
    const selector = `[data-floating-tasks-panel] [data-task-id="${CSS.escape(item)}"], [data-floating-tasks-sheet] [data-task-id="${CSS.escape(item)}"]`
    clearTag.current(null)
    useFloatingTasks.getState().open(projectId)
    setRevealItem(item)
    let raf = 0
    let tries = 0
    // Unos cuadros para que el panel se dibuje y la fila se despliegue antes de medir a dónde hay que bajar.
    let wait = 3
    const look = () => {
      const el = wait-- > 0 ? null : document.querySelector<HTMLElement>(selector)
      if (el && !el.hidden) {
        reveal(el)
        setUi({ reveal: null })
      } else if (++tries < 90) raf = requestAnimationFrame(look)
      else setUi({ reveal: null })
    }
    raf = requestAnimationFrame(look)
    return () => cancelAnimationFrame(raf)
  }, [pendingReveal, projectId, setUi])

  const tone = urgent.length > 0
  const label =
    `${count} ${count === 1 ? "tarea abierta" : "tareas abiertas"}` +
    (logins.length > 0 ? `, ${logins.length === 1 ? "un login pendiente" : `${logins.length} logins pendientes`}` : "") +
    (secrets.length > 0 ? `, ${secrets.length === 1 ? "un pedido de datos para cargar" : `${secrets.length} pedidos de datos para cargar`}` : "") +
    (waiting > 0 ? `, ${waiting === 1 ? "una frena a una sesión" : `${waiting} frenan a sesiones`}` : "") +
    (urgent.length > waiting ? ", alguna vence pronto, frena una propuesta o hay datos por cargar" : "")
  const shortcut = shortcutText("tasks", isMac)

  return (
    <>
      {/* Anuncia las que llegan: tiene que existir siempre, aunque el chip no esté. */}
      <span role="status" className="sr-only">
        {arrival.n > 0 ? `Tarea nueva para vos: ${arrival.title}` : ""}
      </span>
      {count > 0 && (
        <div className="pointer-events-none absolute top-3 right-4 z-30 flex max-h-[calc(100%-1.5rem)] w-[min(380px,calc(100%-2rem))] flex-col items-end gap-2">
          <button
            ref={chip}
            type="button"
            aria-expanded={shown}
            aria-controls={card_ ? panelId : undefined}
            aria-label={`Tareas para vos: ${label}`}
            title={`Tareas para vos · ${shortcut}`}
            data-floating-tasks-chip
            data-tone={tone ? "attention" : "neutral"}
            onClick={() => (shown ? close(projectId) : openPanel(projectId))}
            className={cn(
              "pointer-events-auto relative flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-popover px-3 text-sm font-medium shadow-overlay ring-1 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
              "motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:slide-in-from-top-2 motion-safe:duration-200",
              tone ? "text-status-attention ring-status-attention-lamp/60" : "ring-foreground/10"
            )}
          >
            <ClipboardList className="size-4" aria-hidden />
            <span aria-hidden>
              {count} {count === 1 ? "tarea" : "tareas"}
            </span>
            {tone && <span aria-hidden className="size-1.5 rounded-full bg-status-attention-lamp" />}
            {arrival.n > 0 && <span key={arrival.n} aria-hidden className="task-chip-ping pointer-events-none absolute inset-0 rounded-full" />}
          </button>
          {card_ && (
            <section
              ref={card}
              id={panelId}
              role="region"
              aria-label="Tareas para vos"
              tabIndex={-1}
              data-floating-tasks-panel
              onFocus={() => (focusInside.current = true)}
              onBlur={(e) => {
                if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) focusInside.current = false
              }}
              className="pointer-events-auto flex max-h-[70vh] min-h-0 w-full flex-col overflow-hidden rounded-2xl bg-popover text-sm text-popover-foreground shadow-overlay ring-1 ring-foreground/10 outline-none motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-2 motion-safe:duration-150"
            >
              <PanelHeader projectId={projectId} count={count} pinned={pinned} onPin={() => pin(projectId, !pinned)} onClose={() => close(projectId)} shortcut={shortcut} />
              <PanelBody view={view} logins={logins} secrets={secrets} revealItem={revealItem} />
            </section>
          )}
        </div>
      )}
      {/* Angosto: una hoja desde abajo (modal, con su propio cierre). */}
      {narrow && (
        <Sheet open={shown} onOpenChange={(v) => !v && useFloatingTasks.setState({ openFor: null })}>
          <SheetContent side="bottom" className="max-h-[85svh] gap-0 p-0" data-floating-tasks-sheet>
            <SheetHeader className="border-b p-0">
              <SheetTitle className="sr-only">Tareas para vos</SheetTitle>
              <SheetDescription className="sr-only">Las tareas abiertas del proyecto, en el orden en que conviene hacerlas.</SheetDescription>
              <PanelHeader projectId={projectId} count={count} sheet shortcut={shortcut} />
            </SheetHeader>
            <PanelBody view={view} logins={logins} secrets={secrets} revealItem={revealItem} />
          </SheetContent>
        </Sheet>
      )}
    </>
  )
}

function PanelHeader({
  projectId,
  count,
  pinned,
  onPin,
  onClose,
  sheet,
  shortcut,
}: {
  projectId: string
  count: number
  pinned?: boolean
  onPin?: () => void
  onClose?: () => void
  /** En la hoja no se fija ni se cierra con una X propia: eso lo hace la hoja. */
  sheet?: boolean
  shortcut: string
}) {
  const setUi = useUi((s) => s.set)
  const board = (
    <Link
      href={`/p/${projectId}`}
      onClick={() => setUi({ reveal: { kind: "tasks", id: projectId, at: Date.now() } })}
      className={cn(buttonVariants({ variant: "ghost", size: "xs" }), "text-muted-foreground")}
      title="Abrir el tablero del proyecto, en sus tareas"
    >
      <ExternalLink aria-hidden />
      Ver en el tablero
    </Link>
  )
  const title = (
    <h2 className="mr-auto flex min-w-0 items-center gap-2 font-medium">
      <ClipboardList className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate">Tareas para vos</span>
      <span className="font-normal text-muted-foreground">· {count}</span>
    </h2>
  )
  if (sheet) {
    return (
      <header className="flex items-center gap-2 px-4 py-2.5 pr-12">
        {title}
        {board}
      </header>
    )
  }
  return (
    <header className="border-b px-3 pt-2.5 pb-2">
      <div className="flex items-center gap-1 pl-1">
        {title}
        <Button size="icon-xs" variant="ghost" className="-mr-1 text-muted-foreground" onClick={onClose} aria-label="Cerrar las tareas" title={`Cerrar · ${shortcut}`}>
          <X aria-hidden />
        </Button>
      </div>
      <div className="mt-1.5 flex items-center gap-1">
        {board}
        <Button
          size="xs"
          variant={pinned ? "secondary" : "ghost"}
          className={cn("ml-auto", !pinned && "text-muted-foreground")}
          aria-pressed={pinned}
          onClick={onPin}
          title={pinned ? "Soltar: se cierra con Esc o al hacer clic afuera" : "Fijar: queda abierto al pasar de una sesión a otra del proyecto"}
        >
          <Pin aria-hidden className={cn(pinned && "fill-current")} />
          {pinned ? "Fijada" : "Fijar"}
        </Button>
      </div>
    </header>
  )
}

function PanelBody({ view, logins, secrets, revealItem }: { view: ProjectTasks; logins: LoginRequest[]; secrets: SecretRequest[]; revealItem: string | null }) {
  const tasks = view.visible.length > 0
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {logins.length > 0 && (
        <section aria-label="Logins pendientes" data-floating-logins>
          <h3 className="px-4 pt-3 pb-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase sm:px-5">Logins pendientes · {logins.length}</h3>
          <ul className="divide-y border-t">
            {logins.map((r) => (
              <LoginRequestRow key={r.id} request={r} />
            ))}
          </ul>
        </section>
      )}
      {secrets.length > 0 && (
        <section aria-label="Datos para cargar" data-floating-secrets>
          <h3 className={cn("px-4 pt-3 pb-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase sm:px-5", logins.length > 0 && "border-t")}>Datos para cargar · {secrets.length}</h3>
          <ul className="divide-y border-t">
            {secrets.map((r) => (
              <SecretRequestRow key={r.id} request={r} onGo={() => useFloatingTasks.setState({ openFor: null })} />
            ))}
          </ul>
        </section>
      )}
      {(logins.length > 0 || secrets.length > 0) && tasks && <h3 className="border-t px-4 pt-3 pb-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase sm:px-5">Tareas · {view.visible.length}</h3>}
      <OpenTaskList view={view} revealItem={revealItem} />
    </div>
  )
}
