<div align="center">

# control-plane

### Varias sesiones de Claude Code. Una sola orquestadora.

Contale el objetivo. Ella arma los prompts, vos los aprobás y los workers trabajan en paralelo.

[**Instalar**](#instalación-y-uso-diario) · [App de escritorio](#app-de-escritorio) · [Cómo se usa](#cómo-se-usa) · [Releases](https://github.com/camilo-liotta/control-plane/releases)

<img src="docs/media/demo.gif" width="1000" alt="Demo: el usuario escribe un objetivo, la orquestadora propone cuatro prompts, los workers trabajan en paralelo en el mapa, uno hace una pregunta y los resultados vuelven a la orquestadora">

<sub>La app real con un proyecto de ejemplo y sesiones simuladas. Funciona en Linux, macOS y Windows.</sub>

</div>

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/media/propuesta.png" alt="Propuesta de la orquestadora con los botones Enviar, Editar y Descartar">
<h3>Nada sale sin tu OK</h3>
<p>Cada prompt llega como una propuesta: la enviás, la editás o la descartás. Solo salen solas si activás el modo AFK.</p>
</td>
<td width="50%" valign="top">
<img src="docs/media/subagentes.png" alt="Tres subagentes trabajando dentro de una sesión">
<h3>Mirá qué hace cada uno</h3>
<p>Los subagentes de cada sesión, en vivo: en qué andan y cuánto llevan gastado.</p>
</td>
</tr>
<tr>
<td width="50%" valign="top">
<img src="docs/media/equipo.png" alt="Ajustes del equipo de la orquestadora y sus especialistas">
<h3>Un equipo que revisa el código</h3>
<p>Sumá judges, red team y especialistas por área. Lo elegís en cada proyecto.</p>
</td>
<td width="50%" valign="top">
<img src="docs/media/resultados.png" alt="Tablero con la orquestadora revisando un resultado">
<h3>Los resultados vuelven solos</h3>
<p>Cuando un worker termina, la orquestadora lo revisa y propone cómo seguir.</p>
</td>
</tr>
</table>

## Qué es

Dashboard local para trabajar con varias sesiones de Claude Code en paralelo sobre un mismo repo, con una sesión **orquestadora** que tiene el panorama general y arma los prompts, y sesiones **worker** que trabajan solas y reportan al terminar.

Reemplaza el copy-paste entre terminales y el chat que orquesta: los workers le entregan sus resultados directo a la orquestadora, ella te propone los próximos prompts y vos los aprobás (o los editás) antes de que salgan. Podés escribirle a cualquier sesión en cualquier momento sin pasar por la orquestadora.

No reinventa nada: cada sesión es el `claude` que ya tenés instalado, con tu login, corriendo en modo headless. El dashboard le da una UI y un poco de estructura.

Local por defecto: el panel solo escucha en 127.0.0.1. El acceso remoto es opcional (opt-in), solo dentro de tu tailnet de Tailscale, con dispositivos emparejados, sin Funnel ni exposición a internet o a la red local. No tiene cuentas propias, servicios externos ni telemetría. Lo único que sale a internet es lo que ya hace Claude Code (y `git clone` cuando agregás un marketplace de skills). La [app de escritorio](#actualizaciones) además consulta una vez por día si hay una versión nueva, y eso se apaga. Y si activás el [dictado](#dictado), el motor de voz se baja una sola vez, cuando vos lo pedís.

> *A local dashboard to run several Claude Code sessions in parallel, coordinated by an orchestrator session that drafts their prompts for your approval. The docs are in Spanish; issues and PRs in English are welcome.*

## Requisitos

- **Node.js 24 o más nuevo** (corre TypeScript y SQLite nativos, sin compilar ni dependencias nativas).
- **Claude Code** instalado y logueado (`claude --version` tiene que andar en la terminal donde levantás el dashboard).
- **git** (para el resumen de cada proyecto y los marketplaces de skills).
- Linux, macOS o Windows. En Windows, el dashboard corre con `npm start`; la [app de escritorio](#compilar-en-windows) hay que compilarla (todavía no tiene instalador).

## Instalación y uso diario

```bash
git clone <url de este repo> control-plane
cd control-plane
npm install
npm start
```

`npm start` compila la web y levanta el server en **http://127.0.0.1:4700**. Las sesiones viven mientras el server esté corriendo; si lo cerrás, quedan detenidas y se reanudan (con `claude --resume`) cuando les volvés a escribir.

En Windows, `npm start` anda igual (Node 24). El server busca `claude.exe` en el PATH o en `~\.local\bin`; si lo tenés en otro lado, definí `CLAUDE_BIN` con la ruta a `claude.exe`.

Si preferís una ventana propia con un ícono en la barra del sistema y avisos nativos, está la [app de escritorio](#app-de-escritorio).

Para desarrollar el dashboard: `npm run dev` (server en 4700 + Vite con recarga en **http://localhost:4701**). Tests del server: `npm test`.

## App de escritorio

Una ventana propia para el dashboard, con un ícono en la barra de arriba (Linux) o en la barra de menú (macOS), avisos nativos y arranque al iniciar sesión. Por dentro es el mismo server de siempre: la app lo lanza, o usa el que ya tengas corriendo, y abre su página en `127.0.0.1`.

- Linux (Ubuntu) y macOS, con instalador. Windows: se [compila desde el repo](#compilar-en-windows) (todavía no se publica un instalador).
- Necesita **Node 24** instalado: la app no lo trae. También Claude Code, igual que el dashboard (ver [Requisitos](#requisitos)).
- En Linux y macOS hay instaladores listos en [Releases](https://github.com/camilo-liotta/control-plane/releases), o se compila desde el repo con un solo comando (ver abajo).

### Instalar sin compilar

En Mac (Apple Silicon o Intel, macOS 11 o más nuevo) o Linux (x86_64, Ubuntu 22.04 o más nuevo):

```bash
curl -fsSL https://raw.githubusercontent.com/camilo-liotta/control-plane/main/desktop/scripts/get.sh | bash
```

- Baja la última versión publicada y la verifica contra `SHA256SUMS` antes de tocar nada. Para otra versión: `… | bash -s -- --version 0.2.0`. Para ver lo que haría sin instalar: `… | bash -s -- --dry-run`.
- Instala igual que [`npm run app:install`](#instalar-o-actualizar): en la Mac, en `/Applications` (o `~/Applications`); en Linux, el `.deb` con `sudo apt install` o, si no hay apt, el AppImage en `~/.local/bin/control-plane.AppImage`.
- Correrlo de nuevo actualiza, sin cortar las sesiones: si la app está abierta, la cierra dejando el server corriendo y la vuelve a abrir (con la misma salvedad de la primera vez en Linux que `npm run app:install`, abajo).

A mano: bajá de [Releases](https://github.com/camilo-liotta/control-plane/releases) el `.dmg` (Mac), el `.deb` o el `.AppImage` (Linux), y comparalo con `SHA256SUMS` (`shasum -a 256 <archivo>` en la Mac, `sha256sum <archivo>` en Linux). Para el `.deb` y el AppImage, seguí [Instalar en Linux](#instalar-en-linux). La app de la Mac no tiene firma de Apple: si la bajaste con el navegador, la primera vez mirá "La primera vez, sin firma de Apple" en [Compilar e instalar en la Mac](#compilar-e-instalar-en-la-mac). Con `get.sh` no hace falta.

### Instalar o actualizar

En Mac o Linux, desde el repo clonado:

```bash
git pull && npm run app:install
```

- Compila la app y la instala; correrlo de nuevo la actualiza.
  - En la Mac queda en `/Applications/control-plane.app`, o en `~/Applications` si no podés escribir en `/Applications`.
  - En Linux se instala el `.deb` con `sudo apt install`.
- Antes revisa lo que hace falta (Node 24, Rust, y las herramientas de Xcode en la Mac o las librerías de Tauri en Linux). Si falta algo, te dice cómo instalarlo o te pregunta si lo instala.
- **App y server se actualizan juntos, y las sesiones siguen solas**: instala la nueva, cierra la app abierta con `--quit --restart-for-update` (el server guarda qué sesiones estaban activas y se detiene, sin preguntar y sin tocar tu ajuste de **Al salir**) y la vuelve a abrir. La nueva lanza el server nuevo, que retoma esas sesiones: las que estaban trabajando siguen desde donde quedaron.
  - Si la app abierta es de antes de este cambio, no sabe reiniciarse para actualizar. En Linux no la cierra y te dice cómo hacerlo (menú del ícono → Salir → "Detener y salir"). En la Mac la cierra como desde el Dock, que deja su server: la nueva lo detecta y lo reinicia (ver [Un server más viejo que la app](#un-server-más-viejo-que-la-app)).
- `npm run app:install -- --dry-run` muestra lo que haría sin tocar nada. `-- --no-install` compila y deja el paquete sin instalarlo.
- Si falla, el detalle de la compilación queda en `/tmp/control-plane-install.log` (o en `$TMPDIR` en la Mac).

Si preferís hacerlo a mano, los pasos siguen abajo.

### Instalar en Linux

Después de [compilar](#compilar-en-linux):

- **`.deb`**: `sudo apt install ./desktop/src-tauri/target/release/bundle/deb/control-plane_0.1.0_amd64.deb`. Trae como dependencias `libwebkit2gtk-4.1-0`, `libgtk-3-0` y `libayatana-appindicator3-1`; Node no, ese lo ponés vos. El binario queda en `/usr/bin/control-plane-desktop` y el server empaquetado, en `/usr/lib/control-plane/app/`.
- **AppImage**: queda en `desktop/src-tauri/target/release/bundle/appimage/`. Dale permiso con `chmod +x control-plane_0.1.0_amd64.AppImage` y abrilo. En Ubuntu 24.04 y posteriores necesita `libfuse2t64` (`sudo apt install libfuse2t64`).
  - Un AppImage se desmonta al salir, así que la app copia el server afuera la primera vez, a `~/.local/share/app.control-plane.desktop/server-bundle/<versión>-<huella>/`. Así, un server que dejaste corriendo sigue andando después de salir. Hay una copia de unos 4 MB por cada build y las viejas no se borran solas. Para limpiarlas, con la app cerrada y sin un server corriendo: `rm -rf ~/.local/share/app.control-plane.desktop/server-bundle`. La próxima vez que la abras, copia la que necesita.
  - "Abrir al iniciar sesión" apunta a la ruta del `.AppImage`. Si lo movés, apagalo y volvé a prenderlo.

Para desinstalar el `.deb`: `sudo apt remove control-plane`. Lo que queda en tu home:

- El inicio automático, si lo prendiste: `~/.config/autostart/control-plane.desktop` (o en `$XDG_CONFIG_HOME/autostart/`).
- Los ajustes, en `~/.config/app.control-plane.desktop/`.
- Los logs, el estado del server y las copias del AppImage, en `~/.local/share/app.control-plane.desktop/`.

Para sacar todo, con la app cerrada: `rm -rf ~/.config/autostart/control-plane.desktop ~/.config/app.control-plane.desktop ~/.local/share/app.control-plane.desktop`. La base del dashboard (`~/.control-plane`) no es de la app: queda donde está.

### Compilar en Windows

Windows 10 u 11 (la ventana usa WebView2, que ya viene con Windows 11 y con Edge). Todavía no hay instalador en Releases: cada uno compila el `.exe` en su máquina y lo abre desde su carpeta. Es un solo comando, `npm run app:build`.

Hace falta, además de Node 24 y Claude Code:

- **Rust** (`rustup`, toolchain estable para MSVC) y las **Build Tools de Visual Studio** con "Desarrollo de escritorio con C++". Es lo que pide [Tauri en Windows](https://v2.tauri.app/start/prerequisites/#windows).

```powershell
git clone <url de este repo> control-plane
cd control-plane
npm install
npm run app:build
.\desktop\src-tauri\target\release\control-plane-desktop.exe
```

La primera vez tarda varios minutos (compila Tauri y todas sus dependencias); las siguientes, bastante menos.

#### Recompilar después de actualizar

Cada vez que traés cambios (o cambiás código), la app no se actualiza sola: hay que volver a compilarla.

```powershell
git pull
npm install
# Cerrá la app antes (ícono de la barra → Salir): Windows no deja reemplazar un .exe abierto.
npm run app:build
```

Si `app:build` falla al final con "acceso denegado" o "el proceso no puede obtener acceso al archivo", es casi siempre porque la app seguía abierta. Si querés ver los logs en una consola, usá `npm run app:build:debug`: el `.exe` queda en `desktop\src-tauri\target\debug\` y abre una consola.

- Abrilo desde esa carpeta: junto al `.exe` queda `app\` con el server y la web, que es donde la app los busca. Para tenerlo a mano, creá un acceso directo al `.exe` (no lo copies solo).
- Encuentra `node.exe` y `claude` en el PATH de la app (también `claude.cmd`, el de `npm`). Si algo no lo encuentra, elegilo en los ajustes de la app, o definí `CONTROL_PLANE_NODE` / `CLAUDE_BIN` con la ruta completa. Ver [El entorno de tu shell](#el-entorno-de-tu-shell).
- No uses `npm run dev` en `desktop/`: en ese modo la pantalla local de carga y de errores no se encuentra ("asset not found"). Para probar cambios, [volvé a compilar](#recompilar-después-de-actualizar).

Lo que sí anda en Windows, además de la ventana y el ícono de la barra:

- **Avisos propios**: con la ventana escondida o sin foco, cada aviso del server sale como una tarjeta chica abajo a la derecha del área de trabajo (la barra de tareas queda afuera, esté donde esté). Como mucho tres a la vez, la más nueva contra la esquina; los de la misma sesión o proyecto se reemplazan entre sí. Se van solos a los 8 s (10 s si apuntan a una sesión; 15 s las advertencias, los errores y los que piden abrir algo). Con el puntero encima se pausan. Tocar la tarjeta trae la ventana y abre la sesión; la "x" la cierra sin más. No suenan (el sonido sigue siendo el de la página), no te sacan el foco ni aparecen en la barra de tareas o en Alt-Tab, y no se llegan con el teclado: lo que decían queda en la **Bandeja** de la web. Son ventanas nativas de Windows, sin navegador adentro: sin avisos a la vista no gastan nada (ni ventana, ni hilo, ni timer), y al irse la última se suelta todo. Para verlas sin esperar un aviso de verdad, abrí la app con la variable `CONTROL_PLANE_TEST_TOAST=1` (una tarjeta) o `=3` (tres, de distinto nivel); sin la variable no pasa nada. Ejemplo en PowerShell, desde la raíz del repo: `$env:CONTROL_PLANE_TEST_TOAST = "1"; .\desktop\src-tauri\target\release\control-plane-desktop.exe`.
- **Abrir al iniciar sesión**: está en el menú del ícono → **Abrir al iniciar sesión**. Prendido, escribe un valor propio en `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (`control-plane`, o `control-plane-dev` en una compilación de desarrollo) con la ruta del `.exe` entre comillas y `--hidden`, y arranca escondida: solo el ícono. No toca ningún otro valor. Si lo apagás en **Configuración → Aplicaciones → Inicio** (o en la pestaña Inicio del Administrador de tareas), la app lo respeta y el menú lo muestra apagado; volver a prenderlo desde la app lo vuelve a habilitar. Si movés el `.exe`, la ruta del valor queda vieja: apagá y prendé de nuevo desde el nuevo lugar. Para sacarlo a mano: `reg delete HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v control-plane /f`.
- **Sonido con la ventana escondida**: la ventana de la app deja sonar sin que toques la página antes (`--autoplay-policy=no-user-gesture-required`), así el sonido de un aviso suena también tras un arranque con `--hidden`. Si en tu equipo no sonara con la ventana escondida, avisá: es un caso que hoy solo se verifica a mano.

Lo que verificar a mano en Windows (no hay prueba automática de cómo se ve o se siente): el aspecto con ClearType y en tema oscuro, tarjetas en monitores con distinto DPI, que escribir en otra aplicación no pierda el foco cuando aparece una tarjeta, que el clic traiga la ventana y abra la sesión, el sonido tras iniciar sesión con `--hidden`, el interruptor del Administrador de tareas, y la memoria, los hilos y los handles del proceso antes y después de mostrar tarjetas.

Lo que todavía no anda en Windows:

- **Actualizar desde la app**: el instalador es un script de `bash`. Para actualizar, [recompilá](#recompilar-después-de-actualizar).
- **"Recordar mi elección"** al salir: el diálogo de Windows tiene Sí / No / Cancelar, sin casilla.
- **Entorno de la shell de login**: en Windows no se lee ninguna shell; el server hereda el entorno de la app.

### Compilar en Linux

1. Rust con [rustup](https://rustup.rs) y las librerías de Tauri:

   ```bash
   sudo apt install build-essential curl wget file libwebkit2gtk-4.1-dev libxdo-dev libssl-dev \
     libayatana-appindicator3-dev librsvg2-dev patchelf libfuse2t64
   ```

   `patchelf` y `libfuse2t64` son para el AppImage (en 26.04 `libfuse2` ya no existe).
2. En el repo: `npm ci` y `npm run build -w desktop`. El build ya compila la web y empaqueta el server (`npm run stage -w desktop`).
3. Los paquetes quedan en `desktop/src-tauri/target/release/bundle/` (`deb/` y `appimage/`).

### Compilar e instalar en la Mac

1. `xcode-select --install`
2. Rust: `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh` y después `source "$HOME/.cargo/env"`.
3. Node 24 (nvm, fnm o el instalador de [nodejs.org](https://nodejs.org)).
4. En el repo: `npm ci` y `npm run build -w desktop`.
5. Queda `desktop/src-tauri/target/release/bundle/dmg/control-plane_0.1.0_aarch64.dmg` (en Intel, `_x64.dmg`) y la app suelta en `desktop/src-tauri/target/release/bundle/macos/control-plane.app`.
6. Opcional, una sola app para Apple Silicon e Intel: `rustup target add aarch64-apple-darwin x86_64-apple-darwin` y `npm run tauri -w desktop -- build --target universal-apple-darwin`. El `.dmg` queda en `desktop/src-tauri/target/universal-apple-darwin/release/bundle/dmg/`.

**La primera vez, sin firma de Apple.** La app tiene firma ad-hoc, sin Developer ID. Si la compilaste en tu Mac, abre directo. Si el `.dmg` viene de otra máquina, arrastrala a Aplicaciones y:

- **macOS 15**: abrila una vez (la va a bloquear) → Configuración del Sistema → Privacidad y seguridad → **Abrir igual** → tu contraseña.
- **macOS 14**: clic derecho sobre la app → **Abrir** → **Abrir**.
- Por Terminal, en cualquier versión: `xattr -dr com.apple.quarantine /Applications/control-plane.app`.

### Qué hace al abrir

La ventana aparece enseguida ("Abriendo control-plane…"). Mientras tanto, la app lee el [entorno de tu shell](#el-entorno-de-tu-shell) y busca el server en el puerto: 4700, o el `CONTROL_PLANE_PORT` de tu shell.

- Si hay uno que lanzó la app antes (por ejemplo, porque lo dejaste corriendo al salir), lo adopta.
- Si hay uno que lanzaste vos (`npm start`), lo usa **sin tocarlo nunca**: ni lo relanza ni lo detiene. Así convive con el dashboard de siempre.
- Si no hay ninguno, lo lanza con tu Node 24.

Si el server se cae:

- **El que lanzó la app**: avisa siempre. Lo relanza solo si había andado más de un minuto, y como mucho 3 veces cada 5 minutos.
- **El tuyo**: a los 10 s muestra "El server se detuvo", con **Lanzar el server** y **Reintentar**. La app no lo relanza sola.

**Cerrar la ventana** la esconde: el server y las sesiones siguen, y la volvés a abrir desde el menú del ícono. La primera vez, un aviso dice dónde quedó la app y cómo volver a abrirla.

- **Si no se ve el ícono** (GNOME sin la extensión AppIndicator): no habría cómo volver a la ventana ni cómo salir, así que cerrar la ventana es **Salir**, con lo que diga **Al salir**. Si pregunta, el diálogo lo explica. La app se da cuenta por D-Bus: no hay `StatusNotifierWatcher`, o no hay quien muestre los íconos.

### Transparencia

En la Mac y en Linux, el lienzo de la app (la barra lateral y el marco alrededor del panel) se ve translúcido; el panel principal (el chat, el tablero) queda opaco. Se apaga y se prende en **Ajustes → Transparencia** (viene prendida), o con `translucency` en `settings.json`.

- **Mac**: material de barra lateral del sistema (vibrancy). Sigue el estado de la ventana (activa o no) y el tema que elegís en la app, y se aplica al toque. Si activás **Reducir transparencia** en Accesibilidad, el sistema lo vuelve opaco.
- **Linux**: ventana transparente, **sin desenfoque**: GNOME no tiene cómo desenfocar lo que hay detrás de una app. Para sumarlo, la extensión [Blur my Shell](https://extensions.gnome.com/extension/3193/blur-my-shell/) → *Aplicaciones* → agregá `control-plane-desktop`. Funciona con la ventana en X11 (AppImage) y en Wayland (.deb). Un cambio del ajuste se aplica al reabrir la app si estaba apagado al abrirla (la ventana no se puede hacer transparente después de creada); apagarlo anda al toque.
- **Windows**: sin transparencia.

### Salir

Con menú del ícono → Salir, <kbd>⌘</kbd> + <kbd>Q</kbd> en la Mac, o `--quit` desde una terminal en Linux: `control-plane-desktop --quit` si la instalaste con el `.deb`, o el propio `.AppImage` con `--quit`:

- Si el server no lo lanzó la app, sale sin tocarlo.
- Si lo lanzó ella, hace lo que diga **Al salir ▸** en el menú del ícono:
  - **Preguntar** (el default): separa las sesiones que están trabajando, que cortan su turno a la mitad, de las quietas. Por ejemplo: "Hay 2 sesiones trabajando y 1 quieta". Los botones: **Detener y salir**, **Dejarlo corriendo** y **Cancelar**. Si tildás **Recordar mi elección**, tu respuesta queda en **Al salir** (el mismo ajuste del menú) y no vuelve a preguntar. Para que pregunte de nuevo, elegí **Al salir ▸ Preguntar**.
  - **Detener el server**: apagado ordenado. Las sesiones se reanudan cuando les escribís. Si en 15 s no terminó, lo fuerza. "Deteniendo el server…" se ve en la ventana, no en el menú del ícono.
  - **Dejarlo corriendo**: la próxima vez que abras la app, lo adopta. Con el [acceso remoto](#acceso-remoto-tailscale) activo, el diálogo avisa que sigue activo mientras el server siga corriendo.
- `--quit --keep-server` sale sin preguntar y deja el server corriendo, diga lo que diga **Al salir** (el ajuste no cambia).
- `--quit --restart-for-update` sale sin preguntar y detiene el server, que antes guarda las sesiones activas para que el próximo las retome. Es lo que usan el botón **Actualizar a…**, `get.sh` y `npm run app:install` al actualizar.
- Al apagar el equipo o cerrar la sesión no pregunta: el sistema le avisa al server y se cierra ordenado.
- **En la Mac, "Salir" desde el Dock** no pasa por esa decisión: sale y deja el server corriendo. Para detenerlo, usá <kbd>⌘</kbd> + <kbd>Q</kbd> o el menú del ícono.

### El ícono de la barra

El ícono de control-plane en la barra de arriba (Linux) o en la barra de menú (Mac). Acá le decimos **el menú del ícono**, para no confundirlo con la **Bandeja** de la web.

- La línea de estado: "3 te necesitan · 2 trabajando", "Todo tranquilo" o "Sin conexión con el server". Con el [acceso remoto](#acceso-remoto-tailscale) activo, termina en "· Acceso remoto activo". "Te necesitan" es el mismo número que el de la **Bandeja** de la web: las sesiones que te necesitan, las propuestas listas y las tareas que frenan a una sesión. Los dos salen de la misma función (`server/src/shared/inbox-count.ts`). Tocar la línea abre la Bandeja. En GNOME es la primera línea del menú, porque ahí el ícono no tiene tooltip. En la Mac, al lado del ícono va el mismo número. Cuando algo te necesita, el ícono lleva un punto.
- El menú: la línea de estado, **Abrir**, **Proyectos**, **Avisos**, **Abrir al iniciar sesión**, **Buscar actualizaciones**, **Buscar ahora**, **Al salir**, **Ver log del server** y **Salir**. Si hay una versión nueva, arriba aparece **Actualizar a vX.Y.Z**.
- En GNOME hace falta la extensión AppIndicator, que Ubuntu trae activada.

### Avisos y sonidos

- Dentro de la app, los avisos del sistema los manda la app, no el navegador, y tocarlos te lleva a la sesión. Se prenden y apagan en el menú del ícono → **Avisos**.
- Si tenés el dashboard abierto también en una pestaña, esa pestaña deja de mandar los suyos mientras la app está conectada, así no se duplican.
- En Linux los avisos nativos piden no sonar (`suppress-sound`): el sonido lo pone la página, así no suenan dos.
- En Windows los avisos son tarjetas propias de la app (ver [Compilar en Windows](#compilar-en-windows)): tampoco suenan, el sonido lo pone la página.
- Los [sonidos](#sonidos) siguen saliendo de la página y se configuran con el parlante de la barra lateral. **Avisos** no los apaga. Dentro de la app esa configuración es propia, aparte de la del navegador.

### Actualizaciones

- **Cómo busca**: al abrir y después una vez por día, la app le pregunta a GitHub cuál es el último release publicado de este repo (no mira borradores ni prereleases) y lo compara con su versión. Usa el `curl` del sistema, no manda ningún dato tuyo (solo un User-Agent con la versión) y, si no hay red o GitHub no contesta, no dice nada y prueba al día siguiente.
- **Se apaga** en el menú del ícono → **Buscar actualizaciones**. Apagado, no consulta nada por su cuenta.
- **Buscar ahora** (en el mismo menú) consulta en el momento, aunque esté apagado, y siempre responde con un diálogo: "Estás en la última versión", "Hay una versión nueva: vX.Y.Z" (con **Actualizar ahora** y **Más tarde**) o "No se pudieron buscar actualizaciones", con el motivo.
- **Cuando hay una versión nueva**:
  - En el menú del ícono aparece **Actualizar a vX.Y.Z**.
  - Llega un solo aviso del sistema por versión, y tocarlo actualiza.
  - En el dashboard aparece un cartel que dice dónde está **Actualizar a vX.Y.Z** (el ícono de control-plane en la barra de arriba, o en la barra de menú en la Mac), con un link a las notas. Solo informa: desde la página no se puede actualizar.
- **Al actualizar**, la app lanza el instalador que vino con ella (`get.sh`), aparte de sí misma:
  1. Baja el paquete del release y lo verifica contra `SHA256SUMS`. Si no coincide, no instala nada.
  2. Instala.
  3. Cierra la app con `--quit --restart-for-update`: el server guarda las sesiones activas y se detiene. La vuelve a abrir, y la nueva lanza el server nuevo, que las retoma. **App y server se actualizan siempre juntos.**
  - **Si hay sesiones trabajando**, antes de empezar pregunta: **Esperar a que terminen** (el menú del ícono dice "Actualizando cuando terminen…"; tocalo para cancelar, y a los 30 minutos actualiza igual), **Actualizar ahora** (lo que están haciendo se corta y siguen desde ahí) o **Cancelar**.
  - En Linux, el `.deb` necesita permisos de administrador: **el sistema te pide la contraseña** con su diálogo (`pkexec`). Si lo cancelás, no se instala nada y la app sigue como estaba.
  - Un AppImage se reemplaza en su lugar, sin contraseña.
  - En la Mac se reemplaza la `.app` que tenés abierta.
  - El instalador corre con el mismo entorno que el server: el PATH de tu shell de login y el `node` que encontró la app (en `CONTROL_PLANE_NODE`). Así encuentra el Node de nvm, Volta o Homebrew aunque hayas abierto la app desde el lanzador. Sin eso, busca en las mismas rutas de respaldo que la app.
- Si algo falla, llega un aviso del sistema con el motivo, aunque tengas la ventana al frente (tocalo para ver el log, `update.log` en la carpeta de logs). En el dashboard aparece además un toast con **Ver log**, que muestra lo último del log, con **Copiar log** y **Reintentar**. La app vieja sigue andando. **Reintentar** es lo único de las actualizaciones que se dispara desde la página. Navega a una URL de acción de la app con un token de un solo uso, que la app genera con cada falla y le pasa solo a su propia ventana: vuelve a intentar esa versión y nada más. Mientras actualiza, el menú del ícono dice **Actualizando…**.

#### Un server más viejo que la app

Si la app adopta un server de una versión anterior (el de una app vieja que se cerró dejándolo corriendo), lo compara con la suya:

- **Si es de la app** y no hay sesiones trabajando, lo reinicia sola, con el mismo guardar y retomar de la actualización, y te avisa.
- Si hay sesiones trabajando, te avisa y deja en el menú del ícono **Reiniciar el server (vA → vB)**.
- Si no lo lanzó la app (un `npm start`), solo te avisa: reinicialo vos.
- En el dashboard aparece un cartel si la versión del server no coincide con la de la app o la de la página. Si una función nueva (la terminal, **Cambios**) le pega a un server viejo, dice que el server es de una versión anterior en lugar de "no encontrado".

### Pantallas de error

Cuando algo no anda, la ventana lo dice y ofrece qué hacer. Las pantallas usan el mismo estilo que la web (Estudio), en claro u oscuro según el sistema, con las fuentes de la web incluidas en la app: no se baja nada de afuera.

- **Falta Node 24**: no hay `node` en el PATH de tu shell de login, o es viejo. El detalle dice qué versión encontró y dónde buscó. **Elegir Node…** (queda guardado en los ajustes), **Reintentar** o **Descargar Node** (nodejs.org).
- **No se encontró Claude Code**: **Elegir Claude Code…** (queda guardado en los ajustes, y el server y las sesiones usan ese), **Reintentar** o **Ver cómo instalarlo** (la guía de instalación). El texto trae el comando para instalarlo desde una terminal.
- **El puerto X lo usa otro programa**: lo que escucha ahí no es un control-plane. La app no lo toca: elegí otro puerto en la misma pantalla (**Usar este puerto**, queda guardado) o cerrá ese programa y **Reintentar**.
- **Hay un control-plane viejo en este puerto**: un server de antes de la app, sin `/api/health`. Reinicialo o actualizalo; si no, **Abrir igual**.
- **Ya hay un server usando esta carpeta de datos**: otro control-plane usa la misma `CONTROL_PLANE_HOME` en otro puerto. **Usar ese server**, o detenelo y **Reintentar**.
- **El server se cerró** / **El server no encontró Claude Code**: terminó al arrancar. Muestra lo último del log (40 líneas), con **Reintentar** y **Ver log**. Si fue por Claude Code, además, **Elegir Claude Code…** y **Ver cómo instalarlo**.
- **El server tarda más de lo normal**: a los 30 s todavía no responde. **Esperar**, **Ver log** o **Detener el server**.
- **El server se sigue cayendo**: ya lo relanzó 3 veces en 5 minutos. Mirá el log antes de reintentar.
- **El server no responde**: está vivo pero no contesta, y la app no puede verificar que sea el suyo, así que no lo toca. Si no se recupera, detenelo a mano y **Reintentar**.
- **El server se detuvo**: se cayó uno que no había lanzado la app. **Lanzar el server** o **Reintentar**.
- **Aviso amarillo "No se pudo leer el entorno de tu shell…"**: la shell de login no respondió en 5 s o falló. La app usa las rutas de siempre (ver abajo).

### Log y ajustes

- **Log del server**: menú del ícono → **Ver log del server**, o **Ver log** en las pantallas de error. Pasados los 5 MB rota a `.1`.
  - Linux: `~/.local/share/app.control-plane.desktop/logs/server-<puerto>.log`
  - Mac: `~/Library/Logs/app.control-plane.desktop/server-<puerto>.log`
- **Ajustes**: `settings.json`, en `~/.config/app.control-plane.desktop/` (Linux) o `~/Library/Application Support/app.control-plane.desktop/` (Mac). Los campos:
  - `port`: el puerto, si no es el 4700. Lo guarda **Usar este puerto**.
  - `onExit`: `ask`, `stop` o `leave` (lo mismo que **Al salir**).
  - `notifications`: los avisos del sistema (lo mismo que **Avisos**).
  - `checkUpdates`: buscar versiones nuevas (lo mismo que **Buscar actualizaciones**). `updateNotified`: la última de la que ya avisó.
  - `nodePath`: el `node` a usar. Lo guarda **Elegir node…**.
  - `claudePath`: el `claude` a usar (le gana a `CLAUDE_BIN`). Lo guarda **Elegir Claude Code…**.
  - `translucency`: la transparencia de la ventana (lo mismo que **Ajustes → Transparencia**; prendida en Mac y Linux, apagada en Windows).
  - `closeHintShown`: ya mostró el aviso de la primera vez que cerrás la ventana.
  - `importEnv`: variables extra que se traen de tu shell (ver abajo).

### El entorno de tu shell

Una app que abrís desde el Finder o el menú no hereda el PATH de la terminal: no vería el `node` de nvm, lo instalado con Homebrew ni `claude`. Por eso la app le pregunta a tu shell de login, con 5 s como máximo. Si falla, usa las rutas de siempre (Homebrew, `/usr/local/bin`, `~/.local/bin`, Volta, Bun y el Node 24 más nuevo de nvm) y lo avisa.

De tu shell se trae solo una lista blanca: `PATH`, `LANG`, `LANGUAGE` y `LC_*`, los proxies (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, también en minúsculas), los certificados (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`), `HOMEBREW_PREFIX`, `SSH_AUTH_SOCK` (si la app no lo tiene), `CLAUDE_CONFIG_DIR`, `CLAUDE_BIN` y `CONTROL_PLANE_*`.

Las de autenticación (`ANTHROPIC_*`, `AWS_*`, tokens) no se traen, salvo que las agregues por nombre en `importEnv`. Por ejemplo, `["AWS_PROFILE", "CLAUDE_CODE_USE_BEDROCK"]` para Bedrock o Vertex.

El `node` sale de los ajustes (`nodePath`), si no de `CONTROL_PLANE_NODE`, si no del PATH.

## Cómo se usa

1. **Nuevo proyecto**: elegís la carpeta del repo. Se crea su orquestadora (`ORQ-<PROYECTO>`).
2. **Contale el objetivo a la orquestadora** en su chat. Te va a proponer sesiones nuevas y prompts para cada una. Las propuestas aparecen como tarjetas: **Enviar**, **Editar** o **Descartar**.
3. **Sesiones worker**: las creás vos ("Nueva sesión": nombre, rol y primer prompt opcional) o aprobás las que propone la orquestadora. Arrancan con el protocolo de trabajo en paralelo ya cargado.
4. **Intervenir**: entrá a cualquier sesión y escribile. Si está trabajando, tu mensaje se suma al turno en curso. **Interrumpir** corta el turno.
5. **Resultados**: cuando un worker termina, llama a `report_result` y el resultado entra a la **cola** de la orquestadora (lo ves al instante en el tablero y en la Bandeja).
6. **Bandeja**: todo lo que espera una decisión tuya, en todos los proyectos. Las preguntas de Claude (AskUserQuestion) y los pedidos de aprobación se contestan desde el chat.

Atajos: <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>K</kbd> para saltar a cualquier sesión, <kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>B</kbd> para ocultar la barra lateral.

### Sonidos

El parlante, al lado de la campana, configura los **sonidos de la Bandeja**, aparte de los avisos del sistema. Hay un sonido distinto por tipo de aviso (te necesita, resultado, bloqueado, propuestas listas, compactación y error), todos suaves, elegible entre varios y con botón para escucharlo. También hay volumen y la opción de que suenen solo si no estás mirando el dashboard. Se guardan en ese navegador, así que la PC y la Mac pueden tener los suyos. El navegador no deja sonar nada hasta que tocás la página una vez.

### Dictado

Hablás y el texto queda en el cuadro de mensaje, para que lo revises y lo mandes vos: **nunca se envía solo**.

- **El micrófono** está al lado de Enviar, también con la sesión trabajando. Con **Alt+G** (⌥⌘G en la Mac), un toque empieza y otro termina; si lo mantenés apretado, grabás mientras lo apretás.
- **Mientras dictás** se ve el nivel del micrófono y el tiempo, y lo que se va entendiendo aparece arriba del cuadro (lo provisorio, apagado). **Listo** (o Enter) lo pone donde estaba el cursor; **Cancelar** (o Esc) no deja nada.
- **Al frenar** entra el texto tal cual se oyó y, en un momento, lo reemplaza la versión que limpia Claude (sin muletillas, repeticiones ni correcciones al vuelo). Mientras tanto Enviar espera. Si editás antes, no te lo pisa: te ofrece la limpia. Después, **Ver original** (o Ctrl+Z) vuelve atrás. Si no se pudo limpiar, dice por qué.
- Si cambiás de sesión en medio, el dictado termina ahí y el texto queda en el borrador de la sesión donde empezaste.
- En **Ajustes → Dictado** se apaga la limpieza (gasta un poco del uso de tu plan) y se borra el reconocedor.

El dictado transcribe **en tu máquina**: el audio no sale. Para eso hace falta un motor de voz que no viene incluido. Se baja **una sola vez y solo cuando lo pedís con un clic**:

| Qué | De dónde | Pesa |
| --- | --- | --- |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 2.0.4, el paquete de tu plataforma | `registry.npmjs.org` | 9 a 12 MB |
| [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) de NVIDIA, en int8 | `huggingface.co` | 670 MB |
| [Silero VAD](https://github.com/snakers4/silero-vad) (detecta cuándo hablás) | `github.com` | 0,6 MB |

Ocupa unos 710 MB en `dictation/`, dentro de la carpeta de datos (`~/.control-plane`). Las direcciones y el sha256 de cada archivo están fijos en el código: un archivo que no coincide no se usa. Una descarga cortada o cancelada sigue desde donde quedó, y se puede borrar todo desde el dashboard.

Hay motor para Linux x64, macOS (Apple Silicon e Intel) y Windows x64. Mientras dictás usa alrededor de 1,1 GB de memoria y hasta 4 núcleos; se apaga solo a los 5 minutos sin uso. Por ahora no se puede dictar desde el [acceso remoto](#acceso-remoto-tailscale).

**Mientras hablás** el texto va apareciendo (medio segundo detrás de la voz, en la máquina donde se probó) y **al frenar** llega primero tal como lo entendió el motor y, uno o dos segundos después (unos tres para un minuto de audio), limpio: sin muletillas, con las correcciones claras resueltas ("no, perdón…"), los signos de pregunta y los términos técnicos bien escritos. Un dictado a la vez, de hasta 10 minutos.

**La limpieza la hace Claude** (Sonnet) con la cuenta del proyecto y consume de su uso. A Claude le llega **solo el texto**, nunca el audio, con un poco de contexto para que reconozca los nombres: el proyecto, los nombres de sus sesiones, la rama y las últimas líneas de la conversación. Es un proceso aparte, sin herramientas ni historial: no toca tus sesiones. Si no se puede (sin login, sin uso, sin conexión, tarda demasiado o la respuesta no parece una limpieza) te queda el texto sin limpiar, y se puede apagar en los ajustes. Ni el audio ni el texto se guardan: no van a disco, a la base ni a los logs.

### Tareas para vos

Cuando una sesión necesita algo que no puede hacer ella (un login, algo en una web, aprobar o configurar algo en otro sistema, conseguir un dato), no lo deja perdido en su chat: crea una **tarea para vos** en el tablero del proyecto.

- Cada tarea tiene pasos cortos y en orden (con los comandos para copiar y los links), para qué hace falta, quién la pidió y, si tiene, para cuándo. Las que tienen fecha avisan un rato antes.
- **Te está esperando**: la sesión quedó frenada por esa tarea. Esas van primero y suman a la Bandeja. Cuando la marcás **Hecha**, se le avisa a la sesión, con tu nota si escribiste una, y sigue.
- Las sesiones miran las abiertas antes de crear una: si otra ya pidió lo mismo, se suman a esa. También las cierran solas cuando ven que ya está hecha o dejó de hacer falta, y dicen por qué.
- Podés crear una a mano, marcarla **No hace falta** o reabrir una cerrada. Las cerradas de la última semana quedan a la vista.
- En la Bandeja aparecen las abiertas de todos los proyectos, y "Tarea para vos" tiene su propio sonido.

### El resumen del proyecto

Arriba de todo en el tablero de cada proyecto:

- **Repositorios**: el de la carpeta y los que haya adentro (hasta dos niveles), con su rama, archivos con cambios, commits por subir o por bajar, el último commit y sus worktrees. Si el remoto es de GitHub, el repo, la rama y el commit llevan a su página.
- **Tokens y costo** gastados en el proyecto: la suma de todas sus sesiones, incluidas las archivadas.
- **Última actividad**: qué sesión fue, cuándo y qué estaba haciendo, con un botón para ir a esa sesión.

Solo lee git (con `--no-optional-locks`, para no competir con las sesiones que están commiteando).

### El mapa del proyecto

El tablero de cada proyecto tiene un **mapa en vivo**: la orquestadora en el centro, cada sesión conectada a ella y, colgando de cada sesión, los subagentes que tiene corriendo.

- **Color = estado**: trabajando, te necesita, terminó, esperando o error.
- **Animaciones**: el nodo late mientras trabaja (más rápido si te necesita) y su línea fluye hacia la orquestadora. El anillo de la orquestadora gira mientras revisa la cola; un punto ámbar sobre una línea es un resultado de esa sesión en la cola, y un número ámbar, propuestas listas para vos.
- **Sesiones en desuso**: las detenidas hace más de un día se ven apagadas.
- Pasá el mouse para ver el detalle (tarea, qué está haciendo, tokens y costo) y hacé clic para abrir la sesión; en un subagente, abre lo que está haciendo. Las sesiones se pueden arrastrar para acomodarlas.

### Sesiones viejas

**Archivar sesión** (en el menú de la sesión) la detiene y la saca del tablero y del mapa. Al pie del tablero, **Archivadas** las lista:

- **Restaurar** la vuelve al tablero; se reanuda cuando le escribís.
- **Eliminar** borra del dashboard su historial, sus adjuntos y sus resultados.

La conversación de Claude Code no se borra nunca: queda en disco y se retoma desde una terminal con `claude --resume <id>`.

Con un proyecto entero pasa lo mismo: **Archivar proyecto** (en su configuración) detiene sus sesiones y lo saca del dashboard, pero guarda todo; **Borrar proyecto…** (en el menú ⋮ del tablero) detiene sus sesiones y borra del dashboard el proyecto con sus sesiones, historial, propuestas, resultados, tareas y adjuntos, y no se puede deshacer. Pide escribir su nombre para confirmar. Ninguno de los dos toca el repo, sus worktrees ni las conversaciones de Claude Code.

### En el chat de cada sesión

- **Mientras trabaja**, al pie del chat aparece la línea de la terminal: `✻ Maquinando… (1m 12s · ↓ 3,4k tokens)`, con el tiempo y los tokens del turno, y debajo qué está haciendo (la herramienta que corre, "pensando…" o "escribiendo la respuesta…").
- **Slash commands**: escribí `/` y aparecen los comandos y skills de esa sesión (`/compact`, `/context`, `/code-review`…). <kbd>↑</kbd>/<kbd>↓</kbd> para elegir, <kbd>Tab</kbd> para completar.
- **Adjuntos**: con el clip, pegando (<kbd>Ctrl</kbd>+<kbd>V</kbd> de una captura) o arrastrando archivos al chat. Las imágenes Claude las ve directo; cualquier archivo queda guardado en disco y Claude recibe su ruta para abrirlo con sus herramientas. Las imágenes grandes se achican antes de subirlas. Se ven en el mensaje y en la sección **Adjuntos** del panel; las imágenes que devuelve una herramienta (capturas, imágenes leídas) aparecen en su fila.
- **Modelo y esfuerzo**: se cambian desde el encabezado, en vivo: aplican desde el próximo turno sin reiniciar la sesión.
- **Costo y tokens**: el encabezado muestra lo acumulado de la sesión (costo equivalente API y tokens, incluidos sus subagentes y todas las veces que se reanudó), el panel el desglose (entrada, salida, caché) y cada separador de turno los tokens de ese turno. El tablero suma los totales del proyecto. Una sesión importada trae lo que la conversación ya había gastado antes.

### La terminal

Cada sesión tiene su terminal, al pie del chat: se abre y se esconde con el botón del encabezado o con <kbd>Ctrl</kbd>+<kbd>`</kbd>. Es tu shell de login (la de `$SHELL`, con tu entorno), en la carpeta de la sesión. <kbd>Ctrl</kbd>+<kbd>C</kbd>, <kbd>Ctrl</kbd>+<kbd>Z</kbd> y el resto de las teclas son de la shell; para copiar y pegar, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> y <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>V</kbd> (o <kbd>Shift</kbd>+<kbd>Insert</kbd>), y en la Mac <kbd>⌘</kbd>+<kbd>C</kbd> y <kbd>⌘</kbd>+<kbd>V</kbd>. Un archivo que soltás sobre la terminal se adjunta al mensaje, como en el resto del chat.

- **Sigue viva** al cambiar de sesión o recargar la página: al volver ves lo último que mostró. Se cierra con la ✕, al archivar la sesión, al apagar el server o después de una hora sin ninguna pestaña mirándola. Cerrarla corta la shell y todo lo que lanzó.
- **Llevar a la terminal**: los bloques de código de shell en el chat (`bash`, `sh`, `zsh`, `console`, o los que empiezan con `$ `) y los comandos entre backticks de las tareas para vos tienen un botón que abre la terminal y pega el comando **sin Enter**: lo revisás y lo corrés vos. Desde una tarea va a la terminal de la sesión que la pidió (o a la de la orquestadora, si la creaste vos).
- **Valores para completar**: si un comando dice `{{PROYECTO_GCP: el id de tu proyecto}}`, antes de pegarlo te pide ese valor (y lo recuerda para el proyecto). Con `{{NOMBRE: qué es = valor}}` viene un valor sugerido. El valor se escribe citado para que la shell lo lea como texto: espacios, comillas o `$(…)` no rompen el comando ni ejecutan nada. Las sesiones saben usar esta sintaxis.
- **Seguridad**: la terminal es del server, no de la pestaña ni de la app de escritorio. Solo se abre con un `POST` desde el propio dashboard (Origin y Host de esta máquina, JSON) que devuelve un token, y el WebSocket exige el mismo Origin y ese token. Una página de otro sitio en tu navegador no puede abrirla ni conectarse.
- No suma dependencias nativas: el PTY lo abre `script(1)`, que viene con Linux (util-linux) y con macOS.

### Compactación: elegí qué sobrevive

El encabezado de cada sesión muestra **cuánto contexto usa** (el % y, al tocarlo, el desglose). Desde ahí, desde el menú de la sesión o escribiendo `/compact` solo, se abre **Compactar eligiendo qué queda**:

1. Claude arma un **borrador del resumen, punto por punto**, agrupado como el resumen de Claude Code (pedido, archivos y código, errores, pendientes, trabajo en curso…). Se lo pregunta a la propia sesión aparte, como `/btw`: no se agrega nada a la conversación y aprovecha su caché.
2. **Destildá** lo que no hace falta recordar, **editá** cualquier punto o **agregá** los tuyos. Podés sumar instrucciones.
3. **Compactar**: el resumen queda con exactamente lo tildado; lo descartado no aparece en ningún lado. En el chat queda una tarjeta con cuánto se achicó el contexto y el resumen con el que siguió.

Lo descartado sale del contexto de Claude, pero la conversación completa sigue guardada en disco y, si algún día lo necesita, la puede volver a leer. `/compact` con instrucciones (`/compact mantené los nombres de tablas`) va directo a Claude Code, como siempre.

**Cuando Claude va a compactar solo** (configuración del proyecto → Compactación):

- **Claude decide**: como siempre, sin avisar.
- **Avisarme** (por defecto): te avisa cuando el contexto llega a ~85% de donde compacta, para que elijas antes si querés.
- **Esperarme**: además, cuando llega el momento, la sesión **frena y espera tu elección** (hasta los minutos que configures; después compacta como siempre y sigue).

En la compactación automática Claude Code deja textuales el último mensaje tuyo y lo que vino después; tu selección define el resumen de todo lo anterior. Si una compactación con tu selección no llega a hacerse (por ejemplo, porque había muy pocos mensajes), la selección queda guardada y se usa sola en el próximo intento.

**Si el contexto se llena del todo** ("Prompt is too long"): sin terminal, a veces Claude Code corta el mensaje sin compactar. El dashboard hace lo que tendría que haber hecho: compacta con `/compact` y reenvía el mensaje. `/compact` sí puede con una conversación pasada del límite: si hace falta, deja afuera lo más viejo. En modo **Esperarme** te pregunta primero, con **Compactar y reenviar** o **Elegir qué conservar**. Con el contexto lleno no se puede armar el borrador, pero podés escribir qué tiene que conservar el resumen. En los dos casos el mensaje sale solo apenas termina de compactar.

### Subagentes

Las sesiones usan subagentes como siempre (la herramienta Agent de Claude Code). En el chat cada uno aparece como una tarjeta con su tipo, modelo, si corre en segundo plano, lo que está haciendo en este momento, herramientas y tokens. **Un clic abre su trabajo en vivo**: la tarea que recibió, cada paso y su resultado. Si un subagente lanza otros, se navegan desde ahí. El panel de la sesión y el encabezado muestran cuántos están trabajando.

La orquestadora puede **pedirle a un worker subagentes específicos** en sus propuestas: nombre, rol, tarea, reglas (cláusulas), modelo, si corre en paralelo y si es de solo lectura. Aparecen en la tarjeta de la propuesta, los podés editar antes de enviar, y el worker los lanza tal cual.

### El equipo de la orquestadora

Cada proyecto elige con qué equipo trabaja su orquestadora, al crearlo o después en **Ajustes del proyecto**:

- **Solo la orquestadora** (por defecto): propone y los workers ejecutan, sin revisores automáticos.
- **Equipo medio**: un implementador (una sesión worker) y 2 judges ciegos que revisan lo que sale.
- **Equipo completo**: suma red team, verificador contra la spec y revisor de legibilidad y resiliencia.

Con equipo medio o completo también elegís los **especialistas por área** (seguridad, base de datos, UX y accesibilidad, testing…): revisores de solo lectura, cada uno con su checklist. La orquestadora pide los que corresponden a lo que toca cada cambio.

En **Criterios del proyecto para el equipo** contás qué es crítico y qué tienen que exigir los revisores. El equipo, los especialistas y los criterios se aplican al reiniciar la orquestadora.

Aparte, **Revisar los prompts de los subagentes** hace que un revisor apruebe o rechace cada prompt antes de que el worker lance los subagentes. Vale desde el próximo prompt que se envíe.

### En segundo plano: lo que una sesión deja corriendo

Las sesiones suelen dejar cosas andando: un servidor (`Bash` con `run_in_background`) o una escucha (`Monitor`, que corre un comando y le pasa a la sesión cada línea como un evento). En el panel de la sesión, **En segundo plano** junta eso con lo programado (crons, `/loop`, rutinas):

- Cada tarea que corre muestra qué es (el comando y su descripción), desde cuándo y, si es una escucha, cuántos eventos le pasó a la sesión y cuándo fue el último. Las que terminaron en las últimas 24 h quedan abajo, apagadas, con su estado y su código de salida. **Se perdió** es lo que quedó corriendo cuando la sesión se detuvo o se reinició sin avisar cómo terminó.
- **Ver salida** abre una ventana flotante (la misma de los `.env`; en pantallas angostas, una hoja) con la salida en vivo: sigue el final salvo que scrollees para arriba (ahí aparece **Ir al final**), se copia y el estado de arriba cambia solo cuando la tarea termina. Se muestra el final (los últimos 64 KB al abrir) y se le sacan los tokens y claves que reconoce.
- **Cortar** (con una confirmación corta) le manda a Claude Code el pedido `stop_task`: no mata procesos ni interrumpe el turno. Ojo: Claude Code avisa a la sesión de que la tarea se cortó, y eso le abre un turno nuevo, igual que cuando una tarea termina sola.
- Una antena con el número marca a la sesión en el encabezado, en la barra lateral y en las tarjetas mientras tiene algo corriendo; tocarla abre la sección. El resumen del proyecto lista lo que corre en todas sus sesiones.

Desde otro dispositivo se ve la lista y el estado, pero no la salida (puede traer secretos); **Cortar** pide el nivel Control.

### Importar sesiones que ya tenías abiertas

Desde el menú del tablero, **Importar una sesión existente** lista las conversaciones de Claude Code en la carpeta del repo. Se traen con su historial y se retoman por su id, con el protocolo de control-plane.

Una conversación que sigue abierta en una terminal (o corriendo en segundo plano) se puede importar igual, pero el dashboard **no la reanuda mientras siga abierta**: dos procesos sobre la misma conversación la rompen. La sesión lo muestra y te dice cómo cerrarla (`/exit` en la terminal, o `claude stop <id>` si está en segundo plano). Apenas la cerrás, le escribís desde el dashboard y sigue.

Para lo contrario, el panel de cada sesión tiene el comando `claude --resume <id>` listo para copiar: detenela en el dashboard y abrila en una terminal.

## La cola de resultados

Muchas veces varias sesiones terminan casi al mismo tiempo, y el resultado de una puede cambiar lo que hizo o va a hacer otra. Por eso:

- Los resultados que llegan juntos se **agrupan**: el server espera una ventana corta (15 s por defecto, configurable) después del último y los entrega **en un solo lote**.
- Lo que la orquestadora propone mientras analiza queda **en preparación**: no se puede aprobar ni enviar.
- El server **libera las propuestas recién cuando la orquestadora termina su turno con la cola vacía**. Si llegó algo mientras analizaba, se lo entrega enseguida, junto con la lista de sus propuestas pendientes, para que las ajuste o las descarte.
- Si ya había propuestas listas y entra un resultado nuevo, **vuelven a bloquearse** hasta que la orquestadora termine de leer todo.
- Si interrumpís a la orquestadora a mitad de una revisión, queda **en pausa**: no se entrega ni se libera nada solo. Podés escribirle para que siga, tocar **Revisar ahora** o **Liberar propuestas**.

La tarjeta de la orquestadora muestra la compuerta completa: **Cola → Revisando → Propuestas**.

Con **Enviar las propuestas solas** (configuración del proyecto) los prompts salen apenas se cierra la revisión. Las sesiones nuevas siempre las aprobás vos.

### Empezar de cero

Una propuesta puede venir marcada **Empezar de cero**. Al enviarla, la sesión hace `/clear` y recibe el prompt en una conversación nueva: conserva su rol, el protocolo y el CLAUDE.md del repo, pero no lo que venía hablando. La orquestadora lo propone cuando la tarea nueva no necesita lo que la sesión trae en contexto y lo anterior quedó cerrado: sale más barato y trabaja más limpio que arrastrar o compactar una conversación larga. En la tarjeta ves cuánto contexto usa hoy la sesión y la marca se puede prender o apagar antes de enviar. Con una sesión trabajando no se hace: primero tiene que terminar.

## Varias cuentas de Claude Code

Cada cuenta es un directorio de configuración de Claude Code, el que se elige con `CLAUDE_CONFIG_DIR`. Ahí viven su login, sus settings y sus conversaciones. La cuenta de siempre (`~/.claude`) se crea sola la primera vez.

- **Elegir la cuenta**: el selector de arriba a la izquierda funciona como el de una organización. Muestra los proyectos, el uso del plan y la configuración de esa cuenta. Cada proyecto pertenece a una cuenta, que se elige al crearlo, y todas sus sesiones corren con ella.
- **Agregar una cuenta**: selector → **Administrar cuentas…**. Los directorios `~/.claude-*` que ya tengas aparecen detectados.
  - Si tu comando es un alias del tipo `claude-personal` = `CLAUDE_CONFIG_DIR=~/.claude-personal claude`, poné `~/.claude-personal` como directorio y listo.
  - Si es un script que hace algo más, ponelo además en **Comando**. Tiene que ser un ejecutable (en el `PATH` o con ruta completa): los alias y las funciones de la shell no se ven desde el server.
- **Login**: el dashboard nunca toca credenciales. Si una cuenta figura **Sin login**, abrí una terminal con `CLAUDE_CONFIG_DIR=<directorio> claude` (la tarjeta de la cuenta te da el comando listo para copiar), usá `/login` y después **Volver a verificar los logins**. En Windows el comando depende de la terminal: en PowerShell es `$env:CLAUDE_CONFIG_DIR="C:\Users\vos\.claude-x"; claude`, y en Git Bash `CLAUDE_CONFIG_DIR="C:/Users/vos/.claude-x" claude` (con barras normales: una barra invertida la toma como escape y `claude` crea una carpeta con otro nombre).
- Una cuenta con proyectos activos no se puede quitar: archivá sus proyectos antes. La de siempre no se quita.

## Herramientas: skills, plugins y MCP

**Herramientas** (barra lateral) muestra lo que tiene Claude Code en tu cuenta. Arriba elegís **toda la cuenta** o **un proyecto**; en un proyecto ves lo de la cuenta más lo propio del repo, y los cambios aplican solo ahí. Cada sesión tiene además **Herramientas de la sesión** (panel lateral o menú): lo que tiene cargado en ese momento, con el estado en vivo de cada MCP.

- **MCP**: todos los servidores con su estado (conectado, requiere login, falló, desactivado), de dónde vienen (tu cuenta, el proyecto, un plugin, un conector de claude.ai) y sus herramientas. En un proyecto, el interruptor lo **activa o desactiva solo ahí** (lo guarda Claude Code, como en `/mcp`). **Iniciar sesión** corre `claude mcp login` y abre el navegador. **Agregar servidor** (comando local, HTTP o SSE) y **Quitar** usan `claude mcp`. Los conectores de claude.ai se administran en claude.ai.
- **Plugins**: los instalados, con lo que traen (skills, agentes, hooks, MCP) y los tokens que suman a cada sesión. Se **habilitan, actualizan y desinstalan** con `claude plugin`. **Explorar** busca en tus marketplaces e instala; si el marketplace declara un comando para instalar, primero te lo muestra y lo tenés que aceptar. En un proyecto, habilitar o instalar aplica solo para vos (`.claude/settings.local.json`). Los de tu organización se pueden deshabilitar, no desinstalar.
- **Skills**: las tuyas, las del proyecto, las de plugins y las incluidas en Claude Code, con los tokens que ocupa su listado. El estado es el del menú de skills de Claude Code: **Activa**, **Solo el nombre**, **Solo si la pedís** (`/nombre`) o **Desactivada**; se guarda en tu cuenta o solo en el proyecto. Podés ver y **editar** el SKILL.md de las tuyas y del proyecto, **crear** una nueva o **quitarla** (se mueve a la papelera del dashboard, `~/.control-plane/trash`, no se borra).
- **Marketplaces de skills** (al pie de Skills): repos con carpetas `SKILL.md`, como `anthropics/skills`, más las skills que traen tus marketplaces de plugins. **Agregar fuente** acepta `usuario/repo` de GitHub, una URL https o una carpeta local; los repos se clonan en `~/.control-plane/skill-sources`, nunca adentro de la configuración de Claude Code. Cada skill se puede previsualizar (avisa si trae scripts) e instalar en tu cuenta o en el proyecto: se copia su carpeta, nunca pisa una que ya tengas y no se actualiza sola.
- **Skills con IA** (usan tu plan: son consultas a Claude sin herramientas, o con lectura del repo, que no guardan conversación):
  - **Buscar con IA**: contás qué necesitás y Claude elige lo que sirve entre tus marketplaces de skills y de plugins y lo que ya tenés, con el porqué.
  - **Nueva skill → Que la escriba Claude**: contás qué tiene que hacer y Claude escribe el SKILL.md (si es del proyecto, lee el repo para adaptarla). Lo revisás y editás antes de crearla.
  - **Modificar con IA**: en una skill tuya o del proyecto, pedís el cambio y ves el diff antes de aplicarlo.

Las sesiones abiertas recargan plugins y skills solas después de un cambio; un MCP nuevo lo toman al reanudarse.

### CLIs

La pestaña **CLIs** es un marketplace de las herramientas de línea de comandos de la máquina (gh, gcloud, aws, az, wrangler, vercel, netlify, fly, railway, heroku, firebase, neonctl, supabase, doppler, 1Password, cloudflared, ngrok, pulumi, psql, dbt, docker, kubectl, terraform y más). Son de tu usuario del sistema, así que las ven todas las cuentas y todos los proyectos.

- **Instalados**: cada uno con su versión y su login (**Logueado**, **Vencido** o **Sin login**) y con qué cuenta. gcloud muestra aparte tu usuario y las credenciales de aplicación (ADC), que son las que usan las librerías.
- **Iniciar sesión** o **Reautenticar** corre el login del propio CLI (por ejemplo `gcloud auth login`). Se abre el navegador y el login lo hacés vos. En la tarjeta ves lo que imprime: el link, el código de un login por dispositivo o una pregunta para contestarle. Al terminar vuelve a revisar el estado.
- Los que se loguean pegando un token o una contraseña (1Password, doctl, ngrok) no tienen botón: la credencial no pasa por el dashboard. Te muestra el comando para una terminal.
- **Usados por tus sesiones**: cuántas veces usaron cada CLI en los últimos 30 días, y los programas instalados que no están en el catálogo, con su ruta y en qué proyectos. Se lee de los transcripts de todas tus cuentas, también de lo que corriste en la terminal. A esos programas no se les corre nada, ni `--version`. Si una sesión quiso usar uno del catálogo y no estaba ("command not found"), aparece primero en **Para instalar**.
- **Para instalar**: el comando para tu sistema (brew en macOS; npm, snap, apt o el instalador oficial en Linux). **Instalar** lo corre si no pide sudo; si lo pide, **Copiar** te lo da para una terminal.
- Las sesiones consultan lo mismo con la herramienta MCP `list_clis`. Si un CLI les falla por el login, no intentan loguearse: te avisan para que lo hagas desde acá.

El dashboard solo corre comandos del catálogo, nunca guarda credenciales y saca los tokens de lo que muestra.

## Configuración de Claude Code desde el dashboard

Selector de cuenta → **Configuración de Claude Code** muestra las opciones del menú `/config` de esa cuenta: tema, modo del editor, modelo por defecto, compactación automática, checkpoints, notificaciones, mensajes entre sesiones, IDE, etc.

- Se guardan en los mismos archivos que usa `/config`: el `settings.json` del directorio de la cuenta y, las de IDE y copiado, en su `.claude.json` (`~/.claude.json` para la cuenta de siempre).
- Claude Code relee `settings.json` solo, así que las sesiones abiertas toman el cambio sin reiniciarse (el modelo por defecto aplica a las sesiones nuevas). Lo de `.claude.json` aplica la próxima vez que abras Claude Code.
- Las marcadas **en la terminal** solo se notan en la terminal (tema, vim, barra de progreso…).
- Se cambia solo esa clave: el resto del archivo queda igual. Si el archivo no es JSON válido, no se toca y te avisa; si es un symlink (dotfiles), se escribe el archivo real.

## Acceso remoto (Tailscale)

Para usar el dashboard desde el celular (o desde otra compu) como si estuvieras frente a la máquina donde corre control-plane. Es **opcional y viene apagado**: sin prenderlo, el panel solo escucha en `127.0.0.1`, no se abre ningún otro puerto y no se ejecuta ningún comando de Tailscale. Cuando lo prendés, solo entran los dispositivos de **tu** tailnet que vincules a mano: no se abre a internet ni a tu red local.

> Es una función nueva. Se probó con tests y con un Tailscale simulado; si con tu versión de Tailscale algo no anda, abrí un issue con el mensaje exacto que muestra el diálogo.

### Qué necesitás

1. **Tailscale** en la máquina que corre control-plane **y** en el celu (app de Tailscale en App Store o Google Play), con la **misma cuenta**. En la máquina, versión **1.52 o más** (`tailscale version`).
2. En la [consola de administración de Tailscale](https://login.tailscale.com/admin/dns): **MagicDNS** prendido y, más abajo, **HTTPS Certificates** → *Enable HTTPS*. Sin HTTPS, `tailscale serve` no publica nada.
3. **Linux**: permitir que tu usuario use `tailscale serve` sin sudo, una sola vez: `sudo tailscale set --operator=$USER`. control-plane nunca corre sudo por vos. En Windows y macOS no hace falta.

### Paso a paso

1. Fijate que Tailscale esté conectado en la máquina (`tailscale status`) y en el celu.
2. En control-plane: **Ajustes → Acceso remoto → Permitir acceso desde tu tailnet**. Lee el aviso y confirmá. El diálogo muestra el estado de Tailscale y, si falta algo, qué es (ver [qué hacer si falla](#si-algo-falla)).
3. Tocá **Crear enlace** (si querés, ponele un nombre, por ejemplo "Celu") y **Copiar enlace**. El enlace es de **un solo uso** y vence a los **5 minutos**.
4. Pasalo al celu (un mensaje a vos mismo, AirDrop, un correo) y abrilo en el navegador del celu, **con Tailscale conectado**. Tocá **Vincular**.
5. Listo: el celu queda vinculado. Desde ahí entrás siempre por la misma dirección, que podés guardar en favoritos o agregar a la pantalla de inicio: `https://<tu-equipo>.<tu-tailnet>.ts.net:8443/` (el diálogo te la muestra mientras está prendido).

Si el celu no abre el enlace, es casi siempre porque Tailscale no está conectado en el celu o porque HTTPS no está habilitado en tu tailnet.

### Qué se puede hacer desde el otro dispositivo

Hay un nivel para todo el acceso (el techo) y cada dispositivo puede tener el suyo; **vale el menor**. Arrancás en **Ver** y subís solo lo que necesitás.

| Nivel | Qué permite |
| --- | --- |
| **Ver** (el de fábrica) | Proyectos, sesiones y conversaciones, sin las rutas de tu máquina ni los comandos de las apps. Lo que cada sesión tiene corriendo en segundo plano, sin su salida. |
| **Ver y responder** | Además: mandar mensajes (sin adjuntos), contestar preguntas, rechazar permisos, interrumpir, editar el título y el prompt de un borrador y enviarlo o descartarlo, cancelar lo programado, pausar o cancelar un plan y salir de AFK. |
| **Control** | Además: iniciar y detener sesiones, cortar lo que una sesión dejó corriendo en segundo plano, aprobar permisos, ponerse AFK y reanudar planes. Subir a Control pide una confirmación en la máquina. |

**Nunca** están disponibles desde otro dispositivo, en ningún nivel: la terminal, la salida de las tareas en segundo plano, abrir archivos o el editor, las credenciales, las cuentas y la configuración de Claude Code, las herramientas (MCP, skills, CLIs), crear o borrar proyectos y apagar o reiniciar el server. Con **Pedir confirmación en esta máquina para comandos (Bash)** prendido (lo normal), aprobar Bash y PowerShell solo se puede desde la máquina del server.

> **Responder o controlar equivale a ejecutar comandos.** Las sesiones corren con `--dangerously-skip-permissions` (junto con `--permission-prompt-tool stdio`; ver [Cómo funciona por dentro](#cómo-funciona-por-dentro)): cualquier mensaje que llegue a una sesión puede terminar ejecutando comandos en tu máquina sin pedir confirmación. Vinculá solo dispositivos tuyos y dales el nivel mínimo. La confirmación de Bash y PowerShell solo cubre los pocos pedidos de permiso que sí aparecen.

### Seguridad y control

- **Cómo se publica**: el server abre un puerto aparte, solo en `127.0.0.1` (por defecto el 4710, `CONTROL_PLANE_REMOTE_PORT`) y `tailscale serve` lo expone por HTTPS en el puerto 8443 (nunca el 443) dentro de tu tailnet. Un pedido es "remoto" por el puerto por el que llegó, no por lo que diga el encabezado `Host`. Nunca usa Funnel, nunca `serve reset` y nunca toca una publicación de Tailscale que no sea suya.
- **Dispositivos**: cada uno recibe su propia cookie al vincularse. **Revocar** saca uno; **Revocar todos** saca todos. Desde el dispositivo, **Salir** cierra su sesión. Sin vincular no se ve nada.
- **Cortarlo**: **Cortar acceso ahora** cierra todo al instante, sin esperar a Tailscale. Apagar el interruptor deja de publicar, pero los dispositivos quedan vinculados hasta que los revoques.
- **Indicador**: mientras está prendido, la web muestra **Acceso remoto activo** y el ícono de la app de escritorio lo suma a su línea de estado. Si al salir de la app elegís **Dejarlo corriendo**, el acceso sigue activo mientras el server siga corriendo.
- **Límites**: mensajes y envíos de borradores, 20 por minuto y 200 por hora por dispositivo; ediciones de borradores, 60 por minuto; respuestas a permisos, 30 por minuto; acciones de control, 10 por minuto; 60 escrituras por minuto en total. Pasados los límites, el server responde 429. Cinco intentos de vincular con un enlace inválido bloquean el vinculado de dispositivos por 10 minutos (el conteo es global, no por dispositivo).
- **Auditoría**: la pestaña **Auditoría** (solo desde la máquina) muestra qué pasó, desde qué dispositivo y con qué resultado, durante 30 días o hasta 10.000 hechos. Nunca guarda mensajes, textos de borradores, comandos, cookies ni enlaces; de un permiso guarda la herramienta y una huella corta del pedido.

### Si algo falla

El diálogo **Acceso remoto** dice qué pasó. Los casos más comunes:

| Mensaje | Qué hacer |
| --- | --- |
| No se encontró Tailscale | Instalalo, o poné la ruta completa en `CONTROL_PLANE_TAILSCALE_BIN` si está en un lugar poco común. |
| Tailscale está detenido, o pide iniciar sesión | Abrí Tailscale y conectate / iniciá sesión. |
| Tailscale es demasiado viejo | Actualizalo a 1.52 o más. |
| HTTPS no está habilitado en tu tailnet | Activalo en la [consola](https://login.tailscale.com/admin/dns) (*HTTPS Certificates → Enable HTTPS*). |
| No se pudo publicar (permiso denegado) | En Linux: `sudo tailscale set --operator=$USER` y probá de nuevo. |
| El puerto ya lo usa otra publicación | Tenés otra publicación de `tailscale serve` en el 8443. control-plane no la toca: sacala vos o liberá el puerto. |
| El enlace no vincula | Ya se usó o venció (5 minutos): creá otro. Con 5 intentos fallidos seguidos, esperá 10 minutos. |
| El celu abre pero no se actualiza en vivo | Recargá la página; si sigue, revisá que Tailscale esté conectado en el celu. |

Si control-plane quedó con una publicación propia colgada (por ejemplo, si la máquina se apagó en medio de prenderlo), se limpia sola al volver a arrancar el server. A mano: `tailscale serve --https=8443 off`. No uses `tailscale serve reset`: borra también tus otras publicaciones.

## Cómo funciona por dentro

```
                 navegador (React + shadcn)
                          │  REST + WebSocket
                          ▼
┌─────────────────────── server (Node) ───────────────────────┐
│  SessionManager ── un proceso `claude -p` por sesión         │
│    stdin: tus mensajes y los prompts aprobados               │
│    stdout: stream-json → timeline, estados, uso del plan     │
│  Orchestration ── cola de resultados, lotes, propuestas      │
│  MCP local (/mcp/<token>) ── herramientas de control-plane   │
│  SQLite (~/.control-plane) ── proyectos, sesiones, historial │
└──────────────────────────────────────────────────────────────┘
         │                                    ▲
         ▼                                    │ report_result / propose_prompt
   claude (worker) ◄── SendMessage ──► claude (worker)     claude (orquestadora)
```

- Cada sesión es `claude -p --input-format stream-json --output-format stream-json` con `--dangerously-skip-permissions`, `--name`, `--append-system-prompt` (el protocolo) y `--mcp-config` (el MCP local). La config del MCP y los settings (con el token de la sesión) van como archivos 0600 en `CONTROL_PLANE_HOME/run/<sesión>/`, no en la línea de comandos, para que otros usuarios de la máquina no los vean con `ps`; se borran cuando la sesión termina. Es un proceso largo que recibe mensajes por stdin, igual que una sesión interactiva.
- **Protocolo**: al arrancar, cada sesión recibe su rol, quiénes son las otras y las reglas (coordinar con `SendMessage` antes de tocar algo compartido, no pisar el checkout, reportar al terminar). Se arma en `server/src/prompts.ts` y se puede ampliar por proyecto en su configuración.
- **Herramientas MCP de control-plane**: `list_sessions` (todas, con el contexto que usa cada una); `create_user_task`, `list_user_tasks` y `update_user_task` (todas, para las tareas para vos); `list_clis` (todas); `report_result` (workers); `propose_prompt`, `propose_session`, `update_proposal`, `discard_proposal`, `list_proposals` y `read_results` (orquestadora, que también trae los mensajes de otros proyectos); `list_projects` y `message_project` (solo orquestadoras: el único canal entre proyectos; el mensaje queda registrado, le llega a la orquestadora destino como un resultado más y hay un límite de 10 por hora y por sentido entre dos proyectos). Las propuestas aceptan `subagents` para pedir subagentes específicos y `fresh` para empezar de cero.
- **Adjuntos**: se guardan en `~/.control-plane/attachments/<sesión>/` y se sirven solo a esta máquina.
- **Compactación**: cada sesión se lanza con hooks `PreCompact` y `PostCompact` (en `--settings`, se suman a los tuyos) que llaman al server. La salida de `PreCompact` es, para Claude Code, instrucciones extra del resumen: así viaja tu selección, y en modo "esperarme" el hook no responde hasta que elegís. El borrador se pide con `side_question` (lo mismo que `/btw`); si la sesión ya está compactando, se lee la conversación en una copia que no se guarda (`--resume --fork-session --no-session-persistence`).
- **Herramientas**: se leen de una sesión abierta en esa carpeta (`mcp_status`, `get_context_usage`) o, si no hay, de un Claude Code sin conversación que carga la config, conecta los MCP y se cierra (no guarda nada ni corre tus hooks). Los cambios los hace Claude Code: `claude plugin`, `claude mcp`, `mcp_toggle` y `skillOverrides` en los settings.
- **Cuentas**: cada proceso `claude` se lanza con el `CLAUDE_CONFIG_DIR` (y el comando, si tiene uno) de la cuenta del proyecto. La de siempre se lanza sin tocar el entorno. El uso del plan, los comandos y las sesiones vivas se leen por cuenta.
- **Costo**: Claude Code guarda en el transcript el costo acumulado de cada conversación (entradas `cost-state`) y al reanudarla sigue sumando desde ahí; `/clear` lo vuelve a cero. El dashboard lee esa base antes de lanzar cada proceso y suma solo lo nuevo, así no cuenta nada dos veces.
- **Conversaciones abiertas en otro lado**: antes de reanudar una sesión, el server mira las sesiones vivas de Claude Code de esa cuenta (`claude agents`). Si la conversación está abierta en una terminal o en segundo plano, no lanza otro proceso y lo muestra en la sesión.
- **Skills con IA**: `claude -p` sin herramientas (o con `Read`, `Grep` y `Glob` sobre el repo), sin MCP, sin hooks y con `--no-session-persistence`. La búsqueda pide la respuesta con `--json-schema`.
- **Coordinación entre workers**: la mensajería nativa de Claude Code (`SendMessage`/`ListAgents`). Los mensajes entre sesiones se ven en el chat de cada una. Solo dentro del proyecto: un hook `PreToolUse` en cada sesión consulta al server (`server/src/send-guard.ts`) y bloquea el mensaje a una sesión de otro proyecto o de afuera del dashboard, también con `--dangerously-skip-permissions`. Entre proyectos, solo las orquestadoras, con `message_project`.
- **La orquestadora no edita archivos** por defecto (se lanza sin `Edit`/`Write`); lo podés habilitar por proyecto.
- **Mismo checkout** por defecto, como cuando trabajás con terminales. Al crear una sesión podés marcar **Worktree aparte** para que trabaje en su propia rama.

Sobre la cuenta: el dashboard ejecuta el binario oficial de Claude Code sin modificar, con tu propio login, y nunca toca credenciales. No usa el Agent SDK, que según la política de Anthropic es para productos que usan API key.

## Configuración

Variables de entorno (opcionales):

| Variable | Default | Para qué |
| --- | --- | --- |
| `CONTROL_PLANE_PORT` | `4700` | Puerto del server |
| `CONTROL_PLANE_HOST` | `127.0.0.1` | Interfaz donde escucha (dejalo en localhost) |
| `CONTROL_PLANE_HOME` | `~/.control-plane` | Base de datos local y `run/` (archivos de lanzamiento de las sesiones) |
| `CONTROL_PLANE_WEB_DIST` | `web/dist` | La web compilada que sirve el server (para probar otra build sin tocar la tuya) |
| `CONTROL_PLANE_REMOTE_PORT` | `4710` | Puerto del [acceso remoto](#acceso-remoto-tailscale) (apagado por defecto). Solo existe mientras el acceso remoto está prendido y escucha únicamente en `127.0.0.1`; tiene que ser distinto de `CONTROL_PLANE_PORT` |
| `CONTROL_PLANE_TAILSCALE_BIN` | el `tailscale` del PATH | Ruta completa del binario de Tailscale para el acceso remoto, si no lo encuentra solo (PATH y las carpetas habituales de cada sistema) |
| `CLAUDE_BIN` | `claude` | Binario de Claude Code (para las cuentas sin comando propio) |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Directorio de la cuenta de siempre, si levantás el server con otro |
| `CONTROL_PLANE_COMPACT_HOOK` | `server/src/claude/compact-hook.mjs` | Script del hook de compactación que corren las sesiones (uso interno de la app de escritorio) |
| `CONTROL_PLANE_LAUNCH_ID` | — | Lo pone la app de escritorio al lanzar el server, para reconocerlo en `/api/health` (uso interno) |
| `CONTROL_PLANE_NODE` | el `node` del PATH | Para la app de escritorio: el Node 24 con el que lanza el server (los ajustes de la app mandan) |
| `CONTROL_PLANE_ALLOW_4700` | — | Solo la app de desarrollo: con `1` acepta el puerto 4700 |
| `CONTROL_PLANE_ALLOW_REAL_HOME` | — | Solo la app de desarrollo: con `1` acepta `~/.control-plane` como carpeta de datos |

Por proyecto (menú del tablero → Configuración): auto-envío, ventana de agrupación, si la orquestadora puede editar, el [equipo de la orquestadora](#el-equipo-de-la-orquestadora) (nivel, especialistas, criterios y revisión de prompts), qué hacer cuando Claude va a compactar solo, modelo y esfuerzo por defecto, e instrucciones extra para los workers y para la orquestadora. Las instrucciones aplican al iniciar o reanudar cada sesión.

El estado del dashboard es local de cada máquina: el repo solo tiene el código. En la PC y en la Mac cada uno tiene su propia base en `~/.control-plane`.

## Solución de problemas

- **`npm install <paquete>` falla con `EALLOWSCRIPTS`**: npm 11 rechaza instalaciones con paquetes explícitos si tu `~/.npmrc` tiene `allow-scripts`. `npm install` a secas funciona. Para agregar dependencias: `npm_config_userconfig=/dev/null npm install -w web <paquete>`.
- **"El MCP de control-plane no está conectado"** en una sesión: el server no estaba accesible cuando arrancó la sesión. Detenela y reanudala.
- **Un nombre de sesión "ya existe fuera del dashboard"**: hay una sesión viva con ese nombre en una terminal. Los mensajes entre sesiones se dirigen por nombre, así que no se permite repetirlo: elegí otro o cerrala e importala.
- **La sesión terminó inesperadamente**: el aviso en el chat muestra el final del error de `claude`. Reanudala desde el encabezado.
- **Puerto ocupado**: `CONTROL_PLANE_PORT=4800 npm start`.
- **"Ya hay un control-plane usando esta carpeta de datos"**: cada server toma `server.lock` en `CONTROL_PLANE_HOME` para que no haya dos sobre la misma base. Detené el otro (el mensaje dice su puerto y su pid) o usá otra carpeta. Si el server anterior se cortó de golpe, el lock viejo se toma solo.
- **Los avisos del sistema no aparecen**: tocá la campana (abajo en la barra lateral). Ahí ves si el navegador los permite, los prendés o apagás y mandás uno de prueba. Si están bloqueados, se habilitan desde el ícono a la izquierda de la dirección → Notificaciones → Permitir. Si igual no llegan, revisá que tu navegador tenga permiso en los ajustes de notificaciones del sistema. Solo aparecen cuando no estás mirando el dashboard (si no, ves el aviso adentro).
- **La app de escritorio muestra una pantalla de error**: cada una dice qué pasó y qué hacer; están todas en [Pantallas de error](#pantallas-de-error). El log del server está en el menú del ícono → Ver log del server.
- **`npm ci` falla o se saltea las devDependencies en una terminal abierta desde el dashboard**: las sesiones que lanza el dashboard heredan `NODE_ENV=production` y `npm_config_allow_scripts` del `npm start`. Instalá con `env -u NODE_ENV -u npm_config_allow_scripts npm ci`.
- **Una cuenta figura "Sin login" pero en la terminal anda**: el directorio tiene que ser exactamente el que usa tu comando. `alias claude-personal` (o `type claude-personal`) te muestra cuál es.

## Estructura

```
server/   Node 24 + Fastify: procesos claude, cola, MCP, API y WebSocket
  src/shared/types.ts   tipos compartidos con la web
  src/claude/           proceso, normalización del stream, transcripts
  src/orchestration.ts  cola de resultados y propuestas
  src/accounts.ts       cuentas (directorios de configuración de Claude Code)
  src/compaction.ts     compactación moldeable (borrador, selección, hooks)
  src/tools.ts          skills, plugins y MCP
  src/dictation/        dictado: descarga verificada del motor de voz y su proceso hijo
  src/skill-market.ts   marketplaces de skills y skills con IA
  src/overview.ts       resumen del proyecto (git, tokens, última actividad)
  src/clis.ts           catálogo de CLIs, sus logins e instalaciones
  src/cli-usage.ts      qué programas usan tus sesiones (desde los transcripts)
  src/user-tasks.ts     tareas para vos (las crean y cierran las sesiones)
  src/claude/config-settings.ts  opciones de /config
  src/prompts.ts        protocolo de orquestadora y workers
  src/http.ts           chequeo de host/origen, /api/health y /ws
  src/lock.ts           lock de la carpeta de datos (un server por base)
  src/desktop.ts        resumen para el ícono de la app de escritorio
web/      Vite + React + Tailwind + shadcn/ui
desktop/  Tauri v2: ventana, sidecar del server, ícono de la barra y avisos
  ui/                   pantallas locales (cargando y errores)
  src-tauri/src/window.rs, screen.rs     ventana, puerto y pantallas
  src-tauri/src/sidecar.rs, policy.rs    lanzar, adoptar, supervisar y detener el server
  src-tauri/src/health.rs, server_state.rs, server_log.rs  reconocer el server, su estado y su log
  src-tauri/src/login_env.rs, launch_env.rs, node.rs      entorno de la shell de login, node y claude
  src-tauri/src/desktop_ws.rs, tray.rs, notify.rs         WS de escritorio, ícono de la barra y avisos nativos
  src-tauri/src/startup.rs, settings.rs  instancia única, inicio automático y ajustes
  src-tauri/src/app_menu.rs, macos.rs    menú y apagado del sistema en la Mac
  src-tauri/src/media.rs, Info.plist, Entitlements.plist  permiso del micrófono (Linux y Mac)
```

`npm run bundle -w server -- --out <carpeta> [--web web/dist]` empaqueta el server en una carpeta que corre sola con `node <carpeta>/server.mjs` (Node 24), sin `node_modules`: es lo que lleva adentro la app de escritorio. Si no le pasás `CONTROL_PLANE_WEB_DIST` ni `CONTROL_PLANE_COMPACT_HOOK`, usa `web/` y `compact-hook.mjs` de esa misma carpeta.

## Contribuir

Es un proyecto personal, pero si lo usás y querés mejorarlo, bienvenido:

- **Bugs**: abrí un [issue](../../issues) con la plantilla **Reportar un bug** (versiones, pasos y logs).
- **Mejoras**: un issue con la plantilla **Pedir una mejora**. Para algo grande, charlalo antes de escribir código.
- **Pull requests**: un cambio por PR, con `npm run typecheck` y `npm test` en verde (y `npm run test -w desktop` si tocás la app). Los detalles, incluido cómo probar sin tocar tu configuración de Claude Code, están en [CONTRIBUTING.md](CONTRIBUTING.md).
- **Seguridad**: no abras un issue público; seguí [SECURITY.md](SECURITY.md).

Todo el que participa sigue el [código de conducta](CODE_OF_CONDUCT.md).

## Licencia

[MIT](LICENSE).

El [dictado](#dictado) baja aparte, si lo activás, componentes de terceros con sus propias licencias: **Parakeet TDT 0.6B v3** de NVIDIA ([CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/); se usa la conversión a ONNX int8 del proyecto sherpa-onnx), **sherpa-onnx** ([Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)), **ONNX Runtime** y **Silero VAD** (MIT).
