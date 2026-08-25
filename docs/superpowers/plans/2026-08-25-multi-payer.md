# Multiple Payers Per Expense — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one expense record several people who paid it, each with an explicit amount, creatable and editable.

**Architecture:** A new `expense_payers` table replaces the single `expenses.payer_jid` column outright — a single-payer expense becomes the one-row case, so there is one representation and no fallback branch. The invariant `Σ paid_cents = amount_cents` is enforced on every write, which keeps balances summing to exactly zero. Task 1 moves the data without changing behaviour; Tasks 2–4 add the capability; Task 5 ships it.

**Tech Stack:** TypeScript (Node 22), better-sqlite3 (SQLite 3.53.4), `tsx` for running `.test.ts` files directly. No test framework — plain `node:assert/strict` scripts, the existing project convention.

**Spec:** `docs/superpowers/specs/2026-08-25-multi-payer-design.md`

## Global Constraints

- **No new npm dependencies.** Everything needed is already present.
- **Tests** are plain `node:assert/strict` scripts named `*.test.ts`, run via `tsx`, wired into the `test` script in `package.json`. Pattern: `src/core/ledger.test.ts`. No Jest/Vitest.
- **Money is integer paise.** Never floats in the ledger.
- **The invariant:** `Σ paid_cents = amount_cents` for every expense, always.
- **A single payer must render exactly as it does today** on every surface — confirmations, history, web ledger, delete/undo text.
- **Nothing is written until every validation has passed.** Name resolution happens before any write, so an unknown name aborts as a clarify with no partial state.
- **The model may never invent an amount** — this now includes payment amounts.
- `ALTER TABLE ... DROP COLUMN` requires SQLite ≥ 3.35; 3.53.4 is bundled and was verified against a replica of the real schema.

---

### Task 1: Move payer data into `expense_payers` — no behaviour change

The lift-and-shift. `payer_jid` is `NOT NULL`, so the schema change and every read/write site must move together or the build breaks. When this task is done the bot behaves **identically** to before; only the storage location changed.

**Files:**
- Modify: `src/core/db.ts` (schema + migration)
- Modify: `src/core/ledger.ts` (`ExpenseRecord`, `addExpense`, `getExpense`, `balances`, `editEntry`, `getEntry`, display helpers)
- Modify: `src/core/service.ts` (call sites + confirmation text)
- Modify: `src/web/server.ts:55` (activity row)
- Create: `src/core/db.test.ts` (migration test)
- Modify: `src/core/ledger.test.ts`, `src/ai/agent.test.ts` (constructor calls)
- Modify: `package.json` (wire in the new test file)

**Interfaces:**
- Produces: `PayerSpec { userJid: string; paidCents: number }`, exported from `src/core/ledger.ts`
- Produces: `ExpenseRecord.payers: PayerSpec[]` (replaces `payerJid: string`)
- Produces: `Ledger.addExpense(opts: { groupJid: string; payers: PayerSpec[]; amountCents: number; description: string; createdBy: string; split: SplitSpec }): ExpenseRecord`
- Produces: `Ledger.payerNames(payers: PayerSpec[]): string` and `Ledger.payerBreakdown(payers: PayerSpec[]): string`
- Produces: `Ledger.editEntry(kind, id, groupJid, changes: { amountCents?: number; description?: string; payers?: PayerSpec[]; split?: SplitSpec; fromJid?: string; toJid?: string }): boolean`

- [ ] **Step 1: Write the failing migration test**

Create `src/core/db.test.ts`:

```typescript
/**
 * Migration test: an OLD-schema database (expenses.payer_jid) must come
 * through openDb() with its payer data intact and balances unchanged.
 * Run: npm test
 */
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";

const dir = mkdtempSync(join(tmpdir(), "splix-migrate-test-"));
const path = join(dir, "old.db");

// Build a database in the PRE-migration shape and put real rows in it.
const old = new Database(path);
old.pragma("journal_mode = WAL");
old.exec(`
  CREATE TABLE users (jid TEXT PRIMARY KEY, push_name TEXT, alias TEXT);
  CREATE TABLE groups (jid TEXT PRIMARY KEY, name TEXT, currency TEXT DEFAULT '₹', created_at INTEGER DEFAULT (unixepoch()));
  CREATE TABLE expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid TEXT NOT NULL REFERENCES groups(jid),
    payer_jid TEXT NOT NULL REFERENCES users(jid),
    amount_cents INTEGER NOT NULL,
    description TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    deleted INTEGER DEFAULT 0
  );
  CREATE INDEX idx_expenses_group ON expenses(group_jid, deleted);
  INSERT INTO users (jid) VALUES ('a@s.whatsapp.net'), ('b@s.whatsapp.net');
  INSERT INTO groups (jid, name) VALUES ('g@g.us', 'Test');
  INSERT INTO expenses (group_jid, payer_jid, amount_cents, description, created_by, deleted)
    VALUES ('g@g.us','a@s.whatsapp.net',120000,'dinner','a@s.whatsapp.net',0),
           ('g@g.us','b@s.whatsapp.net',60000,'cab','b@s.whatsapp.net',1);
