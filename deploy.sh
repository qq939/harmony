#!/bin/bash
# Harmony lightweight deployment supervisor (native cards + on-demand docker cards).
set -u
export PATH=/Users/jiang/harmony/lima/bin:/Users/jiang/harmony/bin:/Users/jiang/local/node-v26.13.0-darwin-arm64/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
HOME_DIR=/Users/jiang/harmony
cd "$HOME_DIR" || exit 1
mkdir -p logs state workspaces certs test-results
NODE=/Users/jiang/local/node-v26.13.0-darwin-arm64/bin/node
LOCK=/tmp/harmony-deploy.lock
if ! mkdir "$LOCK" 2>/dev/null; then exit 0; fi
trap 'rmdir "$LOCK"' EXIT

# Hub + Edge
bash start.sh >> logs/deploy.log 2>&1 || true

# Cards from registry: native respawn / docker on-demand colima + start; env rebuilt incl. llm-hub injection.
# (Native cards are spawned by ensure-cards.js with HARMONY_LLM_HUB_* when state/cards.json says llmHub=true.)
"$NODE" ensure-cards.js >> logs/deploy.log 2>&1 || true

# Health summary
for spec in '19080 hub' '8443 edge'; do
  set -- $spec; p=$1; label=$2
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then echo "$(date '+%F %T') $label:$p=UP"; else echo "$(date '+%F %T') $label:$p=DOWN"; fi
done
"$NODE" -e 'const fs=require("fs");let c={};try{c=JSON.parse(fs.readFileSync("state/cards.json","utf8"))}catch{};for(const x of Object.values(c))console.log((x.port||0)+" "+(x.name||"")+" "+(x.runtime==="docker"?"docker":"native"))' | while read -r port label runtime; do
  [ -z "$port" ] && continue
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then echo "$(date '+%F %T') $label:$port($runtime)=UP"; else echo "$(date '+%F %T') $label:$port($runtime)=DOWN"; fi
done

# Public edge tunnel: frpc is supervised by LaunchAgent com.harmony.frpc (KeepAlive).
# This is a status line only; it never starts a second frpc process.
if pgrep -f '/Users/jiang/harmony/frp/frpc -c /Users/jiang/harmony/frp/frpc-harmony.ini' >/dev/null 2>&1; then echo "$(date '+%F %T') frpc:20000=UP"; else echo "$(date '+%F %T') frpc:20000=DOWN"; fi
