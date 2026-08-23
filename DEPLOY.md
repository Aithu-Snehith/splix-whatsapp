# Splix — Deployment

Production runs on `root@your-server` (Ubuntu 24.04) as a systemd service,
with a dedicated WhatsApp number linked to it.

> ⚠️ **This is real production.** Real people in real WhatsApp groups settle
> real money against this ledger. There is no staging environment. Never write
> to `data/splix.db` by hand, and treat a restart as a user-visible event.

## Layout on the server

| What | Where |
|---|---|
| App code + build | `/opt/splix` — a **git checkout** tracking `origin/main` |
| Config (API keys, provider) | `/opt/splix/.env` (mode 600, never in git) |
| WhatsApp session + SQLite ledger | `/opt/splix/data/` — **back this up and you back up everything** |
| Service unit | `/etc/systemd/system/splix.service` |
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

> **Historical note.** `deploy.sh` used to be push-based (`rsync --delete` from
> a laptop). It had no link to git at all, so on 2026-08-10 four days of work
> was rsynced into production and never committed — GitHub sat stale while real
> users hit code that existed nowhere in version control. The pull-based design
> makes that failure structurally impossible.

## Operating it

```bash
ssh root@your-server
systemctl status splix              # is it running?
journalctl -u splix -f              # live logs
journalctl -u splix -n 200         # recent logs
systemctl restart splix             # restart
```

Debug logging: add `SPLIX_DEBUG=1` to `/opt/splix/.env` and restart —
every handled message logs its parsed intent.

## Linking a WhatsApp number (first time, or after logout)

The QR must be scanned from a terminal session:

```bash
ssh root@your-server
systemctl stop splix
cd /opt/splix && node dist/index.js   # QR prints in the terminal
# On the phone with the bot's number: WhatsApp → Settings → Linked devices → scan
# After "✅ Connected as …": Ctrl-C, then:
systemctl start splix
```

The session persists in `/opt/splix/data/auth` — this is a one-time step
unless the phone unlinks the device. If the bot ever logs "Logged out",
delete `/opt/splix/data/auth` and repeat.

## Switching LLM provider / model

Edit `/opt/splix/.env` on the server:

```
SPLIX_PROVIDER=openai        # or anthropic
# SPLIX_MODEL=gpt-4o-mini    # chat parsing
# SPLIX_VISION_MODEL=gpt-4o  # bill photos
```

then `systemctl restart splix`. Defaults: gpt-4o-mini for chat, gpt-4o for
bill photos (OpenAI) / claude-haiku-4-5 (Anthropic).

## Backups

Everything that matters is `/opt/splix/data/`. A nightly cron like:

```bash
0 3 * * * tar czf /root/backups/splix-$(date +\%F).tgz -C /opt/splix data
```

## Local development

`npm run dev` in the repo — uses the *local* `.env` and `./data/`, which is a
separate WhatsApp session and ledger from production. Never copy
`data/auth` between machines; one WhatsApp session must live in one place.
