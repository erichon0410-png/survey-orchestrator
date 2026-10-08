#!/usr/bin/env bash
# Idempotently connect fleet containers' Chromium to the host bsk daemon (via bsk_relay).
#  1. Force-installs the browser-skill extension (Chrome Web Store id) via Chromium managed policy.
#  2. Runs a loopback TCP forwarder inside the container: 127.0.0.1:52800 -> <WSL eth0 IP>:52800.
#     The extension dials ws://127.0.0.1:52800, which inside a container is not the host.
# Usage: scripts/setup_bsk_bridge.sh SurveyCompleter-gmail-04 [...]
set -u
EXT_ID="hhcmgoofomhgciiibhipgmgkgnoenaoi"
HOST_IP="$(ip -4 -o addr show eth0 | awk '{print $4}' | cut -d/ -f1 | head -1)"
[ -n "$HOST_IP" ] || { echo "[bsk-bridge] no eth0 IP"; exit 1; }

PROXY_JS="const net=require('net');
net.createServer(c=>{const t=net.connect(52800,'$HOST_IP');c.pipe(t).pipe(c);c.on('error',()=>t.destroy());t.on('error',()=>c.destroy());}).listen(52800,'127.0.0.1');"
POLICY="{\"ExtensionInstallForcelist\":[\"$EXT_ID;https://clients2.google.com/service/update2/crx\"]}"

for C in "$@"; do
  docker exec -u root "$C" mkdir -p /etc/chromium/policies/managed
  printf '%s\n' "$POLICY" | docker exec -i -u root "$C" tee /etc/chromium/policies/managed/browser-skill.json >/dev/null
  printf '%s\n' "$PROXY_JS" | docker exec -i -u root "$C" tee /usr/local/bin/bridge-proxy.js >/dev/null
  PID="$(docker exec -u root "$C" pgrep -f 'node /usr/local/bin/bridge-proxy.js' || true)"
  [ -n "$PID" ] && docker exec -u root "$C" kill $PID
  docker exec -d -u root "$C" node /usr/local/bin/bridge-proxy.js
  echo "[bsk-bridge] $C -> $HOST_IP:52800 configured"
done
