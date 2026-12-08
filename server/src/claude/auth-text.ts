/**
 * Reconoce cuándo un turno terminó porque Claude Code perdió el login (la sesión de OAuth venció y no se pudo renovar,
 * se revocó el token o la API rechazó la clave). Los textos son los que imprime el binario de Claude Code (2.1.x):
 *   Failed to authenticate: OAuth session expired and could not be refreshed     (el result y el texto del turno)
 *   Failed to authenticate: this login reached its time limit · Sign in again to continue
 *   Please run /login · <detalle>                                                (versión sin entorno interactivo)
 *   Not logged in · Please run /login
 *   Authentication required · Sign in again to continue
 *   API Error: 401 Invalid API key · Please run /login   |   … OAuth token has been revoked
 * El turno trae además `error: "authentication_failed"` en el mensaje del asistente.
 *
 * Lo que NO es perder el login y no se reconoce: un error de red o de límite de uso, "Failed to refresh OAuth token:
 * another Claude Code process is refreshing it" (otro proceso está renovando: pasa solo), una clave externa
 * ("Invalid API key · Fix external API key", un apiKeyHelper) y los errores de credenciales de un proveedor (Bedrock…).
 */

export interface AuthHit {
  /** El texto tal cual, en una línea. */
  message: string
}

const PATTERNS: RegExp[] = [
  /\bfailed to authenticate\b/i,
  /\bplease run \/login\b/i,
  /\bnot logged in\b/i,
  /\bauthentication required\b.*\bsign in again\b/i,
  /\boauth (?:access )?token has (?:expired|been revoked)\b/i,
  /\boauth session expired\b/i,
  /\blogin reached its time limit\b/i,
  /\bAPI Error: 401\b/i,
  /\binvalid (?:api key|x-api-key)\b/i,
]

/** Un error que no se arregla iniciando sesión de nuevo, aunque diga "authenticate". */
const NOT_A_LOGIN = [/\bfix external\b/i, /\banother claude code process\b/i, /\bfailed to refresh oauth token\b/i, /\bbedrock\b|\bvertex\b|\bfoundry\b|\bmantle\b/i, /\bcredential(?:s)? provider\b/i]

/** Un texto que dice "authenticate" pero no se arregla iniciando sesión de nuevo (ver arriba). */
export const isNotALogin = (text: string): boolean => NOT_A_LOGIN.some((re) => re.test(text))

export function parseAuthError(text: string | null | undefined): AuthHit | null {
  if (!text) return null
  const t = text.trim()
  if (!t || isNotALogin(t)) return null
  // Un límite de uso que casualmente menciona un 401 no es un login perdido.
  if (/\byou['’]ve (?:hit|reached) your\b/i.test(t)) return null
  if (!PATTERNS.some((re) => re.test(t))) return null
  return { message: t.replace(/\s+/g, " ").slice(0, 400) }
}
