// De qué se está hablando, para que Claude reconozca los nombres y los términos: el proyecto, sus sesiones,
// la rama y las últimas líneas de la conversación.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

import type { Db, SessionRecord } from "../db.ts"
import { GLOSSARY } from "./prompt.ts"

const run = promisify(execFile)

const MAX_SESSIONS = 12
const LINES = 3
const LINE_CHARS = 220

async function branchOf(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 2000 })
    const name = stdout.trim()
    return name && name !== "HEAD" ? name : null
  } catch {
    return null
  }
}

/** El final de un texto, en una línea. */
const tail = (text: string) => {
  const one = text.replace(/\s+/g, " ").trim()
  return one.length > LINE_CHARS ? `…${one.slice(-LINE_CHARS)}` : one
}

function lastLines(db: Pick<Db, "listEvents">, session: SessionRecord): string[] {
  const lines: string[] = []
  for (const { event } of db.listEvents(session.id, { limit: 60 }).reverse()) {
    if (lines.length >= LINES) break
    if (event.kind === "text" && !event.parent && event.text.trim()) lines.unshift(`${session.name}: ${tail(event.text)}`)
    else if (event.kind === "user" && event.origin !== "control" && event.text.trim()) lines.unshift(`${event.origin === "user" ? "Usuario" : "Orquestadora"}: ${tail(event.text)}`)
  }
  return lines
}

export async function dictationContext(db: Pick<Db, "getProject" | "listSessions" | "listEvents">, session: SessionRecord): Promise<string> {
  const project = db.getProject(session.projectId)
  const sessions = db
    .listSessions()
    .filter((s) => s.projectId === session.projectId && !s.archivedAt)
    .map((s) => s.name)
    .slice(0, MAX_SESSIONS)
  const branch = await branchOf(session.cwd)
  const lines = lastLines(db, session)
  return [
    project ? `Proyecto: ${project.name}` : "",
    sessions.length ? `Sesiones: ${sessions.join(", ")}` : "",
    `Sesión donde está dictando: ${session.name}`,
    branch ? `Rama: ${branch}` : "",
    `Términos que usa: ${GLOSSARY}`,
    lines.length ? `Últimas líneas de la conversación (solo para entender de qué habla):\n${lines.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n")
}
