// Las piezas del dictado en el composer: el botón del micrófono (con la bajada del reconocedor la
// primera vez), el texto en vivo arriba del cuadro, los controles mientras grabás y la línea de
// estado después. La grabación en sí está en lib/dictation.
import { Mic, MicOff, RotateCw, Sparkles, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { clock, liveParts, megabytes } from "@shared/dictation-text"
import { shortcutText } from "@shared/shortcuts"
import type { DictationStatus } from "@shared/types"

import { Button } from "@/components/ui/button"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { Progress } from "@/components/ui/progress"
import { Spinner } from "@/components/ui/spinner"
import { useCan } from "@/lib/access"
import { api } from "@/lib/api"
import {
  canCapture,
  applyCleanVersion,
  cancelDictation,
  dismissNotice,
  dismissProblem,
  finishDictation,
  holdNotice,
  micLevel,
  startDictation,
  toggleOriginal,
  useDictation,
  type Active,
} from "@/lib/dictation"
import { isMac } from "@/lib/nav"
import { useStore } from "@/lib/store"
import { toneSoft } from "@/lib/status"
import { cn } from "@/lib/utils"

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

export const installDictation = () => api.dictationInstall().catch((err) => toast.error("No se pudo empezar la descarga", { description: reason(err) }))
export const cancelInstall = () => api.dictationCancelInstall().catch((err) => toast.error("No se pudo cancelar la descarga", { description: reason(err) }))

/** El dictado de una sesión: si hay micrófono para mostrar y qué pasa al tocarlo. */
export function useDictationControl(sessionId: string) {
  const status = useStore((s) => s.dictation)
  const local = useCan("manage")
  const active = useDictation((s) => s.active)
  const [open, setOpen] = useState(false)
  const visible = local && !!status && status.state !== "unsupported" && canCapture()
  const here = active?.sessionId === sessionId ? active : null

  const press = () => {
    if (!visible) return
    if (status.state === "ready") {
      setOpen(false)
      startDictation(sessionId)
    } else setOpen((o) => !o)
  }

  // Recién bajado, el cartel no hace falta.
  useEffect(() => {
    if (status?.state === "ready") setOpen(false)
  }, [status?.state])

  return { visible, status, active: here, elsewhere: !!active && !here, open, setOpen, press }
}

export type DictationControl = ReturnType<typeof useDictationControl>

/** Cuánto va de la descarga, de 0 a 100. */
const percent = (s: DictationStatus) => (s.downloadBytes ? Math.min(100, (s.receivedBytes / s.downloadBytes) * 100) : 0)

export function DownloadProgress({ status }: { status: DictationStatus }) {
  const value = percent(status)
  return (
    <div className="space-y-1.5">
      <Progress value={value} aria-label="Descarga del reconocedor de voz" aria-valuenow={Math.round(value)} />
      <p className="text-xs text-muted-foreground tabular-nums">
        {megabytes(status.receivedBytes)} de {megabytes(status.downloadBytes)}
      </p>
    </div>
  )
}

/** El botón del micrófono. Sin el reconocedor bajado, abre el cartel para bajarlo. */
export function MicButton({ control, onClosed }: { control: DictationControl; onClosed: () => void }) {
  const { status, visible, open, setOpen, press, elsewhere, active } = control
  if (!visible || !status) return null
  const downloading = status.state === "downloading"
  const busy = !!active || elsewhere
  const keys = shortcutText("dictate", isMac)
  const label = downloading ? `Bajando el reconocedor de voz: ${Math.round(percent(status))} %` : "Dictar"
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          className="relative text-muted-foreground"
          onClick={press}
          disabled={busy}
          aria-label={label}
          aria-expanded={status.state === "ready" ? undefined : open}
          aria-keyshortcuts={isMac ? "Alt+Meta+G" : "Alt+G"}
          title={downloading ? label : status.state === "ready" ? `Dictar (${keys}: un toque, o mantené para hablar)` : "Dictar"}
          data-dictation-mic=""
        >
          {elsewhere || active ? <Spinner /> : <Mic className="size-4!" />}
          {downloading && (
            <svg viewBox="0 0 28 28" className="pointer-events-none absolute inset-0 size-full! -rotate-90" aria-hidden="true">
              <circle cx="14" cy="14" r="12" fill="none" strokeWidth="2" className="stroke-muted" />
              <circle cx="14" cy="14" r="12" fill="none" strokeWidth="2" className="stroke-primary" strokeLinecap="round" pathLength={100} strokeDasharray={`${percent(status)} 100`} />
            </svg>
          )}
        </Button>
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align="end"
        className="w-80 max-w-[calc(100vw-1.5rem)] gap-3 p-3.5"
        aria-label="Dictado"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          onClosed()
        }}
        // El propio botón abre y cierra: que un clic en él no cuente como "afuera".
        onInteractOutside={(e) => {
          if ((e.target as Element).closest?.("[data-dictation-mic]")) e.preventDefault()
        }}
      >
        <DownloadCard status={status} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

