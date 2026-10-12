# Entry details pages and attachments — design

**Status:** approved in chat, 2026-10-12
**Builds on:** `2026-10-12-dm-mirroring-and-audit-design.md` (activity_log, DM 📝 notes)

## Goal

Every expense and settlement on the web ledger opens a details page showing the
full split, who paid what, notes, photos and that entry's own history. Members
attach photos and notes from WhatsApp; the web stays read-only.

## Decisions (from the brainstorm)

- Capture is from WhatsApp only. The web ledger stays read-only.
- Photos are stored as files on disk (`data/attachments/`), with metadata in
  SQLite. Not BLOBs, not cloud storage.
- Expenses **and** settlements can carry attachments.
- Images only (no PDFs/documents). Stored as received — WhatsApp already
  compresses photos. Max 5 MB per photo, max 10 photos per entry.
- Nothing is backfilled: photos sent before this ships were never kept.

## 1. Capture in WhatsApp

1. **Bill photo that logs an expense** — the image the bot already downloads
   for parsing is kept and attached to the expense it created.
2. **Photo replying to a bot confirmation** (expense or settlement) — attached
   to that entry. The caption, if any, becomes the photo's note. Reply:
   `📎 Photo added to *e42*.` A photo that replies to a confirmation always
   means "attach"; it is never sent to the AI as a new bill.
3. **`note: <text>` replying to a confirmation** — adds a text note.
   Reply: `🗒️ Note added to *e42*.`
4. **`note e42: <text>` / `note s7: <text>`** — by reference, no reply needed.
5. Works in the group, and in DMs for groups the sender is a member of, using
   the same group resolution as edits (`targetGroup`, `replyRef`).
6. **Removing:** reply `wrong` to the bot's `📎`/`🗒️` message removes that one
   attachment. It must **never** delete the expense — today `wrong` on a
   confirmation deletes the entry, so message refs gain an `attachment` kind and
   the delete path checks the kind first.
7. Removing a photo deletes the file from disk (privacy: a mistaken photo with a
   card number must really go). The row stays, marked removed, so history reads
   "Ravi removed a photo from e42".
8. Deleted entries keep their attachments; their page shows a Deleted banner.
9. The bot never stores group photos unless addressed or replied to.

## 2. Details page

- Routes, under the existing capability token:
  - `/g/<token>/e/<id>` — expense
  - `/g/<token>/s/<id>` — settlement
  - `/g/<token>/a/<attachmentId>` — the image bytes
- Every Activity row on the ledger page links to its entry; entry refs in the
  Changes list link too (including deleted entries).
- **Expense page:** header (description, amount, date, ref, Deleted banner if
  deleted) · Paid by (each payer + amount) · Split (each person + share, and
  "split equally between N" when all shares are equal) · Notes (text, who,
  when) · Photos (thumbnails, tap for full size) · History (that entry's
  activity_log rows, same wording as Changes) · footer "Logged by X (via DM) ·
  fix it in chat: reply to the confirmation or use e42".
- **Settlement page:** who paid whom, amount, date, notes, photos, history.
- **Security:** an entry or attachment is served only if its `group_jid`
  matches the token's group — ids are sequential, so this check is mandatory.
  Mismatch, unknown id or removed attachment → plain 404 "Not found".
  Image responses carry the same headers as the page: `cache-control: no-store`,
  `referrer-policy: no-referrer`, `x-robots-tag: noindex, nofollow`, plus the
  correct `content-type` and `x-content-type-options: nosniff`.
  `/weblink reset` invalidates every page and image URL for that group.
- Same visual style as the ledger page, mobile-first, dark-mode aware. All
  user text escaped (`esc`/`waToHtml`).

## 3. Storage, failure handling, testing

**Schema** — new table, created with `CREATE TABLE IF NOT EXISTS`:

```
attachments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT NOT NULL REFERENCES groups(jid),
  kind TEXT NOT NULL,            -- 'expense' | 'settlement'
  tx_id INTEGER NOT NULL,
  type TEXT NOT NULL,            -- 'photo' | 'note'
  text TEXT,                     -- note text, or photo caption
  file TEXT,                     -- photo file name under the attachments dir
  mime TEXT,
  added_by TEXT NOT NULL REFERENCES users(jid),
  added_at INTEGER NOT NULL DEFAULT (unixepoch()),
  removed INTEGER NOT NULL DEFAULT 0
)
```

- Files at `data/attachments/<id>.<jpg|png|webp>`; directory configurable
  (`SPLIX_ATTACH_DIR`, default next to the DB). Type detected from magic bytes,
  not the WhatsApp-declared mime. >5 MB or not an image → clear refusal.
- `activity_log` gains actions `attach` and `detach`, recorded in the same
  transaction as the attachment write, with the usual actor/via. They show in
  `changes`, the web Changes list and the entry's History. DM-made attaches
  post the 📝 group note like other DM changes.
- `DEPLOY.md` backup steps gain one line archiving the attachments directory.

**Failure handling**

- Download/save fails → `⚠️ Couldn't save that photo — try sending it again.`
  The entry is untouched.
- Write the file first (temp name, then rename), then the DB row; if the DB step
  fails, delete the file. An orphan file is harmless; a row without a file is
  not allowed.
- Bill-photo expense created but photo save fails → the expense stays, the
  confirmation adds "(photo not saved)".

**Testing**

- Ledger: attach/remove photo and note, activity rows, 10-photo cap, group
  scoping.
- Web: expense and settlement pages render payers/splits/notes/photos/history;
  cross-group entry and attachment → 404; removed attachment → 404; image
  headers; Activity rows link to pages.
- Handler: photo reply attaches; `note e42: …` works; `wrong` on a `📎` message
  removes the photo and keeps the expense; DM attach posts the 📝 group note.

## Out of scope

PDFs/documents, web uploads or edits, backfilling old photos, image resizing.
