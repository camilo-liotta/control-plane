// Empaqueta el server en una carpeta que corre sola con `node server.mjs`, sin node_modules ni el repo.
// Es lo que lleva adentro la app de escritorio.
//
//   npm run bundle -w server -- --out <carpeta> [--web <web/dist>]
//
// Deja en <carpeta>: server.mjs, compact-hook.mjs, dictation-engine.mjs, THIRD_PARTY_LICENSES y web/ (si pasás --web).
// La carpeta se borra y se regenera: solo si no existe, está vacía o es un bundle anterior.
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { build } from "rolldown"

import { BUNDLE_MARKER, checkOut } from "./out-guard.ts"

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const { values } = parseArgs({ options: { out: { type: "string" }, web: { type: "string" } } })
if (!values.out) {
  console.error("Uso: npm run bundle -w server -- --out <carpeta> [--web <web/dist>]")
  process.exit(1)
}
// npm corre el script desde server/: las rutas relativas son respecto de donde lo llamaste.
const cwd = process.env.INIT_CWD ?? process.cwd()
const out = path.resolve(cwd, values.out)
const web = values.web ? path.resolve(cwd, values.web) : null
if (web && !fs.existsSync(path.join(web, "index.html"))) {
  console.error(`No encontré ${path.join(web, "index.html")}: corré \`npm run build\` antes.`)
  process.exit(1)
}

// La carpeta se borra entera: antes, que no sea algo que no hay que borrar.
const refused = checkOut(out, { serverDir })
if (refused) {
  console.error(refused)
  process.exit(1)
}

const started = Date.now()
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(path.join(out, BUNDLE_MARKER), "Bundle de control-plane: npm run bundle -w server la borra y la regenera.\n")

// server.mjs nombra al hijo que lleva al lado: así su huella (la copia persistente de la app) cambia con él.
const childHash = createHash("sha256").update(fs.readFileSync(path.join(serverDir, "src/dictation/engine-child.mjs"))).digest("hex")

const result = await build({
  input: path.join(serverDir, "src/index.ts"),
  platform: "node",
  // Los nativos opcionales de ws: si no están, ws usa su versión en JS.
  external: [/^node:/, "bufferutil", "utf-8-validate"],
  transform: {
    target: "node24",
    define: { __CONTROL_PLANE_BUNDLE__: "true" },
  },
  logLevel: "warn",
  output: {
    file: path.join(out, "server.mjs"),
    format: "esm",
    codeSplitting: false,
    banner: `// dictation-engine.mjs sha256:${childHash}`,
  },
})

fs.copyFileSync(path.join(serverDir, "src/claude/compact-hook.mjs"), path.join(out, "compact-hook.mjs"))
// El proceso hijo del motor de dictado. El motor y el modelo no van: se bajan si el usuario lo pide.
fs.copyFileSync(path.join(serverDir, "src/dictation/engine-child.mjs"), path.join(out, "dictation-engine.mjs"))
if (web) fs.cpSync(web, path.join(out, "web"), { recursive: true })

const ids = result.output.flatMap((o) => (o.type === "chunk" ? o.moduleIds : []))
const packages = packagesOf(ids)
fs.writeFileSync(path.join(out, "THIRD_PARTY_LICENSES"), licenses(packages))

const size = fs.statSync(path.join(out, "server.mjs")).size
console.log(
  `Listo en ${out}: server.mjs (${(size / 1024 / 1024).toFixed(1)} MB, ${packages.length} paquetes adentro)` +
    `${web ? " + web" : ""} en ${((Date.now() - started) / 1000).toFixed(1)} s`
)

/** Los paquetes de node_modules de los que quedó código en el bundle. */
function packagesOf(moduleIds) {
  const found = new Map()
  for (const id of moduleIds) {
    const file = id.replace(/^\0/, "").split("?")[0]
    const at = file.lastIndexOf(`${path.sep}node_modules${path.sep}`)
    if (at < 0) continue
    const rest = file.slice(at + "/node_modules/".length).split(path.sep)
    const name = rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0]
    const dir = path.join(file.slice(0, at), "node_modules", name)
    if (found.has(dir)) continue
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
      found.set(dir, { dir, name: pkg.name ?? name, version: pkg.version ?? "", license: licenseField(pkg) })
    } catch {
      found.set(dir, { dir, name, version: "", license: "" })
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

function licenseField(pkg) {
  if (typeof pkg.license === "string") return pkg.license
  if (pkg.license?.type) return pkg.license.type
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(" OR ")
  return ""
}

function licenses(list) {
  const head = [
    "control-plane: licencias de terceros",
    "",
    "server.mjs incluye código de estos paquetes. Van sus avisos de licencia tal como vienen en cada uno.",
    "",
  ]
  const body = list.map((p) => {
    const file = fs.readdirSync(p.dir).find((f) => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(f))
    const text = file ? fs.readFileSync(path.join(p.dir, file), "utf8").trim() : `(el paquete no trae archivo de licencia; declara: ${p.license || "sin dato"})`
    return [`${"-".repeat(72)}`, `${p.name}${p.version ? `@${p.version}` : ""}${p.license ? ` · ${p.license}` : ""}`, "", text, ""].join("\n")
  })
  // No van adentro: el server los baja solo si el usuario activa el dictado (ver src/dictation/manifest.ts).
  const downloaded = [
    "-".repeat(72),
    "Se bajan aparte, solo si activás el dictado",
    "",
    "Parakeet TDT 0.6B v3, de NVIDIA · CC-BY-4.0 (https://creativecommons.org/licenses/by/4.0/)",
    "  https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3",
    "  Se usa la conversión a ONNX cuantizada a int8 del proyecto sherpa-onnx.",
    "sherpa-onnx 2.0.4, del proyecto next-gen Kaldi · Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0)",
    "  https://github.com/k2-fsa/sherpa-onnx",
    "ONNX Runtime, de Microsoft (viene con sherpa-onnx) · MIT · https://github.com/microsoft/onnxruntime",
    "Silero VAD · MIT · https://github.com/snakers4/silero-vad",
    "",
  ].join("\n")
  return [...head, ...body, downloaded].join("\n") + "\n"
}
