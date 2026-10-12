/** Attachment store + Service note/photo paths. Run: npm test */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { Ledger } from "./ledger.js";
import { Service, type ExecContext } from "./service.js";
import { AttachmentStore, sniffImage, MAX_PHOTO_BYTES } from "./attachments.js";

const dir = mkdtempSync(join(tmpdir(), "splix-att-test-"));
const ledger = new Ledger(openDb(join(dir, "test.db")));
const store = new AttachmentStore(join(dir, "files"));
const service = new Service(ledger, store);

const G = "1111-2222@g.us";
const H = "3333-4444@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const KIRAN = "919000000004@s.whatsapp.net";
ledger.upsertGroup(G, "Goa Trip");
ledger.upsertGroup(H, "Flat 402");
for (const [j, n] of [[SNEH, "Snehith"], [RAVI, "Ravi"], [KIRAN, "Kiran"]] as const) ledger.upsertUser(j, n);
ledger.syncMembers(G, [SNEH, RAVI]);
ledger.syncMembers(H, [SNEH, KIRAN]);

const inG: ExecContext = { chatJid: G, isGroup: true, senderJid: SNEH, mentionedJids: [] };
const dmSneh: ExecContext = { chatJid: SNEH, isGroup: false, senderJid: SNEH, mentionedJids: [] };
const dmKiran: ExecContext = { chatJid: KIRAN, isGroup: false, senderJid: KIRAN, mentionedJids: [] };

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(64, 1)]);

// sniffImage: by content, not by claim
assert.deepEqual(sniffImage(JPEG), { mime: "image/jpeg", ext: "jpg" });
assert.deepEqual(sniffImage(PNG), { mime: "image/png", ext: "png" });
assert.deepEqual(sniffImage(WEBP), { mime: "image/webp", ext: "webp" });
assert.equal(sniffImage(Buffer.from("%PDF-1.7 hello")), undefined);
assert.equal(sniffImage(Buffer.alloc(2)), undefined);

// store round trip; remove never throws
const name = store.save(JPEG, "jpg");
assert.match(name, /^[0-9a-f]{32}\.jpg$/);
assert.deepEqual(store.read(name), JPEG);
store.remove(name);
assert.equal(store.read(name), undefined);
store.remove(name); // again: no throw
assert.equal(store.read("../test.db"), undefined, "no path traversal");

const add = await service.execute(
  { type: "add_expense", amount: 600, description: "dinner", payer: "me", participants: "all", splitMode: "equal" }, inG);
const eid = add.txRef!.id;

// note by ref, in the group
const n1 = await service.execute({ type: "add_note", ref: `e${eid}`, text: "paid by card" }, inG);
assert.equal(n1.reply, `🗒️ Note added to *e${eid}*.`);
assert.equal(ledger.attachmentsFor(G, "expense", eid)[0].text, "paid by card");

// note via replyRef, from a DM in two groups — the entry picks the group
const n2 = await service.execute({ type: "add_note", text: "tip incl." }, { ...dmSneh, replyRef: { kind: "expense", id: eid } });
assert.equal(n2.reply, `🗒️ Note added to *e${eid}*.\n📌 Goa Trip`);

// note by ref from a DM in two groups, no reply: the ref's group is used when the sender is in it
const n3 = await service.execute({ type: "add_note", ref: `e${eid}`, text: "again" }, dmSneh);
assert.equal(n3.error, undefined);
// ...but a non-member can't reach it
const n4 = await service.execute({ type: "add_note", ref: `e${eid}`, text: "x" }, dmKiran);
assert.equal(n4.error, true);

// note with no entry → asks
const n5 = await service.execute({ type: "add_note", text: "orphan" }, inG);
assert.equal(n5.error, true);
assert.match(n5.reply!, /Which entry\?/);

// photo
const p1 = service.attachPhoto({ kind: "expense", id: eid }, PNG, "the bill", inG);
assert.equal(p1.reply, `📎 Photo added to *e${eid}*.`);
assert.ok(p1.attachmentId);
const att = ledger.getAttachment(p1.attachmentId!)!;
assert.equal(att.mime, "image/png");
assert.equal(att.text, "the bill");
assert.deepEqual(store.read(att.file!), PNG);

// refusals
assert.equal(service.attachPhoto({ kind: "expense", id: eid }, Buffer.from("%PDF-1.7"), undefined, inG).reply,
  "⚠️ I can only keep JPEG, PNG or WebP photos.");
const big = Buffer.concat([JPEG, Buffer.alloc(MAX_PHOTO_BYTES)]);
assert.equal(service.attachPhoto({ kind: "expense", id: eid }, big, undefined, inG).reply, "⚠️ That photo is over 5 MB.");
for (let i = 0; i < 9; i++) service.attachPhoto({ kind: "expense", id: eid }, JPEG, undefined, inG);
assert.equal(ledger.photoCount(G, "expense", eid), 10);
assert.equal(service.attachPhoto({ kind: "expense", id: eid }, JPEG, undefined, inG).reply, `⚠️ *e${eid}* already has 10 photos.`);
// a non-member DM can't attach to another group's entry
assert.equal(service.attachPhoto({ kind: "expense", id: eid }, JPEG, undefined, dmKiran).error, true);

// removal: photo file goes; second removal says so
const filesBefore = readdirSync(join(dir, "files")).length;
const r1 = await service.execute({ type: "remove_attachment", id: p1.attachmentId! }, inG);
assert.equal(r1.reply, `🗑️ Removed the photo from *e${eid}*.`);
assert.equal(existsSync(join(dir, "files", att.file!)), false);
assert.equal(readdirSync(join(dir, "files")).length, filesBefore - 1);
const r2 = await service.execute({ type: "remove_attachment", id: p1.attachmentId! }, inG);
assert.equal(r2.reply, "⚠️ That's already been removed.");
const noteId = ledger.attachmentsFor(G, "expense", eid).find((a) => a.type === "note")!.id;
assert.equal((await service.execute({ type: "remove_attachment", id: noteId }, inG)).reply, `🗑️ Removed the note from *e${eid}*.`);
// another group's chat can't remove it
const otherNote = ledger.attachmentsFor(G, "expense", eid).find((a) => a.type === "note")!.id;
assert.equal((await service.execute({ type: "remove_attachment", id: otherNote }, { ...inG, chatJid: H })).error, true);

// files are private: photos can show card / UPI details
{
  const priv = new AttachmentStore(join(dir, "private-files"));
  const name = priv.save(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), "jpg");
  assert.equal(statSync(join(dir, "private-files", name)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "private-files")).mode & 0o777, 0o700);
}

console.log("attachments tests passed");
