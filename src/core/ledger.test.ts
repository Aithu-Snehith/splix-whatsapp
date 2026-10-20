/**
 * Unit tests for the transport-agnostic core. Run: npm test
 * Uses an in-memory SQLite DB; no WhatsApp or AI involved.
 */
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { openDb } from "./db.js";
import { Ledger, type ExpenseSnap, type SettlementSnap } from "./ledger.js";
import { Service } from "./service.js";
import { equalShares, weightedShares, simplifyDebts } from "./simplify.js";
import { resolvePerson, NameResolutionError } from "./names.js";
import { unlinkSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "splix-test-"));
const db = openDb(join(dir, "test.db"));
const ledger = new Ledger(db);
const service = new Service(ledger);

const G = "1111-2222@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const ANU = "919000000003@s.whatsapp.net";
const BY = { jid: SNEH, via: "group" } as const;

ledger.upsertGroup(G, "Goa Trip");
ledger.upsertUser(SNEH, "Snehith");
ledger.upsertUser(RAVI, "Ravi");
ledger.upsertUser(ANU, "Anu");
ledger.syncMembers(G, [SNEH, RAVI, ANU]);

// --- share math ---
assert.deepEqual(equalShares(100, 3), [34, 33, 33]);
assert.equal(equalShares(100, 3).reduce((a, b) => a + b), 100);
assert.deepEqual(weightedShares(1000, [1, 1, 2]), [250, 250, 500]);
assert.equal(weightedShares(1001, [3, 3, 3]).reduce((a, b) => a + b), 1001);

// --- name resolution ---
assert.equal(resolvePerson("me", SNEH, ledger.members(G)), SNEH);
assert.equal(resolvePerson("ravi", SNEH, ledger.members(G)), RAVI);
assert.equal(resolvePerson("An", SNEH, ledger.members(G)), ANU);
assert.equal(resolvePerson("@919000000002", SNEH, ledger.members(G)), RAVI);
assert.throws(() => resolvePerson("Zoya", SNEH, ledger.members(G)), NameResolutionError);
// A WhatsApp name with no letters or digits (".", "🙂") must still resolve to its owner,
// by exact name or learned nickname, without matching names that merely contain the punctuation.
{
  const DOT = "919000000009@s.whatsapp.net";
  const roster = [...ledger.members(G), { jid: DOT, name: "." }, { jid: "919000000010@s.whatsapp.net", name: "Dr. Rao" }];
  assert.equal(resolvePerson(".", SNEH, roster), DOT);
  assert.equal(resolvePerson("“.”", SNEH, roster), DOT, "smart quotes around the name");
  assert.equal(resolvePerson("🙂", SNEH, [...roster, { jid: "919000000011@s.whatsapp.net", name: "🙂" }]), "919000000011@s.whatsapp.net");
  assert.equal(resolvePerson("dot", SNEH, roster, [], [{ nickname: "dot", jid: DOT }]), DOT);
  assert.throws(() => resolvePerson("..", SNEH, roster), NameResolutionError);
}

// --- expenses & balances ---
// Sneh pays 1200 dinner, split all 3 → Ravi/Anu owe 400 each
ledger.addExpense({
  groupJid: G, payers: [{ userJid: SNEH, paidCents: 120000 }], amountCents: 120000, description: "dinner",
  createdBy: SNEH, split: { participants: [SNEH, RAVI, ANU], mode: "equal" },
}, BY);
let bal = ledger.balances(G);
assert.equal(bal.get(SNEH), 80000);
assert.equal(bal.get(RAVI), -40000);
assert.equal(bal.get(ANU), -40000);
assert.equal([...bal.values()].reduce((a, b) => a + b), 0);

// Ravi pays 600 cab for Ravi+Anu only
ledger.addExpense({
  groupJid: G, payers: [{ userJid: RAVI, paidCents: 60000 }], amountCents: 60000, description: "cab",
  createdBy: ANU, split: { participants: [RAVI, ANU], mode: "equal" },
}, BY);
bal = ledger.balances(G);
assert.equal(bal.get(SNEH), 80000);
assert.equal(bal.get(RAVI), -10000);
assert.equal(bal.get(ANU), -70000);

