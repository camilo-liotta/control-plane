// /ws/dictation: recibe el audio y devuelve el texto. Uno a la vez en todo el server. Cancelar o cerrar
// descarta todo. El audio y el texto viven solo en memoria y salen solo por este socket (y el texto, al
// claude de la limpieza).
import type { WebSocket } from "ws"

import type { Db, SessionRecord } from "../db.ts"
import type { DictationRawReason, DictationServerMessage } from "../shared/types.ts"
import type { Cleanup, StartCleanup } from "./cleanup.ts"
import { dictationContext } from "./context.ts"
import { RATE, Recording } from "./live.ts"
import { cleanupMessage, suspicious } from "./prompt.ts"
import type { Dictation } from "./service.ts"

export interface SessionsOptions {
  db: Db
  dictation: Dictation
  /** Sin esto no se limpia (queda el crudo). */
  cleanup?: StartCleanup
  maxSeconds?: number
  /** Sin audio ni "stop" por este tiempo, se cierra con lo que haya. */
  idleMs?: number
}

const MAX_SECONDS = 10 * 60
const IDLE_MS = 30_000
/** Los mensajes de control son chicos. */
const MAX_CONTROL_BYTES = 1000

export class DictationSessions {
  private active: (() => void) | null = null
  private closed = false
  private readonly opts: SessionsOptions

  constructor(opts: SessionsOptions) {
    this.opts = opts
  }

  /** Al apagar el server: descarta el dictado en curso (y mata su claude). */
  closeAll() {
    this.closed = true
    this.active?.()
  }

  attach(socket: WebSocket, session: SessionRecord) {
    const { dictation, db } = this.opts
    let state: "waiting" | "recording" | "finishing" | "done" = "waiting"
    let recording: Recording | null = null
    let cleanup: Cleanup | null = null
    let context: Promise<string> = Promise.resolve("")
    let idle: NodeJS.Timeout | undefined
    let deadline: NodeJS.Timeout | undefined

    const send = (msg: DictationServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg))
    }
    const end = (code = 1000) => {
      if (state === "done") return
      state = "done"
      clearTimeout(idle)
      clearTimeout(deadline)
      recording?.abort()
      cleanup?.kill()
      if (this.active === discard) this.active = null
      socket.close(code)
    }
    const discard = () => end()
    const fail = (code: Extract<DictationServerMessage, { type: "error" }>["code"], message: string) => {
      send({ type: "error", code, message })
      end()
    }
    const arm = (run: () => void) => {
      clearTimeout(idle)
      idle = setTimeout(run, this.opts.idleMs ?? IDLE_MS)
      idle.unref()
    }

    const startCleanup = () => {
      try {
        return this.opts.cleanup?.(session) ?? null
      } catch {
        return null
      }
    }

    const start = () => {
      if (this.closed) return end()
      if (dictation.status().state !== "ready") return fail("not_ready", "Falta bajar el motor de voz")
      if (this.active) return fail("busy", "Ya hay un dictado en curso")
      this.active = discard
      state = "recording"
      recording = new Recording({
        engine: dictation,
        maxSamples: (this.opts.maxSeconds ?? MAX_SECONDS) * RATE,
        onLive: (committed, pending) => send({ type: "live", committed, pending }),
      })
      // Se abre ya, mientras se habla: al frenar tiene que estar listo.
      if (dictation.clean) cleanup = startCleanup()
      context = dictationContext(db, session).catch(() => "")
      send({ type: "ready" })
      recording.start().catch(() => {
        if (state === "recording") fail("engine", "No se pudo arrancar el motor de voz")
      })
      arm(() => void finish())
      // Aunque siga llegando audio de a gotas, el lugar no queda tomado más que esto.
      deadline = setTimeout(() => void finish(), (this.opts.maxSeconds ?? MAX_SECONDS) * 1000 + (this.opts.idleMs ?? IDLE_MS))
      deadline.unref()
    }

    const clean = async (raw: string): Promise<{ text: string; cleaned: boolean; reason: DictationRawReason | null }> => {
      const off = !dictation.clean
      if (!raw) return { text: "", cleaned: !off, reason: off ? "off" : null }
      if (off) return { text: raw, cleaned: false, reason: "off" }
      cleanup ??= startCleanup()
      if (!cleanup) return { text: raw, cleaned: false, reason: "error" }
      const result = await cleanup.run(cleanupMessage(raw, await context))
      if (!result.ok) return { text: raw, cleaned: false, reason: result.reason }
      if (suspicious(raw, result.text)) return { text: raw, cleaned: false, reason: "suspicious" }
      return { text: result.text === "<vacio/>" ? "" : result.text, cleaned: true, reason: null }
    }

    const finish = async () => {
      if (state !== "recording" || !recording) return
      state = "finishing"
      clearTimeout(idle)
      clearTimeout(deadline)
      try {
        const { raw, failed } = await recording.finish()
        if ((state as string) === "done") return
        // Aunque el motor haya fallado, lo que se alcanzó a transcribir no se pierde.
        if (raw || !failed) send({ type: "raw", text: raw })
        if (failed) return fail("engine", "El motor de voz falló: puede faltar el final de lo que dijiste")
        const final = await clean(raw)
        if ((state as string) === "done") return
        send({ type: "final", ...final })
        end()
      } catch {
        fail("engine", "No se pudo terminar el dictado")
      }
    }

    socket.on("error", () => end(1011))
    socket.on("close", () => end())
    socket.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        if (state !== "recording" || !recording || data.length < 2) return
        arm(() => void finish())
        if (recording.append(data)) return
        send({ type: "error", code: "too_long", message: `Se llegó al tope de ${Math.round((this.opts.maxSeconds ?? MAX_SECONDS) / 60)} minutos: queda lo dictado hasta acá` })
        return void finish()
      }
      if (data.length > MAX_CONTROL_BYTES) return
      let msg: { type?: unknown; sampleRate?: unknown }
      try {
        msg = JSON.parse(data.toString("utf8"))
      } catch {
        return
      }
      if (msg?.type === "start" && state === "waiting") {
        if (msg.sampleRate !== RATE) return end(1003)
        start()
      } else if (msg?.type === "stop") {
        if (state === "recording") void finish()
        else if (state === "waiting") end()
      } else if (msg?.type === "cancel") end()
    })
    // Quien abre y no empieza no queda colgado.
    arm(() => end())
  }
}
