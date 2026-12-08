import { Check, Copy, ExternalLink, KeyRound, LogIn, Square, TerminalSquare } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Link } from "wouter"

import { loginCommands } from "@shared/account-login"
import type { Account, CliCredential, CliJob, CliView } from "@shared/types"

import { TonePill } from "@/components/status"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { api } from "@/lib/api"
import type { Tone } from "@/lib/status"
import { useAccounts, useCurrentAccount, useStore } from "@/lib/store"
import { cn } from "@/lib/utils"

/**
 * Lo del login de un CLI que se usa en Herramientas → CLIs y en las tareas para vos que piden
 * loguear uno: el estado de la credencial, el botón y el panel del login en curso.
 */

export const STATE: Record<CliCredential["state"], { label: string; tone: Tone }> = {
  ok: { label: "Logueado", tone: "done" },
  expired: { label: "Vencido", tone: "error" },
  // Sin login no frena la sesión: es para mirar cuando puedas (la cuenta de Claude Code sin login sí frena).
  logged_out: { label: "Sin login", tone: "pending" },
  unknown: { label: "No se sabe", tone: "idle" },
}

export function copy(text: string, done = "Comando copiado") {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(done),
    () => toast.error("No se pudo copiar")
  )
}

/** La vista de los CLIs, compartida entre los que la piden y releída cuando un login avanza. */
let shared: { view: CliView | null; loading: Promise<CliView> | null } = { view: null, loading: null }
const listeners = new Set<(v: CliView) => void>()
function loadClis(): Promise<CliView> {
  shared.loading ??= api
    .clis()
    .then((view) => {
      shared = { view, loading: null }
      for (const l of listeners) l(view)
      return view
    })
    .catch((err: unknown) => {
      shared.loading = null
      throw err
    })
  return shared.loading
}

export function useCliView(): CliView | null {
  const [view, setView] = useState(shared.view)
  const tick = useStore((s) => s.clisTick)
  useEffect(() => {
    listeners.add(setView)
    return () => void listeners.delete(setView)
  }, [])
  // Un login avanzó (llegan varios avisos juntos): se relee con un poco de espera.
  const first = useRef(true)
  useEffect(() => {
    const t = setTimeout(() => void loadClis().catch(() => {}), first.current && !shared.view ? 0 : 400)
    first.current = false
    return () => clearTimeout(t)
  }, [tick])
  return view
}

/** El botón de login de una credencial: "Reautenticar" si venció, "Iniciar sesión" si no tiene. */
export function LoginButton({
  state,
  disabled,
  starting,
  onClick,
  label,
  className,
}: {
  state: CliCredential["state"]
  disabled: boolean
  /** Este botón arrancó el login y todavía no contestó el server. */
  starting: boolean
  onClick: () => void
  label?: string
  className?: string
}) {
  const expired = state === "expired" || state === "ok"
  return (
    <Button size="xs" variant={state === "expired" ? "default" : "outline"} className={className} disabled={disabled} onClick={onClick}>
      {starting ? <Spinner /> : expired ? <KeyRound /> : <LogIn />}
      {label ?? (state === "expired" ? "Reautenticar" : "Iniciar sesión")}
    </Button>
  )
}

export function CredentialState({ credential }: { credential: CliCredential }) {
  return (
    <>
      <TonePill tone={STATE[credential.state].tone}>{STATE[credential.state].label}</TonePill>
      {credential.account && <span className="font-mono text-xs">{credential.account}</span>}
    </>
  )
}

export function TerminalLoginButton({ command, className }: { command: string; className?: string }) {
  return (
    <button
      type="button"
      className={cn("inline-flex max-w-full min-w-0 items-center gap-1 truncate rounded-md bg-muted px-2 py-0.5 font-mono text-2xs outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring", className)}
      title="El login pide pegar una credencial: corrélo en una terminal"
      onClick={() => copy(command)}
    >
      <Copy className="size-3" />
      {command}
    </button>
  )
}

