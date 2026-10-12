/**
 * MessageHandler tests on the deterministic (no-LLM) paths: /commands and
 * pending-question answers. A FakeSock stands in for Baileys. Run: npm test
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WAMessage, WASocket } from "@whiskeysockets/baileys";
import { openDb } from "../core/db.js";
import { Ledger } from "../core/ledger.js";
import { MessageHandler } from "./handler.js";

delete process.env.SPLIX_DEBUG; // .env on this box sets it; keep test output clean

const ledger = new Ledger(openDb(join(mkdtempSync(join(tmpdir(), "splix-handler-test-")), "test.db")));

const G = "1111-2222@g.us";
const H = "3333-4444@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const ANU = "919000000003@s.whatsapp.net";
const KIRAN = "919000000004@s.whatsapp.net";
const BOT = "919999999999@s.whatsapp.net";
const BY = { jid: SNEH, via: "group" } as const;

ledger.upsertGroup(G, "Goa Trip");
ledger.upsertGroup(H, "Flat 402");
for (const [j, n] of [[SNEH, "Snehith"], [RAVI, "Ravi"], [ANU, "Anu"], [KIRAN, "Kiran"]] as const)
  ledger.upsertUser(j, n);
ledger.syncMembers(G, [SNEH, RAVI, ANU]);
ledger.syncMembers(H, [SNEH, KIRAN]);

class FakeSock {
  user = { id: "919999999999:7@s.whatsapp.net" };
  sent: { jid: string; text: string; id: string }[] = [];
  /** Sends to these JIDs throw, like a group the bot was removed from. */
  failFor = new Set<string>();
  /** groupMetadata answers; a missing JID throws. */
  meta = new Map<string, { subject: string; participants: { id: string }[] }>();
  private n = 0;
  async sendMessage(jid: string, content: { text?: string; react?: unknown }) {
    if (content.react) return undefined;
    if (this.failFor.has(jid)) throw new Error("not-authorized");
    const id = `bot-${++this.n}`;
    this.sent.push({ jid, text: content.text ?? "", id });
    return { key: { id } };
  }
  async groupMetadata(jid: string) {
    const m = this.meta.get(jid);
    if (!m) throw new Error("item-not-found");
    return { id: jid, ...m };
  }
}

const sock = new FakeSock();
const handler = new MessageHandler(sock as unknown as WASocket, ledger);

let seq = 0;
/** A DM from `from`; with `reply`, it quotes an earlier bot message. */
function dm(from: string, text: string, reply?: { stanzaId: string; participant?: string }): WAMessage {
  const key = { remoteJid: from, fromMe: false, id: `in-${++seq}` };
  if (!reply) return { key, message: { conversation: text } } as WAMessage;
  return {
    key,
    message: {
      extendedTextMessage: {
        text,
        contextInfo: {
          stanzaId: reply.stanzaId,
          participant: reply.participant,
          quotedMessage: { conversation: "✅ earlier confirmation" },
        },
      },
    },
  } as WAMessage;
}
const lastTo = (jid: string) => [...sock.sent].reverse().find((s) => s.jid === jid)?.text ?? "";

// ---- Task 2: "undo" as a reply to a DM confirmation, sender in two groups ----
for (const participant of [BOT, undefined]) {
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 50000 }], amountCents: 50000,
    description: "chai", createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  // The handler anchors DM confirmations to the DM chat JID.
  const confirmId = `confirm-${e.id}`;
  ledger.rememberMessageRef(confirmId, SNEH, "expense", e.id);
  await handler.onMessage(dm(SNEH, "/undo", { stanzaId: confirmId, participant }));
  assert.match(lastTo(SNEH), /Removed e\d+/, `participant=${participant}: ${lastTo(SNEH)}`);
  assert.equal(ledger.getEntry("expense", e.id, G), undefined);
}

// ---- Task 3a: DM clarify, single-group sender → learns, then records ----
{
  await handler.onMessage(dm(ANU, "/paid bujji 300"));
  assert.match(lastTo(ANU), /bujji/);
  await handler.onMessage(dm(ANU, "Ravi"));
  assert.match(lastTo(ANU), /Learned: "bujji" = Ravi in \*Goa Trip\*/, lastTo(ANU));
  assert.match(lastTo(ANU), /Settled: Anu paid Ravi ₹300/, lastTo(ANU));
  assert.ok(ledger.nicknames(G).some((n) => n.nickname === "bujji" && n.jid === RAVI));
}

