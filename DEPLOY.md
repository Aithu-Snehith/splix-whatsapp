# Splix — Deployment

Production runs on a small Ubuntu 24.04 VPS as a systemd service, with a
dedicated WhatsApp number linked to it.

> The host is deliberately not recorded in this repo. `deploy.sh` reads it
> from `SPLIX_SERVER` (`user@host`) and only needs it when you run the script
> from somewhere other than the server itself. Export it in your shell:
>
> ```bash
> export SPLIX_SERVER=root@your-server
> ```

> ⚠️ **This is real production.** Real people in real WhatsApp groups settle
> real money against this ledger. There is no staging environment. Never write
> to `data/splix.db` by hand, and treat a restart as a user-visible event.

## Layout on the server

| What | Where |
|---|---|
| App code + build | `/opt/splix` — a **git checkout** tracking `origin/main` |
| Config (API keys, provider) | `/opt/splix/.env` (mode 600, never in git) |
| WhatsApp session + SQLite ledger | `/opt/splix/data/` — **back this up and you back up everything** |
| Service unit | `/etc/systemd/system/splix.service` — tracked in this repo at `deploy/splix.service`; **not** auto-applied by `deploy.sh` (see below) |
| Last-deployed commit (for rollback) | `/opt/splix/.deploy/prev-commit` |

## Deploying changes

Deployment is **pull-based**: the server fetches from GitHub. Pushing is
therefore a required step, not a convention — code that isn't on GitHub
cannot reach production.

```bash
git add -A && git commit -m "..." && git push   # GitHub = source of truth
./deploy.sh                                     # pull → build → test → restart → health-check
```

`./deploy.sh` works **from the server or from your laptop** — run anywhere that
isn't the deploy host and it ssh's in and deploys there.

| Command | What it does |
|---|---|
| `./deploy.sh` | Full deploy with a health check |
| `./deploy.sh --dry-run` | Build and test the target commit in a **scratch worktree**. Touches nothing in `/opt/splix` — not the source, not `dist/`, not the service. Safe anytime |
| `./deploy.sh --rollback` | Return to the previously deployed commit |
| `./deploy.sh --status` | What's deployed, and how far behind `origin/main` |

Safety properties worth knowing:

- **Nothing restarts until `npm run build` and the full test suite both pass.**
  A failing test leaves the running service completely untouched.
- It refuses to deploy a **dirty working tree** or a branch that has **diverged**
  from GitHub (`--ff-only`), so prod always matches a real commit.
- The health check waits for the process to stay up *and* for the WhatsApp
  session to log `Connected as` — "active" alone can hide a fast crash-loop.
- `npm ci` only runs when `package-lock.json` actually changed.

### If a deploy goes bad

```bash
cd /opt/splix && ./deploy.sh --rollback
```

That checks out the last commit that actually served traffic, rebuilds, and
restarts. It leaves you on a **detached HEAD** on purpose — fix `main` on
GitHub, then run `./deploy.sh` to resume normal service.

> **Rolling code back past entry attachments (feat/details-and-drafts)?** Before
> a code-only rollback to a commit older than that branch, run:
>
> ```bash
> sqlite3 /opt/splix/data/splix.db "DELETE FROM message_refs WHERE kind='attachment'"
> ```
>
> Older code knows only `expense`/`settlement` refs and treats any other kind as
> a settlement — a reply to a 📎/🗒️ message would then act on the wrong entry.

> **Historical note.** `deploy.sh` used to be push-based (`rsync --delete` from
> a laptop). It had no link to git at all, so on 2026-08-10 four days of work
> was rsynced into production and never committed — GitHub sat stale while real
> users hit code that existed nowhere in version control. The pull-based design
> makes that failure structurally impossible.

### Updating the systemd unit

`deploy.sh` only pulls, builds, tests, and restarts the app — it does not
touch systemd config. If you change `deploy/splix.service`, apply it to the
server by hand after the code deploy lands:

```bash
cp /opt/splix/deploy/splix.service /etc/systemd/system/splix.service
systemctl daemon-reload
systemctl restart splix
```

The unit enforces two safety limits, added after a dead WhatsApp session
caused unbounded restart loops twice: 284 restarts in ~1.5h on 2026-08-24,
then 175,000+ restarts over 19 *unnoticed* days on 2026-09-12.

- `StartLimitIntervalSec=300` / `StartLimitBurst=10` — caps restarts at 10
  per 5 minutes for any crash. Past that, `systemctl status splix` shows
  `failed` instead of restarting forever.
- `RestartPreventExitStatus=2` — the app exits with code `2` specifically
  when the WhatsApp session is logged out (unrecoverable without a human
  re-pairing the device). Systemd will not restart on that code; the unit
  goes straight to `failed`, which is the honest state to be in.

> **Once the unit is `failed`** (either limit above), systemd refuses
> `systemctl start`/`restart splix` with "start request repeated too
> quickly" until you clear it — `systemctl reset-failed splix` first. This
> also affects `./deploy.sh`, whose own `systemctl restart splix` call will
> fail the same way if the unit is already `failed` when you run it; run
> `systemctl reset-failed splix` before deploying in that situation.

## Operating it

```bash
ssh "$SPLIX_SERVER"
systemctl status splix              # is it running?
journalctl -u splix -f              # live logs
journalctl -u splix -n 200         # recent logs
systemctl restart splix             # restart
```