/** Un login o una instalación en curso: links, el código si hay, lo que imprime y para contestarle. */
export function JobPanel({ job }: { job: CliJob }) {
  const [answer, setAnswer] = useState("")
  const [open, setOpen] = useState(job.status !== "done")
  const running = job.status === "running"
  // El login de una cuenta de Claude Code: el link es larguísimo (OAuth) y lo que se pega es un código, no una respuesta.
  const claude = job.cliId === "claude"
  const send = async () => {
    try {
      await api.cliAnswer(job.id, answer)
      setAnswer("")
    } catch (err) {
      toast.error("No se pudo mandar la respuesta", { description: err instanceof Error ? err.message : String(err) })
    }
  }
  const head = running
    ? job.kind === "login"
      ? claude
        ? "Terminá el inicio de sesión en el navegador…"
        : "Terminá el login en el navegador…"
      : "Instalando…"
    : job.status === "done"
      ? job.kind === "login"
        ? "Login terminado"
        : "Instalado"
      : `Terminó con error${job.exitCode !== null ? ` (código ${job.exitCode})` : ""}`
  return (
    <div className="mt-3 rounded-xl bg-muted/60 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {running ? <Spinner className="size-3.5" /> : job.status === "done" ? <Check className="size-3.5 text-status-done" /> : <TerminalSquare className="size-3.5 text-status-error" />}
        <span className={cn("font-medium", job.status === "failed" && "text-status-error")}>{head}</span>
        <code className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground" title={job.command}>
          {job.command}
        </code>
        {running ? (
          <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => api.cliCancel(job.id).catch((err: unknown) => toast.error("No se pudo cortar el login", { description: err instanceof Error ? err.message : String(err) }))}>
            <Square />
            Cortar
          </Button>
        ) : (
          <button
            type="button"
            aria-expanded={open}
            className="rounded-md text-xs text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "Ocultar" : "Ver salida"}
          </button>
        )}
      </div>
      {running && job.code && (
        <div className="mt-2 flex items-center gap-2">
          <span className="text-xs text-muted-foreground">Código:</span>
          <code className="rounded-md bg-background px-2 py-0.5 font-mono text-base font-semibold tracking-widest">{job.code}</code>
          <Button size="xs" variant="outline" onClick={() => copy(job.code!, "Código copiado")}>
            <Copy />
            Copiar
          </Button>
        </div>
      )}
      {running && job.urls.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {job.urls.map((u) => (
            <span key={u} className="inline-flex max-w-full items-center gap-2">
              <a href={u} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1 truncate text-xs text-claude hover:underline" title={claude ? undefined : u}>
                <ExternalLink className="size-3 shrink-0" />
                <span className="truncate">{claude ? "Abrir el link para iniciar sesión" : u}</span>
              </a>
              {claude && (
                <Button size="xs" variant="ghost" onClick={() => copy(u, "Link copiado")}>
                  <Copy />
                  Copiar link
                </Button>
              )}
            </span>
          ))}
        </div>
      )}
      {open && job.output.trim() && (
        <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-background p-2 font-mono text-2xs break-all whitespace-pre-wrap">{job.output.trim()}</pre>
      )}
      {running && (
        <form
          className="mt-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <Input
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder={claude ? "Si el navegador te muestra un código, pegalo acá" : "Si pregunta algo (Y/n, una opción), contestale acá"}
            aria-label={claude ? "Código de inicio de sesión" : "Respuesta para el comando"}
            autoComplete="off"
            spellCheck={false}
            className="h-8 text-xs"
          />
          <Button size="xs" variant="outline" type="submit">
            Enviar
          </Button>
        </form>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ LoginAction: loguear un CLI o la cuenta de Claude Code

/** Lo que hace falta loguear: un CLI del catálogo (`cli: "gh"`, y qué credencial si tiene más de una) o la cuenta de Claude Code (`cli: "claude"`). */
export interface LoginNeed {
  cli: string
  credential?: number
}

/** El estado del login de una cuenta de Claude Code, con los mismos nombres que el de un CLI (expired: Claude Code lo perdió). */
export function accountLoginState(account: Pick<Account, "auth">): CliCredential["state"] {
  const auth = account.auth
  if (!auth) return "unknown"
  if (auth.expired) return "expired"
  return auth.loggedIn ? "ok" : "logged_out"
}

/** Un login en curso de lo que se está mostrando: arrancarlo, seguirlo (se relee con cada aviso) y reconocer el que ya corría. */
function useLoginJob(find: (view: CliView) => CliJob | undefined, start: () => Promise<CliJob>, failure: string) {
  const view = useCliView()
  const tick = useStore((s) => s.clisTick)
  const [starting, setStarting] = useState(false)
  const [job, setJob] = useState<CliJob | null>(null)
  // Un login que ya estaba corriendo para esto (lo arrancaste acá, en Herramientas o en Cuentas).
  const running = view ? find(view) : undefined
  const shown = job ?? (running?.status === "running" ? running : null)

  useEffect(() => {
    if (!job) return
    let live = true
    void api.cliJob(job.id).then((j) => live && setJob(j), () => {})
    return () => {
      live = false
    }
  }, [tick, job?.id])

  const begin = async () => {
    setStarting(true)
    try {
      setJob(await start())
    } catch (err) {
      toast.error(failure, { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setStarting(false)
    }
  }
  return { view, shown, starting, begin, busy: starting || shown?.status === "running" }
}

/** Los comandos para loguear una cuenta desde una terminal (en Windows, uno por terminal). */
export function AccountTerminalLogin({ account }: { account: { configDir: string; isDefault: boolean } }) {
  const commands = loginCommands(account.configDir, account.isDefault)
  if (!commands.length) return <>claude</>
  return (
    <>
      {commands.length > 1 ? " uno de estos, según tu terminal:" : null}
      {commands.map((c) => (
        <span key={c.label ?? "cmd"} className="mt-1 flex items-start gap-1">
          {c.label && <span className="w-20 shrink-0 pt-0.5 text-2xs">{c.label}</span>}
          <code className="rounded-md bg-muted px-1 py-0.5 font-mono break-words text-foreground">{c.command}</code>
          <Button
            size="icon-xs"
            variant="ghost"
            className="shrink-0"
            aria-label={c.label ? `Copiar el comando de ${c.label}` : "Copiar el comando"}
            title="Copiar el comando"
            onClick={() => copy(c.command)}
          >
            <Copy />
          </Button>
        </span>
      ))}
    </>
  )
}

const ACCOUNT_STATE: Record<CliCredential["state"], { label: string; tone: Tone }> = {
  ok: { label: "Logueada", tone: "done" },
  // Frena a las sesiones de la cuenta hasta que vuelva el login: es de las que te esperan (ámbar).
  expired: { label: "Perdió el login", tone: "attention" },
  logged_out: { label: "Sin login", tone: "attention" },
  unknown: { label: "Verificando…", tone: "idle" },
}

/**
 * Reautenticar (o iniciar sesión en) una cuenta de Claude Code: el estado, el botón, el panel con el link y el campo del código, y
 * los comandos de terminal como alternativa. `quiet`: si la cuenta anda y no hay un login en curso, solo el botón.
 */
export function AccountLogin({
  account,
  start,
  quiet = false,
  named = true,
  explain = true,
  className,
}: {
  account: Account
  start?: () => Promise<CliJob>
  quiet?: boolean
  /** Dice de qué cuenta es (si el lugar donde está no lo dice ya). */
  named?: boolean
  /** Explica por qué se perdió el login (el error de Claude Code). */
  explain?: boolean
  className?: string
}) {
  const { shown, starting, begin, busy } = useLoginJob((v) => v.jobs.filter((j) => j.cliId === "claude" && j.accountId === account.id && j.kind === "login").at(-1), start ?? (() => api.accountLogin(account.id)), "No se pudo iniciar el login de Claude Code")
  const state = accountLoginState(account)
  const verb = state === "logged_out" || state === "unknown" ? "Iniciar sesión" : "Reautenticar"
  const [terminal, setTerminal] = useState(false)
  const button = <LoginButton state={state} disabled={busy} starting={starting} className={quiet && state === "ok" ? undefined : "ml-auto"} label={verb} onClick={() => void begin()} />
  if (quiet && state === "ok" && !shown) return <div className={className}>{button}</div>
  const info = ACCOUNT_STATE[state]
  const auth = account.auth
  return (
    <div className={cn("rounded-xl bg-muted px-3 py-2 text-foreground", className)} data-login-account={account.id}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-medium">Claude Code</span>
        {named && <span className="min-w-0 truncate text-muted-foreground">{account.name}</span>}
        <TonePill tone={info.tone}>{info.label}</TonePill>
        {state === "ok" && auth?.email && <span className="min-w-0 truncate font-mono text-xs">{auth.email}</span>}
        {button}
      </div>
      {explain && state === "expired" && auth?.expired && (
        <p className="mt-1.5 text-xs text-muted-foreground">
          Claude Code no pudo renovar la sesión («<span className="break-words">{auth.expired.message.replace(/[.\s]+$/, "")}</span>»). Las sesiones de esta cuenta quedan frenadas hasta que vuelva el login.
        </p>
      )}
      {shown && <JobPanel key={shown.id} job={shown} />}
      {!shown && (
        <div className="mt-2 text-xs text-muted-foreground">
          <button
            type="button"
            aria-expanded={terminal}
            className="rounded-md underline-offset-2 outline-hidden hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setTerminal((v) => !v)}
          >
            o desde una terminal
          </button>
          {terminal && (
            <div className="mt-1.5">
              En una terminal, corré
              {loginCommands(account.configDir, account.isDefault).length > 1 ? null : " "}
              <AccountTerminalLogin account={account} />
              <p className="mt-1.5">
                Adentro, escribí <code className="font-mono">/login</code> y seguí los pasos en el navegador. Cuando termine, el dashboard lo detecta solo (puede tardar medio minuto).
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** La cuenta de Claude Code que corresponde: la del proyecto (la de siempre si no tiene una) o, sin proyecto, la elegida en el selector. */
export function useLoginAccount(projectId?: string | null): Account | null {
  const accounts = useAccounts()
  const current = useCurrentAccount()
  const project = useStore((s) => (projectId ? s.projects[projectId] : undefined))
  if (!project) return current
  return accounts.find((a) => (project.accountId ? a.id === project.accountId : a.isDefault)) ?? current
}

function ClaudeLoginAction({ projectId, start, named, explain, className }: { projectId?: string | null; start?: () => Promise<CliJob>; named?: boolean; explain?: boolean; className?: string }) {
  const account = useLoginAccount(projectId)
  if (!account) return null
  return <AccountLogin account={account} start={start} named={named} explain={explain} className={className} />
}

function CatalogLoginAction({ need, start, named = true, className }: { need: LoginNeed; start?: () => Promise<CliJob>; named?: boolean; className?: string }) {
  const id = need.cli
  const index = need.credential ?? 0
  const { view, shown, starting, begin, busy } = useLoginJob((v) => v.jobs.filter((j) => j.cliId === id && j.kind === "login").at(-1), start ?? (() => api.cliLogin(id, index)), `No se pudo iniciar el login de ${id}`)
  const cli = view?.clis.find((c) => c.id === id)
  const credential = cli?.credentials[index] ?? cli?.credentials[0]
  if (!view) {
    return (
      <p className={cn("flex items-center gap-2 text-sm text-muted-foreground", className)}>
        <Spinner className="size-3.5" /> Revisando {id}…
      </p>
    )
  }
  if (!cli || !cli.installed) {
    return (
      <p className={cn("rounded-xl bg-muted px-3 py-2 text-sm text-muted-foreground", className)}>
        {cli ? (
          <>
            {cli.name} no está instalado. Instalalo en{" "}
            <Link href="/tools?tab=clis" className="font-medium text-foreground underline-offset-2 hover:underline">
              Herramientas → CLIs
            </Link>
            .
          </>
        ) : (
          <>
            El CLI <span className="font-mono">{id}</span> no está en el catálogo de Herramientas.
          </>
        )}
      </p>
    )
  }
  const state = credential?.state ?? "unknown"
  const verb = state === "logged_out" || state === "unknown" ? "Loguear" : "Reautenticar"
  return (
    <div className={cn("rounded-xl bg-muted px-3 py-2", className)} data-task-cli={id}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        {named && <span className="font-medium">{cli.name}</span>}
        {credential?.label && <span className="text-muted-foreground">{credential.label}</span>}
        {credential && <CredentialState credential={credential} />}
        <span className="text-xs text-muted-foreground">
          {state === "ok" && credential?.account ? `logueado como ${credential.account}` : state === "ok" ? "logueado" : state === "expired" ? "sesión vencida" : state === "logged_out" ? "sin sesión" : ""}
        </span>
        {credential?.terminalLogin ? (
          <TerminalLoginButton command={credential.terminalLogin} className="ml-auto" />
        ) : (
          <LoginButton state={state} disabled={busy} starting={starting} className="ml-auto" label={named ? `${verb} ${id}` : verb} onClick={() => void begin()} />
        )}
      </div>
      {shown && <JobPanel key={shown.id} job={shown} />}
    </div>
  )
}

/**
 * Loguear lo que una sesión necesita, ahí mismo: el estado, el botón de login (o reautenticar), el link, el campo del código y lo que
 * imprime el comando. Lo usan Herramientas, las tareas para vos y el chat.
 *
 * - `need.cli` es un CLI del catálogo (`gh`, `gcloud`…, con `need.credential` si tiene más de una): corre el login de Herramientas → CLIs.
 * - `need.cli === "claude"` es la cuenta de Claude Code: la de `projectId` (la de siempre si no tiene una; sin proyecto, la del selector).
 * - `start` cambia cómo se arranca el job (una tarea lo arranca por su propia ruta para cerrarse sola si sale bien).
 */
export function LoginAction({
  need,
  projectId,
  start,
  named,
  explain,
  className,
}: {
  need: LoginNeed
  projectId?: string | null
  start?: () => Promise<CliJob>
  /** Decir de qué es (la cuenta de Claude Code, el nombre del CLI y «Reautenticar gh» en el botón): por defecto sí. Con false, el lugar donde está ya lo dice. */
  named?: boolean
  /** Solo con la cuenta de Claude Code: explicar por qué se perdió el login (por defecto sí). */
  explain?: boolean
  className?: string
}) {
  return need.cli === "claude" ? (
    <ClaudeLoginAction projectId={projectId} start={start} named={named} explain={explain} className={className} />
  ) : (
    <CatalogLoginAction need={need} start={start} named={named} className={className} />
  )
}