function DownloadCard({ status, close }: { status: DictationStatus; close: () => void }) {
  if (status.state === "downloading")
    return (
      <>
        <p className="font-medium">Bajando el reconocedor de voz…</p>
        <DownloadProgress status={status} />
        <p className="text-xs leading-snug text-muted-foreground">Podés seguir usando control-plane: la descarga sigue.</p>
        <div className="flex justify-end gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => void cancelInstall()}>
            Cancelar la descarga
          </Button>
          <Button size="sm" variant="secondary" onClick={close}>
            Cerrar
          </Button>
        </div>
      </>
    )
  const failed = status.state === "failed"
  // Lo que ya bajó se conserva: la próxima sigue desde ahí.
  const partial = status.receivedBytes > 0
  return (
    <>
      {failed ? (
        <div className="space-y-1">
          <p className="font-medium text-status-error">No se pudo bajar el reconocedor</p>
          <p className="text-xs leading-snug break-words text-muted-foreground">{status.error ?? "No se sabe por qué."}</p>
        </div>
      ) : (
        <p className="leading-snug">
          Para dictar hay que bajar el reconocedor de voz, una sola vez ({megabytes(status.downloadBytes)}). El audio no sale de tu máquina
          {status.clean ? "; el texto lo corrige Claude." : "."}
        </p>
      )}
      {partial && <p className="text-xs text-muted-foreground">Ya hay {megabytes(status.receivedBytes)} bajados: sigue desde ahí.</p>}
      <div className="flex justify-end gap-1.5">
        <Button size="sm" variant="ghost" onClick={close}>
          Ahora no
        </Button>
        <Button size="sm" onClick={() => void installDictation()}>
          {failed ? "Reintentar" : partial ? "Seguir bajando" : "Bajar"}
        </Button>
      </div>
    </>
  )
}

/** El nivel del micrófono: barras que siguen la voz, dibujadas sin pasar por React. */
function Meter() {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const bars = Array.from(ref.current?.children ?? []) as HTMLElement[]
    const history = bars.map(() => 0)
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    // Con "reducir movimiento", sin desplazamiento: las barras suben y bajan juntas, pocas veces.
    const step = still ? 250 : 60
    const timer = setInterval(() => {
      // La voz queda muy por debajo de 1: la raíz la reparte en el alto.
      const now = Math.min(1, Math.sqrt(micLevel()) * 1.4)
      history.shift()
      history.push(now)
      bars.forEach((bar, i) => {
        const v = still ? now * (i % 2 ? 1 : 0.6) : history[i]!
        bar.style.transform = `scaleY(${Math.max(0.12, v)})`
      })
    }, step)
    return () => clearInterval(timer)
  }, [])
  return (
    <span ref={ref} aria-hidden="true" className="flex h-4 shrink-0 items-center gap-0.5">
      {Array.from({ length: 12 }, (_, i) => (
        <span key={i} className={cn("h-full w-0.5 rounded-full bg-status-error-lamp", i < 5 && "max-[420px]:hidden")} style={{ transform: "scaleY(0.12)" }} />
      ))}
    </span>
  )
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [])
  return (
    <span role="timer" aria-label="Tiempo grabado" className="font-mono text-xs tabular-nums">
      {clock(now - since)}
    </span>
  )
}

/** La fila de abajo del composer mientras dictás: el nivel, el tiempo, Cancelar y Listo. */
export function RecordingStatus({ active }: { active: Active }) {
  return (
    <span className="flex min-w-0 items-center gap-2 pl-1.5">
      {active.phase === "recording" && active.startedAt ? (
        <>
          <Meter />
          <Elapsed since={active.startedAt} />
        </>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Spinner className="size-3.5 shrink-0" />
          <span className="truncate">{active.phase === "starting" ? "Abriendo el micrófono…" : "Transcribiendo…"}</span>
        </span>
      )}
    </span>
  )
}

export function RecordingButtons({ active, onDone }: { active: Active; onDone: () => void }) {
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          cancelDictation()
          onDone()
        }}
        title="Cancelar el dictado (Esc)"
      >
        Cancelar
      </Button>
      <Button
        size="sm"
        onClick={() => {
          finishDictation()
          onDone()
        }}
        disabled={active.phase !== "recording"}
        title="Terminar y poner el texto (Enter)"
      >
        Listo
      </Button>
    </>
  )
}

