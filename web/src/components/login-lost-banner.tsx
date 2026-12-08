import { KeyRound } from "lucide-react"

import type { Session } from "@shared/types"

import { LoginAction, useLoginAccount } from "@/components/tools/cli-login"
import { loginLostTitle } from "@/lib/limit"
import { toneSoft } from "@/lib/status"
import { cn } from "@/lib/utils"

/**
 * El cartel de una sesión frenada porque Claude Code perdió el login de su cuenta: dice qué pasó, si la sesión sigue sola cuando
 * vuelva y, con permiso para controlar, trae el botón para reautenticar ahí mismo (el link, el campo del código y el estado).
 */
export function LoginLostBanner({ session, canLogin, className }: { session: Session; canLogin: boolean; className?: string }) {
  const account = useLoginAccount(session.projectId)
  const lost = session.loginLost
  // Otra sesión de la cuenta ya se enteró: a esta no se le manda nada solo, y lo que le escribas a mano se prueba igual.
  const accountLost = Boolean(account?.auth?.expired)
  if (!lost && !accountLost) return null
  return (
    <div role="status" className={cn("mx-auto w-full max-w-3xl px-4 pb-2", className)} data-login-lost={session.id}>
      <div className={cn("space-y-2 rounded-xl px-3 py-2.5 text-sm", toneSoft.attention)} title={lost ? loginLostTitle(lost) : undefined}>
        <p className="flex items-start gap-2">
          <KeyRound className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0">
            <span className="font-medium">Claude Code perdió el login{account ? ` de ${account.name}` : ""}.</span>{" "}
            {lost
              ? lost.willResume
                ? "Esta sesión sigue sola cuando vuelva."
                : lost.interrupted
                  ? "Esta sesión no sigue sola: escribile cuando vuelva."
                  : "Hasta que vuelva, lo que le escribas va a fallar."
              : "No se le manda nada solo (propuestas, pasos de planes) hasta que vuelva; lo que escribas vos se prueba igual."}
          </span>
        </p>
        {canLogin && <LoginAction need={{ cli: "claude" }} projectId={session.projectId} named={false} explain={false} />}
      </div>
    </div>
  )
}
