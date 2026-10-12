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

startWebServer(ledger);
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

console.log("✅ all web tests passed");
process.exit(0);
