/** Draft gate + dry-run preview. Run: npm test */
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { Ledger } from "./ledger.js";
import { AttachmentStore } from "./attachments.js";
import { Service, type ExecContext } from "./service.js";
import { needsDraft, draftMessage } from "./draft.js";
import type { Intent } from "./intents.js";

const ledger = new Ledger(openDb(join(mkdtempSync(join(tmpdir(), "splix-draft-test-")), "test.db")));
const service = new Service(ledger);
const G = "1111-2222@g.us";
const H = "3333-4444@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const ANU = "919000000003@s.whatsapp.net";
ledger.upsertGroup(G, "Goa Trip");
ledger.upsertGroup(H, "Flat 402");
for (const [j, n] of [[SNEH, "Snehith"], [RAVI, "Ravi"], [ANU, "Anu"]] as const) ledger.upsertUser(j, n);
ledger.syncMembers(G, [SNEH, RAVI, ANU]);
ledger.syncMembers(H, [SNEH]);
const inG: ExecContext = { chatJid: G, isGroup: true, senderJid: SNEH, mentionedJids: [] };

const add = (o: Partial<Extract<Intent, { type: "add_expense" }>> = {}): Intent =>
  ({ type: "add_expense", amount: 1200, description: "dinner", payer: "me", participants: "all", splitMode: "equal", ...o });

// ---- gate ----
assert.equal(needsDraft(add(), { userText: "paid 1200 for dinner", hasImage: false }), undefined, "plain typed → no draft");
assert.equal(needsDraft(add(), { userText: "paid 1.2k for dinner", hasImage: false }), undefined, "1.2k licenses 1200");
assert.equal(needsDraft(add(), { userText: "paid 1200", hasImage: false, flag: true }), "flag");
assert.equal(needsDraft(add(), { userText: "paid 1200", hasImage: true }), "image");
assert.equal(needsDraft(add(), { userText: "3 pizzas at 400", hasImage: false }), "untyped");
assert.equal(needsDraft(add({ amount: 250000 }), { userText: "paid 250000", hasImage: false }), "large");
assert.equal(needsDraft(add(), { userText: "paid 1200", hasImage: false, force: true }), "force");
assert.equal(
  needsDraft(add({ amount: undefined, payers: [{ name: "me", amount: 700 }, { name: "Ravi", amount: 500 }] }),
    { userText: "I paid 700 and Ravi 500", hasImage: false }), undefined, "typed payers derive the total");
assert.equal(
  needsDraft(add({ amount: undefined, payers: [{ name: "me", amount: 700 }, { name: "Ravi", amount: 700 }] }),
    { userText: "I paid 700 and Ravi 500", hasImage: false }), "untyped", "700 can't license twice");
assert.equal(needsDraft({ type: "settle", to: "Ravi", amount: 500 } as Intent, { userText: "settle with ravi", hasImage: true, flag: true }), undefined,
  "settle is only gated by size");
assert.equal(needsDraft({ type: "edit_entry", ref: "e1", description: "lunch" }, { userText: "rename to lunch", hasImage: false }), undefined);
assert.equal(needsDraft({ type: "balance" } as Intent, { userText: "", hasImage: true, flag: true }), undefined);

// ---- preview writes nothing ----
const lastBefore = ledger.lastActivityId();
const p = service.preview(add({ participants: ["me", "Ravi", "Anu"], splitMode: "exact", values: [600, 400, 200] }), inG);
assert.equal(p.result.error, undefined);
assert.equal(p.rows.length, 1);
assert.equal(ledger.lastActivityId(), lastBefore, "rolled back");
assert.equal(ledger.history(G, 50).length, 0, "no expense left behind");

// ---- draft text = what yes records ----
const intent = add({ participants: ["me", "Ravi", "Anu"], splitMode: "exact", values: [600, 400, 200], breakdown: "2 mains + drinks" });
const d = service.draft(intent, inG, "flag");
assert.ok("draft" in d);
const text = (d as { draft: { text: string } }).draft.text;
assert.equal(text, "*dinner* ₹1,200 · paid by Snehith\nSplit: Snehith ₹600 · Ravi ₹400 · Anu ₹200\n_2 mains + drinks_");
const done = await service.execute(intent, inG);
assert.equal(done.txRef!.id, p.rows[0].txId, "AUTOINCREMENT rolled back: next real write reuses the previewed id");
const rec = ledger.getExpense(done.txRef!.id)!;
assert.deepEqual(rec.splits.map((s) => s.shareCents).sort((a, b) => b - a), [60000, 40000, 20000]);

