# Banco de UX

Sirve para ver y capturar la web con datos de mentira sin tocar tu control-plane:
- un **server sembrado** en el :4720 con proyectos, sesiones en todos los estados, propuestas, cola, tareas, apps, entornos y Programado;
- un **proxy** por área, que sirve tu `web/dist` con la API del sembrado;
- un **navegador headless** para las capturas.

Todo vive en **`~/.cache/cp-ux`** (o en `CP_UX_HOME`), nunca en `/tmp`:

| Qué | Dónde |
|---|---|
| Datos del server | `srv/` |
| HOME y PATH del server | `home/` y `bin/`, sin tu `~/.claude` ni tus CLIs |
| Repos de mentira | `repos/` |
| pids | `pids/` |
| logs | `logs/` |
| Claude falso | `claude.mjs` |

Los datos son inventados: no sumes nombres, emails ni rutas reales, que el repo es público.

## Vista previa (para ver la web entera antes de una versión)

Un solo comando, desde cualquier checkout del repo:

```bash
node scripts/ux/ux.mjs preview
```

- Trae `origin/main`, lo compila en un checkout propio (`~/.cache/cp-ux/preview/src`) y lo levanta con datos inventados en **http://127.0.0.1:4729**. No compila el `web/dist` del checkout donde lo corrés, que puede ser el que sirve tu dashboard.
- Tiene sus propios datos, HOME y PATH en `~/.cache/cp-ux/preview`: no toca el :4700, `~/.control-plane` ni `~/.claude`, ni el sembrado del :4720 de las capturas.
- Cada vez arranca con los datos de cero. `--keep` conserva lo que tocaste la última vez; `--port <n>` usa otro puerto.
- Enviar, interrumpir, la terminal y las apps de ejemplo andan contra el Claude falso. Lo que abriría algo en tu escritorio (el editor, el navegador) está escondido del PATH: falla con un aviso y no abre nada.

Para apagarla (por pid):

```bash
node scripts/ux/ux.mjs preview stop
```

## Levantarlo

```bash
env -u NODE_ENV npm run build -w web            # la web que va a servir el sembrado (y la del proxy)
node scripts/ux/ux.mjs server --reset           # server en :4720, con el código de este checkout
node scripts/ux/ux.mjs seed                     # siembra los datos (≈ 30 s)
node scripts/ux/ux.mjs browser                  # Edge o Chromium headless, CDP en :9340
```

- `server --from <checkout>` levanta el código de otro checkout. Por ejemplo, `--from ../control-plane--ux-actual` levanta la v0.5.0, que es el "antes".
- Si `server` encuentra el :4720 ocupado, no hace nada. Para ver si ya está arriba: `node scripts/ux/ux.mjs status`.
- Un sembrado aparte: `CP_UX_HOME=<carpeta> CP_UX_PORT=<puerto> node scripts/ux/ux.mjs server --reset` (y `seed` con las mismas variables). El navegador del banco (:9340) sigue siendo uno solo: `shots --base http://127.0.0.1:<puerto>` usa el que ya está corriendo.

## Ver tu área

Compilá tu web y serví su `dist` en tu puerto, con la API del sembrado:

```bash
env -u NODE_ENV npm run build -w web
node scripts/ux/ux.mjs proxy 4721 web/dist
```

Puertos: SERVER 4721, TRAY 4722, CHAT 4723, MARCO 4724. El 4725 y los que siguen están libres.

## Capturar

```bash
node scripts/ux/ux.mjs shots --base http://127.0.0.1:4721 --out ~/.cache/cp-ux/mi-area
```

- `--set inventario` (por defecto): todas las pantallas, modales y menús, a 1440, 900 y 380 px.
- `--set claves`: sesión, resumen del proyecto y dos modales, a 1440.
- `--set bandeja`: Bandeja, paleta, ayuda de atajos y un toast.
- `--widths 1440,900,380`, `--themes light,dark` y `--only <texto>` (solo las pantallas cuyo nombre lo incluya).

