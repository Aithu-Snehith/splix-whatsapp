/** Activity formatter tests — pure functions, no DB. Run: npm test */
import assert from "node:assert/strict";
import { describeActivity, describeActivityWithMeta, groupNotes } from "./activity.js";
import type { ActivityRow, ExpenseSnap } from "./ledger.js";

const NAMES: Record<string, string> = { r: "Ravi", a: "Anu", s: "Snehith" };
const nameOf = (j: string) => NAMES[j] ?? j;
const hotel = (amountCents: number, splits = ["r", "a"], payer = "r"): ExpenseSnap => ({
  description: "hotel",
  amountCents,
  payers: [{ jid: payer, paidCents: amountCents }],
  splits: splits.map((jid) => ({ jid, shareCents: amountCents / splits.length })),
});
let nextId = 1;
const row = (p: Partial<ActivityRow>): ActivityRow => ({
  id: nextId++, groupJid: "G", actorJid: "r", via: "dm", action: "add",
  kind: "expense", txId: 42, at: 1760000000, ...p,
});

assert.equal(
  describeActivity(row({ action: "add", after: hotel(600000) }), nameOf),
  "➕ added e42 · *hotel* ₹6,000, paid by Ravi"
);
assert.equal(
  describeActivity(row({ action: "settle", kind: "settlement", txId: 7,
    after: { fromJid: "a", toJid: "r", amountCents: 50000 } }), nameOf),
  "🤝 settled s7 · Anu → Ravi ₹500"
);
assert.equal(
  describeActivity(row({ action: "edit", before: hotel(600000), after: hotel(540000) }), nameOf),
  "✏️ edited e42 · *hotel* ₹6,000 → ₹5,400"
);
// only what changed is listed; several changes join with " · "
assert.equal(
  describeActivity(row({ action: "edit", before: hotel(600000), after: hotel(600000, ["a", "r"], "a") }), nameOf),
  "✏️ edited e42 · *hotel* paid by Ravi → Anu"
);
assert.equal(
  describeActivity(row({ action: "edit", before: hotel(600000), after: hotel(600000, ["r", "a", "s"]) }), nameOf),
  "✏️ edited e42 · *hotel* now split Anu, Ravi, Snehith"
);
assert.equal(
  describeActivity(row({ action: "edit", before: hotel(600000), after: { ...hotel(500000), description: "stay" } }), nameOf),
  '✏️ edited e42 · *stay* ₹6,000 → ₹5,000 · "hotel" → "stay"'
);
// shares changed, same people and same total
const shared = (a: number, b: number): ExpenseSnap => ({
  ...hotel(600000),
  splits: [{ jid: "a", shareCents: a }, { jid: "r", shareCents: b }],
});
assert.equal(
  describeActivity(row({ action: "edit", before: { ...hotel(600000), splits: [{ jid: "a", shareCents: 300000 }, { jid: "r", shareCents: 300000 }] }, after: shared(100000, 500000) }), nameOf),
  "✏️ edited e42 · *hotel* shares now Anu ₹1,000, Ravi ₹5,000"
);
// paid amounts changed between the same two payers
const twoPayers = (r: number, a: number): ExpenseSnap => ({
  ...hotel(600000),
  payers: [{ jid: "r", paidCents: r }, { jid: "a", paidCents: a }],
});
const paidLine = describeActivity(row({ action: "edit", before: twoPayers(300000, 300000), after: twoPayers(500000, 100000) }), nameOf);
assert.match(paidLine, /paid Ravi ₹3,000 \+ Anu ₹3,000 → Ravi ₹5,000 \+ Anu ₹1,000/);
// an unknown action never prints "undefined"
assert.doesNotMatch(describeActivity(row({ action: "mystery" as never }), nameOf), /undefined/);
assert.equal(describeActivity(row({ action: "mystery" as never }), nameOf), "mystery e42");
assert.equal(describeActivity(row({ action: "delete", before: hotel(600000) }), nameOf), "🗑️ deleted e42 · *hotel* ₹6,000");
assert.equal(describeActivity(row({ action: "undo", before: hotel(600000) }), nameOf), "↩️ undid e42 · *hotel* ₹6,000");
assert.equal(
  describeActivity(row({ action: "link_rotate", kind: undefined, txId: undefined }), nameOf),
  "🔄 made a new dashboard link"
);
// unreadable snapshots fall back to the bare action + ref
assert.equal(describeActivity(row({ action: "edit" }), nameOf), "✏️ edited e42");
assert.equal(describeActivity(row({ action: "add" }), nameOf), "➕ added e42");

