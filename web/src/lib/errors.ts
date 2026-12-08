import { toast } from "sonner"

/** El motivo de un error, para la descripción de un toast. */
export const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * El toast de algo que falló, con la voz de la guía: "No se pudo <qué>" y el motivo abajo.
 *
 *   api.start(id).catch(failed("reanudar la sesión"))
 */
export const failed = (what: string) => (err: unknown) => {
  toast.error(`No se pudo ${what}`, { description: reason(err) })
}

/** El server frenó una propuesta porque falta un login (409 con code "blocked_by_login"). */
export const isBlockedByLogin = (err: unknown) => typeof err === "object" && err !== null && (err as { code?: unknown }).code === "blocked_by_login"

/** El toast de una propuesta frenada: el motivo del server ("Falta loguear GitHub CLI…") y no el error genérico. Devuelve si lo era. */
export function toastBlocked(err: unknown): boolean {
  if (!isBlockedByLogin(err)) return false
  toast.warning("La propuesta está frenada por un login", { description: reason(err) })
  return true
}