`);
old.close();

// Migrating is just opening it.
const db = openDb(path);

const payers = db
  .prepare(`SELECT expense_id, user_jid, paid_cents FROM expense_payers ORDER BY expense_id`)
  .all() as { expense_id: number; user_jid: string; paid_cents: number }[];

assert.equal(payers.length, 2, "every expense must get a payer row");
assert.deepEqual(payers[0], { expense_id: 1, user_jid: "a@s.whatsapp.net", paid_cents: 120000 });
assert.deepEqual(payers[1], { expense_id: 2, user_jid: "b@s.whatsapp.net", paid_cents: 60000 },
  "soft-deleted expenses must migrate too, or undelete would lose the payer");

const cols = (db.prepare(`PRAGMA table_info(expenses)`).all() as { name: string }[]).map((c) => c.name);
assert.ok(!cols.includes("payer_jid"), "the old column must be gone — one representation only");

// Re-opening must be a no-op, not a crash or a double-backfill.
db.close();
const again = openDb(path);
assert.equal(
  (again.prepare(`SELECT COUNT(*) c FROM expense_payers`).get() as { c: number }).c,
  2,
  "migration must be idempotent"
);

console.log("✅ all db migration tests passed");
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx tsx src/core/db.test.ts`
Expected: FAIL — `no such table: expense_payers`.

- [ ] **Step 3: Add the table and the migration to `src/core/db.ts`**

Remove `payer_jid TEXT NOT NULL REFERENCES users(jid),` from `CREATE TABLE expenses`, add the new table to the `db.exec` block:

```sql
CREATE TABLE IF NOT EXISTS expense_payers (
  expense_id INTEGER NOT NULL REFERENCES expenses(id),
  user_jid   TEXT    NOT NULL REFERENCES users(jid),
  paid_cents INTEGER NOT NULL,
  PRIMARY KEY (expense_id, user_jid)
);
```

Then, after the `db.exec(...)` call and before `return db`:

```typescript
  migratePayers(db);
  return db;
}

/**
 * One-time move from expenses.payer_jid to the expense_payers table.
 * Guarded on the column still existing, so it runs exactly once and
 * re-opening a migrated database is a no-op.
 */
function migratePayers(db: Database.Database) {
  const cols = (db.prepare(`PRAGMA table_info(expenses)`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("payer_jid")) return;
  db.transaction(() => {
    // Every expense, deleted ones included — undelete must not lose the payer.
    db.exec(`INSERT INTO expense_payers (expense_id, user_jid, paid_cents)
             SELECT id, payer_jid, amount_cents FROM expenses`);
    db.exec(`ALTER TABLE expenses DROP COLUMN payer_jid`);
  })();
  console.log("[migrate] moved payers into expense_payers");
}
```

- [ ] **Step 4: Run it to verify it passes**

Run: `npx tsx src/core/db.test.ts`
Expected: PASS, prints `✅ all db migration tests passed`.

- [ ] **Step 5: Switch `src/core/ledger.ts` to the new table**

Replace `payerJid` on `ExpenseRecord` and add the spec type:

```typescript
export interface PayerSpec {
  userJid: string;
  paidCents: number;
}

export interface ExpenseRecord {
  id: number;
  payers: PayerSpec[];
  amountCents: number;
  description: string;
  createdAt: number;
  splits: { userJid: string; shareCents: number }[];
}
```

In `addExpense`, take `payers: PayerSpec[]` instead of `payerJid: string`, validate the invariant before writing, and insert the rows:

```typescript
    if (opts.payers.length === 0) throw new Error("An expense needs at least one payer");
    if (opts.payers.some((p) => p.paidCents <= 0)) throw new Error("Every payer must have paid something");
    const paid = opts.payers.reduce((a, p) => a + p.paidCents, 0);
    if (paid !== opts.amountCents)
      throw new Error(`Payments add up to ${paid / 100} but the expense is ${opts.amountCents / 100}`);
```

and inside the existing transaction, after inserting the expense row (drop `payer_jid` from that INSERT):

```typescript
      const payStmt = this.db.prepare(
        `INSERT INTO expense_payers (expense_id, user_jid, paid_cents) VALUES (?, ?, ?)`
      );
      for (const p of opts.payers) payStmt.run(id, p.userJid, p.paidCents);
```

In `getExpense`, drop `payer_jid` from the SELECT and read the payers:

```typescript
    const payers = this.db
      .prepare(`SELECT user_jid, paid_cents FROM expense_payers WHERE expense_id = ?`)
      .all(id) as { user_jid: string; paid_cents: number }[];
```

and return `payers: payers.map((p) => ({ userJid: p.user_jid, paidCents: p.paid_cents }))`.

