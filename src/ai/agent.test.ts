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
  const res = await runAgent("thrash", promptCtx, execCtx, deps(mock));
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

// ---- 12. suspiciously large amount → needsConfirm, NOTHING written ----
{
  const before = ledger.settlementHistory(G, 100).length;
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "settle", input: { amount: 999199.68, from: "me", to: "Ravi" } }]),
  ]);
  const res = await runAgent("settle the debts shown here", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.settlementHistory(G, 100).length, before, "nothing may be written before confirmation");
  assert.equal(res?.needsConfirm?.intent.type, "settle");
  assert.ok(res?.reply?.includes("unusually large"));
  // the stashed intent, executed after a "yes", records exactly the asked amount
  const result = await service.execute(res!.needsConfirm!.intent, execCtx);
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

// ---- 15. edit_entry above the safety threshold → needsConfirm, entry unchanged ----
// Regression: the gate used to check only add_expense/settle, so an entry could be
// added small and then edited to any amount at all. (prod: e16 → ₹50,00,00,000)
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 10000 }], amountCents: 10000, description: "gate-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  });
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 500000 } }]),
  ]);
  const res = await runAgent("make it 500000", promptCtx, execCtx, deps(mock));
  assert.equal(res?.needsConfirm?.intent.type, "edit_entry", "a huge edit must ask before writing");
  assert.ok(res?.reply?.includes("unusually large"));
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 10000, "nothing may change before confirmation");
}

// ---- 16. edit_entry with an amount the user never stated → needsConfirm ----
// Regression: "snehith owes full" (no number at all) produced a silent 10x rewrite.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 5000 }], amountCents: 5000, description: "unlicensed-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  });
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 900 } }]),
  ]);
  const res = await runAgent("snehith owes full", promptCtx, execCtx, deps(mock));
  assert.equal(res?.needsConfirm?.intent.type, "edit_entry", "an invented amount must ask first");
  assert.ok(res?.reply?.includes("didn't mention"), `unexpected question: ${res?.reply}`);
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 5000, "amount must not change");
}

// ---- 17. explicit correction: the amount IS in the message → applied, no prompt ----
// The common repair path must stay friction-free.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 200000 }], amountCents: 200000, description: "licensed-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  });
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 200 } }]),
    end(),
  ]);
  const res = await runAgent("it was 200 not 2000", promptCtx, execCtx, deps(mock));
  assert.equal(res?.needsConfirm, undefined, "a stated amount must not need confirmation");
  assert.equal(ledger.getExpense(rec.id)!.amountCents, 20000, "the correction must be applied");
  assert.ok(res?.reply?.includes("✏️ Updated"));
}

// ---- 18. Indian shorthand counts as stated: "make it 1.2k" licenses 1200 ----
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 50000 }], amountCents: 50000, description: "shorthand-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  });
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, newAmount: 1200 } }]),
    end(),
  ]);
  const res = await runAgent("make it 1.2k", promptCtx, execCtx, deps(mock));
  assert.equal(res?.needsConfirm, undefined, "1.2k must license 1200");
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
  });
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`, participants: ["Snehith"] } }]),
    end(),
  ]);
  const res = await runAgent("snehith owes full, shouldn't be split", promptCtx, execCtx, deps(mock));
  assert.equal(res?.needsConfirm, undefined, "no amount changed, so nothing to confirm");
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
  });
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
  assert.equal(res?.needsConfirm, undefined, "1757 is stated, so no confirmation is needed");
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
  assert.equal(res?.needsConfirm, undefined, "no guard should reject the amount-less shape");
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
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "tool-repayer",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  });
  const mock = new MockAdapter([
    calls([{ id: "t1", name: "edit_entry", input: { ref: `e${rec.id}`,
      newPayers: [{ name: "Snehith", amount: 400 }, { name: "Ravi", amount: 200 }] } }]),
    end(),
  ]);
  await runAgent("actually snehith paid 400 and ravi 200", promptCtx, execCtx, deps(mock));
  assert.equal(ledger.getExpense(rec.id)!.payers.length, 2);
}

// ---- 24. edit_entry's benign no-op clarify must not read as a tool error ----
// Regression: Task 3 made this no-op set `error: true` on the ExecResult purely
// so Service.execute's write-audit gate would skip it (nothing was written).
// executeTool read that flag literally and turned it into `isError: true` on
// the ToolOutcome — so the model (and both provider adapters: Anthropic's
// is_error block, OpenAI's "ERROR: " prefix) was told the tool call FAILED,
// when really it's just a clarifying question. Every genuine failure reply is
// ⚠️-prefixed; this one isn't, and that's the signal used to tell them apart.
{
  const rec = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 30000 }], amountCents: 30000, description: "noop-edit-test",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  });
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

console.log("✅ all agent tests passed");
