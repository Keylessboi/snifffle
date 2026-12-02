#!/bin/sh
# Runs a command on a private, GPU-accelerated X display inside a --gpu sandbox.
# Default: a headless Weston (GL renderer on the GPU) hosts Xwayland, so nothing appears on the owner's screen.
# GM_DISPLAY=visible uses the host's Wayland compositor instead (a window opens). Needs xwayland, and weston for headless.
# Usage: nested-display.sh [WIDTHxHEIGHT] command...
# The command gets DISPLAY set to the private server; the host's X display is never involved.
set -u
size=1280x720
case "${1:-}" in [0-9]*x[0-9]*) size=$1; shift ;; esac
[ $# -gt 0 ] || { echo "usage: nested-display.sh [WIDTHxHEIGHT] command..." >&2; exit 2; }
log=$(mktemp)
compositor=""
if [ "${GM_DISPLAY:-headless}" != visible ] && command -v weston >/dev/null 2>&1; then
  runtime=$(mktemp -d)
  chmod 700 "$runtime"
  XDG_RUNTIME_DIR=$runtime env -u DISPLAY -u WAYLAND_DISPLAY weston --no-config --backend=headless --renderer=gl \
    --shell=kiosk --socket=gm-headless --width="${size%x*}" --height="${size#*x}" --idle-time=0 >"$log.weston" 2>&1 &
  compositor=$!
  tries=0
  until [ -S "$runtime/gm-headless" ]; do
    tries=$((tries + 1))
    if [ $tries -ge 50 ] || ! kill -0 $compositor 2>/dev/null; then echo "headless compositor did not start:" >&2; tail -5 "$log.weston" >&2; exit 1; fi
    python3 -c 'import time; time.sleep(0.2)'
  done
  XDG_RUNTIME_DIR=$runtime WAYLAND_DISPLAY=gm-headless Xwayland :99 -geometry "$size" -noreset -nolisten tcp >"$log" 2>&1 &
else
  Xwayland :99 -geometry "$size" -noreset -nolisten tcp >"$log" 2>&1 &
fi
server=$!
trap 'kill $server $compositor 2>/dev/null; rm -f "$log" "$log.weston"' EXIT INT TERM
tries=0
until DISPLAY=:99 xwd -root -silent >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ $tries -ge 50 ] || ! kill -0 $server 2>/dev/null; then echo "private display did not start:" >&2; tail -5 "$log" >&2; exit 1; fi
  python3 -c 'import time; time.sleep(0.3)'
done
DISPLAY=:99 "$@"
