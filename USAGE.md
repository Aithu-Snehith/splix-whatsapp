# Splix — Usage Guide

Add the bot's number to any WhatsApp group.

**One rule: mention the bot.** In a group, Splix only acts when you **@mention it**,
**reply to one of its messages**, or start your message with its name
(`Splix, balance`). Everything else in the chat is ignored — it never guesses.
After the mention, just talk normally — no syntax to learn.

In **DMs** there's nothing to mention — every message is for the bot.

## Logging expenses (plain language)

| You type | What happens |
|---|---|
| `paid 1840 for dinner` | Split equally among the whole group, you paid |
| `paid 1200 for cab, everyone except Anu` | Whole group minus Anu |
| `spent 600 on chai, split with Ravi` | Just you and Ravi |
| `Ravi paid 2000 for the hotel` | Log an expense someone else paid |
| `paid 900 for tickets — 300 each Ravi, Anu, me` | Exact amounts |

## Bill photos 📸

Snap the bill, attach it with a caption mentioning the bot:

| You send | What happens |
|---|---|
| 📷 + `@Splix split this among us` | Reads the grand total, splits equally |
| 📷 + `@Splix split this — drinks only me & Ravi` | Item-aware: drinks → you two, rest shared, taxes proportional |
| Reply `@Splix split this with everyone` to an earlier bill photo | Same, for a photo already in the chat |

The confirmation shows what it read (total + allocation line 📋) — **check it**.
Wrong reading? Reply "wrong" to delete, or "it was 1840" to correct. The bot
reads the bill; all math is computed exactly, to the paisa.

## Settling up

| You type | What happens |
|---|---|
| `I paid Ravi 500` / `settled with Ravi` | Records a repayment (not a shared expense) |
| `balance` / `who owes what` / `hisab` | Balances + the simplest way to settle |
| `remind` | Posts a dues reminder in the group |

## Names & nicknames

Use whatever you call people — short forms and nicknames are fine.
- If it's obvious ("sneh" → Snehith), the bot just proceeds.
- If it's not sure, it asks: *"🤔 I don't know 'arjun' yet — who do you mean?"*
  Reply with the name (or @mention) — it **learns the nickname** and completes
  your original request in one go. Next time it's instant.
- `call me <name>` sets what the bot calls **you**.

## Reading the bot's signals (group chats)

| Signal | Meaning |
|---|---|
| 👀 reaction | Picked your message up, thinking |
| ✅ reaction + reply | Done — logged/answered |
| 🤔 reaction | It's asking you something (see its reply) |
| No reaction, no reply | You didn't mention it — it stayed out of the chat |

**A mentioned message always gets a response** — if it can't parse you, it says so.

> Optional: set `SPLIX_AUTO_CAPTURE=1` in `.env` to also watch un-mentioned
> messages for expenses (the old behavior — convenient but less predictable).

## Web ledger 📊

Say `dashboard` (or `web ledger`) — the bot shares a **read-only live web page**
for the group: balances, settle plan, full activity. Anyone with the link can
view it; say `new link` to invalidate a leaked link. All edits still happen in chat.
The page also has a **Changes** section showing who changed what (edits, deletes, DM changes).

## Photos and notes on an entry

- Reply to any ✅ / 🤝 confirmation with a **photo** (a bill, a UPI screenshot) — it's kept on that entry. A caption becomes the photo's note.
- Reply with **`note: paid with Anu's card`**, or say **`note e42: split excludes drinks`** anywhere.
- A bill photo you log an expense from is kept automatically.
- Reply **wrong** to the bot's 📎 / 🗒️ message to remove that photo or note. The expense stays.
- Works from a DM too (the group gets a 📝 note).
- Images only (JPEG/PNG/WebP), up to 5 MB, 10 photos per entry.
- On the web ledger, tap any entry to see its split, payers, notes, photos and history.

## Drafts: check before it's recorded

When an expense isn't straightforward — read from a bill photo, a total the bot worked out, an item-wise or tax split, an uneven split, several payers, or wording it had to interpret — the bot shows a **draft** first:

    📝 Check this before I record it:
    *Dinner* ₹2,412 · paid by Ravi
    Split equally: Ravi, Anu, Sneh (₹804 each)
    Reply *yes* to record, *no* to drop, or tell me what to change.

- **yes** records exactly what's shown. **no** drops it.
- Anything else ("Anu wasn't there", "make it 2,000") revises it and shows a new draft.
- Only the person who sent the message can answer. Drafts expire after 10 minutes.
- In groups, an un-addressed reply only confirms with yes / yeah / yep / yup / haan / confirm; looser words like "ok" or "sure" count only when replying to the bot or mentioning it (or in a DM).
- Simple expenses (one payer, equal split, amount you typed) still record instantly.

## Other things it understands

`history` · `undo` (removes the last expense) · `changes` / `audit` · `total` / `stats` · `help`

## DM the bot directly

- `what do I owe overall?` — net position across all your groups
- `balance in Goa Trip` — any group's balances, privately
- `paid 500 for snacks in Flat 402` — log remotely into a group
- Reply to any of my confirmations to fix or undo that entry
- `call Ravi bhai in Goa Trip` — teach a nickname
- `my groups` — list groups it shares with you
- `remind everyone in Flat 402` — nudge a group from DM
- `changes` / `audit` — see who changed what in a group's ledger
- Changes you make from a DM are announced in that group with a 📝 note

## Fallback commands (work even without AI)

`/add 500 lunch @Ravi @Anu` · `/paid Ravi 300` · `/balance` · `/history` · `/undo` · `/help`
