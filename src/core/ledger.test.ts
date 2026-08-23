/**
 * Unit tests for the transport-agnostic core. Run: npm test
 * Uses an in-memory SQLite DB; no WhatsApp or AI involved.
 */
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { openDb } from "./db.js";
import { Ledger } from "./ledger.js";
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

// --- expenses & balances ---
// Sneh pays 1200 dinner, split all 3 → Ravi/Anu owe 400 each
ledger.addExpense({
  groupJid: G, payerJid: SNEH, amountCents: 120000, description: "dinner",
  createdBy: SNEH, split: { participants: [SNEH, RAVI, ANU], mode: "equal" },
});
let bal = ledger.balances(G);
assert.equal(bal.get(SNEH), 80000);
assert.equal(bal.get(RAVI), -40000);
assert.equal(bal.get(ANU), -40000);
assert.equal([...bal.values()].reduce((a, b) => a + b), 0);

// Ravi pays 600 cab for Ravi+Anu only
ledger.addExpense({
  groupJid: G, payerJid: RAVI, amountCents: 60000, description: "cab",
  createdBy: ANU, split: { participants: [RAVI, ANU], mode: "equal" },
});
bal = ledger.balances(G);
assert.equal(bal.get(SNEH), 80000);
assert.equal(bal.get(RAVI), -10000);
assert.equal(bal.get(ANU), -70000);

// settlement: Anu pays Sneh 700
ledger.addSettlement({ groupJid: G, fromJid: ANU, toJid: SNEH, amountCents: 70000 });
bal = ledger.balances(G);
assert.equal(bal.get(SNEH), 10000);
assert.equal(bal.get(ANU), 0);

// simplification settles exactly
const plan = simplifyDebts(bal);
assert.deepEqual(plan, [{ from: RAVI, to: SNEH, amountCents: 10000 }]);

// undo removes the cab expense
const undone = ledger.undoLastExpense(G);
assert.equal(undone?.description, "cab");
bal = ledger.balances(G);
assert.equal(bal.get(RAVI), -40000 + 0); // back to owing 400 from dinner
assert.equal([...bal.values()].reduce((a, b) => a + b), 0);

// exact split must sum
assert.throws(() =>
  ledger.addExpense({
    groupJid: G, payerJid: SNEH, amountCents: 1000, description: "bad",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "exact", values: [400, 500] },
  })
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

console.log("✅ all core tests passed");
