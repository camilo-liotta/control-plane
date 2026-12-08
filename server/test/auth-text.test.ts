import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { parseAuthError } from "../src/claude/auth-text.ts"
import { StreamNormalizer } from "../src/claude/normalize.ts"

/** Los textos reales que imprime Claude Code 2.1.x cuando pierde el login. */
const REAL = [
  "Failed to authenticate: OAuth session expired and could not be refreshed",
  "Failed to authenticate: this login reached its time limit · Sign in again to continue",
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again",
  "Please run /login · API Error: 401",
  "Not logged in · Please run /login",
  "Authentication required · Sign in again to continue",
  "Login reached its time limit · Please run /login",
  "API Error: 401 Invalid API key · Please run /login",
  "API Error: 403 OAuth token has been revoked",
  "OAuth token has expired. Please obtain a new token or refresh your existing token.",
]

describe("reconocer que Claude Code perdió el login por el texto del error", () => {
  it("reconoce los textos reales", () => {
    for (const text of REAL) assert.ok(parseAuthError(text), text)
    assert.equal(parseAuthError(`  ${REAL[0]}\n`)?.message, REAL[0])
  })

  it("no confunde otros errores: límite de uso, red, otro proceso renovando, clave externa o un proveedor", () => {
    for (const text of [
      "You've hit your session limit · resets 10pm (America/New_York)",
      "You've hit your weekly limit · API Error: 401 unrelated",
      "API Error: 529 Overloaded",
      "API Error: 429 rate limited",
      "Prompt is too long",
      "Unable to connect to API: SSL certificate has been revoked",
      "Failed to refresh OAuth token: another Claude Code process is refreshing it",
      "Invalid API key · Fix external API key",
      "Failed to authenticate. Bedrock: credentials expired",
      "",
      null,
      undefined,
    ]) {
      assert.equal(parseAuthError(text), null, String(text))
    }
  })
})

describe("el fin de turno trae el error de autenticación", () => {
  const turn = (assistantExtra: Record<string, unknown>, result: Record<string, unknown>) => {
    const n = new StreamNormalizer(() => false)
    n.handle({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "x" }] }, ...assistantExtra })
    return n.handle({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", total_cost_usd: 0, usage: {}, modelUsage: {}, ...result })
  }
  const end = (actions: ReturnType<StreamNormalizer["handle"]>) => actions.find((a) => a.type === "turn_end")!

  it("por el texto del result, igual que el turno real", () => {
    const a = end(turn({ error: "authentication_failed" }, { result: REAL[0] }))
    assert.ok(a.type === "turn_end" && a.auth?.message === REAL[0] && a.limit === null)
  })

  it("por la marca del mensaje aunque el texto sea otro, salvo en los errores de credenciales de un proveedor", () => {
    const a = end(turn({ error: "authentication_failed" }, { result: "Algo raro con tu sesión" }))
    assert.ok(a.type === "turn_end" && a.auth?.message === "Algo raro con tu sesión")
    const b = end(turn({ error: "authentication_failed", apiError: "provider_credentials" }, { result: "Algo raro con tu sesión" }))
    assert.ok(b.type === "turn_end" && b.auth === null)
  })

  it("la marca del mensaje no pisa las exclusiones: clave externa, otro proceso renovando o un proveedor", () => {
    for (const result of ["Invalid API key · Fix external API key", "Failed to refresh OAuth token: another Claude Code process is refreshing it", "Failed to authenticate. Bedrock: credentials expired"]) {
      const a = end(turn({ error: "authentication_failed" }, { result }))
      assert.ok(a.type === "turn_end" && a.auth === null, result)
    }
  })

  it("no hay error de autenticación en un turno que salió bien, interrumpido o por el límite de uso", () => {
    const ok = end(turn({}, { is_error: false, result: "ok" }))
    assert.ok(ok.type === "turn_end" && ok.auth === null)
    const aborted = end(turn({}, { terminal_reason: "aborted_streaming", result: REAL[0] }))
    assert.ok(aborted.type === "turn_end" && aborted.auth === null)
    const limit = end(turn({}, { result: "You've hit your session limit · resets 10pm (America/New_York)" }))
    assert.ok(limit.type === "turn_end" && limit.auth === null && limit.limit?.kind === "five_hour")
  })

  it("la marca de un turno no se arrastra al siguiente", () => {
    const n = new StreamNormalizer(() => false)
    n.handle({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "x" }] }, error: "authentication_failed" })
    n.handle({ type: "result", subtype: "success", is_error: true, result: "Algo raro", terminal_reason: "api_error", usage: {}, modelUsage: {} })
    const next = n.handle({ type: "result", subtype: "success", is_error: true, result: "Otro error", terminal_reason: "api_error", usage: {}, modelUsage: {} })
    const e = next.find((a) => a.type === "turn_end")!
    assert.ok(e.type === "turn_end" && e.auth === null)
  })
})
