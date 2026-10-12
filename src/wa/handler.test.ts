/**
 * MessageHandler tests on the deterministic (no-LLM) paths: /commands and
 * pending-question answers. A FakeSock stands in for Baileys. Run: npm test
 */
import "./handler.env.test.js"; // must stay first: sets env before config loads
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WAMessage, WASocket } from "@whiskeysockets/baileys";
import { openDb } from "../core/db.js";
import { Ledger } from "../core/ledger.js";
import { MessageHandler } from "./handler.js";
import { Service } from "../core/service.js";
import { AttachmentStore } from "../core/attachments.js";
import type { ChatResult, ProviderAdapter } from "../ai/provider.js";

delete process.env.SPLIX_DEBUG; // .env on this box sets it; keep test output clean (also in handler.env.test.ts)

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
const store = new AttachmentStore(join(mkdtempSync(join(tmpdir(), "splix-handler-files-")), "files"));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
let downloads = 0;
/** What the fake downloader returns next (reset to JPEG after each use). */
let nextDownload: Buffer = JPEG;
const handler = new MessageHandler(sock as unknown as WASocket, ledger, {
  service: new Service(ledger, store),
  download: async () => { downloads++; const b = nextDownload; nextDownload = JPEG; return b; },
});

/** Scripted LLM: each chat() call takes the next result; an empty script throws (→ 🤷). */
class MockAdapter implements ProviderAdapter {
  readonly name = "mock";
  script: ChatResult[] = [];
  /** Everything each call was given, serialized — to check what the model saw. */
  seen: string[] = [];
  async chat(opts: unknown): Promise<ChatResult> {
    this.seen.push(JSON.stringify(opts));
    const next = this.script.shift();
    if (!next) throw new Error("mock script exhausted");
    return next;
  }
}
const llm = new MockAdapter();
(handler as unknown as { adapter: ProviderAdapter }).adapter = llm;
const llmEnd = (text = ""): ChatResult => ({ text, toolCalls: [], stop: "end", usage: { in: 1, out: 1 } });
const llmCalls = (toolCalls: { id: string; name: string; input: Record<string, unknown> }[]): ChatResult =>
  ({ text: "", toolCalls, stop: "tool_use", usage: { in: 1, out: 1 } });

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

