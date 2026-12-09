import { useMemo } from "react"
import { toast } from "sonner"

import { refKind, type RefKind } from "@shared/refs"
import type { Draft, LoginRequest, SecretRequest, UserTask } from "@shared/types"

import { useFloatingTasks } from "@/lib/floating-tasks"
import { useStore } from "@/lib/store"
import { useUi } from "@/lib/ui"

export type RefIcon = "proposal" | "plan" | "task" | "login" | "secret"

/** Lo que se muestra de una referencia: el título vivo del store, de qué es y cómo está. */
export interface RefInfo {
  kind: RefKind
  icon: RefIcon
  title: string
  /** "Propuesta", "Tarea"… */
  type: string
  /** El estado corto que se ve al lado del título (null: no aporta). */
  state: string | null
  /** El estado completo, para el tooltip. */
  stateFull: string
}

const PLAN_STATE = { running: "en curso", paused: "en pausa", done: "terminado", cancelled: "cancelado" } as const

function describeDraft(d: Draft): RefInfo {
  const plan = d.kind === "plan"
  let state: string | null
  let full: string
  if (d.state === "staged") [state, full] = [null, "en preparación"]
  else if (d.state === "ready") [state, full] = ["lista", "lista para enviar"]
  else if (d.state === "discarded") [state, full] = ["descartada", "descartada"]
  else if (plan && d.planState) [state, full] = [PLAN_STATE[d.planState], PLAN_STATE[d.planState]]
  else [state, full] = ["enviada", "enviada"]
  return { kind: "draft", icon: plan ? "plan" : "proposal", title: d.title, type: plan ? "Plan" : d.kind === "session" ? "Sesión nueva" : "Propuesta", state, stateFull: full }
}

function describeTask(t: UserTask): RefInfo {
  const [state, full] = t.status === "done" ? ["hecha", "hecha"] : t.status === "dismissed" ? ["descartada", "descartada"] : [null, t.blocking ? "abierta, te espera" : "abierta"]
  return { kind: "task", icon: "task", title: t.title, type: "Tarea", state, stateFull: full }
}

function describeLogin(r: LoginRequest): RefInfo {
  const name = r.state.label ? `${r.state.name} · ${r.state.label}` : r.state.name
  const [state, full] = r.status === "done" ? ["logueado", "logueado"] : r.status === "dismissed" ? ["descartado", "descartado"] : [null, "pendiente"]
  return { kind: "login", icon: "login", title: `Loguearte en ${name}`, type: "Pedido de login", state, stateFull: full }
}

function describeSecret(r: SecretRequest): RefInfo {
  const [state, full] =
    r.status === "done" ? ["cargado", "cargado"] : r.status === "failed" ? ["falló", "falló: se puede reintentar"] : r.status === "dismissed" ? ["descartado", "descartado"] : r.status === "running" ? ["cargando", "cargando"] : [null, "pendiente"]
  return { kind: "secret", icon: "secret", title: r.title, type: "Pedido de datos", state, stateFull: full }
}

/** La referencia con el título vivo del store (si el pedido cambió de título, manda este), o null si ya no está. */
export function useRefInfo(id: string): RefInfo | null {
  const kind = refKind(id)
  const entity = useStore((s) =>
    kind === "draft" ? s.drafts[id] : kind === "task" ? s.tasks[id] : kind === "login" ? s.loginRequests[id] : kind === "secret" ? s.secretRequests[id] : undefined
  )
  return useMemo(() => {
    if (!entity) return null
    return kind === "draft" ? describeDraft(entity as Draft) : kind === "task" ? describeTask(entity as UserTask) : kind === "login" ? describeLogin(entity as LoginRequest) : describeSecret(entity as SecretRequest)
  }, [entity, kind])
}

const NOT_AVAILABLE = "Ya no está disponible"

/** Dónde estás: el proyecto y la sesión de la ruta. */
function route(location: string) {
  const m = /^\/p\/([^/]+)(?:\/s\/([^/]+))?/.exec(location)
  return { projectId: m?.[1] ?? null, sessionId: m?.[2] ?? null }
}

/**
 * Lo que hace un clic en una referencia: lleva a lo que nombra y lo resalta (ver `reveal` en ui.ts y lib/reveal.ts). Nunca es un
 * clic que no hace nada: si no se puede llegar, lo dice.
 */
export function openRef(id: string, nav: { location: string; navigate: (to: string) => void }) {
  const st = useStore.getState()
  const setUi = useUi.getState().set
  const at = Date.now()
  const kind = refKind(id)
  const live = (sessionId: string | null | undefined) => (sessionId && st.sessions[sessionId] && !st.sessions[sessionId]!.archivedAt ? st.sessions[sessionId]! : undefined)

  if (kind === "draft") {
    const d = st.drafts[id]
    if (!d) return void toast.message(NOT_AVAILABLE)
    // Su tarjeta está en el chat de la orquestadora que la creó (o la del proyecto).
    const orch = live(d.createdBy) ?? Object.values(st.sessions).find((s) => s.projectId === d.projectId && s.kind === "orchestrator" && !s.archivedAt)
    if (!orch) {
      if (d.state === "ready") return void setUi({ inbox: true })
      return void toast.message("No encontré el chat de esa propuesta")
    }
    setUi({ reveal: { kind: "draft", id: orch.id, item: id, at } })
    return nav.navigate(`/p/${d.projectId}/s/${orch.id}`)
  }

  if (kind === "task") {
    const t = st.tasks[id]
    if (!t) return void toast.message("Esa tarea ya se cerró")
    const here = route(nav.location)
    // Una tarea abierta, desde una conversación de su proyecto: el panel flotante. Si no (el tablero, otro proyecto): el tablero.
    if (t.status === "open" && here.sessionId && here.projectId === t.projectId) {
      useFloatingTasks.getState().open(t.projectId)
      return void setUi({ reveal: { kind: "floating-task", id: t.projectId, item: id, at } })
    }
    setUi({ reveal: { kind: "tasks", id: t.projectId, item: id, at } })
    return nav.navigate(`/p/${t.projectId}`)
  }

  if (kind === "login" || kind === "secret") {
    const r = kind === "login" ? st.loginRequests[id] : st.secretRequests[id]
    if (!r) return void toast.message(NOT_AVAILABLE)
    const asker = live(r.sessionId)
    if (!asker) return void toast.message("La sesión que lo pidió ya no está")
    setUi({ reveal: { kind, id: asker.id, item: id, at } })
    return nav.navigate(`/p/${r.projectId}/s/${asker.id}`)
  }
}

export const REF_NOT_AVAILABLE = NOT_AVAILABLE
