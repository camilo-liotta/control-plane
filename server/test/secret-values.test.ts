import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { generateSecret, matchesPattern } from "../src/shared/secret-values.ts"

describe("secret-values", () => {
  it("generateSecret: 32 bytes en base64url, distintos cada vez", () => {
    const a = generateSecret()
    assert.match(a, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(a, generateSecret())
    assert.equal(Buffer.from(a, "base64url").length, 32)
  })

  it("matchesPattern: ancla todo el valor y tolera patrones rotos", () => {
    assert.ok(matchesPattern(null, "lo que sea"))
    assert.ok(matchesPattern("sk_[a-z]+", "sk_abc"))
    assert.ok(!matchesPattern("sk_[a-z]+", "xsk_abc"))
    assert.ok(!matchesPattern("sk_[a-z]+", "sk_abc1"))
    assert.ok(matchesPattern("a|b", "b"))
    assert.ok(!matchesPattern("a|b", "ab"))
    assert.ok(matchesPattern("([", "cualquiera"))
  })
})
