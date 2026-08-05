# Splix — Deployment

Production runs on `root@your-server` (Ubuntu 24.04) as a systemd service,
with a dedicated WhatsApp number linked to it.

## Layout on the server

| What | Where |
|---|---|
| App code + build | `/opt/splix` |
| Config (API keys, provider) | `/opt/splix/.env` (mode 600, never in git) |
| WhatsApp session + SQLite ledger | `/opt/splix/data/` — **back this up and you back up everything** |
| Service unit | `/etc/systemd/system/splix.service` |

## Deploying changes

```bash
git add -A && git commit -m "..." && git push   # GitHub = source of truth
./deploy.sh                                     # tests → rsync → build → restart
```

`deploy.sh` is push-based (rsync from your machine) because the GitHub repo is
private and the server has no repo credentials. It refuses to deploy if local
tests fail, and shows service status + last log lines when done.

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