// settlement: Anu pays Sneh 700
ledger.addSettlement({ groupJid: G, fromJid: ANU, toJid: SNEH, amountCents: 70000 }, BY);
bal = ledger.balances(G);
assert.equal(bal.get(SNEH), 10000);
assert.equal(bal.get(ANU), 0);

// simplification settles exactly
const plan = simplifyDebts(bal);
assert.deepEqual(plan, [{ from: RAVI, to: SNEH, amountCents: 10000 }]);

// undo removes the cab expense
const undone = ledger.undoLastExpense(G, BY);
assert.equal(undone?.description, "cab");
bal = ledger.balances(G);
assert.equal(bal.get(RAVI), -40000 + 0); // back to owing 400 from dinner
assert.equal([...bal.values()].reduce((a, b) => a + b), 0);

// exact split must sum
assert.throws(() =>
  ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 1000 }], amountCents: 1000, description: "bad",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "exact", values: [400, 500] },
  }, BY)
);

// --- service layer end-to-end (group message) ---
const ctx = { chatJid: G, isGroup: true, senderJid: SNEH, mentionedJids: [] };
const r1 = await service.execute(
  {
    type: "add_expense", amount: 300, description: "chai", payer: "me",
    participants: "all", exclude: ["Anu"], splitMode: "equal",
  },
  ctx
);
assert.ok(r1.reply?.includes("chai"), "expense reply mentions description");
// Binding plan constraint: single-payer confirmation text must stay byte-identical.
// Everything else in this suite uses .includes(), which would sail through a
// wording change — pin the exact first line so a drift here is caught.
assert.equal(
  r1.reply?.split("\n")[0],
  "✅ *chai* — ₹300, paid by Snehith",
  "single-payer confirmation wording must not drift"
);
bal = ledger.balances(G);
assert.equal(bal.get(ANU), 30000, "Anu excluded from chai (unchanged at +300 after her settlement)");

const r2 = await service.execute({ type: "balance" }, ctx);
assert.ok(r2.reply?.includes("Simplest way to settle"));

// DM overall view
const r3 = await service.execute(
  { type: "overall" },
  { chatJid: SNEH, isGroup: false, senderJid: SNEH, mentionedJids: [] }
);
assert.ok(r3.reply?.includes("Goa Trip"));

// DM with group name targeting
const r4 = await service.execute(
  { type: "balance", groupName: "goa" },
  { chatJid: RAVI, isGroup: false, senderJid: RAVI, mentionedJids: [] }
);
assert.ok(r4.reply?.includes("Goa Trip") || r4.reply?.includes("owes"));

// --- edit_entry: changing WHO shares recomputes the split ---
// This is the "shouldn't split this / snehith owes full" case that the bot
// previously faked by writing the request into the description text.
{
  const r = await service.execute(
    { type: "add_expense", amount: 900, description: "resplit-test", payer: "me",
      participants: ["me", "Ravi", "Anu"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  assert.equal(ledger.getExpense(id)!.splits.length, 3);

  const e = await service.execute({ type: "edit_entry", ref: `e${id}`, participants: ["Snehith"] }, ctx);
  assert.ok(!e.error, `edit failed: ${e.reply}`);
  const after = ledger.getExpense(id)!;
  assert.equal(after.splits.length, 1, "only the named person should share it now");
  assert.equal(after.splits[0].userJid, SNEH);
  assert.equal(after.splits[0].shareCents, 90000, "the whole amount falls on them");
  assert.equal(after.amountCents, 90000, "the total must not change");
}

// --- edit_entry: correcting the payer ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 100, description: "payer-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  assert.equal(ledger.getExpense(id)!.payers[0].userJid, SNEH);
  const e = await service.execute({ type: "edit_entry", ref: `e${id}`, payer: "Ravi" }, ctx);
  assert.ok(!e.error, `edit failed: ${e.reply}`);
  assert.equal(ledger.getExpense(id)!.payers[0].userJid, RAVI, "payer must move to Ravi");
}

// --- edit_entry: switching to exact per-person amounts ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 1000, description: "exact-edit-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const e = await service.execute(
    { type: "edit_entry", ref: `e${id}`, participants: ["me", "Ravi"], splitMode: "exact", values: [700, 300] },
    ctx
  );
  assert.ok(!e.error, `edit failed: ${e.reply}`);
  const by = new Map(ledger.getExpense(id)!.splits.map((s) => [s.userJid, s.shareCents]));
  assert.equal(by.get(SNEH), 70000);
  assert.equal(by.get(RAVI), 30000);
}