assert.match(
  describeActivityWithMeta(row({ action: "delete", before: hotel(600000) }), nameOf),
  /^\d{1,2} \w{3} · Ravi \(DM\) 🗑️ deleted e42/
);
assert.doesNotMatch(describeActivityWithMeta(row({ via: "group", after: hotel(100) }), nameOf), /\(DM\)/);

// groupNotes: one note per group; anchored only for a single live entry
{
  const notes = groupNotes(
    [row({ action: "add", after: hotel(100) }), row({ action: "edit", before: hotel(100), after: hotel(200) })],
    nameOf, "Ravi"
  );
  assert.equal(notes.length, 1);
  assert.equal(notes[0].groupJid, "G");
  assert.equal(notes[0].text, "📝 *Ravi* (via DM):\n➕ added e42 · *hotel* ₹1, paid by Ravi\n✏️ edited e42 · *hotel* ₹1 → ₹2");
  assert.equal(notes[0].anchor, undefined);

  const two = groupNotes([row({ groupJid: "G", after: hotel(100) }), row({ groupJid: "H", txId: 9, after: hotel(100) })], nameOf, "Ravi");
  assert.deepEqual(two.map((n) => n.groupJid), ["G", "H"]);
  assert.deepEqual(two[1].anchor, { kind: "expense", txId: 9 });

  // a deleted entry can't be "fixed" by replying to its note
  assert.equal(groupNotes([row({ action: "delete", before: hotel(100) })], nameOf, "Ravi")[0].anchor, undefined);
  assert.equal(groupNotes([row({ action: "undo", before: hotel(100) })], nameOf, "Ravi")[0].anchor, undefined);

  // a single attach anchors to the attachment, so "wrong" on it removes only that
  assert.deepEqual(
    groupNotes([row({ action: "attach", after: { attachmentId: 77, type: "photo" } })], nameOf, "Ravi")[0].anchor,
    { kind: "attachment", txId: 77 }
  );
  assert.equal(
    groupNotes([row({ action: "detach", before: { attachmentId: 77, type: "photo" } })], nameOf, "Ravi")[0].anchor,
    undefined
  );
}

{
  const base = { id: 1, groupJid: "g", actorJid: "a", via: "group" as const, kind: "expense" as const, txId: 42, at: 0 };
  assert.equal(
    describeActivity({ ...base, action: "attach", after: { attachmentId: 3, type: "photo" } }, nameOf),
    "📎 added a photo to e42"
  );
  assert.equal(
    describeActivity({ ...base, action: "attach", after: { attachmentId: 3, type: "photo", text: "bill" } }, nameOf),
    "📎 added a photo to e42 · “bill”"
  );
  assert.equal(
    describeActivity({ ...base, action: "attach", after: { attachmentId: 4, type: "note", text: "card" } }, nameOf),
    "🗒️ noted on e42 · “card”"
  );
  assert.equal(
    describeActivity({ ...base, action: "detach", before: { attachmentId: 3, type: "photo" } }, nameOf),
    "🗑️ removed a photo from e42"
  );
  assert.equal(
    describeActivity({ ...base, action: "detach", before: { attachmentId: 4, type: "note", text: "card" } }, nameOf),
    "🗑️ removed a note from e42"
  );
}

console.log("activity tests passed");