// ---- Task 3b: clarify started by a reply, answered with a plain message ----
{
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 20000 }], amountCents: 20000,
    description: "fries", createdBy: SNEH, split: { participants: [SNEH, ANU], mode: "equal" },
  }, BY);
  ledger.rememberMessageRef(`confirm-${e.id}`, SNEH, "expense", e.id);
  const before = ledger.settlementHistory(G, 100).length;
  // SNEH is in two groups; only the replied-to entry says "Goa Trip".
  await handler.onMessage(dm(SNEH, "/paid chinni 150", { stanzaId: `confirm-${e.id}`, participant: BOT }));
  assert.match(lastTo(SNEH), /chinni/);
  await handler.onMessage(dm(SNEH, "Anu")); // not a reply
  assert.match(lastTo(SNEH), /Settled: Snehith paid Anu ₹150/, lastTo(SNEH));
  assert.equal(ledger.settlementHistory(G, 100).length, before + 1);
}

// ---- Task 4: remind from DM — truthful when the group post fails ----
{
  ledger.addExpense({
    groupJid: H, payers: [{ userJid: KIRAN, paidCents: 40000 }], amountCents: 40000,
    description: "groceries", createdBy: KIRAN, split: { participants: [SNEH, KIRAN], mode: "equal" },
  }, BY);
  sock.failFor.add(H);
  await handler.onMessage(dm(SNEH, "/remind Flat 402"));
  assert.match(lastTo(SNEH), /Couldn't post the reminder in \*Flat 402\*/, lastTo(SNEH));
  assert.doesNotMatch(lastTo(SNEH), /Posted a reminder/);

  sock.failFor.delete(H);
  const n = sock.sent.length;
  await handler.onMessage(dm(SNEH, "/remind Flat 402"));
  const after = sock.sent.slice(n);
  assert.equal(after[0]?.jid, H, "group post goes out first");
  assert.match(after[0]?.text ?? "", /Gentle reminder/);
  assert.equal(after[1]?.jid, SNEH);
  assert.match(after[1]?.text ?? "", /Posted a reminder in \*Flat 402\* ✅/);
}

// ---- Task 5: a removal re-syncs the roster; a failed fetch changes nothing ----
{
  assert.ok(ledger.groupsOf(KIRAN).some((g) => g.jid === H));
  sock.meta.set(H, { subject: "Flat 402", participants: [{ id: SNEH }, { id: BOT }] });
  await handler.refreshGroup(H);
  assert.ok(!ledger.groupsOf(KIRAN).some((g) => g.jid === H), "Kiran should lose access");
  assert.ok(ledger.groupsOf(SNEH).some((g) => g.jid === H));

  // Bot itself removed → metadata fetch throws → no crash, memberships kept.
  sock.meta.delete(G);
  await handler.refreshGroup(G);
  assert.ok(ledger.groupsOf(RAVI).some((g) => g.jid === G));
}

/** A group message from `from`; with `reply`, it quotes an earlier bot message. */
function group(gjid: string, from: string, text: string, reply?: { stanzaId: string; participant?: string }): WAMessage {
  const key = { remoteJid: gjid, participant: from, fromMe: false, id: `in-${++seq}` };
  if (!reply) return { key, message: { conversation: text } } as WAMessage;
  return {
    key,
    message: {
      extendedTextMessage: {
        text,
        contextInfo: { stanzaId: reply.stanzaId, participant: reply.participant, quotedMessage: { conversation: "📝" } },
      },
    },
  } as WAMessage;
}

// ---- Task 9: DM changes are announced in the group ----
{
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });

  // A DM add → DM reply first, then one note in the group.
  let n = sock.sent.length;
  await handler.onMessage(dm(ANU, "/add 300 pizza")); // Anu is only in Goa Trip
  let out = sock.sent.slice(n);
  assert.equal(out[0]?.jid, ANU);
  const note = out.find((s) => s.jid === G);
  assert.ok(note, "group should get a note");
  assert.match(note!.text, /^📝 \*Anu\* \(via DM\):\n➕ added e\d+ · \*pizza\* ₹300, paid by Anu$/);
  const eid = Number(note!.text.match(/added e(\d+)/)![1]);

  // Replying /undo to the note in the group removes that entry; a group change posts no note.
  n = sock.sent.length;
  await handler.onMessage(group(G, RAVI, "/undo", { stanzaId: note!.id, participant: BOT }));
  assert.equal(ledger.getEntry("expense", eid, G), undefined);
  assert.ok(!sock.sent.slice(n).some((s) => s.text.startsWith("📝")));

  // A DM that changes nothing posts nothing to the group.
  n = sock.sent.length;
  await handler.onMessage(dm(ANU, "/balance"));
  assert.ok(sock.sent.slice(n).every((s) => s.jid === ANU));

  // The note can't be posted → the change stays, the sender is told.
  sock.failFor.add(G);
  await handler.onMessage(dm(ANU, "/add 120 juice"));
  sock.failFor.delete(G);
  assert.ok(ledger.history(G, 50).some((e) => e.description === "juice"));
  assert.match(lastTo(ANU), /Saved, but I couldn't tell \*Goa Trip\*/);
}

console.log("handler tests passed");