// --- edit_entry: an amount-only correction still rescales proportionally ---
// Regression guard: adding re-split support must not break the common repair path.
{
  const r = await service.execute(
    { type: "add_expense", amount: 1000, description: "rescale-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "exact", values: [700, 300] },
    ctx
  );
  const id = r.txRef!.id;
  const e = await service.execute({ type: "edit_entry", ref: `e${id}`, amount: 100 }, ctx);
  assert.ok(!e.error, `edit failed: ${e.reply}`);
  const after = ledger.getExpense(id)!;
  const by = new Map(after.splits.map((s) => [s.userJid, s.shareCents]));
  assert.equal(after.amountCents, 10000);
  assert.equal(by.get(SNEH), 7000, "the 70/30 ratio must survive an amount-only correction");
  assert.equal(by.get(RAVI), 3000);
  // Regression guard for CRITICAL 1: the payer row must rescale with the
  // amount too, or Σ paid_cents drifts from amount_cents and balances stop
  // summing to zero.
  assert.equal(after.payers.length, 1);
  assert.equal(after.payers[0].userJid, SNEH);
  assert.equal(
    after.payers[0].paidCents,
    10000,
    "the payer's paidCents must rescale with an amount-only correction, not stay stale"
  );
  assert.equal(
    [...ledger.balances(G).values()].reduce((a, b) => a + b, 0),
    0,
    "balances must always sum to zero"
  );
}

// --- edit_entry: changing payer AND amount together in one edit ---
// Regression guard for CRITICAL 2: service.ts used to pass the PRE-edit
// amount as the new payer's paidCents, which ledger.editEntry then validated
// against the POST-edit amount — a combined correction that used to work
// (independent columns) started throwing after the move to expense_payers.
{
  const r = await service.execute(
    { type: "add_expense", amount: 100, description: "payer-amount-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const e = await service.execute(
    { type: "edit_entry", ref: `e${id}`, payer: "Ravi", amount: 500 },
    ctx
  );
  assert.ok(!e.error, `edit failed: ${e.reply}`);
  const after = ledger.getExpense(id)!;
  assert.equal(after.amountCents, 50000, "amount must update");
  assert.equal(after.payers.length, 1);
  assert.equal(after.payers[0].userJid, RAVI, "payer must move to Ravi");
  assert.equal(
    after.payers[0].paidCents,
    50000,
    "the new payer's paidCents must match the NEW amount, not the old one"
  );
  assert.equal(
    [...ledger.balances(G).values()].reduce((a, b) => a + b, 0),
    0,
    "balances must always sum to zero"
  );
}

// --- edit_entry: amount-only rescale must never drive a payer's paidCents
// to zero or below (drift-to-largest has no floor otherwise) ---
{
  const QUAD = "919000000004@s.whatsapp.net";
  ledger.upsertUser(QUAD, "Quad");
  const rec = ledger.addExpense({
    groupJid: G,
    payers: [
      { userJid: SNEH, paidCents: 1000 },
      { userJid: RAVI, paidCents: 1000 },
      { userJid: ANU, paidCents: 1000 },
      { userJid: QUAD, paidCents: 1000 },
    ],
    amountCents: 4000,
    description: "four-payer-shrink-test",
    createdBy: SNEH,
    split: { participants: [SNEH, RAVI, ANU, QUAD], mode: "equal" },
  }, BY);
  assert.throws(
    () => ledger.editEntry("expense", rec.id, G, { amountCents: 2 }, BY),
    /too small/,
    "shrinking 4000 -> 2 across 4 payers must be rejected, not silently drive a payer's paidCents to zero/negative"
  );
  const after = ledger.getExpense(rec.id)!;
  assert.equal(after.amountCents, 4000, "amount must be unchanged after a rejected edit");
  assert.deepEqual(
    after.payers.map((p) => p.paidCents).sort((a, b) => a - b),
    [1000, 1000, 1000, 1000],
    "payer rows must be unchanged after a rejected edit — the throw must roll back the transaction"
  );
}

// --- edit_entry: amount-only rescale must never drive a split share negative ---
// (Zero IS allowed — see the "legitimate tiny expense" test below — only
// negative money is the problem.)
{
  const QUAD = "919000000004@s.whatsapp.net";
  const rec = ledger.addExpense({
    groupJid: G,
    payers: [{ userJid: SNEH, paidCents: 4000 }],
    amountCents: 4000,
    description: "four-way-split-shrink-test",
    createdBy: SNEH,
    split: { participants: [SNEH, RAVI, ANU, QUAD], mode: "equal" },
  }, BY);
  assert.throws(
    () => ledger.editEntry("expense", rec.id, G, { amountCents: 2 }, BY),
    /too small/,
    "shrinking 4000 -> 2 across 4 participants must be rejected rather than producing a negative share"
  );
  const after = ledger.getExpense(rec.id)!;
  assert.equal(after.amountCents, 4000, "amount must be unchanged after a rejected edit");
  assert.deepEqual(
    after.splits.map((s) => s.shareCents).sort((a, b) => a - b),
    [1000, 1000, 1000, 1000],
    "split rows must be unchanged after a rejected edit — the throw must roll back the transaction"
  );
}

// --- a legitimate tiny expense (zero shares) must still be allowed ---
// Guard-rail on the guard above: equalShares itself produces zeros when the
// total is smaller than the participant count, and that must stay legal.
{
  const QUAD = "919000000004@s.whatsapp.net";
  assert.deepEqual(equalShares(2, 4), [1, 1, 0, 0], "sanity: 2 paise across 4 people yields real zero shares");
  const rec = ledger.addExpense({
    groupJid: G,
    payers: [{ userJid: SNEH, paidCents: 2 }],
    amountCents: 2,
    description: "tiny-expense-test",
    createdBy: SNEH,
    split: { participants: [SNEH, RAVI, ANU, QUAD], mode: "equal" },
  }, BY);
  const by = new Map(rec.splits.map((s) => [s.userJid, s.shareCents]));
  assert.equal(by.get(SNEH), 1);
  assert.equal(by.get(RAVI), 1);
  assert.equal(by.get(ANU), 0);
  assert.equal(by.get(QUAD), 0);
}

// --- edit_entry: correcting who paid whom on a settlement ---
{
  const r = await service.execute({ type: "settle", amount: 50, from: "me", to: "Ravi" }, ctx);
  const id = r.txRef!.id;
  const e = await service.execute({ type: "edit_entry", ref: `s${id}`, from: "Anu", to: "Ravi" }, ctx);
  assert.ok(!e.error, `edit failed: ${e.reply}`);
  assert.equal(ledger.getSettlement(id)!.fromJid, ANU, "settlement payer must move to Anu");
}

// --- edit_entry: a settlement can't be edited into paying yourself ---
// Editing from/to is new, so this hole is new too: addSettlement already guards it.
{
  const r = await service.execute({ type: "settle", amount: 20, from: "me", to: "Ravi" }, ctx);
  const id = r.txRef!.id;
  const e = await service.execute({ type: "edit_entry", ref: `s${id}`, from: "Ravi" }, ctx);
  assert.ok(e.error, "a self-settlement must be rejected");
  assert.equal(ledger.getSettlement(id)!.fromJid, SNEH, "nothing may change on a rejected edit");
}

// --- edit_entry: an unknown name asks instead of guessing, and changes nothing ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 100, description: "clarify-edit-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const before = JSON.stringify(ledger.getExpense(id)!.splits);
  const e = await service.execute({ type: "edit_entry", ref: `e${id}`, participants: ["Zoya"] }, ctx);
  assert.ok(e.clarify, "an unresolvable name must ask, not guess");
  assert.equal(JSON.stringify(ledger.getExpense(id)!.splits), before, "nothing may change on clarify");
}

// --- every ledger write logs, on EVERY path ---
// Regression: writes made through the handler's "yes" confirmation path returned
// before any logging, so two real prod writes left no trace at all. Logging lives
// in Service.execute precisely because every path funnels through it.
{
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await service.execute(
      { type: "add_expense", amount: 250, description: "logged-write", payer: "me",
        participants: "all", splitMode: "equal" },
      ctx
    );
  } finally {
    console.log = realLog;
  }
  const write = lines.find((l) => l.startsWith("[write]"));
  assert.ok(write, `a write must always log; captured: ${JSON.stringify(lines)}`);
  assert.ok(write.includes("logged-write"), `log should name the entry: ${write}`);
  assert.ok(/\be\d+\b/.test(write), `log should carry the ledger ref: ${write}`);
}