In `balances`, replace the `SELECT e.id, e.payer_jid, ...` query and the `add(e.payer_jid, e.amount_cents)` line:

```typescript
    const expenses = this.db
      .prepare(`SELECT e.id FROM expenses e WHERE e.group_jid = ? AND e.deleted = 0`)
      .all(groupJid) as { id: number }[];
    const payStmt = this.db.prepare(`SELECT user_jid, paid_cents FROM expense_payers WHERE expense_id = ?`);
    const splitStmt = this.db.prepare(`SELECT user_jid, share_cents FROM expense_splits WHERE expense_id = ?`);
    for (const e of expenses) {
      for (const p of payStmt.all(e.id) as { user_jid: string; paid_cents: number }[])
        add(p.user_jid, p.paid_cents);
      for (const s of splitStmt.all(e.id) as { user_jid: string; share_cents: number }[])
        add(s.user_jid, -s.share_cents);
    }
```

In `editEntry`, replace `payerJid?: string` in the `changes` type with `payers?: PayerSpec[]`, and replace the `UPDATE expenses SET payer_jid` line with a wholesale replacement:

```typescript
        if (changes.payers) {
          const amountCents = changes.amountCents ?? entry.amountCents;
          const paid = changes.payers.reduce((a, p) => a + p.paidCents, 0);
          if (paid !== amountCents)
            throw new Error(`Payments add up to ${paid / 100} but the expense is ${amountCents / 100}`);
          this.db.prepare(`DELETE FROM expense_payers WHERE expense_id = ?`).run(id);
          const ins = this.db.prepare(
            `INSERT INTO expense_payers (expense_id, user_jid, paid_cents) VALUES (?, ?, ?)`
          );
          for (const p of changes.payers) ins.run(id, p.userJid, p.paidCents);
        }
```

- [ ] **Step 6: Add the display helpers to `src/core/ledger.ts`**

Two methods on `Ledger`, so every surface renders payers the same way:

```typescript
  /** "Snehith", "Snehith & Arjun", "Snehith +2 others" — for lists and history. */
  payerNames(payers: PayerSpec[]): string {
    const names = payers.map((p) => this.displayName(p.userJid));
    if (names.length === 0) return "someone";
    if (names.length === 1) return names[0];
    if (names.length === 2) return `${names[0]} & ${names[1]}`;
    return `${names[0]} +${names.length - 1} others`;
  }

  /** "Snehith ₹1,087 + Arjun ₹670" — for confirmations. One payer: just the name. */
  payerBreakdown(payers: PayerSpec[]): string {
    if (payers.length <= 1) return this.payerNames(payers);
    return payers
      .map((p) => `${this.displayName(p.userJid)} ${fmtMoney(p.paidCents)}`)
      .join(" + ");
  }
```

`fmtMoney` lives in `service.ts`, which imports `ledger.ts` — importing it back would be circular. Move `fmtMoney` into `src/core/ledger.ts`, and in `service.ts` replace its definition with a re-export so every existing importer keeps working:

```typescript
export { fmtMoney } from "./ledger.js";
```

In `getEntry`, replace `paid by ${this.displayName(e.payerJid)}` with `paid by ${this.payerNames(e.payers)}`.

- [ ] **Step 7: Update the call sites in `src/core/service.ts` and `src/web/server.ts`**

In `service.ts`, `addExpense` builds a one-element payer list from the resolved payer (both the items path and the normal path):

```typescript
      payers: [{ userJid: payerJid, paidCents: amountCents }],
```

Replace every `this.ledger.displayName(payerJid)` in a confirmation with `this.ledger.payerBreakdown(rec.payers)`, every `this.ledger.displayName(e.payerJid)` in `history` with `this.ledger.payerNames(e.payers)`, and in `editEntry` `paid by ${this.ledger.displayName(rec.payerJid)}` with `paid by ${this.ledger.payerBreakdown(rec.payers)}`.

In `editEntry`, replace `payerJid: intent.payer ? resolve(intent.payer) : undefined` with:

```typescript
      payers: intent.payer ? [{ userJid: resolve(intent.payer), paidCents: rec0.amountCents }] : undefined,
```

where `rec0` is `this.ledger.getExpense(entry.id)!` read before the write.

In `src/web/server.ts:55`, replace `paid by ${name(e.payerJid)}` with `paid by ${esc(ledger.payerNames(e.payers))}`.

- [ ] **Step 8: Update existing tests that construct expenses**

In `src/core/ledger.test.ts` and `src/ai/agent.test.ts`, every `ledger.addExpense({ ... payerJid: X ... })` becomes `payers: [{ userJid: X, paidCents: <the amountCents of that call> }]`. There are 3 in `ledger.test.ts` and 4 in `agent.test.ts`. Add `src/core/db.test.ts` to the `test` script in `package.json`:

```json
"test": "tsx src/core/db.test.ts && tsx src/core/ledger.test.ts && tsx src/ai/agent.test.ts && tsx src/web/server.test.ts",
```

