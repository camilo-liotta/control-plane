import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { addEnvVar, applyLfEdit, dominantEol, toLf, countEnvKeys, envVars, isValidEnvKey, parseEnv, removeEnvEntry, serializeEnv, setEnvKey, setEnvValue } from "../src/shared/env-file.ts"

const SAMPLE = [
  "# Base de datos",
  "DB_HOST=localhost",
  'DB_PASS="pa ss#word"   # comentario',
  "",
  "export API_KEY='abc$def'",
  "PLAIN = spaced value  ",
  "URL=http://x.com/#frag # nota",
  "EMPTY=",
  'MULTI="linea1',
  'linea2" # fin',
  "LAST=1",
  "",
].join("\n")

const idx = (text: string, key: string) => parseEnv(text).entries.findIndex((e) => e.kind === "var" && e.key === key)

describe("env-file: parseo", () => {
  it("lee claves, valores, comillas, export y comentarios al final", () => {
    const vars = envVars(parseEnv(SAMPLE))
    assert.deepEqual(
      vars.map((v) => [v.key, v.value, v.quote, v.exported]),
      [
        ["DB_HOST", "localhost", "", false],
        ["DB_PASS", "pa ss#word", '"', false],
        ["API_KEY", "abc$def", "'", true],
        ["PLAIN", "spaced value", "", false],
        ["URL", "http://x.com/#frag", "", false],
        ["EMPTY", "", "", false],
        ["MULTI", "linea1\nlinea2", '"', false],
        ["LAST", "1", "", false],
      ]
    )
  })

  it("no toma un comentario como variable", () => {
    assert.equal(countEnvKeys("# A=1\n  #B=2\nC=3\n"), 1)
  })

  it("una comilla sin cerrar queda como valor tal cual, en su línea", () => {
    const vars = envVars(parseEnv('A="sin cerrar\nB=2\n'))
    assert.deepEqual(vars.map((v) => [v.key, v.value]), [["A", '"sin cerrar'], ["B", "2"]])
  })

  it("las comillas dobles resuelven \\n y \\\"; las simples no", () => {
    const [a, b] = envVars(parseEnv('A="x\\ny\\"z"\nB=\'x\\ny\'\n'))
    assert.equal(a!.value, 'x\ny"z')
    assert.equal(b!.value, "x\\ny")
  })

  it("cuenta las variables", () => {
    assert.equal(countEnvKeys(SAMPLE), 8)
    assert.equal(countEnvKeys(""), 0)
  })
})

describe("env-file: serialización", () => {
  it("sin cambios, sale idéntico (con y sin salto final, LF y CRLF, mezcla)", () => {
    for (const t of [SAMPLE, SAMPLE.trimEnd(), SAMPLE.replace(/\n/g, "\r\n"), "A=1\r\nB=2\nC=3", "", "\n\n", "# solo\n", "  A = 1  \n"]) {
      assert.equal(serializeEnv(parseEnv(t)), t)
    }
  })

  it("editar un valor cambia solo su línea", () => {
    const doc = setEnvValue(parseEnv(SAMPLE), idx(SAMPLE, "DB_HOST"), "db.interna")
    assert.equal(serializeEnv(doc), SAMPLE.replace("DB_HOST=localhost", "DB_HOST=db.interna"))
  })

  it("conserva comillas, export, separador y comentario del final", () => {
    let doc = parseEnv(SAMPLE)
    doc = setEnvValue(doc, idx(SAMPLE, "DB_PASS"), "otra clave")
    doc = setEnvValue(doc, idx(SAMPLE, "API_KEY"), "nuevo")
    doc = setEnvValue(doc, idx(SAMPLE, "PLAIN"), "x")
    const out = serializeEnv(doc)
    assert.ok(out.includes('DB_PASS="otra clave"   # comentario'))
    assert.ok(out.includes("export API_KEY='nuevo'"))
    assert.ok(out.includes("PLAIN = x  \n"))
    assert.equal(out.split("\n").length, SAMPLE.split("\n").length)
  })

  it("valores multilínea: se editan y conservan sus saltos reales", () => {
    const doc = setEnvValue(parseEnv(SAMPLE), idx(SAMPLE, "MULTI"), "a\nb\nc")
    const out = serializeEnv(doc)
    assert.ok(out.includes('MULTI="a\nb\nc" # fin\nLAST=1'))
    assert.equal(envVars(parseEnv(out)).find((v) => v.key === "MULTI")!.value, "a\nb\nc")
  })

  it("edita en CRLF sin mezclar finales de línea", () => {
    const crlf = "A=1\r\nB=2\r\n"
    const out = serializeEnv(addEnvVar(setEnvValue(parseEnv(crlf), 0, "9"), "C", "3"))
    assert.equal(out, "A=9\r\nB=2\r\nC=3\r\n")
  })

  it("un valor que ya no entra sin comillas se cita, y vuelve igual al leerlo", () => {
    for (const value of ["con espacios", "a#b c", 'con "comillas"', "it's", "", "x\\ny", " arriba", "$VAR", "línea\nnueva", "abc\\", "C:\\dir\\", "x'\\\"y", "\\\\doble", "p'\\\"\nEVIL=pwned\nq"]) {
      const out = serializeEnv(setEnvValue(parseEnv("A=1\n"), 0, value))
      assert.equal(envVars(parseEnv(out))[0]!.value, value, JSON.stringify(out))
      assert.equal(envVars(parseEnv(out)).length, 1, `no agrega variables: ${JSON.stringify(out)}`)
    }
  })

  it("agrega al final (aunque el archivo no termine en salto) y borra", () => {
    assert.equal(serializeEnv(addEnvVar(parseEnv("A=1"), "B", "2")), "A=1\nB=2\n")
    assert.equal(serializeEnv(addEnvVar(parseEnv(""), "B", "2")), "B=2\n")
    const doc = removeEnvEntry(parseEnv(SAMPLE), idx(SAMPLE, "DB_HOST"))
    assert.equal(serializeEnv(doc), SAMPLE.replace("DB_HOST=localhost\n", ""))
  })

  it("renombrar una clave conserva su valor y su línea", () => {
    const doc = setEnvKey(parseEnv(SAMPLE), idx(SAMPLE, "API_KEY"), "TOKEN")
    assert.ok(serializeEnv(doc).includes("export TOKEN='abc$def'"))
  })

  it("valida claves", () => {
    assert.ok(isValidEnvKey("A_b.c-1"))
    assert.ok(!isValidEnvKey("1A"))
    assert.ok(!isValidEnvKey("A B"))
    assert.ok(!isValidEnvKey(""))
  })
})

