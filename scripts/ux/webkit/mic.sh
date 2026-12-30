#!/bin/bash
# Banco del micrófono: la app de desarrollo en un GNOME headless con su propio PipeWire, donde la
# única fuente de audio es un tono generado. Corre dentro de bwrap con /dev/snd y /run/user tapados:
# el micrófono real y el PipeWire de tu sesión no existen ahí adentro.
# Uso: mic.sh up            (queda en primer plano; dejalo en background)
#      mic.sh down          apaga todo (el namespace de pids se lleva a todos los procesos)
#      mic.sh pactl <args>  contra el PipeWire del banco
# La app queda en el :4712 (MIC_PORT), con el inspector en el :9231. La maneja mic.mjs.
# MIC_GST_PLUGINS=<carpeta>: la app ve solo esos plugins de GStreamer (para saber cuáles hacen falta).
set -e
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
BASE="${MIC_BASE:-${CP_UX_HOME:-$HOME/.cache/cp-ux}/mic}"
PORT="${MIC_PORT:-4712}"
TONE="${MIC_TONE:-1234}"

case "$1" in
up)
  rm -rf "$BASE/xdg"
  mkdir -p "$BASE/xdg" "$BASE/home/.config/wireplumber/wireplumber.conf.d" "$BASE/cp"
  chmod 700 "$BASE/xdg"
  node_dir="$(dirname "$(command -v node)")"
  echo "export PATH=\"$node_dir:\$PATH\"" >"$BASE/home/.bash_profile"
  # WirePlumber sin ningún monitor de hardware.
  cat >"$BASE/home/.config/wireplumber/wireplumber.conf.d/90-sin-hardware.conf" <<'CONF'
wireplumber.profiles = {
  main = {
    monitor.alsa = disabled
    monitor.alsa-midi = disabled
    monitor.bluez = disabled
    monitor.bluez-midi = disabled
    monitor.libcamera = disabled
    monitor.v4l2 = disabled
  }
}
CONF
  # Entorno desde cero, y HOME/XDG_* puestos ANTES de dbus-run-session.
  exec bwrap --unshare-pid --die-with-parent --dev-bind / / --proc /proc \
    --tmpfs /dev/snd --tmpfs "/run/user/$(id -u)" -- \
    env -i HOME="$BASE/home" USER="$USER" SHELL=/bin/bash LANG="${LANG:-C.UTF-8}" \
    PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$node_dir:/usr/local/bin:/usr/bin:/bin" \
    XDG_RUNTIME_DIR="$BASE/xdg" XDG_CONFIG_HOME="$BASE/home/.config" \
    XDG_DATA_HOME="$BASE/home/.local/share" XDG_CACHE_HOME="$BASE/home/.cache" \
    CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" \
    MIC_BASE="$BASE" MIC_PORT="$PORT" MIC_TONE="$TONE" MIC_GST_PLUGINS="${MIC_GST_PLUGINS:-}" GIO_USE_VFS=local \
    dbus-run-session -- bash "$REPO/scripts/ux/webkit/mic.sh" inner
  ;;
inner)
  pipewire >"$BASE/pipewire.log" 2>&1 &
  for _ in $(seq 40); do [ -S "$XDG_RUNTIME_DIR/pipewire-0" ] && break; sleep 0.25; done
  wireplumber >"$BASE/wireplumber.log" 2>&1 &
  pipewire-pulse >"$BASE/pipewire-pulse.log" 2>&1 &
  for _ in $(seq 40); do pactl info >/dev/null 2>&1 && break; sleep 0.25; done
  pactl load-module module-null-sink sink_name=salida >/dev/null
  pactl load-module module-null-sink sink_name=tono_sink >/dev/null
  pactl load-module module-remap-source source_name=tono master=tono_sink.monitor >/dev/null
  pactl set-default-sink salida
  pactl set-default-source tono
  gst-launch-1.0 -q audiotestsrc is-live=true freq="$TONE" volume=0.5 ! \
    audio/x-raw,rate=48000,channels=1 ! pulsesink device=tono_sink >"$BASE/tono.log" 2>&1 &
  # Una cámara falsa: sin ninguna, WebKit rechaza el video antes de pedir permiso y no se prueba nada.
  gst-launch-1.0 -q videotestsrc is-live=true ! video/x-raw,width=320,height=240,framerate=15/1 ! \
    pipewiresink mode=provide stream-properties="props,media.class=Video/Source,node.name=camara_falsa" \
    >"$BASE/camara.log" 2>&1 &
  gnome-shell --headless --no-x11 --wayland-display=cp-mic --virtual-monitor 1280x800 \
    >"$BASE/shell.log" 2>&1 &
  for _ in $(seq 60); do [ -S "$XDG_RUNTIME_DIR/cp-mic" ] && break; sleep 0.5; done
  cd "$REPO"
  printf '#!/bin/sh\nexec node "%s" "$@"\n' "$REPO/scripts/ux/fake-claude.mjs" >"$BASE/claude"
  chmod +x "$BASE/claude"
  # Para probar con menos plugins de GStreamer que los instalados: los ve solo la app.
  if [ -n "$MIC_GST_PLUGINS" ]; then export GST_PLUGIN_SYSTEM_PATH_1_0="$MIC_GST_PLUGINS"; fi
  WAYLAND_DISPLAY=cp-mic GDK_BACKEND=wayland CONTROL_PLANE_PORT="$PORT" CONTROL_PLANE_HOME="$BASE/cp" \
    CLAUDE_CONFIG_DIR="$BASE/home/.claude" CLAUDE_BIN="$BASE/claude" \
    WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:9231 npm run dev -w desktop >"$BASE/app.log" 2>&1 &
  echo "banco arriba: fuentes de audio:"
  pactl list short sources
  wait
  ;;
down)
  # El pid de bwrap: el único proceso cuyo comando es bwrap y monta este banco.
  for d in /proc/[0-9]*; do
    [ -O "$d" ] || continue
    [ "$(cat "$d/comm" 2>/dev/null)" = bwrap ] || continue
    if { tr '\0' '\n' <"$d/cmdline"; } 2>/dev/null | grep -qx "XDG_RUNTIME_DIR=$BASE/xdg"; then
      kill "${d#/proc/}" 2>/dev/null && echo "SIGTERM a bwrap ${d#/proc/}"
    fi
  done
  ;;
pactl)
  shift
  PULSE_SERVER="unix:$BASE/xdg/pulse/native" pactl "$@"
  ;;
*)
  echo "uso: mic.sh up|down|pactl" >&2
  exit 1
  ;;
esac