- [ ] **Step 9: Verify nothing changed behaviourally**

Run: `npx tsc --noEmit && npm test`
Expected: all four suites pass. Every assertion about balances, splits and confirmation text is unchanged from before this task — that is the point.

- [ ] **Step 10: Commit**

```bash
git add src/core/db.ts src/core/db.test.ts src/core/ledger.ts src/core/service.ts src/web/server.ts src/core/ledger.test.ts src/ai/agent.test.ts package.json
git commit -m "Move payer data into expense_payers, no behaviour change"
```

---

### Task 2: Record several payers on a new expense

**Files:**
- Modify: `src/core/intents.ts` (`AddExpenseIntent`)
- Modify: `src/core/service.ts` (`addExpense` validation)
- Test: `src/core/ledger.test.ts`

**Interfaces:**
- Consumes: `PayerSpec`, `Ledger.addExpense`, `Ledger.payerBreakdown` from Task 1
- Produces: `AddExpenseIntent.payers?: { name: string; amount: number }[]`
- Produces: `Service.resolvePayers(payers, amount, groupJid, ctx): { payers: PayerSpec[]; amountCents: number }` (private)

- [ ] **Step 1: Write the failing tests**

Append to `src/core/ledger.test.ts`, before the final `console.log`:

```typescript
// --- multi-payer: two people pay one expense ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 1757, description: "odyssey tickets", payer: "me",
      payers: [{ name: "me", amount: 1087 }, { name: "Ravi", amount: 670 }],
      participants: ["me", "Ravi", "Anu"], splitMode: "equal" },
    ctx
  );
  assert.ok(!r.error, `multi-payer add failed: ${r.reply}`);
  const rec = ledger.getExpense(r.txRef!.id)!;
  assert.equal(rec.payers.length, 2);
  const paid = new Map(rec.payers.map((p) => [p.userJid, p.paidCents]));
  assert.equal(paid.get(SNEH), 108700);
  assert.equal(paid.get(RAVI), 67000);
  assert.equal(rec.amountCents, 175700);
  assert.ok(r.reply?.includes("Snehith ₹1,087 + Ravi ₹670"), `breakdown missing: ${r.reply}`);
}

// --- balances still sum to zero with several payers ---
{
  const total = [...ledger.balances(G).values()].reduce((a, b) => a + b, 0);
  assert.equal(total, 0, "balances must sum to zero regardless of payer count");
}

// --- payments that don't match a stated total are rejected outright ---
{
  const before = ledger.history(G, 100).length;
  const r = await service.execute(
    { type: "add_expense", amount: 1757, description: "bad-sum", payer: "me",
      payers: [{ name: "me", amount: 1087 }, { name: "Ravi", amount: 600 }],
      participants: "all", splitMode: "equal" },
    ctx
  );
  assert.ok(r.error, "a mismatched sum must be rejected");
  assert.ok(r.reply?.includes("1,687"), `message should show the arithmetic: ${r.reply}`);
  assert.equal(ledger.history(G, 100).length, before, "nothing may be written");
}

// --- with no stated total, it is derived from the payments ---
{
  const r = await service.execute(
    { type: "add_expense", description: "derived-total", payer: "me",
      payers: [{ name: "me", amount: 100 }, { name: "Ravi", amount: 50 }],
      participants: "all", splitMode: "equal" } as never,
    ctx
  );
  assert.ok(!r.error, `derive failed: ${r.reply}`);
  assert.equal(ledger.getExpense(r.txRef!.id)!.amountCents, 15000);
}

// --- the same person listed twice is summed, not rejected ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 300, description: "dupe-payer", payer: "me",
      payers: [{ name: "me", amount: 100 }, { name: "me", amount: 200 }],
      participants: "all", splitMode: "equal" },
    ctx
  );
  assert.ok(!r.error, `duplicate payers should merge: ${r.reply}`);
  const rec = ledger.getExpense(r.txRef!.id)!;
  assert.equal(rec.payers.length, 1);
  assert.equal(rec.payers[0].paidCents, 30000);
}

// --- an unknown payer name asks, and writes nothing ---
{
  const before = ledger.history(G, 100).length;
  const r = await service.execute(
    { type: "add_expense", amount: 300, description: "unknown-payer", payer: "me",
      payers: [{ name: "me", amount: 100 }, { name: "Zoya", amount: 200 }],
      participants: "all", splitMode: "equal" },
    ctx
  );
  assert.ok(r.clarify, "an unresolvable payer must clarify");
  assert.equal(ledger.history(G, 100).length, before, "nothing may be written on clarify");
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx tsx src/core/ledger.test.ts`
Expected: FAIL on the first one — `rec.payers.length` is 1, because `payers` is ignored.

- [ ] **Step 3: Add `payers` to `AddExpenseIntent`**