Las capturas quedan como `<pantalla>--<light|dark>-<ancho>.png`. Los dos juegos de referencia son:
- `~/.cache/cp-ux/actual/`: la v0.5.0, antes de la pasada;
- `~/.cache/cp-ux/base/`: `main` con la base Estudio (#69 y #70).

Para un recorrido propio, `scripts/ux/cdp.mjs` exporta `open({ base, width, height })`, con `goto`, `theme`, `press`, `clickText`, `key`, `hover`, `mask`, `shot` y `close`.

Herramientas → CLIs no muestra los CLIs reales, porque el server corre con un PATH mínimo. Igual, el driver le tapa la lista.

## WebKitGTK (el motor de la app en Linux)

```bash
node scripts/ux/ux.mjs webkit http://127.0.0.1:4721/ dark ~/.cache/cp-ux/webkit.png
bash scripts/ux/webkit/run.sh stop
```

Corre en un gnome-shell headless aislado, con su propio Wayland y su propio D-Bus, así que no toca tu sesión. Imprime las fuentes cargadas, si anda oklch y color-mix, y el radio y la sombra de la hoja. Necesita `python3-gi` y `gir1.2-webkit2-4.1`.

Con `CP_UX_JS='<javascript>'` el banco corre ese código en la página antes de capturar (abrir un panel, apretar un atajo con un `KeyboardEvent`…): `CP_UX_JS='document.querySelector("[data-floating-tasks-chip]").click(); 1' bash scripts/ux/webkit/run.sh <url> dark <png>`.

### Banco interactivo (teclas y puntero reales)

```bash
bash scripts/ux/webkit/run.sh serve http://127.0.0.1:4721/   # deja un WebView escuchando en un socket (serve.py)
node scripts/ux/webkit/e2e-clamp.mjs                          # ejemplo: una guarda de render contra CP_UX_PORT
bash scripts/ux/webkit/run.sh serve-stop                      # lo apaga (run.sh stop apaga también el gnome-shell)
```

`scripts/ux/webkit/wk.mjs` es el cliente: `const wk = await connect()` y `wk.load(url)`, `wk.js("return …")` (cuerpo de una función async), `wk.key("ctrl+s")` o `wk.key("alt+p")`, `wk.type("texto")`, `wk.click(x, y)`, `wk.drag(x0, y0, x1, y1)`, `wk.clip("texto")` / `wk.clipGet()` (el portapapeles propio de la sesión aislada), `wk.resize(w, h)` y `wk.shot(png)`. Las teclas y el puntero son eventos Gdk (WebKit los toma como de verdad: `isTrusted`, `code`, pointer capture), no `KeyboardEvent` sintéticos. Hay que cerrar el cliente (`wk.close()`) para que el script termine.

## Tareas flotantes (prueba de punta a punta)

```bash
env -u NODE_ENV npm run build -w web
CP_UX_HOME=~/.cache/cp-ux/floating CP_UX_PORT=4740 node scripts/ux/ux.mjs server --reset
CP_UX_HOME=~/.cache/cp-ux/floating CP_UX_PORT=4740 node scripts/ux/ux.mjs seed
CP_UX_HOME=~/.cache/cp-ux/floating CP_UX_PORT=4740 node scripts/ux/ux.mjs browser
CP_UX_HOME=~/.cache/cp-ux/floating CP_UX_PORT=4740 node scripts/ux/e2e-floating-tasks.mjs
```

Recorre el chip y la tarjeta a 1440, 900 y 380 px, claro y oscuro, con la terminal abierta y cerrada, y las interacciones (Esc, clic afuera, Alt+P, fijar, otra sesión, hecha, tarea nueva). Capturas en `~/.cache/cp-ux/floating-tasks`.

## En segundo plano (prueba de punta a punta)

```bash
env -u NODE_ENV npm run build -w web
export CP_UX_HOME=~/.cache/cp-ux/background CP_UX_PORT=4725
node scripts/ux/ux.mjs server --reset && node scripts/ux/ux.mjs seed && node scripts/ux/ux.mjs browser
node scripts/ux/e2e-background.mjs
```

Deja en WEB un comando que corre, una escucha, un build que terminó y una migración que falló (el Claude falso: `BG shell|monitor <descripción>|<comando>`, `BGLINE`, `BGLOT`, `BGEND`), y recorre el panel, la salida en vivo (seguir el final, scrollear, "Ir al final"), las dos ventanas flotantes juntas (con el `.env`), el resumen del proyecto, la barra lateral y, al final, cortar. 1440, 900 y 380 px, claro y oscuro. Capturas en `~/.cache/cp-ux/background`. Escribe un `.env` de mentira en el repo sembrado de WEB. Si corrés `e2e-background` dos veces sobre el mismo sembrado, la segunda ya encuentra la escucha cortada: volvé a sembrar con `server --reset`.

## Dictado (prueba de punta a punta)

```bash
env -u NODE_ENV npm run build -w web
export CP_UX_HOME=~/.cache/cp-ux/dictado-ui/bench CP_UX_PORT=4742 CP_UX_CDP=9345
node scripts/ux/ux.mjs server --reset && node scripts/ux/ux.mjs seed
node scripts/ux/e2e-dictado.mjs            # levanta y apaga su mock (:4741) y su navegador; con un texto, solo esos casos
```

Nunca abre el micrófono de la máquina: el navegador usa uno de mentira con un WAV que genera la prueba (un tono con forma de habla, y ceros para "silenciado"). `dictado-mock.mjs` se pone delante del server sembrado y contesta las rutas y el WebSocket del dictado, con estados, demoras y fallas que se cambian en `POST /__mock`. Recorre la primera vez (bajar, cancelar, fallar), dictar en vacío, con texto y con selección, editar mientras limpia, cada motivo de "sin limpiar", Esc, Enter, el atajo (toque y mantenido), cambiar de sesión, los errores del micrófono, Ajustes y 1440, 900 y 380 px en claro y oscuro. Capturas en `~/.cache/cp-ux/dictado-ui/shots`.

## Referencias `cp:` (prueba de punta a punta)

```bash
env -u NODE_ENV npm run build -w web
CP_UX_HOME=~/.cache/cp-ux/referencias node scripts/ux/ux.mjs browser     # el navegador (CDP :9340)
CP_UX_HOME=~/.cache/cp-ux/referencias node scripts/ux/e2e-referencias.mjs   # server propio en :4743; `keep` lo deja levantado
```

Arma un proyecto con una propuesta vieja (más atrás de lo que se carga), 110 turnos después, una propuesta y un plan listos, tareas (abierta, hecha y de otro proyecto), un pedido de login y uno de datos, y un mensaje de la sesión (`ECO <texto>` del Claude falso) con `[título](cp:id)`, ids sueltos (en negrita, en código inline, en un bloque de código) y ids que no existen. Comprueba cómo se dibujan y el clic de cada tipo (el pulso empieza recién cuando el scroll frenó, el marco de la app no se corre), con «reducir movimiento» y a 1440 y 380 px, claro y oscuro. Capturas en `~/.cache/cp-ux/referencias/shots`. En WebKitGTK: `keep`, `bash scripts/ux/webkit/run.sh serve http://127.0.0.1:4743/` y `node scripts/ux/webkit/e2e-referencias.mjs`.

## Apagar (siempre por pid)

```bash
node scripts/ux/ux.mjs status                   # qué está corriendo y con qué pid
node scripts/ux/ux.mjs stop proxy-4721
```

`stop all` apaga todo lo del banco. No toca tu control-plane del :4700 ni nada que no haya lanzado el banco.

## El Claude falso

Es el de los tests (`server/test/fake-claude.ts`), con algunos agregados en `fake-claude.mjs` y `fake-demo.js.txt`:
- `DEMO …`: un turno con pensamiento, herramientas y markdown;
- `PERMISO`: un pedido de permiso;
- `MUERE`: la sesión termina con error;
- una sesión con `FACTURACION` en el nombre tiene el contexto lleno y un borrador de compactación por decidir;
- `LARGO` se puede interrumpir (Esc dos veces o Interrumpir): el turno cierra como interrumpido;
- del de los tests vienen `LARGO` (un turno que no termina), `PREGUNTA`, `SUBAGENTE`, `CRON …` y `WAKEUP …`.

## Prueba de punta a punta del límite de uso

```bash
env -u NODE_ENV npm run build -w web
node scripts/ux/e2e-limite.mjs          # server propio en :4733, datos y capturas en ~/.cache/cp-ux/limite
```

Recorre el límite de 5 h, el semanal y el de gasto con el Claude falso (`LIMITE <tipo> <segundos>`): frenar, retener, retomar al renovarse, volver a frenarse, «No retomar sola», server apagado y reinicio para actualizar. El server corre con `CONTROL_PLANE_LIMIT_FAST=1` (margen, barrido y pausas de décimas de segundo). Con `nocap` no saca capturas.
