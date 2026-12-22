#!/bin/bash
# Starts the installed Flatpak through its normal entry point and waits for the
# Metis window and the separate keyboard hook process, then sends that hook a real
# key press. Needs DISPLAY, D-Bus, xwininfo and xdotool.
app=ai.metis.remoteclient
here=$(cd "$(dirname "$0")" && pwd)
log=$(mktemp)
flatpak run --user "$app" >"$log" 2>&1 &
status=1
for _ in $(seq 60); do
  sleep 1
  if xwininfo -root -tree 2>/dev/null | grep -q '"Metis"' && pgrep -f flatpak-hook.cjs >/dev/null; then status=0; break; fi
done
# A crash or hang shortly after the first window must fail too.
sleep 5
pgrep -f flatpak-hook.cjs >/dev/null || status=1
if [ "$status" = 0 ]; then echo FLATPAK_START_OK; else echo "The Flatpak did not start."; cat "$log"; xwininfo -root -tree; fi
[ -z "$METIS_FLATPAK_SCREENSHOT" ] || import -window root "$METIS_FLATPAK_SCREENSHOT"
flatpak kill "$app"

(for _ in $(seq 18); do sleep 1; xdotool key m; done) &
keys=$!
flatpak run --user --env=ELECTRON_RUN_AS_NODE=1 --filesystem="$here:ro" --command=zypak-wrapper "$app" \
  "/app/lib/$app/metis-ai-remote-client" "$here/flatpak-hook.cjs" || status=1
kill "$keys"
exit "$status"