describe("env-file: CRLF y mezclas", () => {
  const CRLF = 'A=1\r\n# nota\r\nMULTI="uno\r\ndos"\r\nB=2\r\n'
  const MIXED = "A=1\r\nB=2\nC=3\r\nD=4\n"

  it("vista Texto: sin cambios es idéntico, también con CRLF y mezcla", () => {
    for (const t of [CRLF, MIXED, "x\r\n", "sin salto"]) assert.equal(applyLfEdit(t, toLf(t)), t)
  })

  it("vista Texto: escribir al final de un archivo CRLF lo deja entero en CRLF", () => {
    assert.equal(applyLfEdit(CRLF, toLf(CRLF) + "C=3\n"), CRLF + "C=3\r\n")
    assert.equal(applyLfEdit("A=1\r\nB=2\r\n", "A=1\nB=22\n"), "A=1\r\nB=22\r\n")
  })

  it("vista Texto: archivo mixto: lo que no se toca conserva su final; lo nuevo usa el predominante", () => {
    assert.equal(dominantEol(MIXED), "\r\n")
    assert.equal(dominantEol("A\nB\r\n"), "\n") // empate: el de la primera línea
    assert.equal(dominantEol("A\r\nB\n"), "\r\n")
    assert.equal(dominantEol("A\nB\nC\r\n"), "\n")
    // Se edita C: A, B y D no se tocan.
    assert.equal(applyLfEdit(MIXED, "A=1\nB=2\nC=33\nD=4\n"), "A=1\r\nB=2\nC=33\r\nD=4\n")
    // Se agrega una línea al medio: usa CRLF (predominante), el resto igual.
    assert.equal(applyLfEdit(MIXED, "A=1\nB=2\nNUEVA=1\nC=3\nD=4\n"), "A=1\r\nB=2\nNUEVA=1\r\nC=3\r\nD=4\n")
  })

  it("vista Texto: borrar y reemplazar en archivos con y sin CRLF", () => {
    assert.equal(applyLfEdit("A=1\r\nB=2\r\n", "B=2\n"), "B=2\r\n")
    assert.equal(applyLfEdit("A=1\nB=2\n", "A=1\nB=2\nC=3\n"), "A=1\nB=2\nC=3\n")
    assert.equal(applyLfEdit("", "A=1\n"), "A=1\n")
  })

  it("vista Variables: una variable multilínea de un archivo CRLF se edita sin perder los \\r", () => {
    const doc = parseEnv(CRLF)
    const i = doc.entries.findIndex((e) => e.kind === "var" && e.key === "MULTI")
    assert.equal(envVars(doc).find((v) => v.key === "MULTI")!.value, "uno\ndos") // el valor se maneja con \n
    assert.equal(serializeEnv(setEnvValue(doc, i, "uno\ndos\ntres")), CRLF.replace("uno\r\ndos", "uno\r\ndos\r\ntres"))
    // Sin editar, byte a byte.
    assert.equal(serializeEnv(doc), CRLF)
    // Editar otra variable no toca la multilínea.
    const j = doc.entries.findIndex((e) => e.kind === "var" && e.key === "B")
    assert.equal(serializeEnv(setEnvValue(doc, j, "9")), CRLF.replace("B=2", "B=9"))
  })

  it("vista Variables: agregar a un archivo CRLF usa CRLF", () => {
    assert.equal(serializeEnv(addEnvVar(parseEnv("A=1\r\n"), "B", "2")), "A=1\r\nB=2\r\n")
  })

  it("un valor multilínea no se corrompe si se reenvía tal cual (lo que haría el campo oculto de solo lectura)", () => {
    const t = 'MULTI="linea1\nlinea2"\n'
    const doc = parseEnv(t)
    const v = envVars(doc)[0]!
    assert.equal(serializeEnv(setEnvValue(doc, 0, v.value)), t)
    assert.equal(v.value, "linea1\nlinea2")
  })
})