// equal split reads as "split equally"; multi-payer shows amounts
const eq = service.draft(add({ amount: undefined, payers: [{ name: "me", amount: 900 }, { name: "Ravi", amount: 300 }] }), inG, "flag");
assert.equal((eq as { draft: { text: string } }).draft.text,
  "*dinner* ₹1,200 · paid by Snehith ₹900 + Ravi ₹300\nSplit equally: Snehith, Ravi, Anu (₹400 each)");

// large-amount warning line
const big = service.draft(add({ amount: 250000 }), inG, "large");
assert.match((big as { draft: { text: string } }).draft.text, /^⚠️ ₹2,50,000 is unusually large\.\n\*dinner\*/);

// edit drafts show before → after
const ed = service.draft({ type: "edit_entry", ref: `e${rec.id}`, amount: 1500 }, inG, "untyped");
assert.match((ed as { draft: { text: string } }).draft.text, new RegExp(`^✏️ \\*e${rec.id}\\* · \\*dinner\\* ₹1,200 → ₹1,500`));
assert.equal(ledger.getExpense(rec.id)!.amountCents, 120000, "edit draft wrote nothing");
assert.match((ed as { draft: { text: string } }).draft.text, /\nSplit: Snehith ₹\d[\d,.]* · Ravi ₹[\d,.]+ · Anu ₹[\d,.]+/, "edit draft shows the resulting shares");

// 1000 three ways: exact paise, not "equally"
const third = service.draft(add({ amount: 1000 }), inG, "flag");
assert.match((third as { draft: { text: string } }).draft.text,
  /\nSplit: Snehith ₹333\.34 · Ravi ₹333\.33 · Anu ₹333\.33$/m);

// DM draft names the group
const dmCtx: ExecContext = { chatJid: SNEH, isGroup: false, senderJid: SNEH, mentionedJids: [] };
const dmd = service.draft(add({ groupName: "Goa Trip" }), dmCtx, "flag");
assert.match((dmd as { draft: { text: string } }).draft.text, /\n_for \*Goa Trip\*_$/);

// clarify and errors pass through as results
const cl = service.draft(add({ participants: ["me", "zzz"] }), inG, "flag");
assert.ok("result" in cl && cl.result.clarify, "unknown person → clarify first");
const er = service.draft(add({ participants: [] }), inG, "flag");
assert.ok("result" in er && er.result.error);

// an edit that changes nothing writes no rows: a noop, never a "success" for a write that didn't happen
const same = service.draft({ type: "edit_entry", ref: `e${rec.id}`, amount: 1200 }, inG, "flag");
assert.ok("result" in same, "nothing to draft");
assert.equal(same.result.noop, true);
assert.equal(same.result.error, true);
assert.equal(same.result.txRef, undefined);
assert.equal(same.result.reply, "Nothing to change — that's already how it is.");

// message wrapper
assert.equal(draftMessage([{ intent, text: "A" }]),
  "📝 Check this before I record it:\nA\nReply *yes* to record, *no* to drop, or tell me what to change.");
assert.equal(draftMessage([{ intent, text: "A" }, { intent, text: "B" }]),
  "📝 Check these before I record them:\n1. A\n2. B\nReply *yes* to record all, *no* to drop, or tell me what to change.");

// preview refuses non-pure-DB intents: a rollback can't restore a deleted file
{
  const dir = mkdtempSync(join(tmpdir(), "splix-draft-att-"));
  const store = new AttachmentStore(join(dir, "files"));
  const svc = new Service(ledger, store);
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const ph = svc.attachPhoto({ kind: "expense", id: rec.id }, PNG, undefined, inG);
  assert.ok(ph.attachmentId);
  const file = ledger.getAttachment(ph.attachmentId!)!.file!;
  const pv = svc.preview({ type: "remove_attachment", id: ph.attachmentId! }, inG);
  assert.equal(pv.result.error, true);
  assert.equal(pv.result.reply, "⚠️ Can't preview that.");
  assert.deepEqual(pv.rows, []);
  assert.ok("result" in svc.draft({ type: "remove_attachment", id: ph.attachmentId! }, inG, "flag"));
  assert.ok(ledger.getAttachment(ph.attachmentId!), "attachment row still live");
  assert.ok(existsSync(join(dir, "files", file)), "photo file still on disk");
}

console.log("draft tests passed");
