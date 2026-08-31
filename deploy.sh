#!/usr/bin/env bash
#
# Deploy Splix. Pull-based: the server fetches from GitHub, so GitHub is
# always the source of truth and prod can never silently drift from it.
# (The old script rsynced a laptop's working tree up, which is exactly how
# four days of work once ended up running in prod but never committed.)
#
# Run it anywhere:
#   on the server  → deploys here
#   anywhere else  → ssh's to the server and deploys there
#
# Usage:
#   ./deploy.sh              pull, build, test, restart, health-check
#   ./deploy.sh --dry-run    everything except the restart (safe to run anytime)
#   ./deploy.sh --rollback   go back to the previously deployed commit
#   ./deploy.sh --status     what's deployed right now
#
# This is REAL production with REAL users. Nothing restarts until the build
# and the full test suite have both passed.
set -euo pipefail

# Deploy host, as an ssh target (user@host). Only needed when running this
# script from somewhere that isn't the server itself. Keep the real host out
# of git: export SPLIX_SERVER in your shell, or put it in ~/.splix-deploy.
SERVER="${SPLIX_SERVER:-}"
APP_DIR="${SPLIX_APP_DIR:-/opt/splix}"
SERVICE="splix"
BRANCH="${SPLIX_BRANCH:-main}"
STATE_DIR="$APP_DIR/.deploy"
HEALTH_TIMEOUT=60

# Everything lives in main() so that bash has parsed the whole script before
# it runs — `git pull` rewrites this very file mid-execution otherwise.
main() {
  local mode="deploy"
  case "${1:-}" in
    --dry-run)  mode="dry-run" ;;
    --rollback) mode="rollback" ;;
    --status)   mode="status" ;;
    -h|--help)  sed -n '2,20p' "$0" | sed 's/^# \?//'; exit 0 ;;
    "")         ;;
    *)          die "unknown option: $1  (try --help)" ;;
  esac

  # Not the deploy host? Hop to it and run there instead.
  if [[ ! -d $APP_DIR ]]; then
    [[ -n $SERVER ]] || die "not the deploy host and SPLIX_SERVER is unset — export SPLIX_SERVER=user@host"
    say "Not the deploy host — running on $SERVER"
    exec ssh -t "$SERVER" "cd '$APP_DIR' && ./deploy.sh ${1:-}"
  fi

  cd "$APP_DIR"
  [[ -d .git ]] || die "$APP_DIR is not a git checkout — cannot pull-deploy"
  mkdir -p "$STATE_DIR"

  case "$mode" in
    status)   show_status; exit 0 ;;
    rollback) rollback; exit 0 ;;
  esac

  preflight
  local before; before=$(git rev-parse HEAD)

  say "Fetching origin/$BRANCH"
  git fetch --quiet origin "$BRANCH"
  local target; target=$(git rev-parse "origin/$BRANCH")

  if [[ $before != "$target" ]]; then
    echo
    git --no-pager log --oneline "$before..$target" | sed 's/^/    /'
    echo
  fi

  # A dry run must leave production exactly as it found it, so it verifies the
  # target commit in a scratch worktree instead of pulling. Building in place
  # would leave dist/ ahead of the running process, and Restart=always would
  # then ship unreviewed code by itself on the next crash.
  if [[ $mode == "dry-run" ]]; then
    verify_scratch "$target"
    echo
    say "Dry run passed for $(short "$target") — prod tree, dist/ and service untouched."
    [[ $before == "$target" ]] && say "(that commit is the one already deployed)"
    exit 0
  fi

  if [[ $before == "$target" ]]; then
    say "Already at $(short "$target") — nothing to deploy"
    exit 0
  fi

  # --ff-only: refuse to deploy a tree that diverged from GitHub.
  say "Pulling $(short "$before") → $(short "$target")"
  git merge --ff-only --quiet "$target"

  build_and_test

  # Only recorded once we're committed to restarting, so --rollback always
  # points at the last version that actually served traffic.
  echo "$before" > "$STATE_DIR/prev-commit"

  say "Restarting $SERVICE"
  systemctl restart "$SERVICE"
  health_check || {
    echo
    warn "DEPLOY UNHEALTHY — $SERVICE did not come up cleanly."
    warn "Roll back now with:  cd $APP_DIR && ./deploy.sh --rollback"
    exit 1
  }

  echo
  say "Deployed $(short "$target") ✅"
  show_status
}

