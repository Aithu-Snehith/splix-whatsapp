/**
 * Agent-loop tests: a scripted MockAdapter drives runAgent against a real
 * in-memory Ledger + Service — no network, no WhatsApp. Run: npm test
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../core/db.js";
import { Ledger } from "../core/ledger.js";
import { Service, type ExecContext } from "../core/service.js";
import { runAgent, type AgentDeps } from "./agent.js";
import { needsDraft } from "../core/draft.js";
import type { ParseContext } from "./parser.js";
import type { ChatResult, ProviderAdapter, AgentTurn, ToolDef } from "./provider.js";

const dir = mkdtempSync(join(tmpdir(), "splix-agent-test-"));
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

const promptCtx: ParseContext = {
  isGroup: true,
  senderName: "Snehith",
  memberNames: ["Snehith", "Ravi", "Anu"],
  groupNames: [],
  wasAddressed: true,
};
const execCtx: ExecContext = { chatJid: G, isGroup: true, senderJid: SNEH, mentionedJids: [] };

type ChatCall = { system: string; turns: AgentTurn[]; tools: ToolDef[]; maxTokens: number; model: string };

class MockAdapter implements ProviderAdapter {
  readonly name = "mock";
  calls: ChatCall[] = [];
  constructor(private script: (ChatResult | ((call: ChatCall) => ChatResult))[]) {}
  async chat(opts: ChatCall): Promise<ChatResult> {
    this.calls.push(opts);
    const next = this.script.shift();
    if (!next) throw new Error("mock script exhausted");
    return typeof next === "function" ? next(opts) : next;
  }
}

const end = (text = ""): ChatResult => ({ text, toolCalls: [], stop: "end", usage: { in: 10, out: 5 } });
const calls = (
  toolCalls: { id: string; name: string; input: Record<string, unknown>; malformed?: boolean }[],
  text = ""
): ChatResult => ({ text, toolCalls, stop: "tool_use", usage: { in: 10, out: 5 } });

const deps = (adapter: ProviderAdapter): AgentDeps => ({ adapter, service, ledger });

const toolTurns = (call: ChatCall) =>
  call.turns.filter((t): t is Extract<AgentTurn, { role: "tool" }> => t.role === "tool");

// ---- 1. multi-action message: two writes in one turn → both executed, both confirmations ----
{
  const mock = new MockAdapter([
    calls([
      { id: "t1", name: "add_expense", input: { amount: 500, description: "chai", payer: "me", participants: "all" } },
      { id: "t2", name: "settle", input: { amount: 300, from: "me", to: "Ravi" } },
    ]),
    end("Done!"),
  ]);
  const res = await runAgent("add 500 chai split all, and I paid Ravi 300", promptCtx, execCtx, deps(mock));
  assert.ok(res?.reply?.includes("✅ *chai*"), "expense confirmation missing");
  assert.ok(res?.reply?.includes("🤝 Settled"), "settlement confirmation missing");
  assert.ok(res?.reply?.includes("Done!"), "model closing text missing");
  assert.equal(ledger.history(G, 10).length, 1);
  assert.equal(ledger.settlementHistory(G, 10).length, 1);
  // both results went back in ONE tool turn (parallel calls stay together)
  const t = toolTurns(mock.calls[1]);
  assert.equal(t.length, 1);
  assert.equal(t[0].results.length, 2);
  assert.equal(res?.txRef?.kind, "settlement", "txRef should anchor the LAST write");
}

// ---- 2. grounding: get_balances result (with exact transfers) is fed back before a settle ----
{
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "get_balances", input: {} }]),
    (call) => {
      const fed = toolTurns(call)[0].results[0].content;
      const data = JSON.parse(fed);
      assert.ok(typeof data.display === "string" && data.display.includes("Balances"), "display missing");
      assert.ok(Array.isArray(data.transfers) && data.transfers.length > 0, "transfers missing");
      // settle using the exact grounded amount, as the prompt requires
      const tr = data.transfers[0];
      return calls([{ id: "t2", name: "settle", input: { amount: tr.amount, from: tr.from, to: tr.to } }]);
    },
    end(),
  ]);
  const res = await runAgent("settle the debts shown here", promptCtx, execCtx, deps(mock));
  assert.ok(res?.reply?.includes("🤝 Settled"));
  const settles = ledger.settlementHistory(G, 10);
  assert.equal(settles.length, 2);
}

// ---- 3. unknown person → clarify: loop aborts, nothing written, intent stashed ----
{
  const before = ledger.settlementHistory(G, 10).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "settle", input: { amount: 100, from: "me", to: "Zoya" } }]),
  ]);
  const res = await runAgent("I paid Zoya 100", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.settlementHistory(G, 10).length, before, "nothing must be written on clarify");
  assert.equal(res?.clarify?.ref, "Zoya");
  assert.equal(res?.clarify?.intent.type, "settle");
  assert.ok(res?.reply?.includes("🤔"), "clarify question missing from reply");
}

// ---- 4. iteration cap: runaway tool calls stop at the cap, partial work is reported ----
{
  const script: (ChatResult | ((c: ChatCall) => ChatResult))[] = [
    calls([{ id: "w1", name: "add_expense", input: { amount: 50, description: "cap-test", payer: "me", participants: "all" } }]),
  ];
  for (let i = 0; i < 20; i++) script.push(calls([{ id: `r${i}`, name: "get_stats", input: {} }]));
  const mock = new MockAdapter(script);
  const res = await runAgent("thrash, add 50 cap-test", promptCtx, execCtx, deps(mock));
  assert.equal(mock.calls.length, 8, "must stop at the iteration cap");
  assert.ok(res?.reply?.includes("✅ *cap-test*"));
  assert.ok(res?.reply?.includes("stop early"));
}

// ---- 5. truncation: retry once at 2x tokens, then explicit failure text ----
{
  const trunc: ChatResult = { text: "", toolCalls: [], stop: "length", usage: { in: 10, out: 1024 } };
  const mock = new MockAdapter([trunc, trunc]);
  const res = await runAgent("huge message", promptCtx, execCtx, deps(mock));
  assert.equal(mock.calls.length, 2, "exactly one retry");
  assert.ok(mock.calls[1].maxTokens > mock.calls[0].maxTokens, "retry must raise the budget");
  assert.ok(res?.reply?.includes("cut off"));
}

// ---- 6. malformed tool arguments → error tool_result, model recovers ----
{
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "settle", input: {}, malformed: true }]),
    (call) => {
      const r = toolTurns(call)[0].results[0];
      assert.equal(r.isError, true);
      assert.ok(r.content.includes("valid JSON"));
      return end("Could you rephrase that?");
    },
  ]);
  const res = await runAgent("gibberish", promptCtx, execCtx, deps(mock));
  assert.equal(res?.reply, "Could you rephrase that?");
}

// ---- 7. pure text answer (no tools) + URL stripping ----
{
  const mock = new MockAdapter([end("Hi! Check https://evil.example.com now")]);
  const res = await runAgent("say hi", promptCtx, execCtx, deps(mock));
  assert.ok(res?.reply?.includes("Hi!"));
  assert.ok(!res?.reply?.includes("evil.example.com"), "URLs must be stripped from model text");
}

// ---- 8. adapter failure → null (handler falls back to the generic 🤷) ----
{
  const boom: ProviderAdapter = {
    name: "boom",
    chat: async () => {
      throw new Error("api down");
    },
  };
  const res = await runAgent("anything", promptCtx, execCtx, deps(boom));
  assert.equal(res, null);
}

// ---- 9. DM-only tool in a group → error result, not a crash ----
{
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "get_overall", input: {} }]),
    (call) => {
      const r = toolTurns(call)[0].results[0];
      assert.equal(r.isError, true);
      return end("Ask me in DM for cross-group totals.");
    },
  ]);
  const res = await runAgent("overall position", promptCtx, execCtx, deps(mock));
  assert.ok(res?.reply?.includes("DM"));
}

// ---- 10. roster tool answers "who's in the group" ----
{
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "get_roster", input: {} }]),
    (call) => {
      const data = JSON.parse(toolTurns(call)[0].results[0].content);
      assert.equal(data.members.length, 3);
      assert.ok(data.members.some((m: { name: string }) => m.name === "Ravi"));
      return end("Snehith, Ravi and Anu are here.");
    },
  ]);
  const res = await runAgent("who all are in the group?", promptCtx, execCtx, deps(mock));
  assert.ok(res?.reply?.includes("Ravi"));
}

// ---- 11. settle_all: every transfer recorded with ledger-computed amounts, plan empties ----
{
  assert.ok(ledger.settlementPlan(G).length > 0, "test setup should have outstanding debts");
  const mock = new MockAdapter([calls([{ id: "t1", name: "settle_all", input: {} }]), end()]);
  const res = await runAgent("settle everything", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.settlementPlan(G).length, 0, "all debts must be cleared");
  assert.ok(res?.reply?.includes("Settled everything"));
  assert.ok(res?.reply?.includes("All square"));
}

// ---- 12. suspiciously large amount → draft, NOTHING written ----
{
  const before = ledger.settlementHistory(G, 100).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "settle", input: { amount: 999199.68, from: "me", to: "Ravi" } }]),
    end(),
  ]);
  const res = await runAgent("settle the debts shown here", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.settlementHistory(G, 100).length, before, "nothing may be written before confirmation");
  assert.equal(res?.drafts?.[0].intent.type, "settle");
  assert.ok(res?.reply?.includes("unusually large"));
  // the stashed intent, executed after a "yes", records exactly the asked amount
  const result = await service.execute(res!.drafts![0].intent, execCtx);
  assert.ok(result.reply?.includes("🤝 Settled"));
  assert.equal(ledger.settlementHistory(G, 100).length, before + 1);
}

// ---- 13. thrash guard: identical write repeated across turns is NOT re-executed ----
{
  const before = ledger.history(G, 100).length;
  const dup = { amount: 75, description: "dedupe-test", payer: "me", participants: "all" };
  const mock = new MockAdapter([
    calls([{ id: "a", name: "add_expense", input: dup }]),
    calls([{ id: "b", name: "add_expense", input: dup }]),
    (call) => {
      const secondResult = toolTurns(call)[1].results[0];
      assert.equal(secondResult.isError, true);
      assert.ok(secondResult.content.includes("double-record"));
      return end();
    },
  ]);
  const res = await runAgent("add 75 dedupe-test", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.history(G, 100).length, before + 1, "the duplicate write must not execute");
  assert.equal((res?.reply?.match(/dedupe-test/g) ?? []).length, 1, "only one confirmation");
}

// ---- 14. repeated identical read gets the cached result instead of re-running ----
{
  const mock = new MockAdapter([
    calls([{ id: "a", name: "get_stats", input: {} }]),
    calls([{ id: "b", name: "get_stats", input: {} }]),
    (call) => {
      const second = toolTurns(call)[1].results[0];
      assert.ok(second.content.includes("cached"), "repeat read should be served from cache");
      return end("done");
    },
  ]);
  await runAgent("stats twice", promptCtx, execCtx, deps(mock));
}

// ---- 15. edit_entry above the safety threshold → draft, entry unchanged ----
// Regression: the gate used to check only add_expense/settle, so an entry could be
// added small and then edited to any amount at all. (prod: e16 → ₹50,00,00,000)
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 10000 }], amountCents: 10000, description: "gate-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 500000 } }]),
    end(),
  ]);
  const res = await runAgent("make it 500000", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "edit_entry", "a huge edit must ask before writing");
  assert.ok(res?.reply?.includes("unusually large"));
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 10000, "nothing may change before confirmation");
}

// ---- 16. edit_entry with an amount the user never stated → draft ----
// Regression: "snehith owes full" (no number at all) produced a silent 10x rewrite.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 5000 }], amountCents: 5000, description: "unlicensed-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 900 } }]),
    end(),
  ]);
  const res = await runAgent("snehith owes full", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "edit_entry", "an invented amount must ask first");
  assert.ok(res?.reply?.includes(`📝 Check this before I record it:\n✏️ *e${rec.id}*`), `unexpected draft: ${res?.reply}`);
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 5000, "amount must not change");
}

// ---- 17. explicit correction: the amount IS in the message → applied, no prompt ----
// The common repair path must stay friction-free.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 200000 }], amountCents: 200000, description: "licensed-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 200 } }]),
    end(),
  ]);
  const res = await runAgent("it was 200 not 2000", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined, "a stated amount must not need confirmation");
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 20000, "the correction must be applied");
  assert.ok(res?.reply?.includes("✏️ Updated"));
}

// ---- 18. Indian shorthand counts as stated: "make it 1.2k" licenses 1200 ----
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 50000 }], amountCents: 50000, description: "shorthand-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 1200 } }]),
    end(),
  ]);
  const res = await runAgent("make it 1.2k", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined, "1.2k must license 1200");
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 120000);
}

// ---- 19. the prod scenario end-to-end: "X owes the whole thing" actually re-splits ----
// Previously the model had no field for this, wrote it into the description, and
// then insisted the split had changed. Now it is a real edit, and the confirmation
// shows the resulting shares so a false claim would be visible.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: RAVI, paidCents: 60000 }], amountCents: 60000, description: "matrimony",
    createdBy: RAVI, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, participants: ["Snehith"] } }]),
    end(),
  ]);
  const res = await runAgent("snehith owes full, shouldn't be split", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined, "no amount changed, so nothing to confirm");
  const after = ledger.getExpense(rec.id)!;
  assert.equal(after.splits.length, 1, "only Snehith should share it");
  assert.equal(after.splits[0].userJid, SNEH);
  assert.equal(after.splits[0].shareCents, 60000);
  assert.equal(after.amountCents, 60000, "the total must be untouched");
  assert.ok(res?.reply?.includes("Snehith ₹600"), `confirmation must show the new split: ${res?.reply}`);
}

// ---- 20. a description-only edit cannot silently stand in for a split change ----
// The old failure wrote the request into the label; that must leave shares alone.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: RAVI, paidCents: 40000 }], amountCents: 40000, description: "dinner",
    createdBy: RAVI, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newDescription: "dinner (Snehith owes full)" } }]),
    end(),
  ]);
  await runAgent("label it snehith owes full", promptCtx, execCtx, deps(mock));
  const after = ledger.getExpense(rec.id)!;
  assert.equal(after.splits.length, 2, "a label change must not touch the split");
  assert.equal(after.splits[0].shareCents, 20000, "shares stay 50/50");
}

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
  assert.equal(res?.drafts, undefined, "1757 is stated, so no confirmation is needed");
  const rec = ledger.getExpense(res!.txRef!.id)!;
  assert.equal(rec.payers.length, 2);
  assert.equal(rec.amountCents, 175700);
  assert.ok(res?.reply?.includes("+"), `breakdown should show both payers: ${res?.reply}`);
}

// ---- 21b. add_expense with payers but NO amount field at all → total is derived ----
// Regression: buildIntent used to reject any call missing `amount`, even though
// Task 2 made AddExpenseIntent.amount optional specifically so the total could
// come from `payers`. That made the derived-total path unreachable through the
// agent — the only path real users have.
{
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "add_expense", input: {
      description: "derived-total tickets",
      payers: [{ name: "Snehith", amount: 300 }, { name: "Ravi", amount: 200 }],
      participants: "all", splitMode: "equal" } }]),
    end(),
  ]);
  const res = await runAgent("snehith paid 300 and ravi paid 200 for tickets",
    promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined, "no guard should reject the amount-less shape");
  assert.ok(res?.txRef, `expected a write, got: ${JSON.stringify(res)}`);
  const rec = ledger.getExpense(res!.txRef!.id)!;
  assert.equal(rec.payers.length, 2);
  assert.equal(rec.amountCents, 50000, "total must be derived from the payers, 300+200");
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
    end(),
  ]);
  const res = await runAgent("we paid 90000 each", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "add_expense",
    "a derived total over the ceiling must still ask");
  assert.ok(res?.reply?.includes("unusually large"));
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
}

// ---- 23. editing the payer set through the tool surface ----
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "tool-repayer",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 200 }] } }]),
    end(),
  ]);
  await runAgent("actually snehith paid 400 and ravi 200", promptCtx, execCtx, deps(mock));
  const after = ledger.getExpense(rec.id)!;
  assert.equal(after.payers.length, 2);
  assert.equal(after.amountCents, 60000, "total must stay ₹600 (400+200), not drift");
  const snehPaid = after.payers.find((p) => p.userJid === SNEH)?.paidCents;
  const raviPaid = after.payers.find((p) => p.userJid === RAVI)?.paidCents;
  assert.equal(snehPaid, 40000, "Snehith must be recorded as paying exactly ₹400");
  assert.equal(raviPaid, 20000, "Ravi must be recorded as paying exactly ₹200");
}

// ---- 24. edit_entry's benign no-op clarify must not read as a tool error ----
// Regression: Task 3 made this no-op set `error: true` on the ExecResult purely
// so Service.execute's write-audit gate would skip it (nothing was written).
// executeTool read that flag literally and turned it into `isError: true` on
// the ToolOutcome — so the model (and both provider adapters: Anthropic's
// is_error block, OpenAI's "ERROR: " prefix) was told the tool call FAILED,
// when really it's just a clarifying question. Distinguished structurally via
// ExecResult.noop (fix round 2) rather than by sniffing the reply text for a
// ⚠️ prefix — a future non-⚠️-prefixed genuine error would otherwise have
// been silently reported to the model as a SUCCESS.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 30000 }], amountCents: 30000, description: "noop-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}` } }]),
    (call) => {
      const r = toolTurns(call)[0].results[0];
      assert.notEqual(r.isError, true, "a clarifying question must not be reported as a tool error");
      assert.ok(r.content.includes("What should I change"), `unexpected content: ${r.content}`);
      return end("What should I change it to?");
    },
  ]);
  const res = await runAgent("edit that", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.history(G, 200).length, before, "a no-op edit must not write anything");
  assert.ok(res?.reply?.includes("What should I change"));
}

// ---- 25. brake 2, fix round 2: the DERIVED total is not enough — a
// separately-stated `newAmount` must ITSELF be licensed ----
// Regression (fix round 1): `licensed` only ever inspected the payer
// amounts, never `intent.amount`. So a model could send every payer amount
// correctly (each individually stated) alongside a completely invented
// `newAmount`, and the brake would wave it through because it never looked
// at the total at all.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "brake2-total-not-licensed",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 800,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 200 }] } }]),
    (call) => {
      // The draft gate's dry run refuses payers that don't add up to the
      // total, so this can't even reach the "yes" stage: the model is told
      // it failed.
      assert.equal(toolTurns(call)[0].results[0].isError, true, "the dry run must refuse 400+200 ≠ 800");
      return end();
    },
  ]);
  const res = await runAgent("actually snehith paid 400 and ravi 200", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined,
    "newAmount 800 never appears in the message and the payers don't add up to it — no draft, no write");
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 60000, "the entry must be untouched");
}

// ---- 26. brake 2: the coordinator's literal exploit — invented total +
// a re-used payer amount ----
// message : "actually snehith paid 400 and ravi 200"   <- never says 800
// call    : edit_entry { newAmount: 800, newPayers: [{Snehith,400},{Ravi,400}] }
// Before fix round 2 this silently rewrote e<id> from ₹600 to ₹800.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "brake2-exploit-regression",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 800,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 400 }] } }]),
    end(),
  ]);
  const res = await runAgent("actually snehith paid 400 and ravi 200", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "edit_entry", "the exploit must now ask, not write");
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 60000, "e<id> must stay ₹600, not become ₹800");
}

// ---- 27. brake 2: occurrence counting — one stated "400" licenses exactly
// ONE payer entry of 400, not two ----
{
  const rec = ledger.addExpense({
    // ₹800, so [400, 400] is a consistent payer set and the dry run drafts it —
    // the test is about licensing, not the Σpaid = total check.
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 80000 }], amountCents: 80000, description: "brake2-occurrence-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 400 }] } }]),
    end(),
  ]);
  const res = await runAgent("actually snehith paid 400", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "edit_entry",
    "the message states 400 once — it must not license two payer entries of 400");
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
}

// ---- 28. brake 2: a payer amount the message never states at all must ask ----
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: RAVI, paidCents: 60000 }], amountCents: 60000, description: "brake2-unstated-payer-test",
    createdBy: RAVI, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`,
      newPayers: [{ name: "Snehith", amount: 600 }] } }]),
    end(),
  ]);
  const res = await runAgent("actually snehith paid, not ravi", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "edit_entry",
    "600 is never stated in the message — must ask even though it happens to match the old total");
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
}

// ---- 29. brake 1 (ceiling): a small STATED amount paired with huge payer
// entries must not slip under the ceiling ----
// Regression: the ceiling used amountOf(), which prefers a stated `amount`
// over the payers' derived sum — so `amount: 100` with payers summing to
// ₹1,80,000 sailed straight past the ₹1,00,000 ceiling.
{
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "add_expense", input: {
      amount: 100, description: "ceiling-max-test",
      payers: [{ name: "Snehith", amount: 90000 }, { name: "Ravi", amount: 90000 }],
      participants: "all", splitMode: "equal" } }]),
    (call) => {
      // Payers that contradict the total can't be drafted: the dry run
      // refuses them, so the model is told the call failed.
      assert.equal(toolTurns(call)[0].results[0].isError, true, "the dry run must refuse 90000+90000 ≠ 100");
      return end();
    },
  ]);
  const res = await runAgent("small stated total but huge payers", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined);
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
  // ...and the gate itself still classifies it by the payers' sum, not the stated 100.
  assert.equal(
    needsDraft(
      { type: "add_expense", amount: 100, description: "x", payer: "me", participants: "all", splitMode: "equal",
        payers: [{ name: "Snehith", amount: 90000 }, { name: "Ravi", amount: 90000 }] },
      { userText: "100 90000 90000", hasImage: false }
    ),
    "large",
    "a small stated amount with huge payer entries must still hit the ceiling"
  );
}

// ---- 30. malformed payers on add_expense must be a hard error, not a
// silent single-payer misattribution ----
// Regression: buildIntent treated "payers array present but one entry
// invalid" the same as "no payers at all", falling back to `payer` and
// recording the WHOLE amount against one person while reporting ok:true.
//
// The tool-result claims below are captured into a variable INSIDE the
// mock's callback and asserted AFTER runAgent returns, not inline in the
// callback. A throw inside a MockAdapter script step happens while
// runAgent is awaiting deps.adapter.chat(), which runAgent's own
// try/catch swallows (converting it into a generic "something went
// wrong" closing message) — so an assert.* inside the callback can never
// fail this suite; only its side effects (a captured value, a write that
// did or didn't happen) can be checked afterward.
{
  const before = ledger.history(G, 200).length;
  let toolResult: { id: string; content: string; isError?: boolean } | undefined;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "add_expense", input: {
      amount: 1757, description: "malformed-payers-test", payer: "Snehith",
      payers: [{ name: "Snehith", amount: 1087 }, { name: "Ravi", amount: 0 }],
      participants: "all", splitMode: "equal" } }]),
    (call) => {
      toolResult = toolTurns(call)[0].results[0];
      return end("Could you tell me exactly what each person paid?");
    },
  ]);
  await runAgent("odyssey tickets 1757, I paid 1087 and ravi paid 0??", promptCtx, execCtx, deps(mock));
  assert.equal(toolResult?.isError, true,
    "a payers entry with a non-positive amount must be a hard error, not a silent single-payer fallback");
  assert.ok(toolResult?.content.includes("positive amount"), `unexpected content: ${toolResult?.content}`);
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written on a malformed payers array");
}

// ---- 31. malformed newPayers on edit_entry must also be a hard error — not
// silently dropped while another stated change in the SAME call still applies ----
// A call with only bad `newPayers` and nothing else coincidentally lands in
// the pre-existing "nothing to change" no-op (harmless). Pairing it with a
// second stated field (newDescription) is what actually exposes the bug:
// without the guard, the description change alone would go through while
// the payer correction is silently dropped — success reported, entry wrong.
// Same capture-then-assert structure as test 30, for the same reason.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "malformed-newpayers-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  let toolResult: { id: string; content: string; isError?: boolean } | undefined;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`,
      newDescription: "trip tickets",
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: -1 }] } }]),
    (call) => {
      toolResult = toolTurns(call)[0].results[0];
      return end();
    },
  ]);
  await runAgent("actually snehith paid 400 and ravi -1 oops, and relabel it trip tickets", promptCtx, execCtx, deps(mock));
  assert.equal(toolResult?.isError, true,
    "a malformed newPayers array must error outright, not silently apply the OTHER stated change while dropping the payer correction");
  assert.ok(toolResult?.content.includes("positive amount"), `unexpected content: ${toolResult?.content}`);
  const after = ledger.getExpense(rec.id)!;
  assert.equal(after.payers.length, 1, "the original single payer must be untouched");
  assert.equal(after.amountCents, 60000);
  assert.equal(after.description, "malformed-newpayers-test", "the description must NOT change either — the whole call must be refused");
}

// ---- 32. brake 2, IMPORTANT-1 fix: an exactly-consistent multi-payer edit
// (newAmount + newPayers where the payers sum to newAmount) writes without
// asking, even though the total itself was never separately restated ----
// Regression: requiring a SEPARATE stated occurrence for `intent.amount`
// meant the flagship "I paid X and they paid Y, total Z" edit was
// re-blocked whenever the model (correctly, per the tool schema and
// prompt) also supplied newAmount. Fixed by treating `intent.amount` as
// licensed when it arithmetically equals the payers' total — pure
// arithmetic over numbers that already each passed their own occurrence
// check, so it cannot reopen test 26's exploit (proved directly below).
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "brake2-consistent-total-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 600,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 200 }] } }]),
    end(),
  ]);
  const res = await runAgent("actually snehith paid 400 and ravi 200", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined,
    "an exactly-consistent newAmount (600 = 400+200) must not be re-blocked just because 600 itself isn't restated");
  const after = ledger.getExpense(rec.id)!;
  assert.equal(after.amountCents, 60000);
  assert.equal(after.payers.find((p) => p.userJid === SNEH)?.paidCents, 40000);
  assert.equal(after.payers.find((p) => p.userJid === RAVI)?.paidCents, 20000);
}

// ---- 33. the IMPORTANT-1 fix cannot reopen test 26's exploit: re-verify
// directly with the arithmetic-equality path now live ----
// {newAmount:800, newPayers:[{Snehith,400},{Ravi,400}]} against a message
// that states 400 and 200 (never 800). Note 400+400 DOES equal newAmount
// (800) arithmetically — so if the equality shortcut ran unconditionally,
// this would sail through. It doesn't, because the per-payer occurrence
// check runs first and unconditionally, independent of the total: Ravi's
// second 400 can never be licensed (the message says "400" only once), so
// `licensed` is already false before the arithmetic-equality branch is
// even reached. Same case as test 26; re-asserted here explicitly against
// the new code to make the non-bypass reasoning checkable on its own.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "brake2-exploit-still-blocked",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const before = ledger.history(G, 200).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 800,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 400 }] } }]),
    end(),
  ]);
  const res = await runAgent("actually snehith paid 400 and ravi 200", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "edit_entry",
    "800 = 400+400 arithmetically, but Ravi's 400 can never be individually licensed — must still ask");
  assert.equal(ledger.history(G, 200).length, before, "nothing may be written");
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 60000);
}

// ---- T2: the `payers.length > 1` qualifier in brake 2's arithmetic-equality
// shortcut (now `typed()` in src/core/draft.ts, which the draft gate calls) must still ask when there is
// exactly ONE payer, even though newAmount equals that sole payer's amount
// and the number is stated only ONCE. With one payer, "the total" and "that
// payer's amount" are the same figure, so without the qualifier the
// occurrence check would be satisfied twice by a single mention — silently
// re-loosening brake 2 to the weaker "is this number stated anywhere" test.
// Mutation-proved: deleting `intent.payers.length > 1 &&` from that
// condition turns this red — see final-fix-report.md. ----
{
  const rec = ledger.addExpense({
    // ₹500, so the edit to 900 is a real change the dry run can draft (an
    // edit that changes nothing writes no rows and has nothing to show).
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 50000 }], amountCents: 50000, description: "t2-single-payer-qualifier-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 900,
      newPayers: [{ name: "Snehith", amount: 900 }] } }]),
    end(),
  ]);
  const res = await runAgent("actually snehith paid 900", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.[0].intent.type, "edit_entry",
    "a single payer whose amount equals newAmount, stated only once, must still ask — not be double-licensed by one occurrence");
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 50000, "nothing may change before confirmation");
  assert.equal(ledger.getExpense(rec.id)!.payers[0].paidCents, 50000);
  // The licensing rule itself, independent of the fixture (the original
  // ₹900 → ₹900 edit is a no-change noop now, so it can't show a draft).
  assert.equal(
    needsDraft({ type: "edit_entry", ref: `e${rec.id}`, amount: 900, payers: [{ name: "Snehith", amount: 900 }] },
      { userText: "actually snehith paid 900", hasImage: false }),
    "untyped"
  );
}

// ---- a gated edit that changes nothing: no "Updated", no txRef, no draft ----
for (const via of ["image", "confirm"] as const) {
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 70000 }], amountCents: 70000, description: `same-edit-${via}`,
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const img = { base64: Buffer.from([0xff, 0xd8, 0xff]).toString("base64"), mime: "image/jpeg" };
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 700, ...(via === "confirm" ? { confirm: true } : {}) } }]),
    (call) => {
      const r = toolTurns(call)[0].results[0];
      assert.match(r.content, /Nothing to change/);
      assert.doesNotMatch(r.content, /"ok":true/);
      return end();
    },
  ]);
  const res = await runAgent("make it 700", promptCtx, execCtx, deps(mock), via === "image" ? img : undefined);
  assert.equal(res?.txRefs, undefined, `${via}: a no-change edit has no txRef`);
  assert.equal(res?.drafts, undefined, `${via}: nothing to draft`);
  assert.doesNotMatch(res?.reply ?? "", /Updated/);
}

// ---- a repeated drafted call is refused with its own message ----
{
  const dup = { amount: 410, description: "redraft-test", payer: "me", participants: "all", splitMode: "equal", confirm: true };
  const mock = new MockAdapter([
    calls([{ id: "a", name: "add_expense", input: dup }]),
    calls([{ id: "b", name: "add_expense", input: dup }]),
    (call) => {
      const second = toolTurns(call)[1].results[0];
      assert.equal(second.isError, true);
      assert.equal(second.content, "already drafted this exact call — it's waiting for the user's yes. Don't call it again.");
      return end();
    },
  ]);
  const res = await runAgent("410 redraft-test", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.length, 1, "a repeat must not draft twice");
}

// ---- adapter failure after a draft but before any write: no "completed" claim ----
{
  const mock = new MockAdapter([
    calls([{ id: "a", name: "add_expense", input: { amount: 420, description: "crash-draft", payer: "me", participants: "all", splitMode: "equal", confirm: true } }]),
    () => { throw new Error("api down"); },
  ]);
  const res = await runAgent("420 crash-draft", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.length, 1);
  assert.ok(res!.reply!.includes("⚠️ Something went wrong partway."));
  assert.doesNotMatch(res!.reply!, /what I completed/);
}

// ---- txRefs: every write's entry, in order ----
{
  const mock = new MockAdapter([
    calls([
      { id: "t1", name: "add_expense", input: { amount: 100, description: "tea", payer: "me", participants: "all", splitMode: "equal" } },
      { id: "t2", name: "settle", input: { to: "Ravi", amount: 50 } },
    ]),
    end(),
  ]);
  const res = await runAgent("paid 100 for tea, and I paid Ravi 50", promptCtx, execCtx, deps(mock));
  assert.deepEqual(res?.txRefs?.map((r) => r.kind), ["expense", "settlement"]);
}

// ---- drafts: photo floor, flag, typed, many per turn ----
{
  const img = { base64: Buffer.from([0xff, 0xd8, 0xff]).toString("base64"), mime: "image/jpeg" };
  const before = ledger.history(G, 100).length;
  // photo, no confirm flag → still a draft, nothing written
  let mock = new MockAdapter([
    calls([{ id: "p1", name: "add_expense", input: { amount: 2412, description: "bill", payer: "me", participants: "all", splitMode: "equal", breakdown: "₹2,100 + GST" } }]),
    end("Logged!"),
  ]);
  let res = await runAgent("split this", promptCtx, execCtx, deps(mock), img);
  assert.equal(res?.drafts?.length, 1);
  assert.equal(ledger.history(G, 100).length, before, "photo expense must not record without yes");
  assert.match(res!.reply!, /📝 Check this before I record it:\n\*bill\* ₹2,412/);
  assert.match(res!.reply!, /_₹2,100 \+ GST_/);
  // the tool result told the model it's not recorded
  assert.match(toolTurns(mock.calls[1])[0].results[0].content, /NOT recorded/);

  // typed + no flag → records straight away
  mock = new MockAdapter([
    calls([{ id: "q1", name: "add_expense", input: { amount: 300, description: "chai", payer: "me", participants: "all", splitMode: "equal" } }]),
    end(),
  ]);
  res = await runAgent("paid 300 for chai", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts, undefined);
  assert.equal(ledger.history(G, 100).length, before + 1);

  // confirm: true → draft even when typed
  mock = new MockAdapter([
    calls([{ id: "r1", name: "add_expense", input: { amount: 900, description: "cab", payer: "me", participants: ["me", "Ravi"], splitMode: "shares", values: [2, 1], confirm: true } }]),
    end(),
  ]);
  res = await runAgent("900 cab, I take 2 shares", promptCtx, execCtx, deps(mock));
  assert.equal(res?.drafts?.length, 1);
  assert.equal(ledger.history(G, 100).length, before + 1);

  // two drafts + one plain write in one turn: the loop doesn't stop at the first draft
  mock = new MockAdapter([
    calls([
      { id: "s1", name: "add_expense", input: { amount: 450, description: "a", payer: "me", participants: "all", splitMode: "equal", confirm: true } },
      { id: "s2", name: "add_expense", input: { amount: 120, description: "b", payer: "me", participants: "all", splitMode: "equal" } },
      { id: "s3", name: "add_expense", input: { amount: 999, description: "c", payer: "me", participants: "all", splitMode: "equal" } },
    ]),
    end(),
  ]);
  res = await runAgent("450 for a (check it), 120 for b, and c", promptCtx, execCtx, deps(mock));
  assert.deepEqual(res?.drafts?.map((d) => (d.intent as { description: string }).description), ["a", "c"]);
  assert.ok(ledger.history(G, 100).some((e) => e.description === "b"), "b recorded immediately");
  assert.match(res!.reply!, /📝 Check these before I record them:\n1\. \*a\*/);
  assert.ok(res!.reply!.endsWith("Reply *yes* to record all, *no* to drop, or tell me what to change."));

  // forceDraft (a revision turn) drafts even a plain typed add
  mock = new MockAdapter([
    calls([{ id: "f1", name: "add_expense", input: { amount: 300, description: "chai2", payer: "me", participants: "all", splitMode: "equal" } }]),
    end(),
  ]);
  res = await runAgent("make it 300", promptCtx, execCtx, deps(mock), undefined, { forceDraft: true });
  assert.equal(res?.drafts?.length, 1);

  // the schema exposes `confirm` on add_expense and edit_entry
  const tools = mock.calls[0].tools;
  for (const n of ["add_expense", "edit_entry"])
    assert.ok((tools.find((t) => t.name === n)!.schema as { properties: Record<string, unknown> }).properties.confirm);
}

// ---- a drafted call repeated WITHOUT confirm must not record (it'd double on "yes") ----
{
  const base = { amount: 430, description: "dup-noconfirm", payer: "me", participants: "all", splitMode: "equal" };
  const before = ledger.history(G, 1000).length;
  const mock = new MockAdapter([
    calls([{ id: "n1", name: "add_expense", input: { ...base, confirm: true } }]),
    calls([{ id: "n2", name: "add_expense", input: base }]),
    (call) => {
      second = toolTurns(call).at(-1)!.results[0];
      return end();
    },
  ]);
  let second: { content: string; isError?: boolean } | undefined;
  const res = await runAgent("430 for dup-noconfirm split all", promptCtx, execCtx, deps(mock));
  assert.equal(second?.isError, true);
  assert.equal(second?.content, "already drafted this exact call — it's waiting for the user's yes. Don't call it again.");
  assert.equal(res?.drafts?.length, 1, "drafts 1");
  assert.equal(ledger.history(G, 1000).length, before, "recorded 0");
  assert.ok(!ledger.history(G, 1000).some((e) => e.description === "dup-noconfirm"));
}

console.log("✅ all agent tests passed");
