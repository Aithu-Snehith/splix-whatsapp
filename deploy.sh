#!/usr/bin/env bash
# Deploy Splix to the production server.
#
# Push-based: rsyncs the working tree from this machine to the server,
# builds there, and restarts the systemd service. The server needs no
# GitHub access (the repo is private). Run after committing + pushing
# so GitHub stays the source of truth.
#
# Usage: ./deploy.sh
set -euo pipefail

SERVER="root@your-server"
APP_DIR="/opt/splix"

echo "==> Running tests locally first"
npm test

echo "==> Syncing code to $SERVER:$APP_DIR"
rsync -az --delete \
  --exclude node_modules --exclude dist --exclude data \
  --exclude .env --exclude .git --exclude .remember \
  ./ "$SERVER:$APP_DIR/"

echo "==> Installing deps, building, restarting"
ssh "$SERVER" "cd $APP_DIR && npm ci --omit=dev=false 2>&1 | tail -1 && npm run build && npm test && systemctl restart splix"

echo "==> Waiting for startup…"
sleep 5
ssh "$SERVER" "systemctl is-active splix && journalctl -u splix -n 5 --no-pager"
echo "==> Deployed."
