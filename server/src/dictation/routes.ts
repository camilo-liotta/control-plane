// Las rutas del dictado. Bajar el motor, borrarlo, cambiar el ajuste y abrir un dictado solo los puede
// pedir el propio dashboard: igual que la terminal, se exige Host de esta máquina y el Origin exacto.
// (Desde otro dispositivo no se llega: en remote/policy.ts están en "never".)
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"

import type { Db } from "../db.ts"
import { terminalOrigins } from "../terminal/routes.ts"
import { errorMessage } from "../util.ts"
import type { StartCleanup } from "./cleanup.ts"
import type { Dictation } from "./service.ts"
import { DictationSessions, type SessionsOptions } from "./socket.ts"

export interface DictationRoutesOptions {
  db: Db
  dictation: Dictation
  port: number
  /** Los de desarrollo (vite en 4701); en producción, ninguno. */
  extraOrigins?: string[]
  /** La limpieza con Claude (sin ella queda el texto crudo). */
  cleanup?: StartCleanup
  /** Para los tests. */
  limits?: Pick<SessionsOptions, "maxSeconds" | "idleMs">
}

export function registerDictation(app: FastifyInstance, { db, dictation, port, extraOrigins = [], cleanup, limits }: DictationRoutesOptions) {
  const sessions = new DictationSessions({ db, dictation, cleanup, ...limits })
  // Antes de que se cierren los sockets y se apague: así no queda ningún claude abierto.
  app.addHook("preClose", async () => sessions.closeAll())
  const origins = terminalOrigins(port, extraOrigins)
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
  const strict = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!hosts.has(String(req.headers.host ?? "")) || !origins.has(String(req.headers.origin ?? ""))) {
      return reply.code(403).send({ error: "el dictado solo se maneja desde el dashboard" })
    }
  }

  const guard = async <T>(reply: FastifyReply, fn: () => T) => {
    try {
      return await fn()
    } catch (err) {
      return reply.code(400).send({ error: errorMessage(err) })
    }
  }

  app.get("/api/dictation", async () => dictation.status())
  app.post("/api/dictation/install", { preValidation: strict }, async (_req, reply) => guard(reply, () => dictation.install()))
  app.post("/api/dictation/install/cancel", { preValidation: strict }, async (_req, reply) => guard(reply, () => dictation.cancelInstall()))
  app.delete("/api/dictation/install", { preValidation: strict }, async (_req, reply) => guard(reply, () => dictation.uninstall()))

  app.put<{ Body: { clean?: unknown } }>("/api/dictation/settings", { preValidation: strict }, async (req, reply) =>
    guard(reply, () => {
      if (typeof req.body?.clean !== "boolean") throw new Error("Falta `clean` (true o false)")
      return dictation.setClean(req.body.clean)
    })
  )

  app.post<{ Params: { id: string } }>("/api/sessions/:id/dictation", { preValidation: strict }, async (req, reply) =>
    guard(reply, () => {
      // Solo JSON: desde otro origen, eso obliga al navegador a preguntar antes (CORS).
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return reply.code(415).send({ error: "hace falta JSON" })
      const s = db.getSession(req.params.id)
      if (!s || s.archivedAt) throw new Error("La sesión no existe o está archivada")
      return { token: dictation.issueToken(s.id) }
    })
  )

  app.get<{ Querystring: { session?: string; token?: string } }>("/ws/dictation", { websocket: true, preValidation: strict }, (socket, req) => {
    const s = db.getSession(String(req.query.session ?? ""))
    if (!s || s.archivedAt || !dictation.takeToken(s.id, String(req.query.token ?? ""))) {
      socket.close(4403, "sesión o token inválido")
      return
    }
    sessions.attach(socket, s)
  })
}