preflight() {
  local dirty; dirty=$(git status --porcelain)
  if [[ -n $dirty ]]; then
    echo "$dirty" | sed 's/^/    /'
    die "working tree has uncommitted changes — commit or discard them first.
    Prod must match GitHub exactly; deploying over these would lose them."
  fi
  local branch; branch=$(git rev-parse --abbrev-ref HEAD)
  [[ $branch == "$BRANCH" ]] || die "on branch '$branch', expected '$BRANCH'"
  command -v node >/dev/null || die "node not found"
}

# Build and test a commit in a throwaway worktree, borrowing the deployed
# node_modules so it stays quick. Touches nothing under $APP_DIR.
verify_scratch() {
  local target=$1
  local wt
  wt=$(mktemp -d "${TMPDIR:-/tmp}/splix-verify-XXXXXX")
  rmdir "$wt"                        # git worktree add wants to create it itself
  say "Verifying $(short "$target") in a scratch worktree"
  git worktree add --quiet --detach "$wt" "$target"
  ln -s "$APP_DIR/node_modules" "$wt/node_modules"
  local rc=0
  ( cd "$wt" && npm run build && npm test ) || rc=$?
  git worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"
  git worktree prune
  (( rc == 0 )) || die "verification FAILED for $(short "$target") — nothing deployed"
}

build_and_test() {
  # node_modules only gets rebuilt when the lockfile actually moved — npm ci
  # wipes and reinstalls, and better-sqlite3 recompiles, which is slow.
  if ! git diff --quiet HEAD@{1} HEAD -- package-lock.json 2>/dev/null; then
    say "Lockfile changed — reinstalling dependencies"
    npm ci --include=dev
  else
    say "Lockfile unchanged — skipping npm ci"
    [[ -d node_modules ]] || { say "node_modules missing — installing"; npm ci --include=dev; }
  fi

  say "Building"
  npm run build

  # The gate. Both suites run against throwaway temp DBs; prod data is untouched.
  say "Running tests"
  npm test
}

health_check() {
  say "Waiting for $SERVICE to come up (up to ${HEALTH_TIMEOUT}s)"
  local started; started=$(date '+%Y-%m-%d %H:%M:%S')
  local waited=0
  while (( waited < HEALTH_TIMEOUT )); do
    sleep 3; waited=$((waited + 3))
    if ! systemctl is-active --quiet "$SERVICE"; then
      warn "service is not active"
      journalctl -u "$SERVICE" --since "$started" -n 30 --no-pager | sed 's/^/    /'
      return 1
    fi
    # Booted AND actually reconnected to WhatsApp — "active" alone can mean
    # it's crash-looping fast enough to look up between checks.
    if journalctl -u "$SERVICE" --since "$started" --no-pager 2>/dev/null | grep -q "Connected as"; then
      say "WhatsApp session reconnected"
      return 0
    fi
  done
  warn "no WhatsApp connection within ${HEALTH_TIMEOUT}s — the process is running but may not be linked"
  journalctl -u "$SERVICE" --since "$started" -n 30 --no-pager | sed 's/^/    /'
  return 1
}

rollback() {
  local prev
  [[ -f $STATE_DIR/prev-commit ]] || die "no previous deploy recorded — nothing to roll back to"
  prev=$(cat "$STATE_DIR/prev-commit")
  say "Rolling back to $(short "$prev")"
  git -c advice.detachedHead=false checkout --quiet "$prev"
  npm run build
  systemctl restart "$SERVICE"
  health_check || warn "still unhealthy after rollback — check the logs"
  echo
  warn "Detached at $(short "$prev"). Fix $BRANCH on GitHub, then run ./deploy.sh to resume."
  say "Rolled back."
}

show_status() {
  echo
  echo "  service : $(systemctl is-active "$SERVICE") (since $(systemctl show "$SERVICE" -p ActiveEnterTimestamp --value))"
  echo "  commit  : $(git --no-pager log --oneline -1)"
  echo "  branch  : $(git rev-parse --abbrev-ref HEAD)"
  git fetch --quiet origin "$BRANCH" 2>/dev/null || true
  local behind; behind=$(git rev-list --count "HEAD..origin/$BRANCH" 2>/dev/null || echo "?")
  echo "  behind  : $behind commit(s) behind origin/$BRANCH"
  echo
  journalctl -u "$SERVICE" -n 5 --no-pager | sed 's/^/  /'
}

short() { git rev-parse --short "$1"; }
say()   { echo "==> $*"; }
warn()  { echo "!!  $*" >&2; }
die()   { echo "!!  $*" >&2; exit 1; }

main "$@"
