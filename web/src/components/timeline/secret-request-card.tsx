import { Check, ChevronRight, Eye, EyeOff, KeyRound, Sparkles, TriangleAlert } from "lucide-react"
import { useMemo, useState } from "react"

import { generateSecret, matchesPattern } from "@shared/secret-values"
import type { SecretField, SecretRequest, SecretTarget, SecretTargetResult } from "@shared/types"

import { TonePill } from "@/components/status"
import { ToolRow, type ToolCall } from "@/components/timeline/tool-card"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useCan } from "@/lib/access"
import { api } from "@/lib/api"
import { failed } from "@/lib/errors"
import { useStore } from "@/lib/store"
import { cn } from "@/lib/utils"

/**
 * Pedir valores secretos al usuario sin que pasen por la conversación. Los valores viven SOLO en el estado
 * local de `SecretForm` mientras se escriben y se borran apenas se mandan (salga bien o mal): no van a
 * localStorage, ni al store, ni a logs, ni a borradores. Recargar la página los pierde, y está bien.
 */

/** Cómo se escribe un secreto: sin autocompletar, sin corrector, sin mayúsculas solas y fuera del alcance de los gestores de claves. */
const SECRET_INPUT = {
  autoComplete: "new-password",
  spellCheck: false,
  autoCorrect: "off",
  autoCapitalize: "off",
  "data-1p-ignore": true,
  "data-lpignore": "true",
  "data-bwignore": "true",
  "data-form-type": "other",
} as const

/** Un texto con los links (http/https) clicables, que se abren en otra pestaña. */
function LinkText({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"')\]]+)/g)
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={p} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-foreground">
            {p}
          </a>
        ) : (
          p
        )
      )}
    </>
  )
}

/** Dónde va el valor, en una frase corta (para la línea de "Hecho"). */
function targetWhere(t: SecretTarget, field: SecretField): string {
  return t.kind === "env" ? `${t.path} (${t.key ?? field.key})` : t.command
}

const Mono = ({ children }: { children: React.ReactNode }) => (
  <code className="rounded bg-muted px-1 py-0.5 font-mono text-2xs break-all whitespace-pre-wrap">{children}</code>
)

/** A dónde va un valor, bien a la vista: es lo que el usuario mira para no cargar un secreto en un comando raro. */
function TargetLine({ target, field, state }: { target: SecretTarget; field: SecretField; state?: "running" | "ok" | "failed" }) {
  return (
    <li className="flex items-start gap-1.5 text-xs text-muted-foreground">
      <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
        {state === "running" ? <Spinner className="size-3" /> : state === "ok" ? <Check className="size-3.5 text-status-done" /> : state === "failed" ? <TriangleAlert className="size-3.5 text-status-error" /> : <span aria-hidden>→</span>}
      </span>
      <span className="min-w-0">
        {target.kind === "env" ? (
          <>
            se escribe en <Mono>{target.path}</Mono> como <Mono>{target.key ?? field.key}</Mono>
            {target.base === "session" && " (en la carpeta de la sesión)"}
          </>
        ) : (
          <>
            se corre <Mono>{target.command}</Mono>{" "}
            {target.input === "stdin" ? "(el valor va por la entrada del comando)" : "(el valor va en la variable $CP_SECRET)"}
            {target.cwd === "session" && " en la carpeta de la sesión"}
          </>
        )}
      </span>
    </li>
  )
}

/** Los campos que hay que (volver a) pedir: todos los pendientes, o solo los que tuvieron algún destino fallido. */
function askedFields(req: SecretRequest): SecretField[] {
  if (req.status !== "failed" || !req.results) return req.fields
  const bad = new Set(req.results.filter((r) => !r.ok).map((r) => r.field))
  return req.fields.filter((f) => bad.has(f.key))
}

