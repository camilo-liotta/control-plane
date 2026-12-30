#!/bin/bash
# Junta los plugins de GStreamer que van adentro del AppImage: los de capturar el micrófono y sonar.
# Uso: appimage-gst-plugins.sh <carpeta>    y compilar con GSTREAMER_PLUGINS_DIR=<carpeta>.
#
# El AppImage lleva el GStreamer de la máquina que lo compila, que no carga plugins de un sistema
# más nuevo: sin estos adentro, ahí no hay micrófono ni sonido. Sin esta lista, Tauri copiaría
# todos los plugins instalados.
set -euo pipefail

dest="${1:?falta la carpeta de destino}"
from="${2:-/usr/lib/$(uname -m)-linux-gnu/gstreamer-1.0}"

mkdir -p "$dest"
for name in app audioconvert audioresample autodetect coreelements interleave playback pulseaudio volume; do
  cp "$from/libgst$name.so" "$dest/"
done
ls -l "$dest"
