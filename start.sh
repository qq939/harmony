#!/bin/bash
set -u
export PATH="/Users/jiang/local/node-v26.13.0-darwin-arm64/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
# Hub-side control auth (harness-compatible ?token= / X-Control-Token / ctl_token cookie).
# P0 (2026-12-18): enabled by default so the public Hub is not open without a token;
# override with HARMONY_CONTROL_TOKEN=<other> if needed. Card-facing /api/llm-hub/ask uses per-card tokens.
export HARMONY_CONTROL_TOKEN="${HARMONY_CONTROL_TOKEN:-agent}"
cd "$HOME/harmony"
mkdir -p logs state workspaces certs test-results
if [ ! -f certs/cert.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -keyout certs/key.pem -out certs/cert.pem -days 3 -subj "/CN=*.harmony.lvh.me" >/dev/null 2>&1
fi
if ! lsof -nP -iTCP:19080 -sTCP:LISTEN >/dev/null 2>&1; then
  nohup node hub.js >> logs/hub.log 2>&1 & echo $! > state/hub.pid
  sleep 1
fi
if ! lsof -nP -iTCP:8443 -sTCP:LISTEN >/dev/null 2>&1; then
  nohup node edge.js >> logs/edge.log 2>&1 & echo $! > state/edge.pid
  sleep 1
fi
echo "hub_pid=$(cat state/hub.pid 2>/dev/null) edge_pid=$(cat state/edge.pid 2>/dev/null)"