// reads stay quiet — the log is a write audit trail, not general chatter
{
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    await service.execute({ type: "balance" }, ctx);
  } finally {
    console.log = realLog;
  }
  assert.equal(lines.filter((l) => l.startsWith("[write]")).length, 0, "reads must not log writes");
}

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
  assert.equal(rec.payers[0].userJid, SNEH, "the larger payer must come first");
}

// --- M1: payer breakdown must render in descending paid_cents order, not
// insertion order or JID order. Stated payer order is Ravi, Snehith, Anu
// (also their insertion order into expense_payers); JIDs sort ascending
// Snehith < Ravi < Anu; but paid_cents descending is Anu > Ravi > Snehith —
// the reverse of both. The test above alone can't prove getExpense's ORDER
// BY works, because there SNEH happens to both pay the most AND sort first
// by JID; this one can't pass by either coincidence. ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 1000, description: "order-sensitive-payers-test", payer: "me",
      payers: [{ name: "Ravi", amount: 300 }, { name: "me", amount: 200 }, { name: "Anu", amount: 500 }],
      participants: ["me", "Ravi", "Anu"], splitMode: "equal" },
    ctx
  );
  assert.ok(!r.error, `order-sensitive multi-payer add failed: ${r.reply}`);
  const rec = ledger.getExpense(r.txRef!.id)!;
  assert.deepEqual(
    rec.payers.map((p) => p.userJid),
    [ANU, RAVI, SNEH],
    "getExpense must return payers sorted by paid_cents DESC, not insertion or JID order"
  );
  assert.ok(
    r.reply?.includes("Anu ₹500 + Ravi ₹300 + Snehith ₹200"),
    `breakdown must render largest-payer-first: ${r.reply}`
  );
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