In `src/core/intents.ts`, inside `AddExpenseIntent`, and make `amount` optional since it can now be derived:

```typescript
  /**
   * Several people paid this one expense. Wins over `payer` when present.
   * Amounts must sum to `amount`; when `amount` is absent it is derived
   * from them.
   */
  payers?: { name: string; amount: number }[];
```

Change `amount: number;` to `amount?: number;` on `AddExpenseIntent`.

- [ ] **Step 4: Add resolution and validation to `src/core/service.ts`**

A private helper on `Service`:

```typescript
  /**
   * Turn stated payers into resolved payments and settle the total.
   * Every name resolves BEFORE anything is written, so an unknown one
   * aborts the whole expense as a clarify rather than half-applying it.
   */
  private resolvePayers(
    stated: { name: string; amount: number }[],
    statedTotal: number | undefined,
    groupJid: string,
    ctx: ExecContext
  ): { payers: PayerSpec[]; amountCents: number } {
    if (stated.length === 0) throw new Error("Who paid?");
    const byJid = new Map<string, number>();
    for (const p of stated) {
      const cents = toCents(p.amount);
      if (cents <= 0) throw new Error(`${p.name} can't have paid ${fmtMoney(cents)}.`);
      const jid = this.resolve(p.name, groupJid, ctx);
      byJid.set(jid, (byJid.get(jid) ?? 0) + cents); // same person twice → sum
    }
    const payers = [...byJid].map(([userJid, paidCents]) => ({ userJid, paidCents }));
    const paid = payers.reduce((a, p) => a + p.paidCents, 0);
    if (statedTotal !== undefined) {
      const total = toCents(statedTotal);
      if (paid !== total)
        throw new Error(
          `Those payments add up to ${fmtMoney(paid)}, not ${fmtMoney(total)} — which is right?`
        );
      return { payers, amountCents: total };
    }
    return { payers, amountCents: paid };
  }
```

In `addExpense`, replace the payer resolution and `amountCents` derivation. Where it currently does `const payerJid = resolve(intent.payer || "me");`, use:

```typescript
    const multi = intent.payers?.length
      ? this.resolvePayers(intent.payers, intent.amount, group.jid, ctx)
      : undefined;
    const payers: PayerSpec[] = multi
      ? multi.payers
      : [{ userJid: resolve(intent.payer || "me"), paidCents: 0 }]; // filled in below
```

and where `amountCents` is computed, use `const amountCents = multi ? multi.amountCents : toCents(intent.amount!);` then, for the single-payer case, set `payers[0].paidCents = amountCents;` before calling `addExpense`. Pass `payers` through to `this.ledger.addExpense`. Do the same in the `intent.items` branch.

Import `PayerSpec`: `import type { Ledger, SplitSpec, PayerSpec } from "./ledger.js";`

- [ ] **Step 5: Run to verify they pass**

Run: `npx tsx src/core/ledger.test.ts`
Expected: PASS.

- [ ] **Step 6: Run the whole suite**

Run: `npx tsc --noEmit && npm test`
Expected: all four suites pass — single-payer behaviour must be untouched.

- [ ] **Step 7: Commit**

```bash
git add src/core/intents.ts src/core/service.ts src/core/ledger.test.ts
git commit -m "Record several payers on one expense"
```

---

### Task 3: Edit payers on an existing expense

**Files:**
- Modify: `src/core/intents.ts` (`EditEntryIntent`)
- Modify: `src/core/service.ts` (`editEntry`)
- Test: `src/core/ledger.test.ts`

**Interfaces:**
- Consumes: `Service.resolvePayers` from Task 2, `Ledger.editEntry` from Task 1
- Produces: `EditEntryIntent.payers?: { name: string; amount: number }[]`

- [ ] **Step 1: Write the failing tests**

Append to `src/core/ledger.test.ts`:

```typescript
// --- edit_entry: replace the payer set ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 600, description: "repayer-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  assert.equal(ledger.getExpense(id)!.payers.length, 1);
  const e = await service.execute(
    { type: "edit_entry", ref: `e${id}`,
      payers: [{ name: "me", amount: 400 }, { name: "Ravi", amount: 200 }] },
    ctx
  );
  assert.ok(!e.error, `payer edit failed: ${e.reply}`);
  const rec = ledger.getExpense(id)!;
  assert.equal(rec.payers.length, 2);
  const paid = new Map(rec.payers.map((p) => [p.userJid, p.paidCents]));
  assert.equal(paid.get(SNEH), 40000);
  assert.equal(paid.get(RAVI), 20000);
}

// --- new payers must sum to the expense total ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 600, description: "repayer-badsum", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const e = await service.execute(
    { type: "edit_entry", ref: `e${id}`,
      payers: [{ name: "me", amount: 400 }, { name: "Ravi", amount: 100 }] },
    ctx
  );
  assert.ok(e.error, "a mismatched payer sum must be rejected");
  assert.equal(ledger.getExpense(id)!.payers.length, 1, "nothing may change");
}

