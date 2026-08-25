# Multiple Payers Per Expense — Design

**Status:** approved, ready for an implementation plan
**Date:** 2026-08-25

## Goal

Let one expense record several people who paid it. Today `expenses.payer_jid`
is a single column, so "we each chipped in for the tickets" is unrepresentable.

## Why now

On 2026-08-24 in "Goa Trip", Snehith paid ₹1,087 and Arjun ₹670
toward the same movie tickets, logged as `e40` and `e41`. Arjun asked the bot to
combine them. The agent deleted both, then tried to create the replacement with
`payer: "Snehith Aithu & Arjun Rao"` — the only way it could express two
payers. Name resolution failed, the loop paused to ask who that was, and the
question was never answered. Both originals stayed deleted and no replacement
was written: **₹1,757 of real records lost**, with balances off by ₹585 for one
member.

The missing capability was the trigger. (The reason it cost data — multi-step
agent operations are not atomic — is a separate defect, tracked separately and
deliberately out of scope here.)

## Scope

**In:**
- Several payers on one expense, each with an explicit amount
- Editing payers afterwards via `edit_entry`

**Out:**
- Merging already-logged expenses into one (`e40`/`e41` stay as they are)
- Equal-share payment ("we split the bill 50/50 at the counter") — payers
  always state explicit amounts
- Multiple payers on settlements

## Data model

```sql
CREATE TABLE expense_payers (
  expense_id INTEGER NOT NULL REFERENCES expenses(id),
  user_jid   TEXT    NOT NULL REFERENCES users(jid),
  paid_cents INTEGER NOT NULL,
  PRIMARY KEY (expense_id, user_jid)
);
```

`expenses.payer_jid` is removed. A single-payer expense is the one-row case, so
there is exactly one representation and one code path — no "if payer rows exist,
else fall back", which is the shape that caused the Baileys bug in `986e5f9`.

### The invariant

**`Σ paid_cents = amount_cents`, for every expense, always.**

Enforced in `addExpense` and `editEntry`. Because of it, `balances()` still sums
to exactly zero. Asserted in tests.

### Migration

Runs once inside `openDb`, guarded by `PRAGMA table_info(expenses)` so it is
idempotent, all in one transaction:

1. `INSERT INTO expense_payers (expense_id, user_jid, paid_cents)
    SELECT id, payer_jid, amount_cents FROM expenses`
   — every expense, **including soft-deleted ones**, so `e40`/`e41` stay intact
2. `ALTER TABLE expenses DROP COLUMN payer_jid`

`CREATE TABLE expenses` drops `payer_jid` for fresh databases.

Verified against a replica of the real schema on SQLite 3.53.4 (bundled with
better-sqlite3 v13): `DROP COLUMN` works with the foreign key and the
`idx_expenses_group` index present, inside a transaction, and soft-deleted rows
backfill correctly. No table-rebuild fallback is needed.

Live data to migrate: 41 expenses, 118 splits, 6 groups.

## Ledger API

- `ExpenseRecord.payerJid: string` → `payers: { userJid: string; paidCents: number }[]`
- `addExpense` takes `payers: PayerSpec[]` instead of `payerJid: string`;
  rejects an empty list, a non-positive `paidCents`, or a sum ≠ `amountCents`
- `getExpense` reads the payer rows
- `balances()`: `for (const p of payers) add(p.userJid, p.paidCents)`
- `getEntry` text uses the display helper below

## Edit semantics

Multi-payer introduces a case that cannot arise today: change the amount and the
payments no longer sum to it.

| Edit | Behaviour |
|---|---|
| amount only, **one** payer | that payer now paid the new total; splits rescale proportionally as they do today |
| amount only, **several** payers | **rejected** — ask who paid what now |
| payers given | payment rows replaced wholesale; must sum to the amount (new or existing) |
| amount + payers | the new payers must sum to the new amount |

