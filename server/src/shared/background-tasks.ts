import type { BackgroundOutput, BackgroundTask } from "./types.ts"

/**
 * Lo puro de "En segundo plano" en la web (sin React ni fetch): cómo se llama cada estado, cómo se cuenta
 * lo que corre y cómo se arma la salida que llega de a tramos. Vive en shared para probarse desde node:test.
 */

export type BackgroundTone = "working" | "pending" | "done" | "error" | "idle"

export const isRunning = (t: Pick<BackgroundTask, "status">) => t.status === "running"

/** Lo que corre (el más reciente primero) y lo que terminó (lo último primero). El server ya las manda ordenadas: acá solo se separan. */
export function splitTasks(tasks: BackgroundTask[]): { running: BackgroundTask[]; finished: BackgroundTask[] } {
  return { running: tasks.filter(isRunning), finished: tasks.filter((t) => !isRunning(t)) }
}

/** El estado en palabras, con el código de salida si lo hay. */
export function stateOf(t: BackgroundTask): { label: string; tone: BackgroundTone } {
  const code = t.exitCode !== null ? ` · código ${t.exitCode}` : ""
  switch (t.status) {
    case "running":
      return t.stopRequestedAt ? { label: "Cortando…", tone: "pending" } : { label: "Corriendo", tone: "working" }
    case "completed":
      return { label: `Terminó${code}`, tone: "done" }
    case "failed":
      return { label: `Falló${code}`, tone: "error" }
    case "killed":
      return { label: "Cortada", tone: "idle" }
    case "lost":
      return { label: "Se perdió", tone: "idle" }
  }
}

/** Por qué se perdió, para el tooltip. */
export const LOST_TASK_HINT = "La sesión se detuvo o se reinició sin avisar cómo terminó: no se sabe si llegó a terminar."

/** Qué es la tarea, en una línea: su descripción o, si no la tiene, el comando. */
export function taskTitle(t: Pick<BackgroundTask, "description" | "command" | "kind">): string {
  return t.description.trim() || t.command?.trim().split("\n")[0] || (t.kind === "monitor" ? "Escucha" : "Comando")
}

/** "2 corriendo en segundo plano". */
export function runningText(n: number): string {
  return n === 1 ? "1 corriendo en segundo plano" : `${n} corriendo en segundo plano`
}

/** "hace 3 min", "hace 2 h 10 min": cuánto lleva corriendo (con la hora de arranque a la vista, el minuto alcanza). */
export function sinceText(startedAt: number, now: number): string {
  const min = Math.floor(Math.max(0, now - startedAt) / 60_000)
  if (min < 1) return "hace menos de 1 min"
  if (min < 60) return `hace ${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return min % 60 ? `hace ${h} h ${min % 60} min` : `hace ${h} h`
  const d = Math.floor(h / 24)
  return `hace ${d} ${d === 1 ? "día" : "días"}`
}

/** "12 eventos" / "1 evento" / "sin eventos todavía". */
export function eventsText(n: number): string {
  return n === 0 ? "sin eventos todavía" : n === 1 ? "1 evento" : `${n} eventos`
}

/** Lo máximo que se guarda de la salida en la ventana: el resto se va soltando del principio. */
export const OUTPUT_KEEP = 256 * 1024

export interface OutputState {
  text: string
  /** Desde dónde pedir lo que sigue. null: todavía no se pidió nada. */
  offset: number | null
  /** Hay más salida atrás de lo que se ve (la cola al empezar, o lo que se fue soltando). */
  cut: boolean
  done: boolean
}

export const EMPTY_OUTPUT: OutputState = { text: "", offset: null, cut: false, done: false }

/** Suma un tramo a lo que ya se tenía. `reset` (el archivo cambió) y el primer tramo reemplazan; lo demás se agrega. */
export function applyOutput(prev: OutputState, out: BackgroundOutput): OutputState {
  const first = prev.offset === null || out.reset
  let text = first ? out.text : prev.text + out.text
  let cut = first ? out.truncated : prev.cut
  if (text.length > OUTPUT_KEEP) {
    // Se suelta lo del principio, desde el próximo salto de línea (no se deja una línea a medias).
    const from = text.length - OUTPUT_KEEP
    const nl = text.indexOf("\n", from)
    text = text.slice(nl >= 0 ? nl + 1 : from)
    cut = true
  }
  return { text, offset: out.offset, cut, done: out.done }
}

/** Cada cuánto se vuelve a pedir la salida de una tarea: seguido mientras corre, y un poco más hasta cerrar. */
export const OUTPUT_POLL_MS = 1500