// --- amount-only edit, ONE payer: they now paid the new total ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 600, description: "single-payer-amount", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const e = await service.execute({ type: "edit_entry", ref: `e${id}`, amount: 800 }, ctx);
  assert.ok(!e.error, `amount edit failed: ${e.reply}`);
  const rec = ledger.getExpense(id)!;
  assert.equal(rec.amountCents, 80000);
  assert.equal(rec.payers[0].paidCents, 80000, "the sole payer follows the new total");
  assert.equal(rec.splits.reduce((a, s) => a + s.shareCents, 0), 80000, "splits still sum exactly");
}

// --- amount-only edit, SEVERAL payers: refused, never guessed ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 600, description: "multi-payer-amount", payer: "me",
      payers: [{ name: "me", amount: 400 }, { name: "Ravi", amount: 200 }],
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const e = await service.execute({ type: "edit_entry", ref: `e${id}`, amount: 800 }, ctx);
  assert.ok(e.error, "must not invent who paid what");
  assert.ok(e.reply?.includes("two payers") || e.reply?.includes("2 payers"),
    `should say why: ${e.reply}`);
  const rec = ledger.getExpense(id)!;
  assert.equal(rec.amountCents, 60000, "nothing may change");
  assert.equal(rec.payers.length, 2);
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx tsx src/core/ledger.test.ts`
Expected: FAIL on the first — `payers` is not a field on `EditEntryIntent` yet, so the edit reports nothing to change.

- [ ] **Step 3: Add `payers` to `EditEntryIntent`**

In `src/core/intents.ts`:

```typescript
  /** Expenses: replace the whole payer set. Must sum to the amount. */
  payers?: { name: string; amount: number }[];
```

- [ ] **Step 4: Handle it in `Service.editEntry`**

Add `intent.payers` to the "nothing to change" guard. Then, before the `this.ledger.editEntry("expense", ...)` call:

```typescript
    const current = this.ledger.getExpense(entry.id)!;
    let payers: PayerSpec[] | undefined;
    if (intent.payers?.length) {
      payers = this.resolvePayers(
        intent.payers,
        intent.amount ?? current.amountCents / 100,
        group.jid,
        ctx
      ).payers;
    } else if (intent.amount && !intent.payers) {
      // The total moved but nobody said who paid what now.
      if (current.payers.length === 1) {
        payers = [{ userJid: current.payers[0].userJid, paidCents: toCents(intent.amount) }];
      } else {
        throw new Error(
          `${tag} has ${current.payers.length} payers — tell me what each paid now, e.g. "${this.ledger.displayName(current.payers[0].userJid)} 1187, ${this.ledger.displayName(current.payers[1].userJid)} 670".`
        );
      }
    } else if (intent.payer) {
      payers = [{ userJid: resolve(intent.payer), paidCents: current.amountCents }];
    }
```

and pass `payers` to `this.ledger.editEntry` in place of the singular-payer field added in Task 1 Step 7.

- [ ] **Step 5: Run to verify they pass**

Run: `npx tsx src/core/ledger.test.ts`
Expected: PASS.

- [ ] **Step 6: Run the whole suite**

Run: `npx tsc --noEmit && npm test`
Expected: all four suites pass.

- [ ] **Step 7: Commit**

```bash
git add src/core/intents.ts src/core/service.ts src/core/ledger.test.ts
git commit -m "Edit the payer set on an existing expense"
```

---

### Task 4: Expose it to the agent

**Files:**
- Modify: `src/ai/tools.ts` (schemas, `buildIntent`, `amountOf`)
- Modify: `src/ai/prompt.ts`
- Test: `src/ai/agent.test.ts`

**Interfaces:**
- Consumes: `AddExpenseIntent.payers` (Task 2), `EditEntryIntent.payers` (Task 3)

- [ ] **Step 1: Write the failing tests**

Append to `src/ai/agent.test.ts`, before the final `console.log`:

```typescript
// ---- 21. multi-payer add through the tool surface ----
{
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "add_expense", input: {
      amount: 1757, description: "odyssey tickets",
      payers: [{ name: "Snehith", amount: 1087 }, { name: "Ravi", amount: 670 }],
      participants: "all", splitMode: "equal" } }]),
    end(),
  ]);
  const res = await runAgent("odyssey tickets 1757, I paid 1087 and ravi paid 670",
    promptCtx, execCtx, deps(mock));
  assert.equal(res?.needsConfirm, undefined, "1757 is stated, so no confirmation is needed");
  const rec = ledger.getExpense(res!.txRef!.id)!;
  assert.equal(rec.payers.length, 2);
  assert.equal(rec.amountCents, 175700);
  assert.ok(res?.reply?.includes("+"), `breakdown should show both payers: ${res?.reply}`);
}

