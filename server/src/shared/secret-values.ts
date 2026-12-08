/** Utilidades puras para cargar secretos (las usa la web por `@shared`). */

/** 32 bytes al azar, en base64url (sin relleno). */
export function generateSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** El valor cumple el `pattern` del campo, igual que en el server: sin anclas implícitas (las pone quien lo pide); un patrón que no compila no bloquea. */
export function matchesPattern(pattern: string | null, value: string): boolean {
  if (!pattern) return true
  try {
    return new RegExp(pattern).test(value)
  } catch {
    return true
  }
}
