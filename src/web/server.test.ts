/**
 * Web ledger page tests. Run: npm test
 *
 * Boots the real server on a spare port against a temp DB — no WhatsApp,
 * no prod data.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SPLIX_WEB_PORT = "8123";
const { openDb } = await import("../core/db.js");
const { Ledger } = await import("./../core/ledger.js");
const { startWebServer } = await import("./server.js");

const db = openDb(join(mkdtempSync(join(tmpdir(), "splix-web-test-")), "test.db"));
const ledger = new Ledger(db);

const G = "1111-2222@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const BY = { jid: SNEH, via: "group" } as const;
ledger.upsertGroup(G, "Goa Trip");
ledger.upsertUser(SNEH, "Snehith");
ledger.upsertUser(RAVI, "Ravi");
ledger.syncMembers(G, [SNEH, RAVI]);
ledger.addExpense({
  groupJid: G, payers: [{ userJid: SNEH, paidCents: 120000 }], amountCents: 120000, description: "dinner",
  createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
}, BY);
const token = ledger.getOrCreateWebToken(G);

const { AttachmentStore } = await import("../core/attachments.js");
const store = new AttachmentStore(join(mkdtempSync(join(tmpdir(), "splix-web-files-")), "files"));
const G2 = "5555-6666@g.us";
ledger.upsertGroup(G2, "Other");
ledger.syncMembers(G2, [SNEH]);
const token2 = ledger.getOrCreateWebToken(G2);

startWebServer(ledger, store);
await new Promise((r) => setTimeout(r, 300));

const base = "http://127.0.0.1:8123";
const res = await fetch(`${base}/g/${token}`);
const html = await res.text();

assert.equal(res.status, 200);
assert.ok(html.includes("Goa Trip"), "page should name the group");
assert.ok(html.includes("dinner"), "page should list the activity");

/**
 * PRECONDITION for connection.ts's `generateHighQualityLinkPreview: false`.
 *
 * That flag makes Baileys upload the page's og:image as a link thumbnail. With
 * no og:image it reads `undefined`, calls `.toString()` on it and throws, which
 * killed the whole preview — every dashboard link logged "url generation
 * failed" and arrived as a bare URL.
 *
 * So the two are coupled: no og:image ⇒ the flag must stay false. If you add an
 * og:image below, this assertion will fail — that is the reminder to flip the
 * flag back on in src/wa/connection.ts and get the richer image card.
 */
assert.ok(
  !html.includes("og:image"),
  "page now has an og:image — re-enable generateHighQualityLinkPreview in src/wa/connection.ts, then update this test"
);

// The card Baileys actually renders comes from these two, so they must be present.
assert.ok(html.includes('property="og:title"'), "og:title drives the link card headline");
assert.ok(html.includes('property="og:description"'), "og:description drives the card body");

// Changes section: rendered from the activity log, escaped, with its start date.
ledger.addExpense({
  groupJid: G, payers: [{ userJid: RAVI, paidCents: 5000 }], amountCents: 5000,
  description: "<img src=x onerror=alert(1)>", createdBy: RAVI,
  split: { participants: [SNEH, RAVI], mode: "equal" },
}, { jid: RAVI, via: "dm" });
const html2 = await (await fetch(`${base}/g/${token}`)).text();
assert.ok(html2.includes("<h2>Changes</h2>"), "Changes section missing");
assert.ok(html2.includes("Ravi (DM) ➕ added e"), "DM change missing");
assert.ok(html2.includes("Recorded since"), "start date missing");
assert.ok(!html2.includes("<img src=x"), "descriptions must be escaped");
assert.ok(html2.includes("<b>&#60;img"), "WhatsApp *bold* becomes <b>, after escaping");

// Capability URLs: an unknown or malformed token must reveal nothing.
assert.equal((await fetch(`${base}/g/notarealtoken0000000000`)).status, 404);
assert.equal((await fetch(`${base}/`)).status, 404);

