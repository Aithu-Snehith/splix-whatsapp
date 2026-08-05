# Splix 💸

A WhatsApp-native expense-splitting agent. Add it to any group on its own
WhatsApp number and it keeps the group's ledger; DM it to manage all your
groups in one place. Natural language in, clean balances out.

> ⚠️ Uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial
> WhatsApp library. This violates WhatsApp's ToS and the number can be banned.
> **Use a spare SIM, never your personal number.** Fine for personal use among
> consenting friends; re-evaluate before any public launch.

## What it understands

In a **group**:

- `paid 1200 for dinner, split between me, Ravi and Anu`
- `add 3000 hotel, split all` / `Ravi paid 800 cab, everyone except Anu`
- `I paid Ravi 500` (records a settlement)
- `balance` · `history` · `undo` · `total` · `help`
- Structured commands always work: `/add 500 lunch`, `/paid Ravi 300`, `/balance`

In a **DM** to the bot:

- `what do I owe overall?` — net across every group
- `balance in Goa Trip` · `add 500 chai to Goa Trip, me and Ravi`
- `remind everyone in Flat 402` — posts a dues nudge in that group
- `call me Sneh` — set your display name

## Setup (10 minutes)

You need: Node 20+, a spare phone number already registered on WhatsApp
(the bot account), and optionally an Anthropic API key for natural language.

```bash
npm install
cp .env.example .env        # paste your ANTHROPIC_API_KEY (optional but recommended)
npm run dev                 # or: npm run build && npm start
```

A QR code prints in the terminal. On the **bot's phone**: WhatsApp →
Linked devices → Link a device → scan it. Once you see `✅ Connected`,
add the bot's number to a group (save it as a contact first) and type `help`.

Auth is persisted in `./data/auth` — you scan once. The ledger lives in
`./data/splix.db` (SQLite). Back that file up and you back up everything.

## Running it 24/7

Any always-on box works — a ₹300/mo VPS, an old laptop, a Raspberry Pi:

```bash
npm run build
npx pm2 start dist/index.js --name splix
npx pm2 save
```

## Testing the core without WhatsApp

```bash
npm test
```

runs the ledger/split-math/name-resolution suite against an in-memory DB.

## Architecture

```
src/
  index.ts            boot + event wiring
  config.ts           env config
  commands.ts         deterministic /command parser (no-LLM fallback)
  wa/connection.ts    Baileys socket, QR login, auto-reconnect
  wa/handler.ts       routing: group vs DM, activation rules, roster sync
  wa/jids.ts          LID/PN jid canonicalization
  ai/parser.ts        Claude tool-use → structured Intent (+ cheap pre-filter)
  core/intents.ts     the Intent contract shared by both parsers
  core/service.ts     executes intents, formats replies
  core/ledger.ts      expenses, splits, settlements, balances (pure TS + SQLite)
  core/simplify.ts    integer-exact split math + min-cash-flow debt simplification
  core/db.ts          schema
```

Design notes:

- **Money is stored as integer paise** — no float drift; splits always sum
  exactly to the total (largest-remainder rounding).
- **The core is transport-agnostic.** `wa/` is a thin adapter; a Telegram
  adapter or the official WhatsApp Business API could be dropped in without
  touching `core/`.
- **LLM spend is minimized**: a keyword pre-filter runs before any API call,
  trivial keywords (`balance`, `undo`, …) short-circuit, and `/commands`
  never hit the LLM. Group chatter that isn't about money never leaves your
  machine.
- **The bot only speaks when spoken to** (mentioned, replied to, `/command`,
  or a message that parses as an actual expense) — it never spams the group.

## Costs

- LLM parsing: Haiku-class model, ~₹0.02–0.05 per parsed message; a typical
  friend group ≈ a few rupees per month. Zero if you run commands-only.
- Hosting: free on hardware you own; else the cheapest VPS you can find.
- WhatsApp: free (unofficial route).

## Roadmap ideas

Receipt-photo OCR (send a bill photo → itemized split), UPI deep links for
one-tap settle-up, recurring expenses (rent/subscriptions), monthly spend
digests, multi-currency trips, a read-only web ledger per group.
