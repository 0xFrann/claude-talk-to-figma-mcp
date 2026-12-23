#!/bin/bash
# SPIKE: one start of the probe plugin.  FIGMA_TEST_FILE_KEY=<key> start-probe.sh <scratch folder>
# Refuses unless the front Figma tab is the throwaway file.
set -euo pipefail
cd "$(dirname "$0")/../.."; SCRATCH="$1"; PROBE="$HOME/.claude-talk-to-figma/dev-probe"; KEY="${FIGMA_TEST_FILE_KEY:?set it to the key of the throwaway file}"; NAME="mcp-bench (prueba, borrar)"
if ioreg -n Root -d1 -a | grep -A1 CGSSessionScreenIsLocked | grep -q true; then echo "screen locked"; exit 2; fi
idle() { ioreg -c IOHIDSystem -d 4 | awk '/"HIDIdleTime"/ {print int($NF/1000000000); exit}'; }
for _ in $(seq 100); do [ "$(idle)" -ge 30 ] && break; sleep 5; done
[ "$(idle)" -ge 30 ] || { echo "someone is using the Mac"; exit 2; }
if lsof -nP -iTCP:3999 -sTCP:LISTEN >/dev/null; then echo "port 3999 is taken, someone else uses the probe"; exit 2; fi
[ -d "$SCRATCH/dev-probe-backup" ] || cp -Rp "$PROBE" "$SCRATCH/dev-probe-backup"
node spike/figma-outline/build-probe.mjs "$PROBE"
FIGMA_SOCKET_PORT=3999 nohup bun src/socket.ts >"$SCRATCH/relay-3999.log" 2>&1 & echo $! >"$SCRATCH/relay-3999.pid"
title() { osascript -e 'tell application "System Events" to tell process "Figma" to get name of front window' 2>/dev/null || true; }
open "figma://file/$KEY"
for _ in $(seq 30); do case "$(title)" in "$NAME"*) break;; esac; sleep 0.5; done
sleep 2; T="$(title)"; case "$T" in "$NAME"*) ;; *) echo "front tab is '$T', not clicking"; kill "$(cat "$SCRATCH/relay-3999.pid")"; exit 2;; esac
osascript -e 'tell application "Figma" to activate' -e 'tell application "System Events" to tell process "Figma"' -e "if name of front window does not start with \"$NAME\" then error \"front tab changed\"" -e 'click menu item "Talk to Figma DEV probe" of menu 1 of menu item "Development" of menu 1 of menu bar item "Plugins" of menu bar 1' -e 'end tell'
for _ in $(seq 30); do sleep 0.5; curl -s http://127.0.0.1:3999/status | grep -q '"channel":"devprobe1"' && { echo "probe connected"; exit 0; }; done
echo "the probe did not connect"; exit 1