// --- audit log carries the amount even when it was derived, not stated ---
{
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  let r: Awaited<ReturnType<typeof service.execute>>;
  try {
    r = await service.execute(
      { type: "add_expense", description: "derived-log-test", payer: "me",
        payers: [{ name: "me", amount: 100 }, { name: "Ravi", amount: 50 }],
        participants: "all", splitMode: "equal" } as never,
      ctx
    );
  } finally {
    console.log = realLog;
  }
  assert.ok(!r.error, `derived add failed: ${r.reply}`);
  const write = lines.find((l) => l.startsWith("[write]"));
  assert.ok(write, `a write must always log; captured: ${JSON.stringify(lines)}`);
  assert.ok(write.includes("₹150"), `the derived total must appear in the audit line: ${write}`);
}

// --- a payer stated with a non-positive amount is rejected, and writes nothing ---
{
  const before = ledger.history(G, 100).length;
  const rZero = await service.execute(
    { type: "add_expense", amount: 100, description: "zero-payer", payer: "me",
      payers: [{ name: "me", amount: 0 }, { name: "Ravi", amount: 100 }],
      participants: "all", splitMode: "equal" },
    ctx
  );
  assert.ok(rZero.error, "a zero-amount payer must be rejected");
  assert.equal(ledger.history(G, 100).length, before, "nothing may be written for a zero-amount payer");

  const rNeg = await service.execute(
    { type: "add_expense", amount: 100, description: "negative-payer", payer: "me",
      payers: [{ name: "me", amount: -50 }, { name: "Ravi", amount: 150 }],
      participants: "all", splitMode: "equal" },
    ctx
  );
  assert.ok(rNeg.error, "a negative-amount payer must be rejected");
  assert.equal(ledger.history(G, 100).length, before, "nothing may be written for a negative-amount payer");
}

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

// --- edit_entry: payer moves AND amount changes together, with several
// existing payers — the new payer set must end up owing the new total, not
// the amount silently changing while the old (now-stale) payer stays. ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 600, description: "payer-and-amount-multi", payer: "me",
      payers: [{ name: "me", amount: 400 }, { name: "Ravi", amount: 200 }],
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const e = await service.execute(
    { type: "edit_entry", ref: `e${id}`, payer: "Anu", amount: 500 },
    ctx
  );
  assert.ok(!e.error, `combined payer+amount edit failed: ${e.reply}`);
  const rec = ledger.getExpense(id)!;
  assert.equal(rec.amountCents, 50000, "amount must update");
  assert.equal(rec.payers.length, 1, "the stated single payer replaces the whole old payer set");
  assert.equal(rec.payers[0].userJid, ANU, "payer must move to Anu");
  assert.equal(rec.payers[0].paidCents, 50000, "the new sole payer owes the NEW total, not the old one");
}

