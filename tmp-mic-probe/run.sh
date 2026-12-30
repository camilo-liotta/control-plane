#!/bin/bash
# Prueba temporal (no se mergea). Arma .app mínimas firmadas como la real (ad-hoc + hardened runtime).
set -u
cd "$(dirname "$0")"
python3 -m http.server 4710 --bind 127.0.0.1 --directory page >server.log 2>&1 &
server=$!
trap 'kill "$server"' EXIT
sleep 2
swiftc -O probe.swift -o probe.bin || exit 1

cat >ent.plist <<'P'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>
P

# make <nombre> <bundle id> <versión> [entitlements]
make() {
  local app="$1.app"
  mkdir -p "$app/Contents/MacOS"
  cp probe.bin "$app/Contents/MacOS/probe"
  cat >"$app/Contents/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$2</string>
<key>CFBundleExecutable</key><string>probe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$3</string>
<key>NSMicrophoneUsageDescription</key><string>Prueba.</string>
</dict></plist>
P
  if [ -n "${4:-}" ]; then
    codesign --force --sign - --options runtime --entitlements "$4" "$app"
  else
    codesign --force --sign - --options runtime "$app"
  fi
}

run() {
  echo "=================== $* ==================="
  local app="$1"
  shift
  : >out.txt
  open -n -W --stdout "$PWD/out.txt" --stderr "$PWD/out.txt" "$app" --args http://127.0.0.1:4710/index.html "$@"
  cat out.txt
}

make sin-entitlement test.cp.mic.sin 1
make con-entitlement test.cp.mic.con 1 ent.plist
run sin-entitlement.app
run con-entitlement.app
run con-entitlement.app --mock

echo "=================== identidad para TCC entre versiones ==================="
# La misma app, dos versiones: solo cambia la versión del Info.plist.
for v in 1 2; do
  make "v$v" test.cp.mic.ver "$v" ent.plist
  echo "--- versión $v"
  codesign -d -r- "v$v.app" 2>&1 | grep -v '^Executable'
done
echo "--- ¿la versión 2 cumple el requisito designado de la 1?"
req="$(codesign -d -r- v1.app 2>/dev/null | sed -n 's/^.*designated => //p')"
echo "requisito: $req"
codesign --verify -R="$req" v2.app && echo "SÍ" || echo "NO"
