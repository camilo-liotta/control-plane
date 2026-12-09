import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

// Los puertos se piden por debajo del rango efímero del sistema (en Linux, desde 32768): ahí es donde el
// kernel le da el puerto de origen a cada conexión saliente (los clientes de los tests, los de otros archivos
// que corren en paralelo), y un puerto soltado en ese rango se lo puede quedar cualquiera antes de que se lo
// vuelva a abrir. Cada proceso arranca en su propia tajada y, además, reserva cada puerto con un archivo
// (con su pid) en una carpeta común: dos archivos de test en paralelo nunca eligen el mismo puerto.
const PORT_BASE = 20_000
const PORT_SLOTS = 400
const PORT_SPAN = 30
let nextPort = PORT_BASE + (process.pid % PORT_SLOTS) * PORT_SPAN
const CLAIM_DIR = path.join(os.tmpdir(), "cp-test-ports")

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Reserva el puerto para este proceso (atómico); si lo tiene otro proceso vivo, devuelve false. */
function claim(port: number): boolean {
  fs.mkdirSync(CLAIM_DIR, { recursive: true })
  const file = path.join(CLAIM_DIR, String(port))
  // Se escribe el pid en un archivo aparte y se lo "enlaza" al nombre del puerto: el enlace es atómico y el
  // archivo nunca se ve vacío (con writeFile + wx, otro proceso podía leerlo vacío y creerlo de un muerto).
  const tmp = `${file}.${process.pid}.${port}.tmp`
  fs.writeFileSync(tmp, String(process.pid))
  try {
    for (let i = 0; i < 3; i++) {
      try {
        fs.linkSync(tmp, file)
        return true
      } catch {
        let owner = 0
        try {
          owner = Number(fs.readFileSync(file, "utf8").trim() || 0)
        } catch {
          continue // se liberó justo ahora: se reintenta
        }
        if (owner === process.pid || (owner && alive(owner))) return false
        fs.rmSync(file, { force: true }) // de un proceso que ya no existe
      }
    }
    return false
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once("error", () => resolve(false))
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)))
  })
}

/** Un puerto libre, fuera del rango efímero y que no comparte ningún otro proceso de test. */
export async function freePort(): Promise<number> {
  for (let i = 0; i < PORT_SLOTS * PORT_SPAN; i++) {
    const port = nextPort
    nextPort = nextPort + 1 >= PORT_BASE + PORT_SLOTS * PORT_SPAN ? PORT_BASE : nextPort + 1
    if (!claim(port)) continue
    if (await bindable(port)) return port
  }
  throw new Error("no hay puertos libres para el test")
}

/** `n` puertos libres, distintos entre sí. */
export async function freePorts(n: number): Promise<number[]> {
  const ports: number[] = []
  for (let i = 0; i < n; i++) ports.push(await freePort())
  return ports
}