// --- edit_entry: the "nothing to change" no-op must not appear in the write
// audit log — it wrote nothing to the ledger, so logging it as a write would
// be a false entry. ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 100, description: "noop-edit-log-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  let e: Awaited<ReturnType<typeof service.execute>>;
  try {
    e = await service.execute({ type: "edit_entry", ref: `e${id}` }, ctx);
  } finally {
    console.log = realLog;
  }
  assert.ok(e.error, "an edit that changes nothing must be reported as not-a-write");
  assert.equal(
    lines.filter((l) => l.startsWith("[write]")).length,
    0,
    `a no-op edit must not be logged as a write; captured: ${JSON.stringify(lines)}`
  );
}

// --- edit_entry: an EMPTY payers array is "nothing to change", same as an
// absent one — not a signal to silently do nothing while claiming success.
// Regression guard: the "nothing to change" guard tested array PRESENCE
// (!intent.payers) while the composition logic tested array LENGTH
// (intent.payers?.length), so `payers: []` slipped past the guard, fell
// through every composition branch leaving `payers` undefined, and reached
// ledger.editEntry as a true no-op — while still returning the "✏️ Updated"
// success reply and logging a false [write] line. ---
{
  const r = await service.execute(
    { type: "add_expense", amount: 600, description: "empty-payers-noop-test", payer: "me",
      participants: ["me", "Ravi"], splitMode: "equal" },
    ctx
  );
  const id = r.txRef!.id;
  const before = JSON.stringify(ledger.getExpense(id));
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  let e: Awaited<ReturnType<typeof service.execute>>;
  try {
    e = await service.execute({ type: "edit_entry", ref: `e${id}`, payers: [] }, ctx);
  } finally {
    console.log = realLog;
  }
  assert.ok(e.error, "an empty payers array must be treated as nothing-to-change, not a write");
  assert.equal(
    e.reply,
    'What should I change it to? e.g. "it was 200", "Ravi paid", or "just me and Anu".',
    "must give the same clarifying prompt as an absent payers field, not claim an update happened"
  );
  assert.equal(
    lines.filter((l) => l.startsWith("[write]")).length,
    0,
    `an empty-payers no-op must not be logged as a write; captured: ${JSON.stringify(lines)}`
  );
  assert.equal(JSON.stringify(ledger.getExpense(id)), before, "the entry must be byte-identical");
}

// --- T1: the Σ paid_cents = amount_cents invariant, and its two supporting
// guards, are enforced directly by Ledger.addExpense — not merely by
// Service (which reconciles payers against a stated total first, with a
// friendlier message, and so would never actually exercise these throws).
// Mutation-proved: each guard was temporarily disabled and confirmed to
// turn this suite red, then restored — see final-fix-report.md. ---
{
  const split = { participants: [SNEH, RAVI], mode: "equal" as const };

  // payers sum to something other than amountCents
  assert.throws(
    () =>
      ledger.addExpense({
        groupJid: G,
        payers: [{ userJid: SNEH, paidCents: 100 }, { userJid: RAVI, paidCents: 100 }],
        amountCents: 300,
        description: "t1-mismatched-sum",
        createdBy: SNEH,
        split,
      }, BY),
    /Payments add up/,
    "addExpense must reject payers whose sum doesn't equal amountCents"
  );

  // empty payers array
  assert.throws(
    () =>
      ledger.addExpense({
        groupJid: G,
        payers: [],
        amountCents: 100,
        description: "t1-empty-payers",
        createdBy: SNEH,
        split,
      }, BY),
    /at least one payer/,
    "addExpense must reject an empty payers array"
  );

  // a payer who paid nothing (or negative)
  assert.throws(
    () =>
      ledger.addExpense({
        groupJid: G,
        payers: [{ userJid: SNEH, paidCents: 0 }],
        amountCents: 0,
        description: "t1-zero-payer",
        createdBy: SNEH,
        split,
      }, BY),
    /must have paid something/,
    "addExpense must reject a payer with paidCents <= 0"
  );
  assert.throws(
    () =>
      ledger.addExpense({
        groupJid: G,
        payers: [{ userJid: SNEH, paidCents: -50 }],
        amountCents: -50,
        description: "t1-negative-payer",
        createdBy: SNEH,
        split,
      }, BY),
    /must have paid something/,
    "addExpense must reject a payer with negative paidCents"
  );
}

