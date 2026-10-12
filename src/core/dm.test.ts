/**
 * DM-specific Service behaviour: a DM has no chat roster, so every
 * group-scoped action must find its group some other way. Run: npm test
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { Ledger } from "./ledger.js";
import { Service, type ExecContext } from "./service.js";

const ledger = new Ledger(openDb(join(mkdtempSync(join(tmpdir(), "splix-dm-test-")), "test.db")));
const service = new Service(ledger);

const G = "1111-2222@g.us";
const H = "3333-4444@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const ANU = "919000000003@s.whatsapp.net";
const KIRAN = "919000000004@s.whatsapp.net";
const BY = { jid: SNEH, via: "group" } as const;

ledger.upsertGroup(G, "Goa Trip");
ledger.upsertGroup(H, "Flat 402");
ledger.upsertUser(SNEH, "Snehith");
ledger.upsertUser(RAVI, "Ravi");
ledger.upsertUser(ANU, "Anu");
ledger.upsertUser(KIRAN, "Kiran");
ledger.syncMembers(G, [SNEH, RAVI, ANU]);
ledger.syncMembers(H, [SNEH, KIRAN]);

const dmCtx = (sender: string, extra: Partial<ExecContext> = {}): ExecContext => ({
  chatJid: sender,
  isGroup: false,
  senderJid: sender,
  mentionedJids: [],
  ...extra,
});
const groupCtx = (group: string, sender: string): ExecContext => ({
  chatJid: group,
  isGroup: true,
  senderJid: sender,
  mentionedJids: [],
});

// ---- Task 1: naming someone else from a DM ----
{
  // Named group → nickname learned there; sender's own name untouched.
  const r = await service.execute(
    { type: "set_alias", alias: "vids", target: "Ravi", groupName: "Goa" },
    dmCtx(SNEH)
  );
  assert.ok(!r.error, r.reply);
  assert.equal(ledger.displayName(SNEH), "Snehith", "sender must not be renamed");
  assert.ok(ledger.nicknames(G).some((n) => n.nickname === "vids" && n.jid === RAVI));
  assert.ok(r.reply?.includes("Goa Trip"), r.reply);

  // Two groups, none named → asks which group, renames nobody.
  const r2 = await service.execute({ type: "set_alias", alias: "bhai", target: "Ravi" }, dmCtx(SNEH));
  assert.equal(r2.error, true);
  assert.match(r2.reply ?? "", /Which group/);
  assert.equal(ledger.displayName(SNEH), "Snehith");
  assert.ok(!ledger.nicknames(G).some((n) => n.nickname === "bhai"));

  // Single-group sender, no group named → that group.
  const r3 = await service.execute({ type: "set_alias", alias: "rav", target: "Ravi" }, dmCtx(ANU));
  assert.ok(!r3.error, r3.reply);
  assert.equal(ledger.displayName(ANU), "Anu");
  assert.ok(ledger.nicknames(G).some((n) => n.nickname === "rav" && n.jid === RAVI));

  // In a group: unchanged behaviour ("here", no rename).
  const r4 = await service.execute({ type: "set_alias", alias: "kanna", target: "Anu" }, groupCtx(G, SNEH));
  assert.match(r4.reply ?? "", /means Anu here/);
  assert.equal(ledger.displayName(SNEH), "Snehith");

  // Self-rename from a DM still works.
  await service.execute({ type: "set_alias", alias: "Sneh" }, dmCtx(SNEH));
  assert.equal(ledger.displayName(SNEH), "Sneh");
  ledger.setAlias(SNEH, "Snehith"); // restore for later blocks
}

// ---- Task 2: replying to a confirmation scopes a DM to that entry's group ----
{
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 30000 }], amountCents: 30000,
    description: "snacks", createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  // SNEH is in two groups and names none; the replied-to entry decides.
  const r = await service.execute(
    { type: "delete_entry" },
    dmCtx(SNEH, { replyRef: { kind: "expense", id: e.id } })
  );
  assert.ok(!r.error, r.reply);
  assert.equal(ledger.getEntry("expense", e.id, G), undefined, "entry should be deleted");

  // An explicit group name still wins over the reply.
  assert.equal(
    service.targetGroup("Flat", dmCtx(SNEH, { replyRef: { kind: "expense", id: e.id } })).jid,
    H
  );

  // A replyRef into a group the sender isn't in grants nothing.
  const Z = "5555-6666@g.us";
  ledger.upsertGroup(Z, "Other");
  ledger.syncMembers(Z, [RAVI, ANU]);
  const ez = ledger.addExpense({
    groupJid: Z, payers: [{ userJid: RAVI, paidCents: 10000 }], amountCents: 10000,
    description: "secret", createdBy: RAVI, split: { participants: [RAVI, ANU], mode: "equal" },
  }, BY);
  const rz = await service.execute(
    { type: "delete_entry" },
    dmCtx(SNEH, { replyRef: { kind: "expense", id: ez.id } })
  );
  assert.equal(rz.error, true);
  assert.match(rz.reply ?? "", /Which group/);
  assert.ok(ledger.getEntry("expense", ez.id, Z), "foreign entry must survive");
}

// ---- Task 3: a DM clarify only offers people from the target group ----
{
  const r = await service.execute(
    { type: "settle", amount: 300, from: "me", to: "bujji", groupName: "Flat" },
    dmCtx(SNEH)
  );
  assert.ok(r.clarify, r.reply);
  const names = r.clarify!.candidates.map((c) => c.name);
  assert.deepEqual(names, ["Kiran"], `got ${names.join(", ")}`);
}

// ---- Task 6: the Service records who and from where ----
{
  const mark = ledger.lastActivityId();
  await service.execute(
    { type: "add_expense", amount: 100, description: "tea", payer: "me", participants: "all", splitMode: "equal", groupName: "Flat" },
    dmCtx(SNEH)
  );
  await service.execute(
    { type: "add_expense", amount: 100, description: "tea2", payer: "me", participants: "all", splitMode: "equal" },
    groupCtx(H, KIRAN)
  );
  assert.deepEqual(ledger.activitySince(mark, SNEH, "dm").map((r) => r.groupJid), [H]);
  assert.deepEqual(ledger.activitySince(mark, KIRAN, "group").map((r) => r.groupJid), [H]);
}

// ---- Task 8: changes ----
{
  await service.execute(
    { type: "add_expense", amount: 900, description: "kayak", payer: "me", participants: "all", splitMode: "equal", groupName: "Goa" },
    dmCtx(SNEH)
  );
  const r = await service.execute({ type: "changes", groupName: "Goa" }, dmCtx(SNEH));
  assert.match(r.reply ?? "", /\*Changes — Goa Trip\*/);
  assert.match(r.reply ?? "", /Snehith \(DM\) ➕ added e\d+ · \*kayak\* ₹900/);
  assert.match(r.reply ?? "", /History is recorded from \d{1,2} \w{3}/);

  // two groups, none named → asks
  assert.match((await service.execute({ type: "changes" }, dmCtx(SNEH))).reply ?? "", /Which group/);

  // not a member → nothing from that group leaks
  const r3 = await service.execute({ type: "changes", groupName: "Goa" }, dmCtx(KIRAN));
  assert.ok(r3.error || r3.clarify, r3.reply);
  assert.doesNotMatch(r3.reply ?? "", /kayak|Goa Trip/);

  // in a group: no name needed; limit respected; nonsense limit falls back to 10
  const lines = (s?: string) => (s ?? "").split("\n").filter((l) => /^\d{1,2} \w{3} · /.test(l));
  assert.equal(lines((await service.execute({ type: "changes", limit: 1 }, groupCtx(G, RAVI))).reply).length, 1);
  assert.ok(lines((await service.execute({ type: "changes", limit: NaN }, groupCtx(G, RAVI))).reply).length >= 1);
}

console.log("dm tests passed");
