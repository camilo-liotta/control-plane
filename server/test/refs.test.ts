import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { cpHref, isRefId, refKind, refLink, textIdRefs } from "../src/shared/refs.ts"

describe("referencias (cp:)", () => {
  it("reconoce los ids por su prefijo", () => {
    assert.deepEqual(["d_yMQVMyPe", "t_yxURNfhH", "lr_gbrgxzeg", "sr_LgqLRk8S"].map(refKind), ["draft", "task", "login", "secret"])
    assert.equal(isRefId("d_corto"), false, "menos de 6 caracteres")
    assert.equal(isRefId("x_abcdefgh"), false)
    assert.equal(isRefId("d_abc-defgh"), false)
    assert.equal(refKind("hola"), null)
  })

  it("el href cp: solo vale con un id válido", () => {
    assert.equal(cpHref("cp:t_yxURNfhH"), "t_yxURNfhH")
    for (const bad of ["cp:", "cp:hola", "cp:d_abc", "cp:t_yxURNfhH/../x", "CP:t_yxURNfhH", "javascript:alert(1)", "https://x", undefined, null, "cp:d_abcdefg extra"]) {
      assert.equal(cpHref(bad as string), null, String(bad))
    }
  })

  it("encuentra links cp: e ids sueltos, en orden", () => {
    const text = "Mirá [Probar la Mac](cp:t_yxURNfhH) y también d_yMQVMyPe, o **lr_gbrgxzeg**."
    const refs = textIdRefs(text)
    assert.deepEqual(refs.map((r) => [r.id, r.label]), [["t_yxURNfhH", "Probar la Mac"], ["d_yMQVMyPe", null], ["lr_gbrgxzeg", null]])
    assert.equal(text.slice(refs[0]!.start, refs[0]!.end), "[Probar la Mac](cp:t_yxURNfhH)")
    assert.equal(text.slice(refs[1]!.start, refs[1]!.end), "d_yMQVMyPe")
  })

  it("no confunde palabras más largas con ids", () => {
    assert.deepEqual(textIdRefs("list_user_tasks, update_proposal, d_config_file, worker_id_abcdefgh, t_corto"), [])
    assert.deepEqual(textIdRefs("[d_abcdefgh]").map((r) => r.id), ["d_abcdefgh"])
  })

  it("refLink arma el link y no deja que el título lo rompa", () => {
    assert.equal(refLink("d_abcdefgh", "Sacar la v0.11.0"), "[Sacar la v0.11.0](cp:d_abcdefgh)")
    assert.equal(refLink("d_abcdefgh", "con [corchetes]\ny salto"), "[con corchetes y salto](cp:d_abcdefgh)")
    assert.equal(refLink("d_abcdefgh", "  "), "[d_abcdefgh](cp:d_abcdefgh)")
    assert.equal(textIdRefs(refLink("t_abcdefgh", "Hola"))[0]!.label, "Hola")
  })
})
