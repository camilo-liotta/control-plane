/** El borrador de cada sesión: sobrevive a cambiar de sesión y a recargar la página. */
const DRAFT_KEY = (id: string) => `control-plane:draft:${id}`

export const drafts = {
  get(id: string): string {
    try {
      return localStorage.getItem(DRAFT_KEY(id)) ?? ""
    } catch {
      return ""
    }
  },
  set(id: string, value: string) {
    try {
      if (value) localStorage.setItem(DRAFT_KEY(id), value)
      else localStorage.removeItem(DRAFT_KEY(id))
    } catch {
      // sin localStorage: el borrador vive mientras la pestaña esté abierta
    }
  },
}
