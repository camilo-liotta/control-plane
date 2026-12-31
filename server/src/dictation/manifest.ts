// Lo que se baja para dictar, fijo en el código: URL, tamaño y sha256 de cada archivo. Cambiar de motor o de
// modelo es cambiar esto y subir `version` (la carpeta de instalación lleva ese número).
//
// Motor: sherpa-onnx 2.0.4 (Apache-2.0), del registro de npm; de cada paquete solo se desempaca lo nativo.
// Modelo: NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0), convertido a int8 por el proyecto sherpa-onnx.

export interface Pinned {
  bytes: number
  sha256: string
}

export interface Download extends Pinned {
  /** Dónde queda, relativo a la carpeta instalada. */
  path: string
  url: string
}

export interface EngineFile extends Pinned {
  name: string
}

export interface Engine extends Pinned {
  /** El .tgz del paquete de npm. */
  url: string
  /** Lo único que se saca del .tgz (de `package/<name>`); queda en `engine/<name>`. */
  files: EngineFile[]
}

export interface Manifest {
  version: string
  /** El addon de Node que carga el proceso hijo, entre los `files` del motor. */
  addon: string
  /** El modelo y el detector de voz: datos, iguales en todas las plataformas. */
  files: Download[]
  /** Por `${process.platform}-${process.arch}`. */
  engines: Record<string, Engine>
}

/** Las rutas del modelo dentro de la carpeta instalada (las que usa el motor). */
export const MODEL_PATHS = {
  encoder: "model/encoder.int8.onnx",
  decoder: "model/decoder.int8.onnx",
  joiner: "model/joiner.int8.onnx",
  tokens: "model/tokens.txt",
  vad: "model/silero_vad.onnx",
}

const PARAKEET = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0"

const model = (path: string, bytes: number, sha256: string): Download => ({ path, url: `${PARAKEET}/${path.slice("model/".length)}`, bytes, sha256 })

const engine = (pkg: string, bytes: number, sha256: string, files: [string, number, string][]): Engine => ({
  url: `https://registry.npmjs.org/${pkg}/-/${pkg}-2.0.4.tgz`,
  bytes,
  sha256,
  files: files.map(([name, size, hash]) => ({ name, bytes: size, sha256: hash })),
})

export const MANIFEST: Manifest = {
  version: "1",
  addon: "sherpa-onnx.node",
  files: [
    model(MODEL_PATHS.encoder, 653312901, "75746d7d8c3c386eb12e4a853f97bc821c577f2635aba078777ed3466c5dfd2f"),
    model(MODEL_PATHS.decoder, 11845274, "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5"),
    model(MODEL_PATHS.joiner, 6355277, "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98"),
    model(MODEL_PATHS.tokens, 93939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
    // El release de GitHub no es inmutable: el hash es lo que lo fija.
    {
      path: MODEL_PATHS.vad,
      url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
      bytes: 643854,
      sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
    },
  ],
  engines: {
    "linux-x64": engine("sherpa-onnx-linux-x64", 11957555, "12ea991d3532b9f0780071e52d706ff744b3badacd54600652ea667e9a98c7ab", [
      ["sherpa-onnx.node", 1024344, "bd5612398515636779d83c6c3a79ea3f81bb0b461b11afdb1884a9b36bdd468b"],
      ["libonnxruntime.so", 27026609, "4b3607aebd1784b26b6f9b20e4bd974c7ab8287043e4d095cb7d2cb40b5e566e"],
      ["libsherpa-onnx-c-api.so", 8143624, "a90f21e18a473b0d026f8ad4ec8b01f1c4b4e78bb7f6e72aecc34b23f80de448"],
    ]),
    "darwin-arm64": engine("sherpa-onnx-darwin-arm64", 10822267, "a282cf279c5e437dc66646508952131da7f98c791bdd7c73f7031dcc406c1be0", [
      ["sherpa-onnx.node", 947008, "6d5de61caae82dd0ac88d3de4d46cf8f3bdaf5a4f9c4648a3e75ab9c85c8d38a"],
      ["libonnxruntime.dylib", 29006384, "b0613d0ae53199a83b05fa48e169211498e9d40d54beaa372068ebe5ec5b0929"],
      ["libsherpa-onnx-c-api.dylib", 7013208, "c9b16ee13da670f606815a4df73dcbd6e1f1749799205093c4edbd5c61621157"],
    ]),
    "darwin-x64": engine("sherpa-onnx-darwin-x64", 12045255, "59357df99ecbb1ce6a665fd6e848ef8c73336e7c934e8b0078b64dbe2f5df05f", [
      ["sherpa-onnx.node", 699448, "15af2b23e63f575d70c75b75eeb89738697299856c76f727994f0ca32f0bbc8b"],
      ["libonnxruntime.dylib", 32315856, "2bf27180c09e6fd3f407c9ab25205ebf1ff95f2d53bfa35e35409b5849e0ac70"],
      ["libsherpa-onnx-c-api.dylib", 7562088, "8fe7e4637ea30a273fad79de640c4b926de511974876c593b3e5b214a5dc0ce3"],
    ]),
    "win32-x64": engine("sherpa-onnx-win-x64", 9321134, "c06fd841b2b3c62b2c4f31b47a5262c4924d30872c2f4b6ba415f8cc40e44cee", [
      ["sherpa-onnx.node", 760320, "8501a425761496a0938d9cb53ee4f012dc69b1dfc4ea26c8fabac1dbf5d785fd"],
      ["onnxruntime.dll", 17799168, "7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25"],
      ["onnxruntime_providers_shared.dll", 104960, "551d0e1fe4c227d8542314ba718d52f4379e0c7bfe729a37c59833a884e27b4d"],
      ["sherpa-onnx-c-api.dll", 5864960, "a04ecaa783110bb823e712e0b15f9c38382d793e40410ba9350929b6716c07ec"],
    ]),
  },
}
