#!/bin/bash
# Corre el banco de WebKitGTK en un gnome-shell headless aislado: su propio Wayland, su propio D-Bus y
# su propio portapapeles; no toca tu sesión. Los datos van en ~/.cache/cp-ux/webkit.
# Uso: run.sh <url> <light|dark> <captura.png>        Apagarlo: run.sh stop
#      run.sh serve [url]    deja un WebView interactivo (serve.py) escuchando en $BASE/xdg/cp-wk.sock, para
#                            manejarlo con wk.mjs: teclas y puntero como eventos Gdk, portapapeles y capturas.
#                            Se relanza con `run.sh serve-stop` (sin apagar el gnome-shell).
set -e
BASE="${CP_UX_HOME:-$HOME/.cache/cp-ux}/webkit"
export XDG_RUNTIME_DIR="$BASE/xdg"
# HOME y XDG_* propios ANTES de dbus-run-session: los servicios que levanta ese bus (dconf, gvfs…)
# heredan su entorno, y con el HOME real escribirían en tu ~/.config/dconf.
export HOME="$BASE/home" XDG_CONFIG_HOME="$BASE/home/.config" XDG_DATA_HOME="$BASE/home/.local/share" XDG_CACHE_HOME="$BASE/home/.cache"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
if [ "$1" = "stop" ]; then
  # Por pid: los procesos de esta sesión aislada (gnome-shell, su D-Bus y lo que levantó) son los que
  # tienen este XDG_RUNTIME_DIR en su entorno.
  for d in /proc/[0-9]*; do
    [ -O "$d" ] || continue
    if { tr '\0' '\n' < "$d/environ"; } 2>/dev/null | grep -qx "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"; then
      kill "${d#/proc/}" 2>/dev/null && echo "SIGTERM a ${d#/proc/} ($(cat "$d/comm" 2>/dev/null))"
    fi
  done
  fusermount3 -u "$XDG_RUNTIME_DIR/gvfs" 2>/dev/null || true
  rm -f "$BASE/shell.pid" "$XDG_RUNTIME_DIR/cp-ux" "$XDG_RUNTIME_DIR/cp-ux.lock"
  exit 0
fi
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
if ! { [ -f "$BASE/shell.pid" ] && kill -0 "$(cat "$BASE/shell.pid")" 2>/dev/null; }; then
  rm -f "$XDG_RUNTIME_DIR/cp-ux" "$XDG_RUNTIME_DIR/cp-ux.lock"
  env -u DISPLAY -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS dbus-run-session -- \
    gnome-shell --headless --no-x11 --wayland-display=cp-ux --virtual-monitor 1440x900 > "$BASE/shell.log" 2>&1 &
  echo $! > "$BASE/shell.pid"
  for _ in $(seq 1 40); do [ -S "$XDG_RUNTIME_DIR/cp-ux" ] && break; sleep 0.5; done
fi
if [ "$1" = "serve-stop" ]; then
  [ -f "$BASE/serve.pid" ] && kill "$(cat "$BASE/serve.pid")" 2>/dev/null && echo "SIGTERM a $(cat "$BASE/serve.pid") (serve.py)"
  rm -f "$BASE/serve.pid" "$XDG_RUNTIME_DIR/cp-wk.sock"
  exit 0
fi
if [ "$1" = "serve" ]; then
  [ -f "$BASE/serve.pid" ] && kill "$(cat "$BASE/serve.pid")" 2>/dev/null || true
  rm -f "$XDG_RUNTIME_DIR/cp-wk.sock"
  env -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS WAYLAND_DISPLAY=cp-ux GDK_BACKEND=wayland \
    CP_WK_SOCK="$XDG_RUNTIME_DIR/cp-wk.sock" python3 "$(dirname "$0")/serve.py" "${2:-about:blank}" \
    > "$BASE/serve.log" 2>&1 &
  echo $! > "$BASE/serve.pid"
  for _ in $(seq 1 40); do [ -S "$XDG_RUNTIME_DIR/cp-wk.sock" ] && break; sleep 0.25; done
  echo "banco interactivo: pid $(cat "$BASE/serve.pid"), socket $XDG_RUNTIME_DIR/cp-wk.sock"
  exit 0
fi
env -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS WAYLAND_DISPLAY=cp-ux GDK_BACKEND=wayland \
  timeout 60 python3 "$(dirname "$0")/bench.py" "$@" 2> >(grep -v Deprecation >&2)
