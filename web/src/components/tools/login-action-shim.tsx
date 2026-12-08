// TEMPORAL: lo que `LoginAction` de TRAY (feat/claude-login) va a traer a cli-login.tsx. Esto solo sirve para armar y probar mientras
// ese PR no está en main; al rebasar, login-requests.tsx pasa a importar `LoginAction` de "@/components/tools/cli-login" y este archivo se borra.
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Link } from "wouter"

import type { CliJob } from "@shared/types"

import { CredentialState, JobPanel, LoginButton, TerminalLoginButton, useCliView } from "@/components/tools/cli-login"
import { Spinner } from "@/components/ui/spinner"
import { api } from "@/lib/api"
import { useStore } from "@/lib/store"
import { cn } from "@/lib/utils"

export function LoginAction({ need, className }: { need: { cli: string; credential?: number }; projectId?: string | null; start?: () => Promise<CliJob>; named?: boolean; explain?: boolean; className?: string }) {
  const id = need.cli
  const index = need.credential ?? 0
  const view = useCliView()
  const tick = useStore((s) => s.clisTick)
  const [starting, setStarting] = useState(false)
  const [job, setJob] = useState<CliJob | null>(null)
  const cli = view?.clis.find((c) => c.id === id)
  const credential = cli?.credentials[index] ?? cli?.credentials[0]
  const running = view?.jobs.filter((j) => j.cliId === id && j.kind === "login").at(-1)
  const shown = job ?? (running?.status === "running" ? running : null)
  useEffect(() => {
    if (!job) return
    let live = true
    void api.cliJob(job.id).then((j) => live && setJob(j), () => {})
    return () => {
      live = false
    }
  }, [tick, job?.id])
  if (id === "claude") return <p className={cn("rounded-xl bg-muted px-3 py-2 text-sm text-muted-foreground", className)}>Claude Code (pendiente de TRAY)</p>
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
          <>El CLI {id} no está en el catálogo de Herramientas.</>
        )}
      </p>
    )
  }
  const state = credential?.state ?? "unknown"
  const verb = state === "logged_out" || state === "unknown" ? "Loguear" : "Reautenticar"
  return (
    <div className={cn("rounded-xl bg-muted px-3 py-2", className)} data-task-cli={id}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-medium">{cli.name}</span>
        {credential?.label && <span className="text-muted-foreground">{credential.label}</span>}
        {credential && <CredentialState credential={credential} />}
        {credential?.terminalLogin ? (
          <TerminalLoginButton command={credential.terminalLogin} className="ml-auto" />
        ) : (
          <LoginButton
            state={state}
            disabled={starting || shown?.status === "running"}
            starting={starting}
            className="ml-auto"
            label={`${verb} ${id}`}
            onClick={async () => {
              setStarting(true)
              try {
                setJob(await api.cliLogin(id, index))
              } catch (err) {
                toast.error(`No se pudo iniciar el login de ${id}`, { description: err instanceof Error ? err.message : String(err) })
              } finally {
                setStarting(false)
              }
            }}
          />
        )}
      </div>
      {shown && <JobPanel key={shown.id} job={shown} />}
    </div>
  )
}