// ---- 22. the safety brake still fires on a DERIVED total ----
// Regression: amountOf() read intent.amount, which is undefined when the
// total comes from the payers — both brakes would have silently skipped.
{
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "add_expense", input: {
      description: "huge-derived", payers: [{ name: "Snehith", amount: 90000 }, { name: "Ravi", amount: 90000 }],
      participants: "all", splitMode: "equal" } }]),
  ]);
  const res = await runAgent("we paid 90000 each", promptCtx, execCtx, deps(mock));
  assert.equal(res?.needsConfirm?.intent.type, "add_expense",
    "a derived total over the ceiling must still ask");
  assert.ok(res?.reply?.includes("unusually large"));
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
}

// ---- 23. editing the payer set through the tool surface ----
{
  const rec = ledger.addExpense({
    groupJid: G, payerJid: SNEH, amountCents: 60000, description: "tool-repayer",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  } as never);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 200 }] } }]),
    end(),
  ]);
  await runAgent("actually snehith paid 400 and ravi 200", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.getExpense(rec.id)!.payers.length, 2);
}
```

In test 23 replace the `addExpense` call with the Task 1 form:
`payers: [{ userJid: SNEH, paidCents: 60000 }]` and drop the `as never`.

- [ ] **Step 2: Run to verify they fail**

Run: `npx tsx src/ai/agent.test.ts`
Expected: FAIL on test 21 — `payers` is not in the tool schema, so `buildIntent` drops it and only one payer is recorded.

- [ ] **Step 3: Add `payers` to the `add_expense` schema**

In `AGENT_TOOLS`, inside `add_expense`'s `properties`:

```typescript
        payers: {
          type: "array",
          description:
            "ONLY when more than one person paid this one expense. One entry per payer with the exact amount THEY paid; the amounts must add up to the total. If a single person paid, omit this and use `payer`. Never guess an amount — if the message doesn't say who paid what, ask.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "The payer, exactly as the user wrote it" },
              amount: { type: "number", description: "What this person paid, in plain currency units" },
            },
            required: ["name", "amount"],
          },
        },