function SecretInput({ field, value, onChange, invalid, disabled }: { field: SecretField; value: string; onChange: (v: string) => void; invalid: boolean; disabled: boolean }) {
  const [shown, setShown] = useState(false)
  const id = `secret-${field.key}`
  return (
    <div className="flex items-center gap-1.5">
      <input
        {...SECRET_INPUT}
        id={id}
        // Sin `name`: nada que un gestor de claves pueda asociar. `draggable` fuera: el valor no se arrastra al composer.
        draggable={false}
        type={shown ? "text" : "password"}
        value={value}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-err` : undefined}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-card px-2.5 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-50 aria-invalid:border-destructive dark:bg-input/20"
      />
      <Button type="button" size="icon-sm" variant="ghost" disabled={disabled} aria-pressed={shown} aria-label={shown ? `Ocultar ${field.label ?? field.key}` : `Ver ${field.label ?? field.key}`} onClick={() => setShown((v) => !v)}>
        {shown ? <EyeOff /> : <Eye />}
      </Button>
      {field.generate && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          title="Genera 32 bytes al azar (base64url) y los deja a la vista, para que los copies si hace falta"
          onClick={() => {
            onChange(generateSecret())
            setShown(true)
          }}
        >
          <Sparkles />
          Generar
        </Button>
      )}
    </div>
  )
}

function SecretForm({ req, canSubmit }: { req: SecretRequest; canSubmit: boolean }) {
  const fields = useMemo(() => askedFields(req), [req])
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const running = req.status === "running"

  const invalid = (f: SecretField) => (values[f.key] ?? "") !== "" && !matchesPattern(f.pattern, values[f.key]!)
  const ready = fields.every((f) => {
    const v = values[f.key] ?? ""
    return f.optional ? v === "" || !invalid(f) : v !== "" && !invalid(f)
  })

  const submit = async () => {
    if (!ready || busy) return
    // Se toman y se borran del estado antes de mandar: no quedan acá pase lo que pase.
    const send: Record<string, string> = {}
    for (const f of fields) if ((values[f.key] ?? "") !== "") send[f.key] = values[f.key]!
    setValues({})
    setBusy(true)
    try {
      const next = await api.submitSecretRequest(req.id, send)
      useStore.setState((s) => ({ secretRequests: { ...s.secretRequests, [next.id]: next } }))
    } catch (err) {
      failed("cargar los datos")(err)
    } finally {
      for (const k of Object.keys(send)) send[k] = ""
      setBusy(false)
    }
  }
  const dismiss = () => void api.dismissSecretRequest(req.id).then((next) => useStore.setState((s) => ({ secretRequests: { ...s.secretRequests, [next.id]: next } })), failed("descartar el pedido"))

  const failures = (req.results ?? []).filter((r) => !r.ok)
  const resultOf = (f: SecretField, i: number): SecretTargetResult | undefined => req.results?.find((r) => r.field === f.key && r.target === i)

  return (
    <form
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onDragStart={(e) => e.preventDefault()}
      className="mt-3 space-y-3.5"
    >
      {failures.length > 0 && !running && (
        <div role="alert" className="space-y-1.5 rounded-lg bg-status-error-lamp/10 px-3 py-2 text-xs text-status-error">
          <p className="font-medium">Algo no se pudo cargar. Lo que salió bien no hay que repetirlo.</p>
          {failures.map((r) => {
            const f = req.fields.find((x) => x.key === r.field)
            const t = f?.targets[r.target]
            return (
              <div key={`${r.field}:${r.target}`}>
                <p>
                  {r.field}
                  {f && t ? ` → ${targetWhere(t, f)}` : ""}
                </p>
                {r.output && <pre className="mt-0.5 max-h-32 overflow-auto rounded bg-background/60 p-1.5 font-mono text-2xs whitespace-pre-wrap text-foreground">{r.output}</pre>}
              </div>
            )
          })}
        </div>
      )}
      {fields.map((f) => {
        const bad = invalid(f)
        return (
          <div key={f.key} className="space-y-1.5">
            <label htmlFor={`secret-${f.key}`} className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
              {f.label ?? f.key}
              {f.label && <span className="font-mono text-2xs font-normal text-muted-foreground">{f.key}</span>}
              {f.optional && <span className="text-2xs font-normal text-muted-foreground">opcional</span>}
            </label>
            {f.hint && (
              <p className="text-xs text-muted-foreground wrap-anywhere">
                <LinkText text={f.hint} />
              </p>
            )}
            <SecretInput field={f} value={values[f.key] ?? ""} onChange={(v) => setValues((s) => ({ ...s, [f.key]: v }))} invalid={bad} disabled={!canSubmit || busy || running} />
            {bad && (
              <p id={`secret-${f.key}-err`} className="text-xs text-destructive">
                No tiene el formato esperado: <Mono>{f.pattern}</Mono>
              </p>
            )}
            <ul className="space-y-1">
              {f.targets.map((t, i) => {
                const r = resultOf(f, i)
                return <TargetLine key={i} target={t} field={f} state={running ? "running" : r ? (r.ok ? "ok" : "failed") : undefined} />
              })}
            </ul>
          </div>
        )
      })}
      {!canSubmit ? (
        <p role="note" className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
          Cargalo desde la máquina donde corre control-plane.
        </p>
      ) : (
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={!ready || busy || running}>
            {(busy || running) && <Spinner />}
            {req.status === "failed" ? "Reintentar" : "Guardar"}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy || running} onClick={dismiss}>
            Ya no hace falta
          </Button>
        </div>
      )}
    </form>
  )
}

/** Hecho: una línea por campo con dónde quedó, plegable. */
function DoneLines({ req }: { req: SecretRequest }) {
  const [open, setOpen] = useState(true)
  const sent = req.fields.filter((f) => (req.results ?? []).some((r) => r.field === f.key && r.ok))
  return (
    <div className="mt-1.5">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="inline-flex items-center gap-1 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground">
        <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} />
        {sent.length === 1 ? "1 dato cargado" : `${sent.length} datos cargados`}
      </button>
      {open && (
        <ul className="mt-1.5 space-y-1">
          {sent.map((f) => (
            <li key={f.key} className="flex items-start gap-1.5 text-xs">
              <Check className="mt-0.5 size-3.5 shrink-0 text-status-done" />
              <span className="min-w-0 wrap-anywhere">
                <span className="font-mono font-medium">{f.key}</span>
                <span className="text-muted-foreground"> → {f.targets.map((t) => targetWhere(t, f)).join(", ")}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function SecretRequestCard({ req }: { req: SecretRequest }) {
  const canSubmit = useCan("manage")
  if (req.status === "dismissed") {
    return (
      <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <KeyRound className="size-3.5" />
        <span className="truncate">No hizo falta cargar: {req.title}</span>
      </div>
    )
  }
  const form = req.status === "pending" || req.status === "running" || req.status === "failed"
  return (
    <div id={`secret-request-${req.id}`} className="surface-card px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
        <KeyRound className="size-4 text-muted-foreground" />
        <span className="min-w-0 wrap-anywhere">{req.title}</span>
        {req.status === "pending" && <TonePill tone="attention">Te espera</TonePill>}
        {req.status === "running" && <TonePill tone="working">Cargando</TonePill>}
        {req.status === "failed" && <TonePill tone="error">Falló</TonePill>}
        {req.status === "done" && <TonePill tone="done">Hecho</TonePill>}
      </div>
      {req.why && (
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground wrap-anywhere">
          <LinkText text={req.why} />
        </p>
      )}
      {form ? <SecretForm key={`${req.id}:${req.status === "failed" ? "f" : "p"}`} req={req} canSubmit={canSubmit} /> : <DoneLines req={req} />}
    </div>
  )
}

/** El caso de `request_secrets` en el timeline: la tarjeta si el pedido está en el store; si no (más de 24 h), una fila como las demás. */
export function SecretRequestCall({ call, root, live }: { call: ToolCall; root?: string; live: boolean }) {
  const id = /\b(sr_[A-Za-z0-9]+)\b/.exec(call.result?.content ?? "")?.[1]
  const req = useStore((s) => (id ? s.secretRequests[id] : undefined))
  if (!req) return <ToolRow call={call} root={root} live={live} />
  return <SecretRequestCard req={req} />
}
