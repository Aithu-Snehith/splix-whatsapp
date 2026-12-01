# Splix 💸

A WhatsApp-native expense-splitting agent. Add it to any group on its own
WhatsApp number and it keeps the group's ledger; DM it to manage all your
groups in one place. Natural language in, clean balances out.

> ⚠️ Uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial
> WhatsApp library. This violates WhatsApp's ToS and the number can be banned.
> **Use a spare SIM, never your personal number.** Fine for personal use among
> consenting friends; re-evaluate before any public launch.

## What it understands

In a **group** — mention the bot, then talk normally:

- `paid 1200 for dinner, split between me, Ravi and Anu`
- `add 3000 hotel, split all` / `Ravi paid 800 cab, everyone except Anu`
- `Ravi paid 900 and I paid 600 for the cab` — multiple payers on one expense
- `I paid Ravi 500` (records a settlement)
- 📷 a bill photo + `split this among us` — reads the total, or splits item-aware
- `balance` · `history` · `undo` · `changes` · `total` · `dashboard` · `remind` · `help`
- Corrections in place: `make that 1840`, `it was Ravi who paid`, `delete that`
- Structured commands always work: `/add 500 lunch`, `/paid Ravi 300`, `/balance`
- **Entry details** — tap any entry on the web ledger for the full split, notes, photos and its change history.
- **Drafts for tricky expenses** — bill photos, computed totals and uneven splits are shown for a "yes" before anything is recorded.

In a **DM** to the bot:

- `what do I owe overall?` — net across every group
- `balance in Goa Trip` · `add 500 chai to Goa Trip, me and Ravi`
- `call Ravi bhai in Goa Trip` — teach a nickname
- `remind everyone in Flat 402` — posts a dues nudge in that group
- `call me Sneh` — set your display name
- changes you make here are announced in that group (📝)

**The bot only speaks when spoken to.** In a group it acts when @mentioned,
replied to, addressed by name (`Splix, balance`), or given a `/command` —
never on ordinary chatter. Set `SPLIX_AUTO_CAPTURE=1` to also watch
un-mentioned messages for expenses (convenient, less predictable).

See [USAGE.md](USAGE.md) for the full user-facing guide.

## Setup (10 minutes)

You need Node 20+, a spare phone number already registered on WhatsApp (the
bot account), and an API key from **either** Anthropic or OpenAI for natural
language. Without a key the bot still works with `/commands`.

```bash
npm install
cp .env.example .env        # paste ANTHROPIC_API_KEY or OPENAI_API_KEY
npm run dev                 # or: npm run build && npm start
```

A QR code prints in the terminal. On the **bot's phone**: WhatsApp →
Linked devices → Link a device → scan it. Once you see `✅ Connected`,
add the bot's number to a group (save it as a contact first) and type `help`.

No way to scan (headless server, phone elsewhere)? Set
`SPLIX_PAIR_PHONE=<bot's number, e.g. 919876543210>` in `.env` and an
8-character **pairing code** prints instead: Linked devices → Link a
device → *Link with phone number instead* → enter it.

Auth is persisted in `./data/auth` — you scan once. The ledger lives in
`./data/splix.db` (SQLite). Back that file up and you back up everything.

### Configuration

Everything is environment variables; [`.env.example`](.env.example) documents
them all. The ones worth knowing:

| Variable | Default | What it does |
|---|---|---|
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | — | Set one. Provider is auto-detected |
| `SPLIX_PROVIDER` | auto | Force `anthropic` or `openai` |
| `SPLIX_MODEL` | `claude-haiku-4-5` / `gpt-4.1` | Chat parsing |
| `SPLIX_VISION_MODEL` | `gpt-4.1` on OpenAI | Bill photos — only image messages pay for it |
| `SPLIX_AGENT` | off | Agentic tool-use loop instead of the single-shot parser |
| `SPLIX_MAX_AMOUNT` | `100000` | Writes above this require an explicit `yes` |
| `SPLIX_AUTO_CAPTURE` | off | Watch un-mentioned group messages for expenses |
| `SPLIX_PAIR_PHONE` | — | Link by pairing code instead of QR |
| `SPLIX_WEB_PORT` / `SPLIX_WEB_BASE` | `8080` | Read-only web ledger (`0` disables) |

