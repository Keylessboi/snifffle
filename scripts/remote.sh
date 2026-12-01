#!/bin/sh
# Phone access over your tailnet. OpenCode stays on loopback; Tailscale Serve adds tailnet-only HTTPS.
# Never use `tailscale funnel` or `opencode pair --remote` here: both expose the agent to the internet.
set -eu
PORT="${GODMODE_PORT:-49374}"

if [ "$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["BackendState"])')" != "Running" ]; then
  echo "Tailscale is not signed in. Run: sudo tailscale up --accept-dns=false --operator=$USER" >&2
  exit 1
fi
NAME=$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')

if tailscale funnel status 2>/dev/null | grep -q "Funnel on"; then
  echo "Tailscale Funnel is on, which is public. Turn it off first: tailscale funnel reset" >&2
  exit 1
fi

opencode service set hostname 127.0.0.1 >/dev/null
opencode service set port "$PORT" >/dev/null
# The server, and every agent shell it opens, inherits its starter's environment. Start it clean so
# tokens or tool variables from this shell are never reachable from a phone session.
env -i HOME="$HOME" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/bash LANG="${LANG:-C.UTF-8}" \
  PATH="$HOME/.local/bin:$HOME/.local/node/bin:/usr/local/bin:/usr/bin:/bin" \
  XDG_RUNTIME_DIR="/run/user/$(id -u)" ${GODMODE_PROFILE:+GODMODE_PROFILE="$GODMODE_PROFILE"} \
  "$(command -v opencode)" service start
tailscale serve --bg "http://127.0.0.1:$PORT"
# Fallback for phones that cannot resolve the tailnet name: plain HTTP to the tailnet IP. Tailscale
# still encrypts it between devices, and OpenCode still requires pairing.
tailscale serve --bg --tcp="$PORT" "tcp://127.0.0.1:$PORT"
IP=$(tailscale ip -4)

echo
echo "Open the link below on your phone (Tailscale connected). It works once and expires in 5 minutes."
case "${1:-}" in
  --ip) opencode pair --url "http://$IP:$PORT" ;;
  *) opencode pair --url "https://$NAME"; echo "If the name does not load on your phone, run: scripts/remote.sh --ip" ;;
esac