Payments are deliberately **not** rescaled proportionally across several payers.
It would be cheap to implement — five lines, the same shape as the split
rescale — but it would be dishonest: correcting ₹1,757 to ₹1,857 would silently
record ₹1,148.83 and ₹708.17 as what two people paid, when in reality one of
them paid ₹100 more. Inventing a fact nobody stated is the failure this whole
piece of work exists to stop.

So the multi-payer case asks instead:

> e40 has two payers — tell me what each paid now, e.g. "Snehith 1187, Arjun 670".

Splits still rescale proportionally in every case; only payments are held back,
because a split ratio is a decision the group made while a payment is a fact
about the world.

Rounding drift goes to the largest share, the technique already used for splits.

## Service validation

Order matters — everything that can fail must fail *before* anything is written:

1. resolve the group
2. resolve payer names — an unknown name raises `NameResolutionError`, which
   surfaces as a clarify and writes nothing
3. sum the payments, merging duplicate payers
4. reconcile with the stated total: if the user stated one, the payments must
   sum to it exactly, otherwise reject and show the arithmetic
   (`"those add up to ₹1,687, not ₹1,757"`); if they did not, derive it
5. resolve participants and compute the split
6. write

## Agent tool surface

`add_expense` keeps `payer` for the single-payer case unchanged, so the common
path does not shift under the model, and gains:

```ts
payers?: { name: string; amount: number }[]   // wins when present
```

`edit_entry` gains `newPayers` with the same shape, alongside the existing
`newPayer`. Supplying it replaces the whole payer set.

Precedence, both places: the plural field wins when present. `payers` beats
`payer` on `add_expense`; `newPayers` beats `newPayer` on `edit_entry`. The
singular remains the single-payer shorthand and means a payer set of one, paying
the full amount.

### Safety brakes

`amountOf()` in `src/ai/tools.ts` currently reads `intent.amount`. With a
derived total that would be `undefined` and both brakes would silently skip. It
must instead return the **effective total**: the explicit amount when given,
otherwise the sum of the payer amounts. Both existing brakes — the
`config.maxAmount` ceiling and the unstated-amount confirmation on edits — then
apply unchanged.

The existing rule that the model may never invent an amount extends to payment
amounts.

### Prompt

State that several payers go in `payers` with each person's exact amount, that
the amounts must sum to the total, and that a payment amount is never to be
guessed — if the message does not say who paid what, ask.

## Display

One helper on `Ledger` so every surface agrees rather than four call sites
formatting their own:

- `payerBreakdown()` → `Snehith ₹1,087 + Arjun ₹670` (confirmations)
- `payerNames()` → `Snehith & Arjun`, and `Snehith +2 others` beyond two
  (history, web ledger, delete/undo text)

**Exactly one payer renders exactly as it does today** — no visible change to
existing usage.

## Testing

- multi-payer add; balances still sum to zero
- payments not summing to a stated total → rejected, nothing written
- total derived when not stated
- amount-only edit, one payer: payer follows the new total, splits rescale,
  invariant holds
- amount-only edit, several payers: rejected, nothing written, message names the
  entry and asks what each paid
- `newPayers` replaces the payer set
- duplicate payers merge
- unknown payer name clarifies and writes nothing
- single-payer behaviour unchanged (regression)
- **migration test**: build an old-schema DB, migrate, assert balances identical
  before and after and that soft-deleted rows survive
- agent-level: `add_expense` with `payers`, `edit_entry` with `newPayers`
- web page shows both payers

## Rollout

1. `tar czf` snapshot of `/opt/splix/data`, verified readable, **before**
   anything runs
2. run the migration against a **copy of the real prod DB** in scratch and diff
   the balances — the migration executes at startup, so a failure there keeps
   the service down; it must be proven on real data first
3. deploy normally; tests gate the restart

**Rollback:** restore the `data/` snapshot and redeploy the previous commit.
`./deploy.sh --rollback` returns the code; the snapshot returns the schema.