## Running it 24/7

Any always-on box works — a cheap VPS, an old laptop, a Raspberry Pi:

```bash
npm run build
npx pm2 start dist/index.js --name splix
npx pm2 save
```

[DEPLOY.md](DEPLOY.md) documents the setup this project actually runs on:
a systemd service with a pull-based `./deploy.sh` that builds, tests, and
health-checks before anything restarts, plus backup and rollback procedure.

## Testing the core without WhatsApp

```bash
npm test
```

runs the ledger, split-math, name-resolution, agent-loop and web-ledger
suites against an in-memory DB. No API key, no WhatsApp session, no network.

## Architecture

```
src/
  index.ts            boot + event wiring
  config.ts           env config
  commands.ts         deterministic /command parser (no-LLM fallback)
  wa/connection.ts    Baileys socket, QR / pairing-code login, auto-reconnect
  wa/handler.ts       routing: group vs DM, activation rules, roster sync
  wa/jids.ts          LID/PN jid canonicalization
  ai/provider.ts      provider-neutral adapter (Anthropic / OpenAI / mock)
  ai/parser.ts        single-shot tool-use → structured Intent (+ cheap pre-filter)
  ai/agent.ts         agentic model⇄tools loop for multi-step messages
  ai/tools.ts         the tool surface the model can call, and its safety brakes
  ai/prompt.ts        system prompt construction
  core/intents.ts     the Intent contract shared by both parsers
  core/service.ts     executes intents, formats replies
  core/ledger.ts      expenses, splits, settlements, balances (pure TS + SQLite)
  core/simplify.ts    integer-exact split math + min-cash-flow debt simplification
  core/names.ts       nickname/mention → member resolution
  core/db.ts          schema
  web/server.ts       read-only web ledger, one page per group
```

Design notes:

- **Money is stored as integer paise** — no float drift; splits always sum
  exactly to the total (largest-remainder rounding). Never introduce a float
  into the money path.
- **The core is transport-agnostic.** `wa/` is a thin adapter; a Telegram
  adapter or the official WhatsApp Business API could be dropped in without
  touching `core/`.
- **Two parsing paths.** The default is a single-shot parse into one `Intent`.
  `SPLIX_AGENT=1` enables a tool-use loop that handles multi-action messages
  and grounds answers in real ledger reads. Both emit the same `Intent`
  contract, so `core/` doesn't know which ran.
- **The model never invents money.** Writes above `SPLIX_MAX_AMOUNT`, and
  amounts that appear nowhere in the user's message, stop the loop and ask
  for an explicit `yes` before anything is recorded. Model free text is
  stripped of URLs before being sent back to WhatsApp.
- **LLM spend is minimized**: a keyword pre-filter runs before any API call,
  trivial keywords (`balance`, `undo`, …) short-circuit, and `/commands`
  never hit the LLM. Group chatter that isn't about money never leaves your
  machine.
- **The web ledger is a capability URL** — a 128-bit unguessable token per
  group, read-only, no login. Anyone with the link can view; `new link`
  rotates it. That tradeoff is deliberate; know it before exposing the port.

## Costs

- LLM parsing: a few paise per parsed message on a small model — a typical
  friend group is rupees per month. Bill photos cost more (vision model) and
  only when a photo is sent. Zero if you run commands-only.
- Hosting: free on hardware you own; else the cheapest VPS you can find.
- WhatsApp: free (unofficial route).

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). The short
version: `npm test` needs no credentials, money stays in integer paise, and
`core/` must not learn about WhatsApp.

## Roadmap ideas

UPI deep links for one-tap settle-up, recurring expenses (rent/subscriptions),
monthly spend digests, multi-currency trips, per-item receipt corrections
in chat, a Telegram adapter.

## License

MIT — see [LICENSE](LICENSE).