/** A group photo from `from`, optionally captioned and replying to a bot message. */
function photo(gjid: string, from: string, caption: string | undefined, reply?: { stanzaId: string; participant?: string }): WAMessage {
  const key = { remoteJid: gjid, participant: from, fromMe: false, id: `in-${++seq}` };
  return {
    key,
    message: {
      imageMessage: {
        mimetype: "image/jpeg",
        ...(caption ? { caption } : {}),
        ...(reply ? { contextInfo: { stanzaId: reply.stanzaId, participant: reply.participant, quotedMessage: { conversation: "✅" } } } : {}),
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

// ---- Attachments: photo replies, notes, removal ----
{
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });
  await handler.onMessage(group(G, SNEH, "Splix /add 900 dinner")); // groups need addressing
  const conf = [...sock.sent].reverse().find((s) => s.jid === G && s.text.startsWith("✅"))!;
  const eid = Number(conf.text.match(/\(e(\d+)/)![1]);

  // A captionless photo replying to the confirmation attaches; the AI is never involved.
  let n = sock.sent.length;
  await handler.onMessage(photo(G, RAVI, undefined, { stanzaId: conf.id, participant: BOT }));
  const added = sock.sent.slice(n).find((s) => s.jid === G)!;
  assert.equal(added.text, `📎 Photo added to *e${eid}*.`);
  assert.equal(ledger.photoCount(G, "expense", eid), 1);

  // "wrong" on the 📎 message removes the photo and keeps the expense.
  await handler.onMessage(group(G, RAVI, "wrong", { stanzaId: added.id, participant: BOT }));
  assert.equal(lastTo(G), `🗑️ Removed the photo from *e${eid}*.`);
  assert.equal(ledger.photoCount(G, "expense", eid), 0);
  assert.ok(ledger.getEntry("expense", eid, G), "the expense must survive");

  // note: replying to the confirmation; then "wrong" on the 🗒️ reply removes only the note.
  n = sock.sent.length;
  await handler.onMessage(group(G, ANU, "note: Anu paid by card", { stanzaId: conf.id, participant: BOT }));
  const noted = sock.sent.slice(n).find((s) => s.jid === G)!;
  assert.equal(noted.text, `🗒️ Note added to *e${eid}*.`);
  await handler.onMessage(group(G, ANU, "galat", { stanzaId: noted.id, participant: BOT }));
  assert.equal(lastTo(G), `🗑️ Removed the note from *e${eid}*.`);
  assert.ok(ledger.getEntry("expense", eid, G));

  // note by ref, addressed by name; a captioned photo reply keeps the caption.
  await handler.onMessage(group(G, SNEH, `Splix note e${eid}: includes tip`));
  assert.equal(lastTo(G), `🗒️ Note added to *e${eid}*.`);
  await handler.onMessage(photo(G, SNEH, "the bill", { stanzaId: conf.id, participant: BOT }));
  assert.equal(ledger.attachmentsFor(G, "expense", eid).find((a) => a.type === "photo")?.text, "the bill");

  // A photo that replies to nothing and isn't addressed is ignored, as before.
  const before = downloads;
  n = sock.sent.length;
  await handler.onMessage(photo(G, SNEH, undefined));
  assert.equal(downloads, before, "unaddressed photos are never downloaded");
  assert.equal(sock.sent.length, n);

  // From a DM: a photo replying to a DM confirmation attaches and posts a 📝 note in the group.
  await handler.onMessage(dm(ANU, "/add 200 cab"));
  const dmConf = [...sock.sent].reverse().find((s) => s.jid === ANU && s.text.startsWith("✅"))!;
  const cab = Number(dmConf.text.match(/\(e(\d+)/)![1]);
  n = sock.sent.length;
  await handler.onMessage({
    key: { remoteJid: ANU, fromMe: false, id: `in-${++seq}` },
    message: { imageMessage: { mimetype: "image/jpeg", contextInfo: { stanzaId: dmConf.id, quotedMessage: { conversation: "✅" } } } },
  } as WAMessage);
  const out = sock.sent.slice(n);
  assert.equal(out.find((s) => s.jid === ANU)?.text, `📎 Photo added to *e${cab}*.\n📌 Goa Trip`);
  const groupNote = out.find((s) => s.jid === G)!;
  assert.match(groupNote.text, new RegExp(`📎 added a photo to e${cab}`));

  // "wrong" replying to that group note removes only the photo — never the expense.
  assert.equal(ledger.photoCount(G, "expense", cab), 1);
  const scriptLen = llm.script.length;
  await handler.onMessage({
    key: { remoteJid: G, participant: RAVI, fromMe: false, id: `in-${++seq}` },
    message: {
      extendedTextMessage: {
        text: "wrong",
        contextInfo: { stanzaId: groupNote.id, participant: BOT, quotedMessage: { conversation: groupNote.text } },
      },
    },
  } as WAMessage);
  assert.equal(lastTo(G), `🗑️ Removed the photo from *e${cab}*.`);
  assert.equal(ledger.photoCount(G, "expense", cab), 0);
  assert.ok(ledger.getEntry("expense", cab, G), "the expense must survive a 'wrong' on the DM-mirror note");
  assert.equal(llm.script.length, scriptLen);
}

// ---- Removal words anywhere in a reply to a 📎 message remove only the photo ----
{
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 30000 }], amountCents: 30000,
    description: "snacks", createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  ledger.rememberMessageRef(`conf-snacks-${e.id}`, G, "expense", e.id);
  for (const words of ["galat hai", "this photo is wrong"]) {
    const n = sock.sent.length;
    await handler.onMessage(photo(G, RAVI, undefined, { stanzaId: `conf-snacks-${e.id}`, participant: BOT }));
    const added = sock.sent.slice(n).find((s) => s.jid === G)!;
    assert.equal(added.text, `📎 Photo added to *e${e.id}*.`);
    await handler.onMessage(group(G, RAVI, words, { stanzaId: added.id, participant: BOT }));
    assert.equal(lastTo(G), `🗑️ Removed the photo from *e${e.id}*.`, words);
    assert.equal(ledger.photoCount(G, "expense", e.id), 0, words);
    assert.ok(ledger.getEntry("expense", e.id, G), `the expense must survive "${words}"`);
  }
  assert.equal(llm.script.length, 0);

  // Any other reply to a 📎 message (not a removal word, note or photo) gets a fixed
  // hint and NEVER reaches the AI — the entry it names must not be at risk.
  const n = sock.sent.length;
  await handler.onMessage(photo(G, RAVI, undefined, { stanzaId: `conf-snacks-${e.id}`, participant: BOT }));
  const added = sock.sent.slice(n).find((s) => s.jid === G)!;
  llm.seen = [];
  const sentinel = llmEnd("SHOULD NOT BE USED");
  llm.script = [sentinel];
  for (const words of ["incorrect", "mistake", "what was this for?"]) {
    await handler.onMessage({
      key: { remoteJid: G, participant: RAVI, fromMe: false, id: `in-${++seq}` },
      message: {
        extendedTextMessage: {
          text: words,
          contextInfo: { stanzaId: added.id, participant: BOT, quotedMessage: { conversation: added.text } },
        },
      },
    } as WAMessage);
    assert.equal(lastTo(G), "Reply *wrong* to remove this photo, or *note: …* to add a note.", words);
    assert.equal(ledger.photoCount(G, "expense", e.id), 1, words);
    assert.ok(ledger.getEntry("expense", e.id, G), words);
  }
  assert.equal(llm.seen.length, 0, "the AI is never asked");
  assert.deepEqual(llm.script, [sentinel], "mock script not consumed");
  llm.script = [];

  // ... and on a 🗒️ message the hint names the note.
  ledger.rememberMessageRef(`conf-snacks2-${e.id}`, G, "expense", e.id);
  await handler.onMessage(group(G, ANU, "note: shared bag", { stanzaId: `conf-snacks2-${e.id}`, participant: BOT }));
  const noteMsg = [...sock.sent].reverse().find((s) => s.jid === G && s.text.startsWith("🗒️"))!;
  await handler.onMessage(group(G, ANU, "mistake", { stanzaId: noteMsg.id, participant: BOT }));
  assert.equal(lastTo(G), "Reply *wrong* to remove this note, or *note: …* to add a note.");
  assert.ok(ledger.attachmentsFor(G, "expense", e.id).some((a) => a.type === "note" && !a.removed));
}

// ---- A photo is kept on what the agent recorded ----
// Photo-sourced expenses are now held as drafts (nothing recorded, so nothing
// to keep the photo on until "yes"); a settlement with a payment screenshot
// still records straight away, so it carries the photo-keeping coverage.
{
  const addTool = (amount: number, description: string) =>
    llmCalls([{ id: `t-${description}`, name: "add_expense", input: { amount, description, payer: "me", participants: "all", splitMode: "equal" } }]);
  const settleTool = (amount: number, note: string) =>
    llmCalls([{ id: `t-${note}`, name: "settle", input: { amount, from: "me", to: "Anu", note } }]);
  const newSettlementId = () => Number(lastTo(G).match(/\(s(\d+)\)/)![1]);

  // (0) A bill photo's expense is a draft: nothing recorded, no photo kept.
  const expensesBefore = ledger.history(G, 1000).length;
  llm.script = [addTool(450, "lunch bill"), llmEnd()];
  await handler.onMessage(photo(G, SNEH, "Splix split this"));
  assert.match(lastTo(G), /📝 Check this before I record it:\n\*lunch bill\* ₹450/);
  assert.equal(ledger.history(G, 1000).length, expensesBefore, "a photo expense must not record without yes");
  await handler.onMessage(group(G, SNEH, "no")); // a later addressed message would otherwise revise it
  assert.equal(lastTo(G), "👍 Dropped — nothing recorded.");

  // (a) An addressed, captioned payment screenshot: the settlement is recorded and the photo kept on it.
  llm.script = [settleTool(450, "lunch upi"), llmEnd()];
  await handler.onMessage(photo(G, SNEH, "Splix I paid Anu"));
  const lunch = newSettlementId();
  assert.equal(ledger.getSettlement(lunch)?.amountCents, 45000);
  assert.equal(ledger.photoCount(G, "settlement", lunch), 1);
  assert.doesNotMatch(lastTo(G), /photo not saved/);

  // (b) The photo can't be kept (not an image): the settlement still stands, the reply says so.
  llm.script = [settleTool(320, "taxi upi"), llmEnd()];
  nextDownload = Buffer.from("not an image at all");
  await handler.onMessage(photo(G, SNEH, "Splix I paid Anu"));
  const taxi = newSettlementId();
  assert.equal(ledger.getSettlement(taxi)?.amountCents, 32000);
  assert.equal(ledger.photoCount(G, "settlement", taxi), 0);
  assert.match(lastTo(G), /\n\(photo not saved\)$/);

  // (c) A text reply quoting an earlier photo: the image goes to the agent, but no copy is kept.
  llm.script = [settleTool(150, "juice upi"), llmEnd()];
  const before = downloads;
  await handler.onMessage({
    key: { remoteJid: G, participant: RAVI, fromMe: false, id: `in-${++seq}` },
    message: {
      extendedTextMessage: {
        text: "Splix add this one",
        contextInfo: { stanzaId: "user-photo-1", participant: SNEH, quotedMessage: { imageMessage: { mimetype: "image/jpeg" } } },
      },
    },
  } as WAMessage);
  const juice = newSettlementId();
  assert.equal(downloads, before + 1, "the quoted photo is still read");
  assert.equal(ledger.getSettlement(juice)?.amountCents, 15000);
  assert.equal(ledger.photoCount(G, "settlement", juice), 0, "a quoted photo is never kept again");
  assert.equal(llm.script.length, 0);
}

// ---- Drafts on the command path: yes / no / chatter / expiry ----
{
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });
  const count = () => ledger.history(G, 500).length;

  // big amount → draft, nothing written
  let n0 = count();
  await handler.onMessage(group(G, SNEH, "Splix /add 250000 villa")); // groups need addressing
  assert.match(lastTo(G), /^📝 Check this before I record it:\n⚠️ ₹2,50,000 is unusually large\.\n\*villa\* ₹2,50,000 · paid by Snehith\nSplit: Snehith ₹83,333\.34 · Ravi ₹83,333\.33 · Anu ₹83,333\.33\n/); // 2,50,000 ÷ 3 isn't even → exact shares
  assert.equal(count(), n0);

  // someone else's "yes" doesn't count — even addressed; unaddressed chatter from the sender keeps the draft
  await handler.onMessage(group(G, RAVI, "yes"));
  assert.equal(count(), n0);
  await handler.onMessage(group(G, RAVI, "Splix yes"));
  assert.equal(count(), n0);
  await handler.onMessage(group(G, SNEH, "one sec checking"));
  assert.equal(count(), n0);
  // a loose word ("ok") unaddressed in a group is chatter: nothing recorded, draft kept
  await handler.onMessage(group(G, SNEH, "ok"));
  assert.equal(count(), n0, "unaddressed ok must not confirm");

  // the sender's yes records exactly the draft, and the confirmation is anchored
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 1);
  const conf = [...sock.sent].reverse().find((s) => s.jid === G && s.text.startsWith("✅"))!;
  assert.match(conf.text, /\*villa\* — ₹2,50,000/);
  const vid = Number(conf.text.match(/\(e(\d+)/)![1]);
  assert.deepEqual(ledger.lookupMessageRef(conf.id), { groupJid: G, kind: "expense", txId: vid });

  // no → dropped
  n0 = count();
  await handler.onMessage(group(G, SNEH, "Splix /add 300000 boat"));
  await handler.onMessage(group(G, SNEH, "no"));
  assert.equal(lastTo(G), "👍 Dropped — nothing recorded.");
  assert.equal(count(), n0);

  // expiry: a yes after 10 minutes records nothing
  const realNow = Date.now;
  await handler.onMessage(group(G, SNEH, "Splix /add 400000 jet"));
  Date.now = () => realNow() + 11 * 60 * 1000;
  try {
    await handler.onMessage(group(G, SNEH, "yes"));
  } finally {
    Date.now = realNow;
  }
  assert.equal(count(), n0, "expired draft must not record");

  // from a DM: the draft names the group; yes posts the 📝 note in the group
  await handler.onMessage(dm(ANU, "/add 150000 tickets"));
  assert.match(lastTo(ANU), /_for \*Goa Trip\*_/);
  const n = sock.sent.length;
  await handler.onMessage(dm(ANU, "yes"));
  assert.ok(sock.sent.slice(n).some((s) => s.jid === G && s.text.startsWith("📝 *Anu* (via DM):")));
}

