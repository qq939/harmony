#!/bin/bash
set -u
export PATH="/Users/jiang/local/node-v26.13.0-darwin-arm64/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
cd "$HOME/harmony"
R="--resolve harmony.lvh.me:8443:127.0.0.1"
out="test-results/$(date +%Y%m%d-%H%M%S).log"
exec > >(tee "$out") 2>&1
echo "=== harmony MVP test $(date) ==="
echo "--- start ---"
bash start.sh
echo "--- create cards ---"
for n in card-ocs card-html-viewer; do
  echo "POST /hub/v1/cards name=$n"
  curl -sk $R -X POST "https://harmony.lvh.me:8443/hub/v1/cards" -H 'Content-Type: application/json' -d "{\"name\":\"$n\"}"
  echo
done
echo "--- hub cards ---"
curl -sk $R "https://harmony.lvh.me:8443/hub/v1/cards"; echo
echo "--- card health by subdomain ---"
curl -sk --resolve card-ocs.harmony.lvh.me:8443:127.0.0.1 "https://card-ocs.harmony.lvh.me:8443/health"; echo
curl -sk --resolve card-html-viewer.harmony.lvh.me:8443:127.0.0.1 "https://card-html-viewer.harmony.lvh.me:8443/health"; echo
echo "--- unknown subdomain (expect 404) ---"
curl -sk -o /tmp/harmony_unknown.html -w "%{http_code}\n" --resolve nope.harmony.lvh.me:8443:127.0.0.1 "https://nope.harmony.lvh.me:8443/"
echo "--- hub writes workspace; card reads ---"
curl -sk $R -X PUT "https://harmony.lvh.me:8443/hub/v1/fs/card-ocs/README.txt" --data-binary "updated via hub at $(date)"; echo
curl -sk --resolve card-ocs.harmony.lvh.me:8443:127.0.0.1 "https://card-ocs.harmony.lvh.me:8443/readme"; echo
echo "--- stop hub, card must stay alive ---"
hubpid=$(cat state/hub.pid); kill "$hubpid" 2>/dev/null || true; sleep 1
echo "hub process alive? $(ps -p $hubpid -o pid= 2>/dev/null || echo no)"
curl -sk --resolve card-ocs.harmony.lvh.me:8443:127.0.0.1 -o /dev/null -w "card_http=%{http_code}\n" "https://card-ocs.harmony.lvh.me:8443/health"
echo "--- restart hub ---"
bash start.sh
curl -sk $R -o /dev/null -w "hub_http=%{http_code}\n" "https://harmony.lvh.me:8443/"
echo "--- process state ---"
ps -p $(cat state/hub.pid) -o pid,etime,command 2>&1 | head -2
ps -p $(cat state/edge.pid) -o pid,etime,command 2>&1 | head -2
ps aux | grep -E 'card.js' | grep -v grep | head -5
echo "=== done $(date) ==="
