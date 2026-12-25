#!/usr/bin/env bash
# Ship the current code from this PC to the VM and restart. Run from Git Bash:
#   bash deploy/deploy.sh <server-ip> <path-to-ssh-key>
# Builds the web app locally (the 1 GB VM should not build it), uploads server + web, installs deps, restarts.
# The server's .env is NOT uploaded: it lives on the VM at /opt/auction/server/.env (see deploy/env.production.example).
set -euo pipefail
IP="${1:?usage: bash deploy/deploy.sh <server-ip> <ssh-key>}"
KEY="${2:?usage: bash deploy/deploy.sh <server-ip> <ssh-key>}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
WEB="${WEB_DIR:-$HERE/../IPL_FRONTEND}"
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new ubuntu@$IP"

echo "== build web app"
(cd "$WEB" && npm run build)

echo "== upload"
tar -C "$HERE" -czf - --exclude=node_modules --exclude=.env --exclude=test --exclude=coverage . | $SSH "tar -C /opt/auction/server -xzf -"
$SSH "rm -rf /opt/auction/web/*"
tar -C "$WEB/dist" -czf - . | $SSH "tar -C /opt/auction/web -xzf -"

echo "== install + restart"
$SSH "cd /opt/auction/server && npm ci --omit=dev --no-audit --no-fund && sudo systemctl restart auction && sleep 3 && curl -s localhost:4000/api/health"
echo
echo "== deployed"
