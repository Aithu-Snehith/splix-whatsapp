#!/usr/bin/env bash
# Wipe the Splix ledger — expenses, settlements, learned names, nicknames,
# web tokens — while KEEPING the WhatsApp session (no QR re-scan needed).
# The bot re-learns groups and names as messages arrive, exactly like a
# fresh install.
#
# Usage: ./scripts/reset-ledger.sh [--yes]
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${SPLIX_DB:-./data/splix.db}"

if [ "${1:-}" != "--yes" ]; then
  read -r -p "Delete $DB (ledger only — WhatsApp auth is kept)? [y/N] " a
  [ "$a" = "y" ] || { echo "aborted"; exit 1; }
fi

RESTART=""
if command -v systemctl >/dev/null 2>&1 && systemctl is-active splix >/dev/null 2>&1; then
  RESTART=1
  systemctl stop splix
fi

rm -f "$DB" "$DB-wal" "$DB-shm"
echo "Ledger wiped: $DB"

if [ -n "$RESTART" ]; then
  systemctl start splix
  echo "splix service restarted — fresh ledger, same WhatsApp session."
else
  echo "Restart the bot to start fresh (npm run dev / systemctl start splix)."
fi