// ---- A clarify inside a draft: the question first, then the draft — never a straight write ----
{
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });
  const count = () => ledger.history(G, 1000).length;
  const confirmations = (from: number) => sock.sent.slice(from).filter((s) => s.jid === G && s.text.startsWith("✅"));

  // Command path: a big /add naming an unknown person → who? → answer → draft → yes.
  let n0 = count();
  await handler.onMessage(group(G, SNEH, "Splix /add 250000 villa @chotu"));
  assert.match(lastTo(G), /chotu/);
  assert.equal(count(), n0);
  await handler.onMessage(group(G, SNEH, "Ravi"));
  assert.match(lastTo(G), /Learned: "chotu" = Ravi[\s\S]*📝 Check this before I record it:\n⚠️ ₹2,50,000 is unusually large\./);
  assert.equal(count(), n0, "answering the clarify must not record");
  let n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 1);
  assert.match(confirmations(n)[0]?.text ?? "", /\*villa\* — ₹2,50,000[\s\S]*Ravi/);

  // Agent path: a confirm:true add naming an unknown person → who? → answer → draft (no LLM), then yes.
  n0 = count();
  llm.script = [llmCalls([{ id: "c1", name: "add_expense", input: { amount: 500, description: "boat ride", payer: "me", participants: ["me", "pappu"], splitMode: "equal", confirm: true } }])];
  await handler.onMessage(group(G, SNEH, "Splix boat ride 500 with pappu, roughly"));
  assert.match(lastTo(G), /pappu/);
  await handler.onMessage(group(G, SNEH, "Anu"));
  assert.match(lastTo(G), /📝 Check this before I record it:\n\*boat ride\* ₹500/);
  assert.equal(count(), n0, "an agent clarify answer must draft, not write");
  n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 1);
  assert.match(confirmations(n)[0]?.text ?? "", /\*boat ride\* — ₹500/);
  assert.equal(llm.script.length, 0);

  // "yes" that hits a clarify (a name left the roster since the draft) stops there:
  // nothing after it is recorded; the answer re-drafts it with the rest still pending.
  n0 = count();
  const add = (id: string, amount: number, description: string, participants: unknown) =>
    ({ id, name: "add_expense", input: { amount, description, payer: "me", participants, splitMode: "equal", confirm: true } });
  llm.script = [llmCalls([add("k1", 900, "kayak", ["me", "Anu"]), add("k2", 300, "snorkel", "all")]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix kayak 900 with Anu and snorkel 300, roughly"));
  assert.match(lastTo(G), /📝 Check these before I record them:/);
  ledger.syncMembers(G, [SNEH, RAVI]);
  try {
    n = sock.sent.length;
    await handler.onMessage(group(G, SNEH, "yes"));
    assert.equal(count(), n0, "nothing past the clarify is recorded");
    assert.equal(confirmations(n).length, 0);
    assert.match(lastTo(G), /Anu/);
    await handler.onMessage(group(G, SNEH, "Ravi"));
    assert.match(lastTo(G), /📝 Check these before I record them:\n1\. \*snorkel\* ₹300[\s\S]*\n2\. \*kayak\* ₹900/);
    assert.equal(count(), n0);
    n = sock.sent.length;
    await handler.onMessage(group(G, SNEH, "yes"));
    assert.equal(count(), n0 + 2);
    assert.equal(confirmations(n).length, 2);
  } finally {
    ledger.syncMembers(G, [SNEH, RAVI, ANU]);
  }
}

// ---- Drafts from the agent: several at once, revisions, a bill photo ----
{
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });
  const count = () => ledger.history(G, 1000).length;
  const add = (id: string, amount: number, description: string, confirm = true) =>
    ({ id, name: "add_expense", input: { amount, description, payer: "me", participants: "all", splitMode: "equal", ...(confirm ? { confirm: true } : {}) } });
  const confirmations = (from: number) => sock.sent.slice(from).filter((s) => s.jid === G && s.text.startsWith("✅"));

  // (a) Two drafts in one turn → one "yes" records both, each confirmation anchored to its own entry.
  let n0 = count();
  llm.script = [llmCalls([add("d1", 600, "dinner"), add("d2", 300, "cab")]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix dinner 600 and cab 300, figure it out"));
  assert.match(lastTo(G), /^📝 Check these before I record them:\n1\. \*dinner\* ₹600[\s\S]*\n2\. \*cab\* ₹300[\s\S]*Reply \*yes\* to record all/);
  assert.equal(count(), n0, "drafts must not record");
  let n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 2);
  const confs = confirmations(n);
  assert.equal(confs.length, 2, "one confirmation per draft");
  assert.match(confs[0].text, /\*dinner\* — ₹600/);
  assert.match(confs[1].text, /\*cab\* — ₹300/);
  for (const c of confs) {
    const id = Number(c.text.match(/\(e(\d+)/)![1]);
    assert.deepEqual(ledger.lookupMessageRef(c.id), { groupJid: G, kind: "expense", txId: id });
  }
  assert.equal(llm.script.length, 0);

  // (b) A correction revises the draft: the model sees it, the new one is forced to a draft and replaces the old.
  n0 = count();
  llm.script = [llmCalls([add("r1", 800, "brunch")]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix brunch was 800 I think"));
  assert.match(lastTo(G), /\*brunch\* ₹800/);
  llm.seen = [];
  // 750 is typed and no confirm flag: only forceDraft keeps it a draft.
  llm.script = [llmCalls([add("r2", 750, "brunch", false)]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix actually make it 750"));
  assert.equal(llm.seen.length, 2, "the revision reaches the agent (tool call + end)");
  assert.match(llm.seen[0], /UNRECORDED draft/);
  assert.match(llm.seen[0], /\*brunch\* ₹800/);
  assert.match(llm.seen[0], /Intents \(JSON\): \[/);
  assert.match(lastTo(G), /^📝 Check this before I record it:\n\*brunch\* ₹750/);
  assert.equal(count(), n0, "a revision is drafted, not recorded");
  n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 1, "only the revised draft records");
  assert.match(confirmations(n)[0]?.text ?? "", /\*brunch\* — ₹750/);

  // (c) A bill photo's draft: "yes" records it and keeps the message's own photo on it.
  n0 = count();
  llm.script = [llmCalls([add("p1", 450, "thali bill", false)]), llmEnd()];
  await handler.onMessage(photo(G, SNEH, "Splix split this"));
  assert.match(lastTo(G), /📝 Check this before I record it:\n\*thali bill\* ₹450/);
  n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 1);
  const thali = Number(confirmations(n)[0].text.match(/\(e(\d+)/)![1]);
  assert.equal(ledger.photoCount(G, "expense", thali), 1, "the bill photo is kept on the new expense");
  assert.doesNotMatch(lastTo(G), /photo not saved/);

  // ... and a revised photo draft still carries the photo to "yes".
  llm.script = [llmCalls([add("p2", 520, "pizza bill", false)]), llmEnd()];
  await handler.onMessage(photo(G, SNEH, "Splix split this"));
  const dl = downloads;
  llm.script = [llmCalls([add("p3", 540, "pizza bill", false)]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix it was 540 with tip"));
  assert.equal(downloads, dl, "a text revision downloads nothing");
  assert.match(lastTo(G), /\*pizza bill\* ₹540/);
  n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  const pizza = Number(confirmations(n)[0].text.match(/\(e(\d+)/)![1]);
  assert.equal(ledger.getExpense(pizza)?.amountCents, 54000);
  assert.equal(ledger.photoCount(G, "expense", pizza), 1, "the revised draft keeps the original photo");
  assert.equal(llm.script.length, 0);
}

// ---- Revisions keep the draft unless they produce a new one; keep the reply anchor ----
{
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });
  const count = () => ledger.history(G, 1000).length;
  const add = (id: string, amount: number, description: string) =>
    ({ id, name: "add_expense", input: { amount, description, payer: "me", participants: "all", splitMode: "equal", confirm: true } });
  const confirmations = (from: number) => sock.sent.slice(from).filter((s) => s.jid === G && s.text.startsWith("✅"));

  // (a) An addressed unrelated question while a draft waits: answered, draft still pending.
  let n0 = count();
  llm.script = [llmCalls([add("q1", 640, "museum")]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix museum 640 roughly"));
  assert.match(lastTo(G), /\*museum\* ₹640/);
  llm.script = [llmEnd("It's sunny today.")];
  await handler.onMessage(group(G, SNEH, "Splix how's the weather?"));
  assert.match(lastTo(G), /sunny/);
  assert.equal(count(), n0);
  let n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 1, "the draft survives an unrelated question");
  assert.match(confirmations(n)[0]?.text ?? "", /\*museum\* — ₹640/);

  // (b) The LLM fails during a revision (runAgent → null): the draft is still pending.
  n0 = count();
  llm.script = [llmCalls([add("q2", 710, "aquarium")]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix aquarium 710 roughly"));
  assert.match(lastTo(G), /\*aquarium\* ₹710/);
  llm.script = []; // exhausted → the adapter throws → null
  await handler.onMessage(group(G, SNEH, "Splix hmm let me think"));
  assert.match(lastTo(G), /Not sure what you meant/);
  n = sock.sent.length;
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(count(), n0 + 1, "the draft survives a failed revision");
  assert.match(confirmations(n)[0]?.text ?? "", /\*aquarium\* — ₹710/);

  // ... but it still expires 10 minutes after it was first drafted.
  n0 = count();
  const realNow = Date.now;
  llm.script = [llmCalls([add("q3", 720, "zoo")]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix zoo 720 roughly"));
  Date.now = () => realNow() + 6 * 60 * 1000;
  try {
    llm.script = [llmEnd("No idea.")];
    await handler.onMessage(group(G, SNEH, "Splix what time is it?"));
    Date.now = () => realNow() + 11 * 60 * 1000;
    await handler.onMessage(group(G, SNEH, "yes"));
  } finally {
    Date.now = realNow;
  }
  assert.equal(count(), n0, "a restored draft keeps its original expiry");

  // (c) An edit drafted by replying to its confirmation, then revised without a reply:
  // the revision acts on the same entry.
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000,
    description: "ferry", createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  ledger.rememberMessageRef(`conf-ferry-${e.id}`, G, "expense", e.id);
  llm.script = [llmCalls([{ id: "e1", name: "edit_entry", input: { newAmount: 700, confirm: true } }]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix make it 700 roughly", { stanzaId: `conf-ferry-${e.id}`, participant: BOT }));
  assert.match(lastTo(G), new RegExp(`📝 Check this before I record it:\\n✏️ \\*e${e.id}\\*`));
  llm.script = [llmCalls([{ id: "e2", name: "edit_entry", input: { newAmount: 650 } }]), llmEnd()];
  await handler.onMessage(group(G, SNEH, "Splix no wait, 650"));
  assert.match(lastTo(G), new RegExp(`📝 Check this before I record it:\\n✏️ \\*e${e.id}\\*[^\\n]*₹650`));
  await handler.onMessage(group(G, SNEH, "yes"));
  assert.equal(ledger.getExpense(e.id)?.amountCents, 65000);
  assert.equal(llm.script.length, 0);
}

// ---- "yes" re-checks each draft: a roster change shows the new draft instead of recording ----
{
  const count = () => ledger.history(G, 1000).length;
  const n0 = count();
  await handler.onMessage(group(G, SNEH, "Splix /add 270000 houseboat"));
  assert.match(lastTo(G), /Split: Snehith ₹90,000 · Ravi ₹90,000 · Anu ₹90,000|Split equally: Snehith, Ravi, Anu/);
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: KIRAN }, { id: BOT }] });
  ledger.syncMembers(G, [SNEH, RAVI, ANU, KIRAN]);
  try {
    await handler.onMessage(group(G, SNEH, "yes"));
    assert.equal(count(), n0, "nothing recorded when the draft changed");
    assert.match(lastTo(G), /^Things changed since that draft — check again:\n📝 Check this before I record it:\n⚠️ ₹2,70,000 is unusually large\.\n\*houseboat\* ₹2,70,000[\s\S]*Kiran/);
    const n = sock.sent.length;
    await handler.onMessage(group(G, SNEH, "yes"));
    assert.equal(count(), n0 + 1, "the second yes records");
    const conf = sock.sent.slice(n).find((s) => s.jid === G && s.text.startsWith("✅"))!;
    assert.match(conf.text, /\*houseboat\* — ₹2,70,000[\s\S]*Kiran/);
  } finally {
    sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });
    ledger.syncMembers(G, [SNEH, RAVI, ANU]);
  }
}

console.log("handler tests passed");