// ---- activity log: every write records who, how and what ----
{
  const A = "7777-8888@g.us";
  ledger.upsertGroup(A, "Audit");
  ledger.syncMembers(A, [SNEH, RAVI, ANU]);
  const by = { jid: RAVI, via: "dm" } as const;
  const start = ledger.lastActivityId();

  const e = ledger.addExpense({
    groupJid: A, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000,
    description: "hotel", createdBy: RAVI, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, by);
  ledger.editEntry("expense", e.id, A, { amountCents: 54000 }, by);
  const s = ledger.addSettlement({ groupJid: A, fromJid: RAVI, toJid: SNEH, amountCents: 10000 }, by);
  ledger.deleteEntry("settlement", s, A, by);
  ledger.undoLastActivity(A, by); // the settlement is gone, so this undoes e
  ledger.rotateWebToken(A, by);

  const rows = ledger.activitySince(start, RAVI, "dm");
  assert.deepEqual(rows.map((r) => r.action), ["add", "edit", "settle", "delete", "undo", "link_rotate"]);
  assert.ok(rows.every((r) => r.groupJid === A && r.actorJid === RAVI && r.via === "dm"));
  assert.equal(rows[0].kind, "expense");
  assert.equal(rows[0].txId, e.id);
  assert.equal(rows[0].before, undefined);
  assert.equal((rows[0].after as ExpenseSnap).description, "hotel");
  // the edit keeps the OLD values
  assert.equal((rows[1].before as ExpenseSnap).amountCents, 60000);
  assert.deepEqual((rows[1].before as ExpenseSnap).splits.map((x) => x.shareCents), [30000, 30000]);
  assert.equal((rows[1].after as ExpenseSnap).amountCents, 54000);
  assert.equal((rows[2].after as SettlementSnap).amountCents, 10000);
  assert.equal((rows[3].before as SettlementSnap).fromJid, RAVI);
  assert.equal(rows[4].txId, e.id);
  assert.equal((rows[4].before as ExpenseSnap).amountCents, 54000);
  assert.equal(rows[5].kind, undefined);
  assert.equal(rows[5].txId, undefined);

  // filtering and ordering
  assert.equal(ledger.activitySince(start, RAVI, "group").length, 0);
  assert.equal(ledger.activitySince(start, SNEH, "dm").length, 0);
  assert.equal(ledger.activityFor(A, 2)[0].action, "link_rotate");
  assert.equal(ledger.activityFor(A, 2).length, 2);
  assert.ok(ledger.firstActivityAt());

  // writes that fail or do nothing record nothing
  const e2 = ledger.addExpense({
    groupJid: A, payers: [{ userJid: SNEH, paidCents: 5000 }], amountCents: 5000,
    description: "ice", createdBy: SNEH, split: { participants: [SNEH, ANU], mode: "equal" },
  }, by);
  const count = ledger.activitySince(start, RAVI, "dm").length;
  assert.equal(ledger.deleteEntry("expense", e.id, A, by), false); // already undone
  assert.equal(ledger.editEntry("expense", e.id, A, { amountCents: 1 }, by), false);
  assert.throws(() =>
    ledger.editEntry("expense", e2.id, A, { payers: [{ userJid: SNEH, paidCents: 1 }] }, by)
  ); // throws INSIDE the transaction
  assert.throws(() =>
    ledger.addExpense({
      groupJid: A, payers: [{ userJid: SNEH, paidCents: 1 }], amountCents: 2,
      description: "bad", createdBy: SNEH, split: { participants: [SNEH], mode: "equal" },
    }, by)
  );
  assert.equal(ledger.activitySince(start, RAVI, "dm").length, count);
  assert.equal(ledger.getExpense(e2.id)!.payers[0].paidCents, 5000, "failed edit rolled back");

  // an edit that changes nothing records nothing; a real one still does
  const n0 = ledger.activityFor(A, 1000).length;
  assert.equal(ledger.editEntry("expense", e2.id, A, { amountCents: 5000 }, by), true);
  const st = ledger.addSettlement({ groupJid: A, fromJid: RAVI, toJid: SNEH, amountCents: 700 }, by);
  const n1 = ledger.activityFor(A, 1000).length; // includes the settle row
  assert.equal(ledger.editEntry("settlement", st, A, { amountCents: 700 }, by), true);
  assert.equal(ledger.activityFor(A, 1000).length, n1, "no-op edits add no rows");
  assert.equal(n1, n0 + 1);
  ledger.editEntry("expense", e2.id, A, { amountCents: 6000 }, by);
  assert.equal(ledger.activityFor(A, 1000).length, n1 + 1);

  // an unreadable snapshot reads back as undefined, never throws
  db.prepare(
    `INSERT INTO activity_log (group_jid, actor_jid, via, action, kind, tx_id, before_json)
     VALUES (?, ?, 'dm', 'edit', 'expense', 999, '{not json')`
  ).run(A, RAVI);
  const bad = ledger.activityFor(A, 1)[0];
  assert.equal(bad.txId, 999);
  assert.equal(bad.before, undefined);
}

// ---- attachments ----
{
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "att-dinner",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mark = ledger.lastActivityId();
  const note = ledger.addAttachment({ groupJid: G, kind: "expense", txId: e.id, type: "note", text: "paid by card" }, BY);
  const photo = ledger.addAttachment({ groupJid: G, kind: "expense", txId: e.id, type: "photo", file: "abc.jpg", mime: "image/jpeg", text: "bill" }, BY);
  assert.equal(note.type, "note");
  assert.equal(note.text, "paid by card");
  assert.equal(photo.file, "abc.jpg");
  assert.deepEqual(ledger.attachmentsFor(G, "expense", e.id).map((a) => a.id), [note.id, photo.id]);
  assert.equal(ledger.photoCount(G, "expense", e.id), 1);

  const rows = ledger.activityAfter(mark);
  assert.deepEqual(rows.map((r) => r.action), ["attach", "attach"]);
  assert.deepEqual(rows[0].after, { attachmentId: note.id, type: "note", text: "paid by card" });
  assert.equal(rows[0].kind, "expense");
  assert.equal(rows[0].txId, e.id);

  // Removing: wrong group refuses; right group soft-removes once and records detach.
  assert.equal(ledger.removeAttachment(photo.id, "nope@g.us", BY), undefined);
  const removed = ledger.removeAttachment(photo.id, G, BY);
  assert.equal(removed?.id, photo.id);
  assert.equal(ledger.removeAttachment(photo.id, G, BY), undefined, "second remove is a no-op");
  assert.equal(ledger.getAttachment(photo.id)?.removed, true);
  assert.equal(ledger.photoCount(G, "expense", e.id), 0);
  assert.deepEqual(ledger.attachmentsFor(G, "expense", e.id).map((a) => a.id), [note.id]);
  const detach = ledger.activityAfter(mark).at(-1)!;
  assert.equal(detach.action, "detach");
  assert.deepEqual(detach.before, { attachmentId: photo.id, type: "photo", text: "bill" });

  // Message refs carry an attachment kind.
  ledger.rememberMessageRef("att-msg-1", G, "attachment", note.id);
  assert.deepEqual(ledger.lookupMessageRef("att-msg-1"), { groupJid: G, kind: "attachment", txId: note.id });

  // Entry detail includes deleted entries and is group-scoped.
  const d = ledger.entryDetail(G, "expense", e.id);
  assert.equal(d?.kind, "expense");
  assert.equal(d?.kind === "expense" && d.createdBy, SNEH);
  assert.equal(d?.deleted, false);
  ledger.deleteEntry("expense", e.id, G, BY);
  assert.equal(ledger.entryDetail(G, "expense", e.id)?.deleted, true);
  assert.equal(ledger.entryDetail("nope@g.us", "expense", e.id), undefined);

  // Entry history: oldest first, only this entry.
  const hist = ledger.activityForEntry(G, "expense", e.id);
  assert.deepEqual(hist.map((r) => r.action), ["add", "attach", "attach", "detach", "delete"]);
}

console.log("✅ all core tests passed");