// ---- Details pages ----
{
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 150000 }, { userJid: RAVI, paidCents: 90000 }], amountCents: 240000,
    description: "hotel <b>", createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "exact", values: [140000, 100000] },
  }, { jid: SNEH, via: "dm" });
  ledger.addAttachment({ groupJid: G, kind: "expense", txId: e.id, type: "note", text: "<script>x</script> card" }, BY);
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
  const file = store.save(JPEG, "jpg");
  const photo = ledger.addAttachment({ groupJid: G, kind: "expense", txId: e.id, type: "photo", file, mime: "image/jpeg" }, BY);

  // Index: each activity row expands in place to the same details, and links to its page.
  const index = await (await fetch(`${base}/g/${token}`)).text();
  const open = index.indexOf(`<details id="e${e.id}"`);
  assert.ok(open >= 0, "activity row is an expandable <details>");
  const drop = index.slice(open, index.indexOf("</details>", open));
  assert.ok(drop.includes("<summary") && drop.includes("hotel &#60;b&#62;"), "summary row, escaped");
  assert.ok(drop.includes(`class="chev"`), "summary carries the expand chevron");
  assert.ok(drop.includes("₹1,500") && drop.includes("₹900"), "dropdown: payers");
  assert.ok(drop.includes("₹1,400") && drop.includes("₹1,000"), "dropdown: shares");
  assert.ok(drop.includes("&#60;script&#62;x&#60;/script&#62; card"), "dropdown: note escaped");
  assert.ok(!drop.includes("<script>"), "dropdown: nothing unescaped");
  assert.ok(drop.includes(`/g/${token}/a/${photo.id}`) && drop.includes('loading="lazy"'), "dropdown: lazy photo");
  assert.ok(drop.includes("➕ added"), "dropdown: history");
  assert.ok(drop.includes(`href="/g/${token}/e/${e.id}"`), "dropdown links to the full page");

  const r = await fetch(`${base}/g/${token}/e/${e.id}`);
  const page = await r.text();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.ok(page.includes("hotel &#60;b&#62;"), "description escaped");
  assert.ok(page.includes("₹2,400"), "amount");
  assert.ok(page.includes("Snehith") && page.includes("₹1,500") && page.includes("₹900"), "payers with amounts");
  assert.ok(page.includes("₹1,400") && page.includes("₹1,000"), "shares");
  assert.ok(page.includes("&#60;script&#62;x&#60;/script&#62; card"), "note escaped");
  assert.ok(page.includes(`/g/${token}/a/${photo.id}`), "photo linked");
  assert.ok(page.includes("➕ added"), "history shown");
  assert.ok(page.includes("Logged by Snehith (via DM)"), "who logged it and how");
  assert.ok(!page.includes("og:image"), "no og:image");

  const img = await fetch(`${base}/g/${token}/a/${photo.id}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/jpeg");
  assert.equal(img.headers.get("cache-control"), "no-store");
  assert.equal(img.headers.get("referrer-policy"), "no-referrer");
  assert.equal(img.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), JPEG);

  // Another group's token reveals nothing.
  assert.equal((await fetch(`${base}/g/${token2}/e/${e.id}`)).status, 404);
  assert.equal((await fetch(`${base}/g/${token2}/a/${photo.id}`)).status, 404);
  assert.equal((await fetch(`${base}/g/${token}/e/999999`)).status, 404);

  // Removed photo → 404; deleted entry still opens, with a banner.
  ledger.removeAttachment(photo.id, G, BY);
  assert.equal((await fetch(`${base}/g/${token}/a/${photo.id}`)).status, 404);
  ledger.deleteEntry("expense", e.id, G, BY);
  const del = await (await fetch(`${base}/g/${token}/e/${e.id}`)).text();
  assert.ok(del.includes("Deleted"), "deleted banner");

  // Settlement page.
  const sid = ledger.addSettlement({ groupJid: G, fromJid: RAVI, toJid: SNEH, amountCents: 50000 }, BY);
  const sp = await (await fetch(`${base}/g/${token}/s/${sid}`)).text();
  assert.ok(sp.includes("Ravi") && sp.includes("Snehith") && sp.includes("₹500"));

  // Settlements expand too; the deleted expense is gone from Activity but its page stays.
  ledger.addAttachment({ groupJid: G, kind: "settlement", txId: sid, type: "note", text: "gpay ref 123" }, BY);
  const idx2 = await (await fetch(`${base}/g/${token}`)).text();
  const so = idx2.indexOf(`<details id="s${sid}"`);
  assert.ok(so >= 0, "settlement row is expandable");
  assert.ok(idx2.slice(so, idx2.indexOf("</details>", so)).includes("gpay ref 123"), "settlement dropdown: note");
  assert.ok(!idx2.includes(`<details id="e${e.id}"`), "deleted entry not in Activity");
}

console.log("✅ all web tests passed");
process.exit(0);
