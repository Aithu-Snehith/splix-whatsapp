# Entry Details, Attachments and Draft Confirmations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every web-ledger entry opens a details page (split, payers, notes, photos, history); members attach photos/notes from WhatsApp; non-straightforward expenses are shown as a draft and recorded only after "yes".

**Architecture:** Part A adds an `attachments` table + a small file store (`src/core/attachments.ts`), Service methods for notes/photos, handler capture paths, and three new web routes. Part B adds a rollback-only dry run (`Ledger.dryRun`) so `Service.draft` renders exactly what a write would store, a pure gate (`src/core/draft.ts`: AI flag + photo floor + untyped-amount floor + max amount), and replaces the agent's single `needsConfirm` with a list of `drafts` that one "yes" records.

**Tech Stack:** TypeScript (Node 20, ESM, `tsx`), better-sqlite3, Baileys, node:http, plain `node:assert` test scripts.

**Spec:** `docs/superpowers/specs/2026-10-12-entry-details-and-attachments-design.md` (Tasks 1–5), `docs/superpowers/specs/2026-10-12-draft-confirmations-design.md` (Tasks 6–9).

## Global Constraints

- Production is real money: no change rewrites existing rows; new tables use `CREATE TABLE IF NOT EXISTS`.
- Money is integer paise (`*_cents`). Never add floats for money; use `toCents`.
- `src/core/` must not import from `src/wa/` or Baileys.
- Every ledger write takes `by: Actor` and records its `activity_log` row in the same `db.transaction`.
- Web stays read-only. All user text in HTML goes through `esc` (or `waToHtml`, which escapes first).
- Web responses for pages AND images carry: `cache-control: no-store`, `referrer-policy: no-referrer`, `x-robots-tag: noindex, nofollow`. Images also `x-content-type-options: nosniff`.
- No `og:image` anywhere (pinned by `src/web/server.test.ts`).
- Images only: JPEG, PNG, WebP detected by magic bytes. Max 5 MB (`5 * 1024 * 1024` bytes). Max 10 live photos per entry.
- Exact user-visible strings (copy verbatim):
  - `📎 Photo added to *e42*.` / `🗒️ Note added to *e42*.` (settlements: `*s7*`). From a DM, a second line `📌 <group name>` follows (see Task 2 code).
  - `🗑️ Removed the photo from *e42*.` / `🗑️ Removed the note from *e42*.`
  - `⚠️ Couldn't save that photo — try sending it again.`
  - `⚠️ I can only keep JPEG, PNG or WebP photos.`
  - `⚠️ That photo is over 5 MB.`
  - `⚠️ *e42* already has 10 photos.`
  - `⚠️ That's already been removed.`
  - Draft header (one): `📝 Check this before I record it:` · (several): `📝 Check these before I record them:`
  - Draft footer (one): `Reply *yes* to record, *no* to drop, or tell me what to change.` · (several): `Reply *yes* to record all, *no* to drop, or tell me what to change.`
  - Large-amount line inside a draft: `⚠️ <₹amount> is unusually large.`