/** Arriba del cuadro: lo que se va entendiendo. No entra al cuadro hasta que frenás. */
export function DictationTranscript({ active }: { active: Active }) {
  const scroller = useRef<HTMLDivElement>(null)
  const { committed, pending } = liveParts(active.committed, active.pending)
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [committed, pending])
  const muted = active.silent && active.phase === "recording"
  return (
    <div role="group" aria-label="Dictado en vivo" data-dictation-live="" className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-2xl bg-popover shadow-overlay">
      <div ref={scroller} className="max-h-32 overflow-y-auto px-4 py-2.5 text-sm leading-relaxed break-words empty:hidden">
        {committed || pending ? (
          <p>
            {committed}
            <span className="text-muted-foreground">{pending}</span>
          </p>
        ) : muted ? null : (
          <p className="text-muted-foreground">
            {active.phase === "starting" ? "Si te pide permiso, aceptá el micrófono." : active.phase === "finishing" ? "Pasando a texto…" : "Te escucho: hablá."}
          </p>
        )}
      </div>
      {muted && (
        <div className={cn("flex items-center gap-2 px-4 py-2.5 text-xs", toneSoft.attention)}>
          <MicOff className="size-3.5 shrink-0 text-status-attention" aria-hidden="true" />
          <span className="text-foreground">No te estoy escuchando: fijate si el micrófono está silenciado.</span>
        </div>
      )}
    </div>
  )
}

/** Cuando el micrófono o la conexión fallan: qué pasó, qué hacer y reintentar. */
export function DictationProblem({ sessionId, onRetry, onClose }: { sessionId: string; onRetry: () => void; onClose: () => void }) {
  const problem = useDictation((s) => (s.problem?.sessionId === sessionId ? s.problem : null))
  if (!problem) return null
  const close = () => {
    dismissProblem()
    onClose()
  }
  return (
    <div
      role="alert"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return
        e.preventDefault()
        close()
      }}
      className={cn("mb-2 flex items-start gap-2 rounded-xl py-2 pr-1.5 pl-3 text-xs leading-snug", toneSoft.error)}
    >
      <MicOff className="mt-1 size-3.5 shrink-0 text-status-error" aria-hidden="true" />
      <span className="min-w-0 flex-1 py-0.5 text-foreground">
        <span className="font-medium">{problem.title}.</span> {problem.hint}
      </span>
      <Button size="xs" variant="ghost" onClick={onRetry}>
        <RotateCw />
        Reintentar
      </Button>
      <Button size="icon-xs" variant="ghost" onClick={close} aria-label="Cerrar el aviso" title="Cerrar">
        <X />
      </Button>
    </div>
  )
}

/** La línea de estado del composer después de frenar: "Limpiando", "Ver original" o por qué no se limpió. */
export function useDictationHint(sessionId: string, onDone: () => void): React.ReactNode {
  const cleaning = useDictation((s) => s.active?.sessionId === sessionId && s.active.phase === "cleaning")
  const notice = useDictation((s) => (s.notice?.sessionId === sessionId ? s.notice : null))
  const clean = useStore((s) => s.dictation?.clean ?? true)

  if (cleaning)
    return (
      <span className="flex min-w-0 items-center gap-1.5" data-dictation-cleaning="">
        {clean ? <Sparkles className="size-3.5 shrink-0 animate-pulse" aria-hidden="true" /> : <Spinner className="size-3.5 shrink-0" />}
        <span className="truncate">{clean ? "Limpiando lo dictado…" : "Terminando…"}</span>
      </span>
    )
  if (!notice) return null

  const action = (label: string, run: () => void) => (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        run()
        onDone()
      }}
      className="shrink-0 rounded-sm font-medium text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {label}
    </button>
  )
  return (
    <span
      className="flex min-w-0 items-center gap-2"
      data-dictation-notice={notice.kind}
      onPointerEnter={() => holdNotice(true)}
      onPointerLeave={() => holdNotice(false)}
      onFocus={() => holdNotice(true)}
      onBlur={() => holdNotice(false)}
    >
      {notice.kind === "cleaned" ? (
        <>
          <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
          <span className={cn("truncate", notice.clean && "max-[420px]:hidden")}>
            {notice.showing === "raw" ? "Original" : notice.clean ? "Limpiado" : "No había palabras"}
          </span>
          {action(notice.showing === "clean" ? "Ver original" : notice.clean ? "Ver limpio" : "Sacarlo", toggleOriginal)}
        </>
      ) : notice.kind === "offer" ? (
        <>
          <span className="truncate" title="Editaste mientras limpiaba: quedó lo original">
            Quedó el original
          </span>
          {action("Usar la versión limpia", applyCleanVersion)}
          <button type="button" onClick={dismissNotice} aria-label="Descartar la versión limpia" title="Descartar" className="shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <X className="size-3.5" />
          </button>
        </>
      ) : (
        <span className="line-clamp-2 whitespace-normal" title={notice.text}>
          {notice.text}
        </span>
      )}
    </span>
  )
}

/** Los estados, dichos al lector de pantalla. */
export function DictationAnnouncer() {
  const announcement = useDictation((s) => s.announcement)
  return (
    <span role="status" aria-live="polite" className="sr-only">
      {announcement}
    </span>
  )
}