```

and the same block under `edit_entry`'s `properties`, named `newPayers`, described as "the CORRECTED set of payers — replaces all of them".

- [ ] **Step 4: Map them in `buildIntent`**

A shared normalizer beside `normalizeItems`:

```typescript
/** Payer entries from the model: one name + one amount each, all positive. */
function normalizePayers(raw: unknown): { name: string; amount: number }[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: { name: string; amount: number }[] = [];
  for (const p of raw as Record<string, unknown>[]) {
    const amount = num(p?.amount);
    const name = p?.name ? String(p.name).trim() : "";
    if (!amount || !name) return undefined; // one bad entry → distrust all
    out.push({ name, amount });
  }
  return out;
}
```

In `case "add_expense"` add `payers: normalizePayers(a.payers),` and in `case "edit_entry"` add `payers: normalizePayers(a.newPayers),`.

- [ ] **Step 5: Fix `amountOf` to use the effective total**

Otherwise both safety brakes skip whenever the total is derived:

```typescript
function amountOf(intent: Intent): number | undefined {
  switch (intent.type) {
    case "add_expense":
    case "edit_entry":
      // The effective total: what was stated, else what the payers add up to.
      return intent.amount ?? intent.payers?.reduce((a, p) => a + p.amount, 0);
    case "settle":
      return intent.amount;
    default:
      return undefined;
  }
}
```

- [ ] **Step 6: Run to verify they pass**

Run: `npx tsx src/ai/agent.test.ts`
Expected: PASS.

- [ ] **Step 7: Teach the model when to use it**

In `src/ai/prompt.ts`, after the payer rule:

```
- Several people paying ONE expense ("I paid 1087 and arjun paid 670 for the tickets") → ONE add_expense with `payers`, one entry per person with the exact amount they paid. The amounts must add up to the total. Never guess what someone paid — if the message doesn't say, ask. Correcting who paid what → edit_entry with newPayers (it replaces the whole set).
```

- [ ] **Step 8: Run the whole suite**

Run: `npx tsc --noEmit && npm test`
Expected: all four suites pass.

- [ ] **Step 9: Commit**

```bash
git add src/ai/tools.ts src/ai/prompt.ts src/ai/agent.test.ts
git commit -m "Expose multiple payers to the agent"
```

---

### Task 5: Rehearse the migration, then ship it

The migration runs at startup, so a failure would keep the service down. It gets proven against real data before it is allowed near production.

**Files:** none — this is a release procedure.

- [ ] **Step 1: Take a fresh verified backup**

```bash
TS=$(date +%Y%m%d-%H%M%S); mkdir -p /root/backups
sqlite3 /opt/splix/data/splix.db ".backup '/root/backups/splix-$TS.db'"
tar czf /root/backups/splix-auth-$TS.tgz -C /opt/splix/data auth
git -C /opt/splix rev-parse HEAD > /root/backups/splix-commit-$TS.txt
sqlite3 /root/backups/splix-$TS.db "PRAGMA integrity_check;"   # expect: ok
```

- [ ] **Step 2: Rehearse on a copy of the real database**

```bash
cp /root/backups/splix-$TS.db /tmp/rehearse.db
# balances BEFORE, straight from the old schema
sqlite3 /tmp/rehearse.db "WITH paid AS (SELECT group_jid g, payer_jid j, SUM(amount_cents) c FROM expenses WHERE deleted=0 GROUP BY 1,2), owed AS (SELECT e.group_jid g, s.user_jid j, SUM(s.share_cents) c FROM expense_splits s JOIN expenses e ON e.id=s.expense_id WHERE e.deleted=0 GROUP BY 1,2) SELECT x.g,x.j,COALESCE(p.c,0)-COALESCE(o.c,0) FROM (SELECT g,j FROM paid UNION SELECT g,j FROM owed) x LEFT JOIN paid p ON p.g=x.g AND p.j=x.j LEFT JOIN owed o ON o.g=x.g AND o.j=x.j ORDER BY 1,2;" > /tmp/before.txt
SPLIX_DB=/tmp/rehearse.db npx tsx -e 'import("./src/core/db.js").then(m => m.openDb("/tmp/rehearse.db"))'
# balances AFTER, from the new schema
sqlite3 /tmp/rehearse.db "WITH paid AS (SELECT e.group_jid g, p.user_jid j, SUM(p.paid_cents) c FROM expense_payers p JOIN expenses e ON e.id=p.expense_id WHERE e.deleted=0 GROUP BY 1,2), owed AS (SELECT e.group_jid g, s.user_jid j, SUM(s.share_cents) c FROM expense_splits s JOIN expenses e ON e.id=s.expense_id WHERE e.deleted=0 GROUP BY 1,2) SELECT x.g,x.j,COALESCE(p.c,0)-COALESCE(o.c,0) FROM (SELECT g,j FROM paid UNION SELECT g,j FROM owed) x LEFT JOIN paid p ON p.g=x.g AND p.j=x.j LEFT JOIN owed o ON o.g=x.g AND o.j=x.j ORDER BY 1,2;" > /tmp/after.txt
diff /tmp/before.txt /tmp/after.txt && echo "IDENTICAL — migration preserves every balance"
```

Expected: `IDENTICAL`. If it differs, **stop** — do not deploy.

- [ ] **Step 3: Confirm the row counts survived**

```bash
sqlite3 /tmp/rehearse.db "SELECT (SELECT COUNT(*) FROM expenses) AS expenses, (SELECT COUNT(*) FROM expense_payers) AS payers;"
```

Expected: both 41 — one payer row per expense, deleted ones included.

- [ ] **Step 4: Deploy**

```bash
cd /root/splix-whatsapp && git push origin main
/root/splix-whatsapp/deploy.sh
```

Expected: tests pass, service restarts, health check reports `WhatsApp session reconnected`.

- [ ] **Step 5: Verify production came through it**

```bash
journalctl -u splix -n 30 --no-pager | grep -E "migrate|Connected|Error"
sqlite3 /opt/splix/data/splix.db "SELECT COUNT(*) FROM expense_payers;"
```

Expected: the `[migrate]` line appears exactly once, the session reconnects, and the count is 41.

- [ ] **Step 6: Report, and hand back for a live test**

The user re-adds the movie tickets as one two-payer expense to confirm it end-to-end.

---

## Self-Review

**Spec coverage:**
- `expense_payers` table + migration + `DROP COLUMN` → Task 1 ✅
- Invariant `Σ paid = amount` enforced on write → Task 1 (add), Task 1/3 (edit) ✅
- `ExpenseRecord.payers`, `balances()` summing payer rows → Task 1 ✅
- Edit semantics table (1 payer follows total; several are refused) → Task 3 ✅
- Service validation order, duplicates merged, derive vs validate → Task 2 ✅
- Agent surface `payers` / `newPayers`, plural beats singular → Task 4 ✅
- `amountOf()` effective total so both brakes keep working → Task 4 Step 5 ✅
- Display helpers, single payer unchanged → Task 1 Steps 6–7 ✅
- Migration test, balances identical before/after → Task 1 Step 1, Task 5 Step 2 ✅
- Rollout: backup, rehearse on a prod copy, deploy → Task 5 ✅
- Out of scope (merging, equal-share, multi-payer settlements) → no tasks, correctly ✅

**Placeholder scan:** no TBD/TODO; every code step carries literal code, every command is runnable.

**Type consistency:** `PayerSpec { userJid, paidCents }` is the ledger-side shape throughout; the intent-side shape is `{ name, amount }` and is converted only in `Service.resolvePayers`. `payerNames`/`payerBreakdown` are named identically in Tasks 1, 2 and 3. Tool fields are `payers` on `add_expense` and `newPayers` on `edit_entry`, matching `buildIntent` in Task 4 Step 4.