- Draft TTL: 10 minutes. Clarify TTL unchanged (5 min).
- `npm test` must pass after every task; `npx tsc --noEmit` must be clean. NOTE: `tsconfig.json` excludes `*.test.ts`, so tests are only checked by running them.
- Test files run with `tsx`; new test files must be added to the `test` script in `package.json`.
- Commit trailer on every commit:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_018JYaDvvFySVWLC8wGUzhjf
  ```

## Review Focus

1. `wrong` replying to a `📎`/`🗒️` message must remove only that attachment — never the expense (Task 3 test pins it).
2. An entry/attachment id from group A requested with group B's token must 404 (Task 4 test pins it).
3. A draft must show exactly what "yes" records — names, shares, payer amounts (Task 6 + Task 8 tests compare after yes).
4. Group chatter from the sender that isn't addressed to the bot must not discard a pending draft (Task 8 test pins it).
5. A photo-sourced expense must never record without a "yes", even when the model omits `confirm` (Task 7 test pins it).

---

## Part A — Details pages and attachments

### Task 1: Attachments table, ledger API, activity lines, entry detail reads

**Files:**
- Modify: `src/core/db.ts` (schema)
- Modify: `src/core/ledger.ts` (types, attachment methods, message-ref kind, detail reads, `activityAfter`)
- Modify: `src/core/activity.ts` (describe `attach`/`detach`)
- Test: `src/core/ledger.test.ts`, `src/core/activity.test.ts`

**Interfaces:**
- Produces (ledger.ts):
  ```ts
  export type EntryKind = "expense" | "settlement";
  export interface AttachmentSnap { attachmentId: number; type: "photo" | "note"; text?: string }
  export type ActivityAction = "add" | "settle" | "edit" | "delete" | "undo" | "link_rotate" | "attach" | "detach";
  // ActivityRow.before/after: ExpenseSnap | SettlementSnap | AttachmentSnap
  export interface Attachment {
    id: number; groupJid: string; kind: EntryKind; txId: number;
    type: "photo" | "note"; text?: string; file?: string; mime?: string;
    addedBy: string; addedAt: number; removed: boolean;
  }
  export type EntryDetail =
    | { kind: "expense"; id: number; groupJid: string; description: string; amountCents: number;
        createdAt: number; createdBy: string; deleted: boolean;
        payers: PayerSpec[]; splits: { userJid: string; shareCents: number }[] }
    | { kind: "settlement"; id: number; groupJid: string; fromJid: string; toJid: string;
        amountCents: number; note: string | null; createdAt: number; deleted: boolean };
  Ledger.addAttachment(a: { groupJid: string; kind: EntryKind; txId: number; type: "photo" | "note"; text?: string; file?: string; mime?: string }, by: Actor): Attachment
  Ledger.removeAttachment(id: number, groupJid: string, by: Actor): Attachment | undefined
  Ledger.getAttachment(id: number): Attachment | undefined
  Ledger.attachmentsFor(groupJid: string, kind: EntryKind, txId: number): Attachment[]   // live only, oldest first
  Ledger.photoCount(groupJid: string, kind: EntryKind, txId: number): number           // live photos
  Ledger.entryDetail(groupJid: string, kind: EntryKind, id: number): EntryDetail | undefined  // includes deleted
  Ledger.activityForEntry(groupJid: string, kind: EntryKind, id: number): ActivityRow[] // oldest first
  Ledger.activityAfter(afterId: number): ActivityRow[]                                  // any actor, oldest first
  Ledger.rememberMessageRef(msgId, groupJid, kind: EntryKind | "attachment", txId)
  Ledger.lookupMessageRef(msgId): { groupJid: string; kind: EntryKind | "attachment"; txId: number } | undefined
  ```
- Produces (activity.ts): `describeActivity` handles `attach`/`detach`; `editDetail` becomes exported.

- [ ] **Step 1: Write the failing tests** — append to `src/core/ledger.test.ts` (reuse its existing `ledger`, `G`, `SNEH`, `RAVI`, `BY` constants; add a second group `G2` if the file doesn't have one, via `ledger.upsertGroup` + `syncMembers`):

```ts
// ---- attachments ----
{
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000, description: "att-dinner",
    createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, BY);
  const mark = ledger.lastActivityId();
  const note = ledger.addAttachment({ groupJid: G, kind: "expense", txId: e.id, type: "note", text: "paid by card" }, BY);
  const photo = ledger.addAttachment({ groupJid: G, kind: "expense", txId: e.id, type: "photo", file: "abc.jpg", mime: "image/jpeg", text: "bill" }, BY);
  assert.equal(note.type, "note");
  assert.equal(note.text, "paid by card");
  assert.equal(photo.file, "abc.jpg");
  assert.deepEqual(ledger.attachmentsFor(G, "expense", e.id).map((a) => a.id), [note.id, photo.id]);
  assert.equal(ledger.photoCount(G, "expense", e.id), 1);

  const rows = ledger.activityAfter(mark);
  assert.deepEqual(rows.map((r) => r.action), ["attach", "attach"]);
  assert.deepEqual(rows[0].after, { attachmentId: note.id, type: "note", text: "paid by card" });
  assert.equal(rows[0].kind, "expense");
  assert.equal(rows[0].txId, e.id);

  // Removing: wrong group refuses; right group soft-removes once and records detach.
  assert.equal(ledger.removeAttachment(photo.id, "nope@g.us", BY), undefined);
  const removed = ledger.removeAttachment(photo.id, G, BY);
  assert.equal(removed?.id, photo.id);
  assert.equal(ledger.removeAttachment(photo.id, G, BY), undefined, "second remove is a no-op");
  assert.equal(ledger.getAttachment(photo.id)?.removed, true);
  assert.equal(ledger.photoCount(G, "expense", e.id), 0);
  assert.deepEqual(ledger.attachmentsFor(G, "expense", e.id).map((a) => a.id), [note.id]);
  const detach = ledger.activityAfter(mark).at(-1)!;
  assert.equal(detach.action, "detach");
  assert.deepEqual(detach.before, { attachmentId: photo.id, type: "photo", text: "bill" });

  // Message refs carry an attachment kind.
  ledger.rememberMessageRef("att-msg-1", G, "attachment", note.id);
  assert.deepEqual(ledger.lookupMessageRef("att-msg-1"), { groupJid: G, kind: "attachment", txId: note.id });

  // Entry detail includes deleted entries and is group-scoped.
  const d = ledger.entryDetail(G, "expense", e.id);
  assert.equal(d?.kind, "expense");
  assert.equal(d?.kind === "expense" && d.createdBy, SNEH);
  assert.equal(d?.deleted, false);
  ledger.deleteEntry("expense", e.id, G, BY);
  assert.equal(ledger.entryDetail(G, "expense", e.id)?.deleted, true);
  assert.equal(ledger.entryDetail("nope@g.us", "expense", e.id), undefined);

  // Entry history: oldest first, only this entry.
  const hist = ledger.activityForEntry(G, "expense", e.id);
  assert.deepEqual(hist.map((r) => r.action), ["add", "attach", "attach", "detach", "delete"]);
}
```

Append to `src/core/activity.test.ts` (reuse its `nameOf` helper; if it builds rows by hand, follow the same shape):

```ts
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
```

- [ ] **Step 2: Run to verify failure**

Run: `npx tsx src/core/ledger.test.ts` → FAIL (`addAttachment is not a function`).

- [ ] **Step 3: Schema** — in `src/core/db.ts`, inside the same `db.exec` template, after the `idx_activity_group` line add:

```sql
    CREATE TABLE IF NOT EXISTS attachments (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      group_jid TEXT    NOT NULL REFERENCES groups(jid),
      kind      TEXT    NOT NULL,          -- 'expense' | 'settlement'
      tx_id     INTEGER NOT NULL,
      type      TEXT    NOT NULL,          -- 'photo' | 'note'
      text      TEXT,                      -- note text, or photo caption
      file      TEXT,                      -- photo file name in the attachments dir
      mime      TEXT,
      added_by  TEXT    NOT NULL REFERENCES users(jid),
      added_at  INTEGER NOT NULL DEFAULT (unixepoch()),
      removed   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_entry ON attachments(group_jid, kind, tx_id);
```

Also update the `action` comment on `activity_log` to `-- add | settle | edit | delete | undo | link_rotate | attach | detach`.

- [ ] **Step 4: Ledger types and methods** — in `src/core/ledger.ts`:

Types (next to `ExpenseSnap`):

```ts
export type EntryKind = "expense" | "settlement";
export interface AttachmentSnap { attachmentId: number; type: "photo" | "note"; text?: string }
export type ActivityAction = "add" | "settle" | "edit" | "delete" | "undo" | "link_rotate" | "attach" | "detach";
type Snap = ExpenseSnap | SettlementSnap | AttachmentSnap;
export interface Attachment {
  id: number; groupJid: string; kind: EntryKind; txId: number;
  type: "photo" | "note"; text?: string; file?: string; mime?: string;
  addedBy: string; addedAt: number; removed: boolean;
}
export type EntryDetail =
  | { kind: "expense"; id: number; groupJid: string; description: string; amountCents: number;
      createdAt: number; createdBy: string; deleted: boolean;
      payers: PayerSpec[]; splits: { userJid: string; shareCents: number }[] }
  | { kind: "settlement"; id: number; groupJid: string; fromJid: string; toJid: string;
      amountCents: number; note: string | null; createdAt: number; deleted: boolean };

interface AttachmentDbRow {
  id: number; group_jid: string; kind: EntryKind; tx_id: number; type: "photo" | "note";
  text: string | null; file: string | null; mime: string | null; added_by: string; added_at: number; removed: number;
}
const toAttachment = (r: AttachmentDbRow): Attachment => ({
  id: r.id, groupJid: r.group_jid, kind: r.kind, txId: r.tx_id, type: r.type,
  ...(r.text != null ? { text: r.text } : {}), ...(r.file != null ? { file: r.file } : {}),
  ...(r.mime != null ? { mime: r.mime } : {}),
  addedBy: r.added_by, addedAt: r.added_at, removed: r.removed === 1,
});
const attachSnap = (a: Attachment): AttachmentSnap => ({ attachmentId: a.id, type: a.type, ...(a.text ? { text: a.text } : {}) });
```

Replace every `ExpenseSnap | SettlementSnap` in `ActivityRow`, `parseSnap` and `record(...)`'s `before`/`after` params with `Snap`. Replace `"expense" | "settlement"` in `record`'s `entry` param with `EntryKind`.

Methods (add to `Ledger`, near the message-ref methods):

```ts
  /** Attach a note or photo to an entry, recording `attach` in the same transaction. */
  addAttachment(
    a: { groupJid: string; kind: EntryKind; txId: number; type: "photo" | "note"; text?: string; file?: string; mime?: string },
    by: Actor
  ): Attachment {
    return this.db.transaction(() => {
      this.upsertUser(by.jid); // added_by is a foreign key
      const info = this.db
        .prepare(
          `INSERT INTO attachments (group_jid, kind, tx_id, type, text, file, mime, added_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(a.groupJid, a.kind, a.txId, a.type, a.text ?? null, a.file ?? null, a.mime ?? null, by.jid);
      const att = this.getAttachment(Number(info.lastInsertRowid))!;
      this.record(a.groupJid, by, "attach", { kind: a.kind, id: a.txId }, undefined, attachSnap(att));
      return att;
    })();
  }

  /** Soft-remove one live attachment in this group; undefined when missing, other-group or already removed. */
  removeAttachment(id: number, groupJid: string, by: Actor): Attachment | undefined {
    return this.db.transaction(() => {
      const att = this.getAttachment(id);
      if (!att || att.groupJid !== groupJid || att.removed) return undefined;
      this.db.prepare(`UPDATE attachments SET removed = 1 WHERE id = ?`).run(id);
      this.record(groupJid, by, "detach", { kind: att.kind, id: att.txId }, attachSnap(att), undefined);
      return att;
    })();
  }

  getAttachment(id: number): Attachment | undefined {
    const r = this.db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as AttachmentDbRow | undefined;
    return r ? toAttachment(r) : undefined;
  }

  attachmentsFor(groupJid: string, kind: EntryKind, txId: number): Attachment[] {
    return (
      this.db
        .prepare(`SELECT * FROM attachments WHERE group_jid = ? AND kind = ? AND tx_id = ? AND removed = 0 ORDER BY id`)
        .all(groupJid, kind, txId) as AttachmentDbRow[]
    ).map(toAttachment);
  }

  photoCount(groupJid: string, kind: EntryKind, txId: number): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM attachments WHERE group_jid = ? AND kind = ? AND tx_id = ? AND type = 'photo' AND removed = 0`)
        .get(groupJid, kind, txId) as { n: number }
    ).n;
  }

  /** Full entry for the details page — deleted entries included, scoped to the group. */
  entryDetail(groupJid: string, kind: EntryKind, id: number): EntryDetail | undefined {
    if (kind === "expense") {
      const e = this.db
        .prepare(`SELECT id, group_jid, amount_cents, description, created_by, created_at, deleted FROM expenses WHERE id = ? AND group_jid = ?`)
        .get(id, groupJid) as
        | { id: number; group_jid: string; amount_cents: number; description: string; created_by: string; created_at: number; deleted: number }
        | undefined;
      if (!e) return undefined;
      const payers = this.db
        .prepare(`SELECT user_jid, paid_cents FROM expense_payers WHERE expense_id = ? ORDER BY paid_cents DESC`)
        .all(id) as { user_jid: string; paid_cents: number }[];
      const splits = this.db
        .prepare(`SELECT user_jid, share_cents FROM expense_splits WHERE expense_id = ? ORDER BY rowid`)
        .all(id) as { user_jid: string; share_cents: number }[];
      return {
        kind: "expense", id: e.id, groupJid: e.group_jid, description: e.description, amountCents: e.amount_cents,
        createdAt: e.created_at, createdBy: e.created_by, deleted: e.deleted === 1,
        payers: payers.map((p) => ({ userJid: p.user_jid, paidCents: p.paid_cents })),
        splits: splits.map((s) => ({ userJid: s.user_jid, shareCents: s.share_cents })),
      };
    }
    const s = this.db
      .prepare(`SELECT id, group_jid, from_jid, to_jid, amount_cents, note, created_at, deleted FROM settlements WHERE id = ? AND group_jid = ?`)
      .get(id, groupJid) as
      | { id: number; group_jid: string; from_jid: string; to_jid: string; amount_cents: number; note: string | null; created_at: number; deleted: number }
      | undefined;
    if (!s) return undefined;
    return {
      kind: "settlement", id: s.id, groupJid: s.group_jid, fromJid: s.from_jid, toJid: s.to_jid,
      amountCents: s.amount_cents, note: s.note, createdAt: s.created_at, deleted: s.deleted === 1,
    };
  }

  /** One entry's own history, oldest first. */
  activityForEntry(groupJid: string, kind: EntryKind, id: number): ActivityRow[] {
    return (
      this.db
        .prepare(`SELECT * FROM activity_log WHERE group_jid = ? AND kind = ? AND tx_id = ? ORDER BY id`)
        .all(groupJid, kind, id) as ActivityDbRow[]
    ).map(toActivityRow);
  }

  /** Every change after a bookmark, any actor, oldest first. */
  activityAfter(afterId: number): ActivityRow[] {
    return (
      this.db.prepare(`SELECT * FROM activity_log WHERE id > ? ORDER BY id`).all(afterId) as ActivityDbRow[]
    ).map(toActivityRow);
  }
```

Widen the message-ref signatures:

```ts
  rememberMessageRef(msgId: string, groupJid: string, kind: EntryKind | "attachment", txId: number) { /* body unchanged */ }
  lookupMessageRef(msgId: string): { groupJid: string; kind: EntryKind | "attachment"; txId: number } | undefined { /* body unchanged */ }
```

`npx tsc --noEmit` will now flag `src/wa/handler.ts` where `lookupMessageRef`'s result becomes a `replyRef`. Fix it there minimally so it still compiles and behaves as today, treating `attachment` hits as "no reply ref":

```ts
            return hit && hit.groupJid === chatJid && hit.kind !== "attachment"
              ? { kind: hit.kind, id: hit.txId }
              : undefined;
```

(Task 3 replaces this with the full attachment handling.)

- [ ] **Step 5: Activity lines** — in `src/core/activity.ts`, export `editDetail` (change `function editDetail` → `export function editDetail`), import `AttachmentSnap`, add a guard and two cases before `default`:

```ts
const isAttachment = (s: unknown): s is AttachmentSnap => !!s && typeof s === "object" && "attachmentId" in s;
const quoted = (t?: string) => (t ? ` · “${t}”` : "");
```

```ts
    case "attach": {
      const a = row.after;
      if (isAttachment(a))
        return a.type === "photo" ? `📎 added a photo to ${ref}${quoted(a.text)}` : `🗒️ noted on ${ref}${quoted(a.text)}`;
      return `📎 attached to ${ref}`;
    }
    case "detach": {
      const b = row.before;
      return `🗑️ removed a ${isAttachment(b) && b.type === "note" ? "note" : "photo"} from ${ref}`;
    }
```

`groupNotes` must NOT anchor attach/detach notes (its `live` list is `["add", "settle", "edit"]` — leave it).

- [ ] **Step 6: Run tests** — `npx tsc --noEmit && npm test` → all pass.

- [ ] **Step 7: Commit**

```bash
git add src/core/db.ts src/core/ledger.ts src/core/activity.ts src/core/ledger.test.ts src/core/activity.test.ts src/wa/handler.ts
git commit -m "Add attachments table, ledger API and attach/detach history"
```

---

### Task 2: File store and Service methods for notes, photos and removal

**Files:**
- Create: `src/core/attachments.ts`
- Create: `src/core/attachments.test.ts`
- Modify: `src/config.ts` (`attachDir`)
- Modify: `src/core/intents.ts` (`AddNoteIntent`, `RemoveAttachmentIntent`)
- Modify: `src/core/service.ts` (constructor store param, `addNote`, `removeAttachment`, `attachPhoto`, write-log entries)
- Modify: `package.json` (add `tsx src/core/attachments.test.ts` to `test`, after `activity.test.ts`)

**Interfaces:**
- Consumes: Task 1 ledger API.
- Produces:
  ```ts
  // src/core/attachments.ts
  export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
  export const MAX_PHOTOS_PER_ENTRY = 10;
  export function sniffImage(buf: Buffer): { mime: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" } | undefined;
  export class AttachmentStore {
    constructor(dir: string);
    save(bytes: Buffer, ext: string): string;   // returns file name; temp-then-rename
    read(file: string): Buffer | undefined;
    remove(file: string): void;                  // never throws
  }
  // src/core/intents.ts
  export interface AddNoteIntent { type: "add_note"; ref?: string; text: string; groupName?: string }
  export interface RemoveAttachmentIntent { type: "remove_attachment"; id: number }
  // src/core/service.ts
  new Service(ledger, store?: AttachmentStore)   // default new AttachmentStore(config.attachDir)
  Service.attachPhoto(entry: { kind: EntryKind; id: number }, bytes: Buffer, caption: string | undefined, ctx: ExecContext): ExecResult
  // execute() handles "add_note" and "remove_attachment"; ExecResult gains `attachmentId?: number`
  ```

- [ ] **Step 1: Write the failing test** — create `src/core/attachments.test.ts`:

```ts
/** Attachment store + Service note/photo paths. Run: npm test */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, existsSync } from "node:fs";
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

console.log("attachments tests passed");
```

- [ ] **Step 2: Run to verify failure** — `npx tsx src/core/attachments.test.ts` → FAIL (module not found).

- [ ] **Step 3: Config** — in `src/config.ts` add `import { dirname, join } from "node:path";` at the top (if not already imported) and, after `dbPath`:

```ts
  /** Where attachment photos live. Back this up with the DB (see DEPLOY.md). */
  attachDir: process.env.SPLIX_ATTACH_DIR ?? join(dirname(process.env.SPLIX_DB ?? "./data/splix.db"), "attachments"),
```

- [ ] **Step 4: File store** — create `src/core/attachments.ts`:

```ts
/**
 * Photo files for entry attachments. The DB row says which entry a photo
 * belongs to; this only stores bytes under random names, so a name can never
 * be guessed from an id and never escapes the directory.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_PHOTOS_PER_ENTRY = 10;

/** Image type from the bytes themselves — never trust the declared mime. */
export function sniffImage(buf: Buffer): { mime: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" } | undefined {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return { mime: "image/png", ext: "png" };
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP")
    return { mime: "image/webp", ext: "webp" };
  return undefined;
}

const SAFE_NAME = /^[0-9a-f]{32}\.(jpg|png|webp)$/;

export class AttachmentStore {
  constructor(private dir: string) {}

  /** Write bytes under a fresh random name (temp file, then rename). */
  save(bytes: Buffer, ext: string): string {
    mkdirSync(this.dir, { recursive: true });
    const name = `${randomBytes(16).toString("hex")}.${ext}`;
    const tmp = join(this.dir, `.${name}.tmp`);
    writeFileSync(tmp, bytes);
    renameSync(tmp, join(this.dir, name));
    return name;
  }

  read(file: string): Buffer | undefined {
    if (!SAFE_NAME.test(file)) return undefined;
    try {
      return readFileSync(join(this.dir, file));
    } catch {
      return undefined;
    }
  }

  remove(file: string): void {
    if (!SAFE_NAME.test(file)) return;
    try {
      rmSync(join(this.dir, file), { force: true });
    } catch (err) {
      console.error(`attachment file remove failed (${file}):`, err);
    }
  }
}
```

- [ ] **Step 5: Intents** — in `src/core/intents.ts` add both interfaces, add `| AddNoteIntent | RemoveAttachmentIntent` to the `Intent` union, and in `intentGroupName` make `add_note` return its `groupName` (follow the existing switch's pattern).

```ts
export interface AddNoteIntent {
  type: "add_note";
  /** e42 / s7; omitted when the message replies to the entry's confirmation. */
  ref?: string;
  text: string;
  groupName?: string;
}

/** Remove one attachment — from a "wrong" reply to its 📎/🗒️ message. */
export interface RemoveAttachmentIntent {
  type: "remove_attachment";
  id: number;
}
```

- [ ] **Step 6: Service** — in `src/core/service.ts`:

Imports: `import { AttachmentStore, sniffImage, MAX_PHOTO_BYTES, MAX_PHOTOS_PER_ENTRY } from "./attachments.js";` and `type EntryKind` from `./ledger.js`; `type AddNoteIntent` from `./intents.js`.

Add `attachmentId?: number;` to `ExecResult` (doc: "Attachment a 📎/🗒️ reply confirms — the handler anchors the sent message to it.").

Add `"add_note"`, `"remove_attachment"` to `WRITE_INTENTS`, and to `describeWrite`:

```ts
    case "add_note":
      return `${intent.ref ? ` ${intent.ref}` : ""} "${intent.text.slice(0, 40)}"`;
    case "remove_attachment":
      return ` a${intent.id}`;
```

Constructor:

```ts
  constructor(private ledger: Ledger, private store = new AttachmentStore(config.attachDir)) {}
```

In `run`'s switch:

```ts
        case "add_note":
          return this.addNote(intent, ctx);
        case "remove_attachment":
          return this.removeAttachment(intent.id, ctx);
```

New private helpers + public `attachPhoto`:

```ts
  /**
   * The group an entry-addressed action acts on. In a DM, an explicit ref
   * like "e42" picks its own group when the sender is a member — so "note
   * e42: …" works without naming the group.
   */
  private groupForEntryAction(ref: string | undefined, groupName: string | undefined, ctx: ExecContext) {
    if (!ctx.isGroup && !groupName && ref) {
      const m = ref.trim().toLowerCase().match(/^#?([es])\s?(\d+)$/);
      if (m) {
        const g = this.ledger.entryGroup(m[1] === "e" ? "expense" : "settlement", Number(m[2]));
        const mine = this.ledger.groupsOf(ctx.senderJid).find((x) => x.jid === g);
        if (mine) return mine;
      }
    }
    return this.targetGroup(groupName, ctx);
  }

  private tagOf(kind: EntryKind, id: number) {
    return `${kind === "expense" ? "e" : "s"}${id}`;
  }

  /** "📌 Goa Trip" second line when acting from a DM. */
  private dmTail(groupJid: string, ctx: ExecContext) {
    if (ctx.isGroup) return "";
    const name = this.ledger.groupsOf(ctx.senderJid).find((g) => g.jid === groupJid)?.name;
    return name ? `\n📌 ${name}` : "";
  }

  private addNote(intent: AddNoteIntent, ctx: ExecContext): ExecResult {
    const text = intent.text.trim().slice(0, 1000);
    if (!text) throw new Error('What should the note say? e.g. "note e42: paid by card".');
    const group = this.groupForEntryAction(intent.ref, intent.groupName, ctx);
    const entry = this.resolveEntry(intent.ref, group.jid, ctx);
    const att = this.ledger.addAttachment(
      { groupJid: group.jid, kind: entry.kind, txId: entry.id, type: "note", text }, this.actor(ctx));
    return { reply: `🗒️ Note added to *${this.tagOf(entry.kind, entry.id)}*.${this.dmTail(group.jid, ctx)}`, attachmentId: att.id };
  }

  private removeAttachment(id: number, ctx: ExecContext): ExecResult {
    const att = this.ledger.getAttachment(id);
    // Only from the chat it belongs to: the group itself, or a DM of a member.
    const allowed = att && (ctx.isGroup ? att.groupJid === ctx.chatJid : this.ledger.groupsOf(ctx.senderJid).some((g) => g.jid === att.groupJid));
    if (!att || !allowed) throw new Error("I can't find that attachment.");
    if (att.removed) return { reply: "⚠️ That's already been removed.", error: true };
    const removed = this.ledger.removeAttachment(id, att.groupJid, this.actor(ctx));
    if (!removed) return { reply: "⚠️ That's already been removed.", error: true };
    if (removed.file) this.store.remove(removed.file); // after the commit: a stray file is harmless, a row without one isn't
    return { reply: `🗑️ Removed the ${removed.type} from *${this.tagOf(removed.kind, removed.txId)}*.` };
  }

  /**
   * Keep a photo on an entry. Write order: file first, then the row; if the
   * row fails the file is deleted again, so nothing is left half-saved.
   */
  attachPhoto(entry: { kind: EntryKind; id: number }, bytes: Buffer, caption: string | undefined, ctx: ExecContext): ExecResult {
    const groupJid = this.ledger.entryGroup(entry.kind, entry.id);
    const reachable = groupJid && (ctx.isGroup ? groupJid === ctx.chatJid : this.ledger.groupsOf(ctx.senderJid).some((g) => g.jid === groupJid));
    if (!groupJid || !reachable) return { reply: "⚠️ I can't find that entry.", error: true };
    const tag = this.tagOf(entry.kind, entry.id);
    if (bytes.length > MAX_PHOTO_BYTES) return { reply: "⚠️ That photo is over 5 MB.", error: true };
    const type = sniffImage(bytes);
    if (!type) return { reply: "⚠️ I can only keep JPEG, PNG or WebP photos.", error: true };
    if (this.ledger.photoCount(groupJid, entry.kind, entry.id) >= MAX_PHOTOS_PER_ENTRY)
      return { reply: `⚠️ *${tag}* already has ${MAX_PHOTOS_PER_ENTRY} photos.`, error: true };
    let file: string | undefined;
    try {
      file = this.store.save(bytes, type.ext);
      const att = this.ledger.addAttachment({
        groupJid, kind: entry.kind, txId: entry.id, type: "photo", file, mime: type.mime,
        text: caption?.trim() ? caption.trim().slice(0, 1000) : undefined,
      }, this.actor(ctx));
      console.log(`[write] ${tag} attach_photo a${att.id} by ${this.ledger.displayName(ctx.senderJid)}${ctx.isGroup ? "" : " (via DM)"}`);
      return { reply: `📎 Photo added to *${tag}*.${this.dmTail(groupJid, ctx)}`, attachmentId: att.id };
    } catch (err) {
      console.error("photo attach failed:", err);
      if (file) this.store.remove(file);
      return { reply: "⚠️ Couldn't save that photo — try sending it again.", error: true };
    }
  }
```

Note: `resolveEntry`'s error for a missing entry already reads `Which entry? Reply to its confirmation, …` — the test relies on that.

Also add `add_note` to `helpText`'s base list after the `"changes"` line:

```
• "note e5: paid by card" — or reply to my confirmation with a photo
```

- [ ] **Step 7: package.json** — insert `tsx src/core/attachments.test.ts && ` after `tsx src/core/activity.test.ts && `.

- [ ] **Step 8: Run** — `npx tsc --noEmit && npm test` → all pass (agent tests construct `new Service(ledger)`; the default store is never touched by them).

- [ ] **Step 9: Commit**

```bash
git add src/core/attachments.ts src/core/attachments.test.ts src/config.ts src/core/intents.ts src/core/service.ts package.json
git commit -m "Add the photo store and note/photo/remove actions"
```

---

### Task 3: WhatsApp capture — photo replies, notes, removing, keeping the bill photo

**Files:**
- Modify: `src/wa/handler.ts`
- Modify: `src/commands.ts` (`parseNote`)
- Modify: `src/ai/agent.ts` (`txRefs` on `AgentResult`)
- Test: `src/wa/handler.test.ts`, `src/ai/agent.test.ts`

**Interfaces:**
- Consumes: `Service.attachPhoto`, `add_note`/`remove_attachment` intents, `ExecResult.attachmentId`, `Ledger.getAttachment`, message-ref kind `attachment`.
- Produces:
  ```ts
  // src/commands.ts
  export function parseNote(text: string): Intent | null
  // src/ai/agent.ts — AgentResult gains:
  txRefs?: { kind: "expense" | "settlement"; id: number }[]   // every write's entry, in order
  // src/wa/handler.ts
  new MessageHandler(sock, ledger, opts?: { download?: (msg: WAMessage) => Promise<Buffer>; service?: Service })
  private keepPhoto(image: ImageInput, refs: TxRef[], ctx: ExecContext): string | undefined  // returns "(photo not saved)" on failure
  ```

Behaviour to implement (spec §1):
1. Reply-ref resolution: a `message_refs` hit of kind `attachment` sets `attachmentRef = { id, entry: {kind, id} of its parent }` and leaves `replyRef` undefined.
2. If `attachmentRef` and the text matches `REMOVE_RE` → execute `{type:"remove_attachment", id}` and reply (quoting the message). Done.
3. If the message carries its own photo (`imageMessage` on the message, not a quoted image) AND it replies to an entry confirmation (`replyRef`) or to a 📎/🗒️ message (`attachmentRef.entry`) → download, `attachPhoto(entry, bytes, caption)`, reply quoting, anchor the reply as kind `attachment` with `attachmentId`. Never goes to the AI. Captionless photos are handled here too (today they are dropped by `if (!text) return`).
4. `note: …` / `note e42: …` → `parseNote` in `parse()` step 1 (with commands). If the message replies to a 📎/🗒️ message and is a note, use the parent entry as `replyRef`.
5. A `🗒️` reply is anchored as kind `attachment` (so `wrong` on it removes the note).
6. Bill photo kept: after an agent run (or the single-intent path) that was given an `image`, attach that image to every entry it wrote (`txRefs`, or the single `txRef`). If saving fails, append `(photo not saved)` to the reply. Any `📎` lines are NOT sent separately — the entry's own confirmation is the receipt.

- [ ] **Step 1: Write the failing tests** — in `src/wa/handler.test.ts`:

At the top, construct the handler with a fake downloader and a temp-store service:

```ts
import { Service } from "../core/service.js";
import { AttachmentStore } from "../core/attachments.js";
// ...
const store = new AttachmentStore(join(mkdtempSync(join(tmpdir(), "splix-handler-files-")), "files"));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
let downloads = 0;
const handler = new MessageHandler(sock as unknown as WASocket, ledger, {
  service: new Service(ledger, store),
  download: async () => { downloads++; return JPEG; },
});
```

(replace the existing `const handler = new MessageHandler(...)` line.)

Add a photo-message helper next to `group(...)`:

```ts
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
```

Append the test block before `console.log("handler tests passed")`:

```ts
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
  assert.match(out.find((s) => s.jid === G)?.text ?? "", new RegExp(`📎 added a photo to e${cab}`));
}
```

Add to `src/ai/agent.test.ts` (near test 1, the multi-action test; reuse its shape) a check that `txRefs` lists every write:

```ts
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
```

- [ ] **Step 2: Run to verify failure** — `npx tsx src/wa/handler.test.ts` → FAIL.

- [ ] **Step 3: `parseNote`** — in `src/commands.ts`:

```ts
/**
 * "note: paid by card" (replying to a confirmation) or "note e42: …" /
 * "note on s7 - …". Deterministic — a note never needs the LLM.
 */
export function parseNote(text: string): Intent | null {
  const m = text.trim().match(/^note(?:\s+(?:on|for|to))?(?:\s+#?([es]\s?\d+))?\s*[:\-–]\s*([\s\S]+)$/i);
  if (!m) return null;
  return { type: "add_note", ...(m[1] ? { ref: m[1].replace(/\s/g, "") } : {}), text: m[2].trim() };
}
```

- [ ] **Step 4: Agent `txRefs`** — in `src/ai/agent.ts` add to `AgentResult`:

```ts
  /** Every write's entry, in order — the handler keeps the bill photo on each. */
  txRefs?: { kind: "expense" | "settlement"; id: number }[];
```

Keep a `const txRefs: NonNullable<AgentResult["txRefs"]> = [];`, push in the loop where `txRef` is set (`if (outcome.txRef) { txRef = outcome.txRef; txRefs.push(outcome.txRef); }`), and include `txRefs: txRefs.length ? txRefs : undefined` in BOTH return objects (the pause return and the final return).

- [ ] **Step 5: Handler** — in `src/wa/handler.ts`:

Constructor and download injection:

```ts
type TxRef = { kind: "expense" | "settlement"; id: number };
const REMOVE_RE = /^(wrong|galat|tappu|remove( it| this| that)?|delete( it| this| that)?|undo)[.! ]*$/i;

  private download: (msg: WAMessage) => Promise<Buffer>;

  constructor(
    private sock: WASocket,
    private ledger: Ledger,
    opts: { download?: (msg: WAMessage) => Promise<Buffer>; service?: Service } = {}
  ) {
    this.service = opts.service ?? new Service(ledger);
    this.download = opts.download ?? (async (m) => (await downloadMediaMessage(m, "buffer", {})) as Buffer);
  }
```

Replace both `downloadMediaMessage(...)` calls in `downloadImage` with `this.download(msg)` / `this.download(wrapped)`.

Text extraction: change the early return so a photo without a caption survives:

```ts
    const ownImage = msg.message.imageMessage ?? msg.message.ephemeralMessage?.message?.imageMessage;
    const text = extractText(msg) ?? (ownImage ? "" : undefined);
    if (text === undefined) return;
```

Reply refs — replace the `replyRef` IIFE with:

```ts
    const refHit =
      (isReplyToBot || !isGroup) && ctxInfo?.stanzaId ? this.ledger.lookupMessageRef(ctxInfo.stanzaId) : undefined;
    const ownHit = refHit && refHit.groupJid === chatJid ? refHit : undefined;
    // A 📎/🗒️ reply is about that attachment — never about the entry itself,
    // so "wrong" on it can't delete the expense.
    const attachmentRef = ownHit?.kind === "attachment"
      ? (() => {
          const a = this.ledger.getAttachment(ownHit.txId);
          return a ? { id: a.id, entry: { kind: a.kind, id: a.txId } as TxRef } : undefined;
        })()
      : undefined;
    const replyRef = ownHit && ownHit.kind !== "attachment" ? { kind: ownHit.kind, id: ownHit.txId } : undefined;
```

`execCtx` stays `{ chatJid, isGroup, senderJid, mentionedJids: cleanMentions, replyRef }`.

Right after `const pkey = ...` and BEFORE the pending-clarify block, add the deterministic attachment paths:

```ts
    // Attachment paths: deterministic, never the LLM.
    if (attachmentRef && REMOVE_RE.test(cleanText)) {
      const result = await this.service.execute({ type: "remove_attachment", id: attachmentRef.id }, execCtx);
      if (result.reply) await this.send(chatJid, result.reply, msg);
      return;
    }
    const photoTarget = ownImage ? (replyRef ?? attachmentRef?.entry) : undefined;
    if (photoTarget) {
      const image = await this.downloadImage(msg, ctxInfo, chatJid);
      const result = image
        ? this.service.attachPhoto(photoTarget, Buffer.from(image.base64, "base64"), cleanText || undefined, execCtx)
        : { reply: "⚠️ Couldn't save that photo — try sending it again." as string, error: true };
      const sent = await this.send(chatJid, result.reply!, msg);
      if ("attachmentId" in result && result.attachmentId && sent?.key?.id)
        this.ledger.rememberMessageRef(sent.key.id, chatJid, "attachment", result.attachmentId);
      return;
    }
    // A note replying to a 📎/🗒️ message is about that message's entry.
    if (attachmentRef && parseNote(cleanText)) execCtx.replyRef = attachmentRef.entry;
```

(`execCtx` must be declared with `let`-compatible typing: declare it as `const execCtx: ExecContext = { ... }` so assigning `replyRef` type-checks.)

In `parse()`, step 1, right after `const cmd = parseCommand(stripped); if (cmd) return { intent: cmd };`:

```ts
      const note = parseNote(stripped);
      if (note) return { intent: note };
```

Import: `import { parseCommand, parseNote } from "../commands.js";`

Anchoring `🗒️` replies: in the single-intent path at the bottom (after `const sent = await this.deliver(...)`), add:

```ts
    if (result.attachmentId && sent?.key?.id)
      this.ledger.rememberMessageRef(sent.key.id, chatJid, "attachment", result.attachmentId);
```

Keeping the bill photo — add a helper:

```ts
  /** Keep the photo this message carried on every entry it wrote. Returns a suffix for the reply when it failed. */
  private keepPhoto(image: ImageInput | undefined, refs: TxRef[], ctx: ExecContext): string | undefined {
    if (!image || refs.length === 0) return undefined;
    const bytes = Buffer.from(image.base64, "base64");
    let failed = false;
    for (const r of refs) if (this.service.attachPhoto(r, bytes, undefined, ctx).error) failed = true;
    return failed ? "(photo not saved)" : undefined;
  }
```

In the agent branch, before `const sent = await this.deliver(chatJid, a.reply, a.toGroup, msg);`:

```ts
      const photoNote = this.keepPhoto(image, a.txRefs ?? [], execCtx);
      const replyText = photoNote ? `${a.reply ?? ""}\n${photoNote}`.trim() : a.reply;
```

and pass `replyText` to `deliver` instead of `a.reply`.

In the single-intent branch, after `const result = await this.service.execute(intent, execCtx);`:

```ts
    const photoNote = result.txRef ? this.keepPhoto(image, [result.txRef], execCtx) : undefined;
    if (photoNote) result.reply = `${result.reply ?? ""}\n${photoNote}`.trim();
```

Note: the photo-attach in a DM runs inside `handleAndMirror`, so the `attach` activity row is mirrored to the group automatically (`📝 *Anu* (via DM):\n📎 added a photo to e12`).

- [ ] **Step 6: Run** — `npx tsc --noEmit && npm test` → all pass.

- [ ] **Step 7: Commit**

```bash
git add src/wa/handler.ts src/commands.ts src/ai/agent.ts src/wa/handler.test.ts src/ai/agent.test.ts
git commit -m "Attach photos and notes from WhatsApp; wrong on them removes only the attachment"
```

---

### Task 4: Web details pages and photo route

**Files:**
- Modify: `src/web/server.ts`
- Modify: `src/index.ts` only if `startWebServer`'s call needs the store (it doesn't: default param)
- Test: `src/web/server.test.ts`

**Interfaces:**
- Consumes: `Ledger.entryDetail`, `attachmentsFor`, `getAttachment`, `activityForEntry`, `AttachmentStore`, `describeActivityWithMeta`.
- Produces: `startWebServer(ledger: Ledger, store?: AttachmentStore): void`; routes `/g/<token>`, `/g/<token>/e/<id>`, `/g/<token>/s/<id>`, `/g/<token>/a/<id>`.

- [ ] **Step 1: Write the failing tests** — in `src/web/server.test.ts`:

Change the server boot to pass a temp store, and add a second group for the cross-group check. Insert before `startWebServer(ledger);`:

```ts
const { AttachmentStore } = await import("../core/attachments.js");
const store = new AttachmentStore(join(mkdtempSync(join(tmpdir(), "splix-web-files-")), "files"));
const G2 = "5555-6666@g.us";
ledger.upsertGroup(G2, "Other");
ledger.syncMembers(G2, [SNEH]);
const token2 = ledger.getOrCreateWebToken(G2);
```

and change `startWebServer(ledger);` → `startWebServer(ledger, store);`.

Append before `console.log("✅ all web tests passed")`:

```ts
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

  // Index links each activity row to its page.
  const index = await (await fetch(`${base}/g/${token}`)).text();
  assert.ok(index.includes(`href="/g/${token}/e/${e.id}"`), "activity rows link to details");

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
}
```

(If `ledger.addSettlement`'s signature in this codebase differs, use the one in `src/core/ledger.ts` — it is `addSettlement({ groupJid, fromJid, toJid, amountCents, note? }, by): number`.)

- [ ] **Step 2: Run to verify failure** — `npx tsx src/web/server.test.ts` → FAIL.

- [ ] **Step 3: Server** — in `src/web/server.ts`:

Signature and routing:

```ts
import { AttachmentStore } from "../core/attachments.js";
import type { Ledger, EntryKind, EntryDetail } from "../core/ledger.js";

const SECURITY_HEADERS = {
  "cache-control": "no-store", // financial data — never cache
  "referrer-policy": "no-referrer", // don't leak the token via referrer
  "x-robots-tag": "noindex, nofollow",
} as const;

export function startWebServer(ledger: Ledger, store = new AttachmentStore(config.attachDir)): void {
  if (!config.webPort) return;
  const server = createServer((req, res) => {
    try {
      const m = (req.url ?? "").match(/^\/g\/([A-Za-z0-9_-]{16,})(?:\/([esa])\/(\d{1,12}))?\/?$/);
      const group = m ? ledger.groupByToken(m[1]) : undefined;
      const notFound = () => {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not found");
      };
      if (!m || !group) return notFound();
      const token = m[1];
      if (!m[2]) return html(res, renderPage(ledger, group, token));
      const id = Number(m[3]);
      if (m[2] === "a") {
        const att = ledger.getAttachment(id);
        const bytes = att && att.groupJid === group.jid && !att.removed && att.file ? store.read(att.file) : undefined;
        if (!att || !bytes) return notFound();
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": att.mime ?? "application/octet-stream", "x-content-type-options": "nosniff" });
        res.end(bytes);
        return;
      }
      const kind: EntryKind = m[2] === "e" ? "expense" : "settlement";
      const entry = ledger.entryDetail(group.jid, kind, id);
      if (!entry) return notFound();
      return html(res, renderEntry(ledger, group, token, entry));
    } catch (err) {
      console.error("web ledger error:", err);
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Something went wrong");
    }
  });
  server.listen(config.webPort, "0.0.0.0", () => {
    console.log(`🌐 Web ledger on port ${config.webPort}`);
  });
}

function html(res: import("node:http").ServerResponse, body: string) {
  res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
  res.end(body);
}
```

Extract the existing `<head>…<style>…</style></head>` into a `shell(title: string, body: string, og?: { title: string; description: string })` helper so both pages share the style; the index keeps its two `og:` meta tags (pass `og`), entry pages pass none. Add these CSS rules to the shared style:

```css
  a.rowlink { color:inherit; text-decoration:none; display:block }
  a.rowlink:hover .what { text-decoration:underline }
  .banner { background:var(--red); color:#fff; border-radius:10px; padding:8px 12px; margin-bottom:16px; font-weight:600 }
  .photos { display:grid; grid-template-columns:repeat(auto-fill,minmax(96px,1fr)); gap:8px }
  .photos img { width:100%; aspect-ratio:1; object-fit:cover; border-radius:10px; border:1px solid var(--line) }
  .caption { color:var(--muted); font-size:.8rem }
  .back { color:var(--accent); text-decoration:none; font-size:.9rem }
```

`renderPage(ledger, group, token)`: wrap each Activity row in a link, and each Changes row that has `kind`/`txId`:

```ts
      html: `...existing...`,
      href: `/g/${token}/e/${e.id}`,          // settlements: `/g/${token}/s/${s.id}`
```

```ts
          .map((a) => `<a class="rowlink" href="${a.href}"><div class="row act"><span class="date">${fmtDate(a.at)}</span>${a.html}</div></a>`)
```

```ts
          .map((r) => {
            const row = `<div class="row act"><span class="what">${waToHtml(describeActivityWithMeta(r, (j) => ledger.displayName(j)))}</span></div>`;
            return r.kind && r.txId !== undefined
              ? `<a class="rowlink" href="/g/${token}/${r.kind === "expense" ? "e" : "s"}/${r.txId}">${row}</a>`
              : row;
          })
```

`renderEntry`:

```ts
function renderEntry(ledger: Ledger, group: { jid: string; name: string }, token: string, entry: EntryDetail): string {
  const name = (jid: string) => esc(ledger.displayName(jid));
  const tag = `${entry.kind === "expense" ? "e" : "s"}${entry.id}`;
  const day = fmtDay(entry.createdAt);
  const rows = (items: [string, string][]) =>
    items.map(([l, r]) => `<div class="row"><span>${l}</span><span class="amt">${r}</span></div>`).join("");

  const history = ledger.activityForEntry(group.jid, entry.kind, entry.id);
  const added = history.find((r) => r.action === "add" || r.action === "settle");
  const atts = ledger.attachmentsFor(group.jid, entry.kind, entry.id);
  const notes = atts.filter((a) => a.type === "note");
  const photos = atts.filter((a) => a.type === "photo");

  let head: string;
  let sections: string;
  if (entry.kind === "expense") {
    const per = entry.splits[0]?.shareCents ?? 0;
    const equal = entry.splits.length > 1 && entry.splits.every((s) => Math.abs(s.shareCents - per) <= 1);
    head = `<h1>${esc(entry.description)} <small>· ${tag}</small></h1><div class="total">${fmtMoney(entry.amountCents)} · ${day}</div>`;
    sections =
      `<section><h2>Paid by</h2>${rows(entry.payers.map((p) => [name(p.userJid), fmtMoney(p.paidCents)]))}</section>` +
      `<section><h2>Split</h2>${equal ? `<p class="empty">Split equally between ${entry.splits.length}</p>` : ""}${rows(entry.splits.map((s) => [name(s.userJid), fmtMoney(s.shareCents)]))}</section>`;
  } else {
    head = `<h1>${name(entry.fromJid)} <span class="arrow">→</span> ${name(entry.toJid)} <small>· ${tag}</small></h1><div class="total">${fmtMoney(entry.amountCents)} · ${day}</div>`;
    sections = entry.note ? `<section><h2>Note</h2><p>${esc(entry.note)}</p></section>` : "";
  }

  const noteRows = notes.length
    ? `<section><h2>Notes</h2>${notes.map((n) => `<div class="row act"><span class="what">${esc(n.text ?? "")}</span><span class="date">${name(n.addedBy)} · ${fmtDay(n.addedAt)}</span></div>`).join("")}</section>`
    : "";
  const photoGrid = photos.length
    ? `<section><h2>Photos</h2><div class="photos">${photos
        .map((p) => {
          const src = `/g/${token}/a/${p.id}`;
          return `<a href="${src}"><img src="${src}" loading="lazy" alt="${esc(p.text ?? "photo")}"></a>${p.text ? `<div class="caption">${esc(p.text)}</div>` : ""}`;
        })
        .join("")}</div></section>`
    : "";
  const historyRows = history.length
    ? `<section><h2>History</h2>${history.map((r) => `<div class="row act"><span class="what">${waToHtml(describeActivityWithMeta(r, (j) => ledger.displayName(j)))}</span></div>`).join("")}</section>`
    : "";
  const loggedBy = entry.kind === "expense" ? (added?.actorJid ?? entry.createdBy) : added?.actorJid;
  const via = added?.via === "dm" ? " (via DM)" : "";
  const footer = `${loggedBy ? `Logged by ${name(loggedBy)}${via} · ` : ""}fix it in chat: reply to the confirmation or use ${tag}`;

  return shell(
    `${tag} — ${esc(group.name)}`,
    `<header><a class="back" href="/g/${token}">← ${esc(group.name)}</a>${head}</header>` +
      (entry.deleted ? `<div class="banner">Deleted — no longer counted in balances</div>` : "") +
      sections + noteRows + photoGrid + historyRows +
      `<footer>${footer}</footer>`
  );
}
```

Import `fmtDay` (already imported) and `fmtMoney` (already imported).

- [ ] **Step 4: Run** — `npx tsc --noEmit && npm test` → all pass.

- [ ] **Step 5: Commit**

```bash
git add src/web/server.ts src/web/server.test.ts
git commit -m "Add web details pages for every expense and settlement, with notes and photos"
```

---

### Task 5: Docs for Part A

**Files:**
- Modify: `USAGE.md`, `README.md`, `DEPLOY.md`

- [ ] **Step 1: USAGE.md** — add a section "Photos and notes on an entry" after the section that documents `changes`:

```markdown
## Photos and notes on an entry

- Reply to any ✅ / 🤝 confirmation with a **photo** (a bill, a UPI screenshot) — it's kept on that entry. A caption becomes the photo's note.
- Reply with **`note: paid with Anu's card`**, or say **`note e42: split excludes drinks`** anywhere.
- A bill photo you log an expense from is kept automatically.
- Reply **wrong** to the bot's 📎 / 🗒️ message to remove that photo or note. The expense stays.
- Works from a DM too (the group gets a 📝 note).
- Images only (JPEG/PNG/WebP), up to 5 MB, 10 photos per entry.
- On the web ledger, tap any entry to see its split, payers, notes, photos and history.
```

- [ ] **Step 2: README.md** — in the feature list, add one bullet: `- **Entry details** — tap any entry on the web ledger for the full split, notes, photos and its change history.`

- [ ] **Step 3: DEPLOY.md** — in "Taking a backup", after the `tar czf … auth` line, add:

```bash
tar czf /root/backups/splix-attachments-$TS.tgz -C /opt/splix/data attachments 2>/dev/null || true   # entry photos
```

and one sentence under "Backups": "Entry photos live in `data/attachments/` (or `SPLIX_ATTACH_DIR`); back them up with the DB."

- [ ] **Step 4: Run** `npm test` (docs only; sanity) and commit:

```bash
git add USAGE.md README.md DEPLOY.md
git commit -m "Document photos, notes and entry pages; back up attachments"
```

---

## Part B — Draft confirmations

### Task 6: Dry run, `Service.draft` and draft rendering

**Files:**
- Create: `src/core/draft.ts`
- Create: `src/core/draft.test.ts`
- Modify: `src/core/ledger.ts` (`dryRun`)
- Modify: `src/core/service.ts` (sync `runSync`, `preview`, `draft`)
- Modify: `src/ai/tools.ts` (move `statedAmounts`, `license`, `payersTotalCents`, `amountOf` into `src/core/draft.ts` and import them)
- Modify: `package.json` (add `tsx src/core/draft.test.ts` after `attachments.test.ts`)

**Interfaces:**
- Produces:
  ```ts
  // ledger.ts
  Ledger.dryRun<T>(fn: () => T): T   // runs fn in a transaction that is always rolled back
  // draft.ts
  export type DraftReason = "flag" | "image" | "untyped" | "large" | "force";
  export function statedAmounts(text: string): Map<number, number>;
  export function license(counts: Map<number, number>, n: number): boolean;
  export function payersTotalCents(intent: Intent): number | undefined;
  export function amountOf(intent: Intent): number | undefined;
  export function needsDraft(intent: Intent, o: { flag?: boolean; userText: string; hasImage: boolean; force?: boolean }): DraftReason | undefined;
  export interface Draft { intent: Intent; text: string }
  export function renderDraftBody(rows: ActivityRow[], nameOf: (j: string) => string, extras: { breakdown?: string; groupName?: string; warning?: string }): string;
  export function draftMessage(drafts: Draft[]): string;
  // service.ts
  Service.preview(intent: Intent, ctx: ExecContext): { result: ExecResult; rows: ActivityRow[] }
  Service.draft(intent: Intent, ctx: ExecContext, reason: DraftReason): { draft: Draft } | { result: ExecResult }
  ```

Gate rules (`needsDraft`), first match wins:
1. Only `add_expense`, `edit_entry`, `settle` are ever gated. Anything else → `undefined`.
2. `large`: `amountOf(intent)` — or, with payers, `max(amount, payersTotal/100)` — exceeds `config.maxAmount`.
3. `force`: `o.force`, for `add_expense`/`edit_entry`.
4. `flag`: `o.flag` on `add_expense`/`edit_entry`.
5. `image`: `o.hasImage` on `add_expense`/`edit_entry`.
6. `untyped`: on `add_expense`/`edit_entry`, an amount the user didn't type — same licensing as today's edit brake: with `payers`, every payer amount must be licensed individually, and a stated total is licensed by its own occurrence OR (2+ payers) by equalling the payers' sum; without payers, `amount` (if any) must be licensed. An `edit_entry` with no amount and no payers is never `untyped`.
`settle` is only ever gated by `large`.

- [ ] **Step 1: Write the failing test** — create `src/core/draft.test.ts`:

```ts
/** Draft gate + dry-run preview. Run: npm test */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { Ledger } from "./ledger.js";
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

// DM draft names the group
const dmCtx: ExecContext = { chatJid: SNEH, isGroup: false, senderJid: SNEH, mentionedJids: [] };
const dmd = service.draft(add({ groupName: "Goa Trip" }), dmCtx, "flag");
assert.match((dmd as { draft: { text: string } }).draft.text, /\n_for \*Goa Trip\*_$/);

// clarify and errors pass through as results
const cl = service.draft(add({ participants: ["me", "zzz"] }), inG, "flag");
assert.ok("result" in cl && cl.result.clarify, "unknown person → clarify first");
const er = service.draft(add({ participants: [] }), inG, "flag");
assert.ok("result" in er && er.result.error);

// message wrapper
assert.equal(draftMessage([{ intent, text: "A" }]),
  "📝 Check this before I record it:\nA\nReply *yes* to record, *no* to drop, or tell me what to change.");
assert.equal(draftMessage([{ intent, text: "A" }, { intent, text: "B" }]),
  "📝 Check these before I record them:\n1. A\n2. B\nReply *yes* to record all, *no* to drop, or tell me what to change.");

console.log("draft tests passed");
```

- [ ] **Step 2: Run to verify failure** — `npx tsx src/core/draft.test.ts` → FAIL.

- [ ] **Step 3: `Ledger.dryRun`**:

```ts
  /**
   * Run `fn` inside a transaction that is always rolled back — the result of
   * a write without the write. Ids (AUTOINCREMENT) roll back too. `fn` must
   * be synchronous and must not have effects outside the DB.
   */
  dryRun<T>(fn: () => T): T {
    const ROLLBACK = Symbol("rollback");
    let out: T | undefined;
    try {
      this.db.transaction(() => {
        out = fn();
        throw ROLLBACK;
      })();
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    return out as T;
  }
```

- [ ] **Step 4: `src/core/draft.ts`** — move `payersTotalCents`, `amountOf`, `statedAmounts`, `license` (with their doc comments, unchanged) from `src/ai/tools.ts` into this file and export them; in `tools.ts` import them from `../core/draft.js` and delete the local copies. Then add:

```ts
import { config } from "../config.js";
import { fmtMoney, type ActivityRow, type ExpenseSnap, type SettlementSnap } from "./ledger.js";
import { editDetail } from "./activity.js";
import type { Intent } from "./intents.js";

const toCents = (n: number) => Math.round(n * 100);

export type DraftReason = "flag" | "image" | "untyped" | "large" | "force";
export interface Draft { intent: Intent; text: string }

/** The money figure the large-amount brake looks at: the bigger of the stated total and the payers' sum. */
export function ceilingAmount(intent: Intent): number | undefined {
  const amount = amountOf(intent);
  if (amount === undefined) return undefined;
  const derived = payersTotalCents(intent);
  return derived !== undefined ? Math.max(amount, derived / 100) : amount;
}

/** Every amount in an add/edit is one the sender actually typed. */
function typed(intent: Extract<Intent, { type: "add_expense" | "edit_entry" }>, userText: string): boolean {
  const stated = statedAmounts(userText);
  if (intent.payers?.length) {
    return (
      intent.payers.every((p) => license(stated, p.amount)) &&
      (intent.amount === undefined ||
        (intent.payers.length > 1 && toCents(intent.amount) === payersTotalCents(intent)) ||
        license(stated, intent.amount))
    );
  }
  return intent.amount === undefined || license(stated, intent.amount);
}

/** Why this write must be shown as a draft first — undefined when it can record straight away. */
export function needsDraft(
  intent: Intent,
  o: { flag?: boolean; userText: string; hasImage: boolean; force?: boolean }
): DraftReason | undefined {
  if (intent.type !== "add_expense" && intent.type !== "edit_entry" && intent.type !== "settle") return undefined;
  const ceiling = ceilingAmount(intent);
  if (ceiling !== undefined && ceiling > config.maxAmount) return "large";
  if (intent.type === "settle") return undefined;
  if (o.force) return "force";
  if (o.flag) return "flag";
  if (o.hasImage) return "image";
  if (!typed(intent, o.userText)) return "untyped";
  return undefined;
}

const isExpense = (s: unknown): s is ExpenseSnap => !!s && typeof s === "object" && "description" in s;
const isSettlement = (s: unknown): s is SettlementSnap => !!s && typeof s === "object" && "fromJid" in s;

/** The draft lines for what a dry run would have written. */
export function renderDraftBody(
  rows: ActivityRow[],
  nameOf: (j: string) => string,
  extras: { breakdown?: string; groupName?: string; warning?: string }
): string {
  const lines: string[] = [];
  if (extras.warning) lines.push(extras.warning);
  for (const row of rows) {
    const ref = row.kind && row.txId !== undefined ? `${row.kind === "expense" ? "e" : "s"}${row.txId}` : "";
    if (row.action === "add" && isExpense(row.after)) {
      const a = row.after;
      const paid = a.payers.length === 1
        ? nameOf(a.payers[0].jid)
        : a.payers.map((p) => `${nameOf(p.jid)} ${fmtMoney(p.paidCents)}`).join(" + ");
      lines.push(`*${a.description}* ${fmtMoney(a.amountCents)} · paid by ${paid}`);
      const per = a.splits[0]?.shareCents ?? 0;
      const equal = a.splits.every((s) => Math.abs(s.shareCents - per) <= 1);
      lines.push(
        equal
          ? `Split equally: ${a.splits.map((s) => nameOf(s.jid)).join(", ")} (${fmtMoney(per)} each)`
          : `Split: ${a.splits.map((s) => `${nameOf(s.jid)} ${fmtMoney(s.shareCents)}`).join(" · ")}`
      );
    } else if (row.action === "settle" && isSettlement(row.after)) {
      lines.push(`🤝 ${nameOf(row.after.fromJid)} → ${nameOf(row.after.toJid)} ${fmtMoney(row.after.amountCents)}`);
    } else if (row.action === "edit") {
      lines.push(`✏️ *${ref}*${editDetail(row.before, row.after, nameOf)}`);
    }
  }
  if (extras.breakdown) lines.push(`_${extras.breakdown}_`);
  if (extras.groupName) lines.push(`_for *${extras.groupName}*_`);
  return lines.join("\n");
}

/** The whole message: header, numbered drafts when several, footer. */
export function draftMessage(drafts: Draft[]): string {
  if (drafts.length === 1)
    return `📝 Check this before I record it:\n${drafts[0].text}\nReply *yes* to record, *no* to drop, or tell me what to change.`;
  return (
    `📝 Check these before I record them:\n${drafts.map((d, i) => `${i + 1}. ${d.text}`).join("\n")}\n` +
    `Reply *yes* to record all, *no* to drop, or tell me what to change.`
  );
}
```

Note the equal-split rule: one participant counts as equal (`Split equally: Snehith (₹1,200 each)` is acceptable).

The tests expect a single-participant-free draft for the exact split; the test's exact split [600,400,200] is not equal so it renders `Split: …`. The 3-way equal ₹1,200 → `₹400 each`.

- [ ] **Step 5: Service** — in `src/core/service.ts`:

Turn `private async run(...)`: `Promise<ExecResult>` into `private runSync(intent: Intent, ctx: ExecContext): ExecResult` (remove `async`; every branch is already synchronous). `execute` calls `const result = this.runSync(intent, ctx);` (keep `execute` async — callers await it).

Add:

```ts
  /** What `intent` would do, without doing it: the result and the history rows it would record. */
  preview(intent: Intent, ctx: ExecContext): { result: ExecResult; rows: ActivityRow[] } {
    return this.ledger.dryRun(() => {
      const mark = this.ledger.lastActivityId();
      const result = this.runSync(intent, ctx);
      return { result, rows: this.ledger.activityAfter(mark) };
    });
  }

  /**
   * A write rendered as a draft from the dry run — so the draft shows exactly
   * what "yes" records. A clarify or an error comes back as a plain result
   * (the clarify is asked first; the draft follows once it's answered).
   */
  draft(intent: Intent, ctx: ExecContext, reason: DraftReason): { draft: Draft } | { result: ExecResult } {
    const { result, rows } = this.preview(intent, ctx);
    if (result.clarify || result.error || result.noop || rows.length === 0) return { result };
    const nameOf = (j: string) => this.ledger.displayName(j);
    const group = ctx.isGroup ? undefined : this.ledger.groupsOf(ctx.senderJid).find((g) => g.jid === rows[0].groupJid);
    const ceiling = ceilingAmount(intent);
    const text = renderDraftBody(rows, nameOf, {
      breakdown: intent.type === "add_expense" ? intent.breakdown : undefined,
      groupName: group?.name,
      warning: reason === "large" && ceiling !== undefined ? `⚠️ ${fmtMoney(toCents(ceiling))} is unusually large.` : undefined,
    });
    return { draft: { intent, text } };
  }
```

Imports: `type ActivityRow` from `./ledger.js`; `ceilingAmount, renderDraftBody, type Draft, type DraftReason` from `./draft.js`.

Note: `toCents` already exists in service.ts.

- [ ] **Step 6: package.json** — add `tsx src/core/draft.test.ts && ` after `tsx src/core/attachments.test.ts && `.

- [ ] **Step 7: Run** — `npx tsc --noEmit && npm test` → all pass (agent tests still use `needsConfirm`; tools.ts behaviour unchanged in this task — only the helpers moved).

- [ ] **Step 8: Commit**

```bash
git add src/core/draft.ts src/core/draft.test.ts src/core/ledger.ts src/core/service.ts src/ai/tools.ts package.json
git commit -m "Add dry-run previews and draft rendering for writes"
```

---

### Task 7: The gate in the agent — `confirm` flag, floors, many drafts per turn

**Files:**
- Modify: `src/ai/tools.ts`
- Modify: `src/ai/agent.ts`
- Modify: `src/ai/prompt.ts`
- Modify: `src/ai/parser.ts` (`ParseContext.pendingDraft`)
- Test: `src/ai/agent.test.ts`

**Interfaces:**
- Consumes: `needsDraft`, `Service.draft`, `draftMessage`, `Draft`.
- Produces:
  ```ts
  // tools.ts
  ToolCtx gains: hasImage: boolean; forceDraft?: boolean
  ToolOutcome: `needsConfirm` REMOVED; gains `draft?: Draft`
  // agent.ts
  AgentResult: `needsConfirm` REMOVED; gains `drafts?: Draft[]`
  runAgent(text, promptCtx, execCtx, deps, image?, opts?: { forceDraft?: boolean; imageFloor?: boolean })
  // parser.ts
  ParseContext gains: pendingDraft?: string   // the unrecorded draft(s) + their intents as JSON
  ```

- [ ] **Step 1: Write/adjust the failing tests** — in `src/ai/agent.test.ts`:

(a) Mechanically migrate every existing `needsConfirm` assertion: `res?.needsConfirm?.intent.type` → `res?.drafts?.[0].intent.type`; `res!.needsConfirm!.intent` → `res!.drafts![0].intent`; `assert.equal(res?.needsConfirm, undefined, …)` → `assert.equal(res?.drafts, undefined, …)`. The `"unusually large"` reply assertions stay (the draft carries that line). Assertions on the old edit brake's wording (`You didn't mention an amount …`) change to the draft format (`📝 Check this before I record it:` + `✏️ *eN* …`).

(b) Run the suite once after (a). Any OTHER existing test that now returns `drafts` because its user text doesn't contain the amount the tool call uses: if the test is about something else (e.g. person resolution), make its user text state that amount; if it's a bill-photo test, change its expectation to `drafts` and then execute `res!.drafts![0].intent` via `service.execute(…, execCtx)` and keep the original math assertions against that result. Record each such change in your report.

(c) Add new tests:

```ts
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
```

- [ ] **Step 2: Run to verify failure** — `npx tsx src/ai/agent.test.ts` → FAIL.

- [ ] **Step 3: tools.ts**

Schema — add to BOTH `add_expense` and `edit_entry` properties:

```ts
        confirm: {
          type: "boolean",
          description:
            "true when this isn't straightforward — read from a photo, a total you calculated, item-wise or tax/service allocation, an uneven split, several payers, or wording you had to interpret. The user sees a draft and must say yes. Leave false/omit for plain cases (one payer, equal split, amount typed by the user).",
        },
```

Types: in `ToolOutcome` delete `needsConfirm` and add `/** Not written: shown to the user as a draft awaiting "yes". */ draft?: Draft;`. In `ToolCtx` add `hasImage: boolean;` and `/** A revision of a pending draft: every add/edit is drafted. */ forceDraft?: boolean;`.

Replace the whole "Sanity brakes" block (from `// Sanity brakes.` through the end of the edit-licensing `if`) with:

```ts
  // The draft gate: nothing non-straightforward is written until the sender
  // says yes. The model's flag is one input; a photo, an amount the sender
  // never typed, and a huge amount force a draft regardless.
  const reason = needsDraft(intent, {
    flag: input?.confirm === true,
    userText: tctx.userText,
    hasImage: tctx.hasImage,
    force: tctx.forceDraft,
  });
  if (reason) {
    const d = service.draft(intent, exec, reason);
    if ("draft" in d) {
      return {
        content: "drafted — shown to the user for confirmation; NOT recorded yet. Do not call this again; do not say it was saved.",
        draft: d.draft,
      };
    }
    // a clarify or error from the dry run: fall through to the normal
    // result handling below, which turns them into clarify/err outcomes
    return outcomeFor(name, intent, d.result, tctx);
  }

  const result = await service.execute(intent, exec);
  return outcomeFor(name, intent, result, tctx);
}
```

…and move the existing post-execute code (from `if (result.clarify) {` to the end of `executeTool`) into a new function `function outcomeFor(name: string, intent: Intent, result: ExecResult, tctx: ToolCtx): ToolOutcome` (pull `service`, `ledger`, `exec` from `tctx`). Import `needsDraft, type Draft` from `../core/draft.js` and `type ExecResult` from `../core/service.js`.

- [ ] **Step 4: agent.ts**

- `AgentResult`: delete `needsConfirm`; add `/** Writes held as drafts until the sender says yes. */ drafts?: Draft[];`.
- `runAgent(text, promptCtx, execCtx, deps, image?, opts: { forceDraft?: boolean; imageFloor?: boolean } = {})`.
- Pass to `executeTool`: `hasImage: !!image || !!opts.imageFloor, forceDraft: opts.forceDraft`.
- Remove the `needsConfirm` local and its handling. Add `const drafts: Draft[] = [];` next to `confirmations`. In the per-call loop, after `executeTool`:

```ts
        if (outcome.draft) {
          drafts.push(outcome.draft);
          executed.set(dedupeKey, { content: outcome.content, isWrite: true }); // a repeat must not draft twice
          results.push({ id: call.id, content: outcome.content });
          continue;
        }
```

  (place it before the `clarify` check; the existing `if (clarify || needsConfirm)` guards become `if (clarify)`).
- Reply assembly — both returns build the reply as:

```ts
const draftBlock = drafts.length ? draftMessage(drafts) : undefined;
// pause (clarify) return:
const reply = [...confirmations, draftBlock, pauseQuestion].filter(Boolean).join("\n\n");
return { reply, txRef, txRefs: ..., toGroup, clarify, drafts: drafts.length ? drafts : undefined };
// final return:
const reply = [...confirmations, closing ? sanitize(closing) : undefined, draftBlock].filter(Boolean).join("\n\n");
return { reply: reply || undefined, txRef, txRefs: ..., toGroup, drafts: drafts.length ? drafts : undefined };
```

- The early `if (confirmations.length === 0) return null;` in the `catch` becomes `if (confirmations.length === 0 && drafts.length === 0) return null;`.

- [ ] **Step 5: prompt.ts** — in "Understanding messages", add after the edit_entry bullets:

```
- confirm flag: on add_expense / edit_entry set confirm: true when the entry isn't straightforward — read from a bill photo, a total you calculated (sums, tips, percentages), item-wise or tax/service allocation, an uneven split (exact/shares/percent), several payers, or wording you had to interpret. The user then sees a draft and says yes. Leave it off for plain cases (one payer, equal split, the amount the user typed) — those record instantly. Use it sparingly. Never ask "shall I record this?" in your own words; the flag does it.
```

In "Your final reply", add:

```
- A tool result saying "drafted" means NOT recorded: never say it was saved or logged. The draft is shown to the user automatically — add nothing about it.
```

After the `quotedFromBot` block in the context section, add:

```ts
${ctx.pendingDraft ? `\n- The sender has UNRECORDED draft(s) awaiting their yes:\n"""${ctx.pendingDraft}"""\n  If their message corrects the draft, call the write tool(s) again with the FULL corrected arguments (a new draft will be shown). If it's unrelated, ignore the draft.` : ""}
```

`src/ai/parser.ts`: add `pendingDraft?: string;` to `ParseContext` (doc: "Unrecorded drafts + their intents JSON, when the sender is replying to a draft.").

- [ ] **Step 6: Run** — `npx tsc --noEmit && npm test`. `src/wa/handler.ts` will fail to compile on `a.needsConfirm`; make the minimal compile fix there now: replace the `a.needsConfirm` uses with `a.drafts` and store `this.pendingConfirm.set(pkey, { intent: a.drafts[0].intent, at: Date.now(), replyRef: execCtx.replyRef })` when `a.drafts?.length` (Task 8 rewrites this properly). All tests pass.

- [ ] **Step 7: Commit**

```bash
git add src/ai/tools.ts src/ai/agent.ts src/ai/prompt.ts src/ai/parser.ts src/ai/agent.test.ts src/wa/handler.ts
git commit -m "Gate writes behind drafts: confirm flag, photo and untyped-amount floors"
```

---

### Task 8: Handler — pending drafts, yes/no/revise, 10-minute expiry, command path

**Files:**
- Modify: `src/wa/handler.ts`
- Test: `src/wa/handler.test.ts`

**Interfaces:**
- Consumes: `AgentResult.drafts`, `runAgent(..., opts)`, `needsDraft`, `Service.draft`, `draftMessage`, `keepPhoto` (Task 3).
- Produces (private): 
  ```ts
  interface PendingDraft { drafts: Draft[]; at: number; replyRef?: ExecContext["replyRef"]; image?: ImageInput }
  private pendingConfirm: Map<string, PendingDraft>   // CONFIRM_TTL_MS = 10 * 60 * 1000
  ```

Behaviour:
1. Storing: agent result with `drafts` → `pendingConfirm.set(pkey, { drafts, at, replyRef: execCtx.replyRef, image })` (`image` = this message's downloaded photo, or the pending one being revised). React 🤔.
2. Single-intent path (commands / legacy parser): before `service.execute`, `const reason = needsDraft(intent, { userText: cleanText, hasImage: !!image })`; if set → `service.draft(intent, execCtx, reason)`; a `draft` → store pending and send `draftMessage([draft])` quoting the message; a `result` → handle exactly like an executed result (clarify stash etc.).
3. `yes` (existing word list): delete pending; execute each draft's intent in order with `{ ...execCtx, replyRef: pending.replyRef }`; send each result's reply as its own message quoting the "yes" (anchor `txRef` per message as today); attach `pending.image` to every created `txRef` via `keepPhoto` (append `(photo not saved)` to that entry's reply on failure); a result with `clarify` → stash `pendingClarify` exactly like the single-intent path and stop processing the remaining drafts (send what's done).
4. `no` (existing list): delete, `👍 Dropped — nothing recorded.`
5. Anything else:
   - In a group and NOT addressed (`!wasAddressed`): keep the pending draft untouched and continue normal handling (which ignores unaddressed chatter in mention-only mode).
   - Otherwise: it's a revision. Delete pending, and run the agent with `pendingDraft` context and `{ forceDraft: true, imageFloor: !!pending.image }`. The context string is `draftMessage(pending.drafts)` + `\nIntents (JSON): ` + `JSON.stringify(pending.drafts.map((d) => d.intent))`. When the result has drafts, carry `pending.image` into the new pending entry. Without an AI adapter (tests, no key) a revision just drops the pending draft and falls through to normal handling.
6. Expired (> 10 min): deleted on next message from that sender, as today.

- [ ] **Step 1: Write the failing tests** — append to `src/wa/handler.test.ts` (before the final log). `/add` over `maxAmount` (default 100000) gives a deterministic draft without an LLM:

```ts
// ---- Drafts on the command path: yes / no / chatter / expiry ----
{
  sock.meta.set(G, { subject: "Goa Trip", participants: [{ id: SNEH }, { id: RAVI }, { id: ANU }, { id: BOT }] });
  const count = () => ledger.history(G, 500).length;

  // big amount → draft, nothing written
  let n0 = count();
  await handler.onMessage(group(G, SNEH, "Splix /add 250000 villa")); // groups need addressing
  assert.match(lastTo(G), /^📝 Check this before I record it:\n⚠️ ₹2,50,000 is unusually large\.\n\*villa\* ₹2,50,000 · paid by Snehith\nSplit equally: /);
  assert.equal(count(), n0);

  // someone else's "yes" doesn't count; unaddressed chatter from the sender keeps the draft
  await handler.onMessage(group(G, RAVI, "yes"));
  assert.equal(count(), n0);
  await handler.onMessage(group(G, SNEH, "one sec checking"));
  assert.equal(count(), n0);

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
```

- [ ] **Step 2: Run to verify failure** — `npx tsx src/wa/handler.test.ts` → FAIL.

- [ ] **Step 3: Implement** in `src/wa/handler.ts`:

- `const CONFIRM_TTL_MS = 10 * 60 * 1000;`
- Imports: `needsDraft, draftMessage, type Draft` from `../core/draft.js`.
- Replace the `pendingConfirm` field type with `Map<string, PendingDraft>` and add the interface.
- Rewrite the "pending big amount" block:

```ts
    // Is this the answer to a pending draft?
    let revising: PendingDraft | undefined;
    const confirmPending = this.pendingConfirm.get(pkey);
    if (confirmPending && Date.now() - confirmPending.at > CONFIRM_TTL_MS) this.pendingConfirm.delete(pkey);
    else if (confirmPending) {
      const answer = cleanText.trim().toLowerCase();
      if (/^(yes|yeah|yep|yup|y|ok|okay|haan|ha|confirm|sure|go ahead|do it)[.! ]*$/.test(answer)) {
        this.pendingConfirm.delete(pkey);
        await this.recordDrafts(confirmPending, execCtx, chatJid, pkey, msg);
        return;
      }
      if (/^(no|nah|nope|cancel|nahi|drop it)[.! ]*$/.test(answer)) {
        this.pendingConfirm.delete(pkey);
        await this.send(chatJid, "👍 Dropped — nothing recorded.", msg);
        return;
      }
      // Group chatter not meant for the bot leaves the draft alone.
      if (!isGroup || wasAddressed) {
        this.pendingConfirm.delete(pkey);
        revising = confirmPending;
      }
    }
```

- `recordDrafts`:

```ts
  /** "yes": record every pending draft exactly as shown, one confirmation each. */
  private async recordDrafts(p: PendingDraft, execCtx: ExecContext, chatJid: string, pkey: string, msg: WAMessage) {
    const ctx = { ...execCtx, replyRef: p.replyRef };
    for (const d of p.drafts) {
      const result = await this.service.execute(d.intent, ctx);
      if (result.clarify) {
        this.pendingClarify.set(pkey, {
          intent: d.intent, ref: result.clarify.ref, candidates: result.clarify.candidates, at: Date.now(), replyRef: p.replyRef,
        });
      }
      const photoNote = result.txRef ? this.keepPhoto(p.image, [result.txRef], ctx) : undefined;
      const text = [result.reply, photoNote].filter(Boolean).join("\n");
      const sent = text ? await this.send(chatJid, text, msg) : undefined;
      if (result.txRef && sent?.key?.id) this.ledger.rememberMessageRef(sent.key.id, chatJid, result.txRef.kind, result.txRef.id);
      if (result.clarify) return; // the rest waits on that answer
    }
  }
```

- Revision: pass `revising` into `parse()` — extend `parse`'s ctx with `revising?: PendingDraft`; when set:
  - skip text shortcuts (treat like the image case: go straight to the AI),
  - add `pendingDraft: draftMessage(revising.drafts) + "\nIntents (JSON): " + JSON.stringify(revising.drafts.map((d) => d.intent))` to `promptCtx`,
  - call `runAgent(stripped, promptCtx, ctx.execCtx, deps, image, { forceDraft: true, imageFloor: !!revising.image })`.
  When the agent isn't available, return `{ intent: null }` for a revision (the draft is already dropped; the fallback "Not sure what you meant" is sent when addressed).
- Agent branch: replace the Task-7 stop-gap with

```ts
      if (a.drafts?.length) {
        this.pendingConfirm.set(pkey, {
          drafts: a.drafts, at: Date.now(), replyRef: execCtx.replyRef, image: image ?? revising?.image,
        });
      }
```

  and react `🤔` when `a.clarify || a.drafts?.length`. Also include `a.drafts?.length` in the `!a.reply && !a.clarify` fallback check (a drafts-only result always has a reply, so this is belt-and-braces: `if (!a || (!a.reply && !a.clarify && !a.drafts?.length))`).
- `keepPhoto` for the agent branch (Task 3) stays: it only touches `a.txRefs` (immediate writes), never drafts.
- Single-intent path — before `const result = await this.service.execute(intent, execCtx);`:

```ts
    const reason = needsDraft(intent, { userText: cleanText, hasImage: !!image });
    if (reason) {
      const d = this.service.draft(intent, execCtx, reason);
      if ("draft" in d) {
        this.pendingConfirm.set(pkey, { drafts: [d.draft], at: Date.now(), replyRef: execCtx.replyRef, image });
        if (reacted) await this.react(msg, "🤔");
        await this.send(chatJid, draftMessage([d.draft]), msg);
        return;
      }
      // clarify/error: handled below exactly like an executed result
      return this.finishResult(d.result, intent, execCtx, chatJid, pkey, msg, reacted, image);
    }
```

  Extract the remainder of the single-intent path (from `if (process.env.SPLIX_DEBUG && result.reply)` to the end) into `private async finishResult(result, intent, execCtx, chatJid, pkey, msg, reacted, image)` and call it with the executed result too, so both share one code path.

- [ ] **Step 4: Run** — `npx tsc --noEmit && npm test` → all pass.

- [ ] **Step 5: Commit**

```bash
git add src/wa/handler.ts src/wa/handler.test.ts
git commit -m "Hold drafts until yes: record all on yes, revise on a correction, 10-minute expiry"
```

---

### Task 9: Docs for Part B

**Files:**
- Modify: `USAGE.md`, `README.md`, `src/core/service.ts` (help text)

- [ ] **Step 1: USAGE.md** — add a section after "Photos and notes on an entry":

```markdown
## Drafts: check before it's recorded

When an expense isn't straightforward — read from a bill photo, a total the bot worked out, an item-wise or tax split, an uneven split, several payers, or wording it had to interpret — the bot shows a **draft** first:

    📝 Check this before I record it:
    *Dinner* ₹2,412 · paid by Ravi
    Split equally: Ravi, Anu, Sneh (₹804 each)
    Reply *yes* to record, *no* to drop, or tell me what to change.

- **yes** records exactly what's shown. **no** drops it.
- Anything else ("Anu wasn't there", "make it 2,000") revises it and shows a new draft.
- Only the person who sent the message can answer. Drafts expire after 10 minutes.
- Simple expenses (one payer, equal split, amount you typed) still record instantly.
```

- [ ] **Step 2: README.md** — feature bullet: `- **Drafts for tricky expenses** — bill photos, computed totals and uneven splits are shown for a "yes" before anything is recorded.`

- [ ] **Step 3: Help text** — in `helpText`, add after the `"changes"` line: `• Tricky ones (bill photos, uneven splits) get a draft first — reply *yes* to record`.

- [ ] **Step 4: Run** `npx tsc --noEmit && npm test`, then commit:

```bash
git add USAGE.md README.md src/core/service.ts
git commit -m "Document draft confirmations"
```

- [ ] **Step 5: Stop and ask the user** before merging to `main`, pushing, and running `./deploy.sh`. Post-deploy manual checks to hand the user:
  1. Reply to a confirmation with a photo → `📎 Photo added`; open the entry on the web ledger and see it.
  2. Reply `wrong` to the 📎 message → photo gone, expense still there.
  3. Send a bill photo addressed to the bot → a draft; `yes` records it and the photo shows on the entry page.
  4. `paid 300 for chai` → records instantly (no draft).
  5. `ls /opt/splix/data/attachments` shows files; the backup line in DEPLOY.md archives them.