Debug logging: add `SPLIX_DEBUG=1` to `/opt/splix/.env` and restart —
every handled message logs its parsed intent.

## Linking a WhatsApp number (first time, or after logout)

Link with a pairing code (recommended — nothing to scan) or a QR, from a
terminal session. For a code, put `SPLIX_PAIR_PHONE=<bot's number, country
code + digits>` in `/opt/splix/.env` first; the code prints where the QR
would, and you enter it under *Link with phone number instead*:

```bash
ssh "$SPLIX_SERVER"
systemctl stop splix
cd /opt/splix && node dist/index.js   # pairing code (or QR) prints in the terminal
# On the bot's phone: WhatsApp → Settings → Linked devices → Link a device →
#   "Link with phone number instead" + the code (or scan the QR)
# After "✅ Connected as …": Ctrl-C, then:
systemctl reset-failed splix   # no-op if it wasn't `failed`; required if it was
systemctl start splix
```

The session persists in `/opt/splix/data/auth` — this is a one-time step
unless the phone unlinks the device. If the bot ever logs "Logged out", the
unit will be `failed` (see "Updating the systemd unit" above) — delete
`/opt/splix/data/auth` and repeat the steps above.

## Switching LLM provider / model

Edit `/opt/splix/.env` on the server:

```
SPLIX_PROVIDER=openai        # or anthropic
# SPLIX_MODEL=gpt-4.1        # chat parsing
# SPLIX_VISION_MODEL=gpt-4.1 # bill photos
```

then `systemctl restart splix`. Defaults: gpt-4.1 for both chat and bill
photos (OpenAI) / claude-haiku-4-5 (Anthropic).

## Backups

Everything that matters is `/opt/splix/data/`.

> ⚠️ **Do not `tar`/`cp` the live database.** The ledger runs in WAL mode, so
> copying `splix.db` while the service is writing can capture a torn snapshot.
> Use SQLite's backup API, which is safe against a live writer.

Entry photos live in `data/attachments/` (or `SPLIX_ATTACH_DIR`); back them up with the DB.
They can show card / UPI details, so the app creates the directory `0700` and
files `0600`. A directory created by an older build keeps its old modes — fix
it once with `chmod 700 /opt/splix/data/attachments && chmod 600 /opt/splix/data/attachments/*`.

### Taking a backup

```bash
TS=$(date +%Y%m%d-%H%M%S); mkdir -p /root/backups
sqlite3 /opt/splix/data/splix.db ".backup '/root/backups/splix-$TS.db'"   # consistent
tar czf /root/backups/splix-auth-$TS.tgz -C /opt/splix/data auth          # session files
# entry photos — skipped only when there are none yet; a real tar failure still shows
[ ! -d /opt/splix/data/attachments ] || tar czf /root/backups/splix-attachments-$TS.tgz -C /opt/splix/data attachments
git -C /opt/splix rev-parse HEAD > /root/backups/splix-commit-$TS.txt     # code to match
```

Always take one before a schema migration. Verify it before trusting it:

```bash
sqlite3 /root/backups/splix-$TS.db "PRAGMA integrity_check;"   # expect: ok
sqlite3 /root/backups/splix-$TS.db "SELECT COUNT(*) FROM expenses;"
```

A nightly cron:

```bash
0 3 * * * sqlite3 /opt/splix/data/splix.db ".backup '/root/backups/splix-$(date +\%F).db'"
5 3 * * * [ ! -d /opt/splix/data/attachments ] || tar czf "/root/backups/splix-attachments-$(date +\%F).tgz" -C /opt/splix/data attachments
```

### Restoring — full revert of code *and* data

Returns production to exactly the state captured by one backup set.

```bash
TS=<timestamp of the backup set>
systemctl stop splix

# 1. Database. Removing -wal/-shm is REQUIRED: a stale WAL written against a
#    newer schema will corrupt or refuse to open the restored file.
cp /root/backups/splix-$TS.db /opt/splix/data/splix.db
rm -f /opt/splix/data/splix.db-wal /opt/splix/data/splix.db-shm

# 2. WhatsApp session — only if the session itself broke; skip otherwise.
# rm -rf /opt/splix/data/auth && tar xzf /root/backups/splix-auth-$TS.tgz -C /opt/splix/data

# 3. Entry photos, to match the database's attachment rows (skip if the set has none).
[ ! -f /root/backups/splix-attachments-$TS.tgz ] || {
  rm -rf /opt/splix/data/attachments &&
  tar xzf /root/backups/splix-attachments-$TS.tgz -C /opt/splix/data; }

# 4. Code, back to the commit that matches that database's schema.
cd /opt/splix
git checkout "$(cat /root/backups/splix-commit-$TS.txt)"
npm run build

systemctl start splix
journalctl -u splix -n 20 --no-pager      # expect "✅ Connected as …"
```

Then confirm the ledger is intact — balances should read as they did before:

```bash
sqlite3 /opt/splix/data/splix.db "SELECT COUNT(*) FROM expenses;"
```

Step 4 leaves a detached HEAD on purpose. Once `main` is healthy again, resume
with `./deploy.sh`.

## Local development

`npm run dev` in the repo — uses the *local* `.env` and `./data/`, which is a
separate WhatsApp session and ledger from production. Never copy
`data/auth` between machines; one WhatsApp session must live in one place.
