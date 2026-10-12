# DM Mirroring and Change History — Design

**Status:** approved in conversation 2026-10-12; spec awaiting review.
**Builds on:** `docs/superpowers/plans/2026-10-09-dm-bug-fixes.md` (Tasks 1–5 land first).

## Problem

A group's ledger can be changed from a DM, and the group never finds out. Separately, the ledger can't say how it got to its current state:

- An edit overwrites the old values. Payers and splits are deleted and rewritten.
- A delete keeps the row (`deleted = 1`), but not who deleted it or when.
- Settlements store no author.
- The only trail is `[write] … (via DM)` lines in the server journal, which users never see.

So "who deleted the hotel entry?" and "what was the cab before it was changed?" have no answer.

## Goals

1. Every ledger change is recorded with who made it, when, and from where (group or DM), plus before/after values.
2. Changes made from a DM are announced in the affected group.
3. Users can see the history in chat (`changes`) and on the web ledger.

## Non-goals

- Backfilling history for changes made before this ships. History starts at deploy, and the UI says so.
- Restoring an entry from its history (an "undelete").
- Recording nickname teaching or self-renames.
- Posting notes for changes made inside the group (the bot's confirmation is already there).

## Design

### 1. Data: `activity_log`

A new append-only table, added with `CREATE TABLE IF NOT EXISTS` in `src/core/db.ts`. The change only adds a table and is safe to roll back.

```sql
CREATE TABLE IF NOT EXISTS activity_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid   TEXT    NOT NULL REFERENCES groups(jid),
  actor_jid   TEXT    NOT NULL REFERENCES users(jid),
  via         TEXT    NOT NULL,          -- 'group' | 'dm'
  action      TEXT    NOT NULL,          -- 'add' | 'settle' | 'edit' | 'delete' | 'undo' | 'link_rotate'
  kind        TEXT,                      -- 'expense' | 'settlement' | NULL for link_rotate
  tx_id       INTEGER,                   -- expense/settlement id; NULL for link_rotate
  before_json TEXT,                      -- snapshot before (edit/delete/undo)
  after_json  TEXT,                      -- snapshot after (add/settle/edit)
  at          INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_activity_group ON activity_log(group_jid, id);
```

**Snapshot shapes.** JSON, money in integer paise, people as JIDs. Names are resolved at display time.

```ts
type ExpenseSnap = { description: string; amountCents: number;
                     payers: { jid: string; paidCents: number }[];
                     splits: { jid: string; shareCents: number }[] };
type SettlementSnap = { fromJid: string; toJid: string; amountCents: number; note?: string };
```

### 2. Capture: inside the ledger, same transaction

Every ledger write method takes a required `by: Actor` argument, where `type Actor = { jid: string; via: "group" | "dm" }`:

| Method | action | before | after |
|---|---|---|---|
| `addExpense` | add | — | snapshot |
| `addSettlement` | settle | — | snapshot |
| `editEntry` | edit | snapshot | snapshot |
| `deleteEntry` | delete | snapshot | — |
| `undoLastActivity` | undo | snapshot | — |
| `rotateWebToken` | link_rotate | — | — |

- The write and its activity row run in one `db.transaction`. If either fails, neither persists.
- The "before" snapshot is read inside that transaction.
- Methods not already transactional (`addSettlement`, `deleteEntry`, `undoLastActivity`) get wrapped.
- Settle-all already calls `addSettlement` once per transfer, so it records one row per transfer.
- A write that doesn't happen records nothing: missing entry, already deleted, nothing to undo.
- `getOrCreateWebToken` (creating the first link) is not a change and isn't recorded.
- `undoLastExpense` also takes `by` and records the `undo` row. `undoLastActivity` delegates its expense branch to it (one row, not two) and records its settlement branch itself.
- `Service` builds the actor from `ExecContext`: `{ jid: senderJid, via: isGroup ? "group" : "dm" }`.
- The existing `[write]` journal line stays.

**Ledger read API:**

```ts
activitySince(afterId: number, actorJid: string, via: "group" | "dm"): ActivityRow[]
activityFor(groupJid: string, limit: number): ActivityRow[]   // newest first
lastActivityId(): number
firstActivityAt(): number | undefined                           // for "recorded since"
```

`ActivityRow` mirrors the table, with `before`/`after` parsed. A row whose JSON fails to parse yields `before`/`after = undefined`; it doesn't throw.

### 3. Formatting: `src/core/activity.ts`

`describeActivity(row: ActivityRow, nameOf: (jid: string) => string): string` is a pure function that returns one line. All three surfaces use it.

| action | line |
|---|---|
| add | `➕ added e42 · *hotel* ₹6,000, paid by Ravi` |
| settle | `🤝 settled s7 · Anu → Ravi ₹500` |
| edit | `✏️ edited e42 · *hotel* ₹6,000 → ₹5,400` (only changed fields: amount, description, payers, who shares) |
| delete / undo | `🗑️ deleted e42 · *hotel* ₹6,000` / `↩️ undid e42 · *hotel* ₹6,000` |
| link_rotate | `🔄 made a new dashboard link` |

If a snapshot is missing or unreadable, it falls back to the bare action and ref (`✏️ edited e42`). An edit that changed only who shares it reads `✏️ edited e42 · *hotel* now split Anu, Ravi` (names sorted). Several changed fields are joined with ` · `.

`describeActivityWithMeta(row, nameOf)` adds the context the history view needs: `12 Oct · Ravi (DM) ✏️ edited e42 …`.

### 4. Surface: group note for DM changes (`src/wa/handler.ts`)

- In `handleMessage`, for DMs only: read `mark = ledger.lastActivityId()` before processing. After all replies are sent, read `ledger.activitySince(mark, senderJid, "dm")`.
- Turn the rows into notes with a pure `groupNotes(rows, nameOf, actorName): { groupJid: string; text: string; anchor?: { kind; txId } }[]` in `src/core/activity.ts`, giving one note per group:
  ```
  📝 *Ravi* (via DM):
  ✏️ edited e42 · *hotel* ₹6,000 → ₹5,400
  ```
- If the note covers exactly one entry, anchor it with `rememberMessageRef(noteId, groupJid, kind, txId)`, so a group member can reply "wrong" to it.
- If posting fails, send the DM sender `⚠️ Saved, but I couldn't tell *<group>* — am I still in it?`. The change stays.
- **Why collect afterwards instead of passing results up:** a single DM can write through the agent loop (several tool calls), the "yes" confirmation, or a clarify answer. Querying by actor + `via = 'dm'` after the fact covers all three with one hook.
  - It's safe because one chat's messages are handled one at a time, so a sender's DM writes never overlap.
  - Group writes are recorded as `via = 'group'`, so they never match.
  - Another person's DM writes have a different actor.
- **Ordering:** the note is posted after the DM reply. The write has already happened, so the note reports a fact rather than guarding one.

### 5. Surface: `changes` command

- New intent `{ type: "changes"; groupName?: string; limit?: number }`. Reached via:
  - quick keywords `changes` and `audit`
  - `/changes [n]` in `commands.ts`
  - the single-shot parser
  - an agent read tool `get_changes`
- `Service.changes` resolves the group with `targetGroup`. In a DM that means only the sender's groups, with "Which group?" when ambiguous.
- It returns up to `limit` (default 10, max 50) lines from `describeActivityWithMeta`, newest first.
- The reply ends with `_History is recorded from <firstActivityAt date>._`. If there are no rows: `No changes recorded yet — history started <date>.`
- `history` is unchanged (current ledger state); `changes` is the change log. `/log` stays an alias of `history`.
- Help text (both group and DM) gains `"changes" — who changed what`.

### 6. Surface: web ledger (`src/web/server.ts`)

- A new `<section><h2>Changes</h2>` below Activity: the last 50 `activityFor` rows rendered with `describeActivityWithMeta`, HTML-escaped like the existing rows.
- Ends with "Recorded since <date>." The page stays read-only.

## Error handling summary

| Failure | Behaviour |
|---|---|
| Activity insert fails | Whole write rolls back; user sees the existing ⚠️ error path |
| Write fails / no-op | No activity row |
| Snapshot JSON unreadable | Bare `action ref` line |
| Group note send fails | DM sender warned; change kept; error logged |
| Bot no longer in group | Same as send failure |

## Testing

- **`ledger.test.ts`:**
  - one row per successful write, with correct `action`, `via`, `before`/`after`
  - settle-all writes N rows
  - a failed or no-op write writes none
  - an edit keeps old values in `before`
  - `activitySince` filters by actor and via
- **New `src/core/activity.test.ts`:**
  - each action's line, edit lists only changed fields, the split-only edit line, and the fallback for bad JSON
  - `groupNotes`: two rows in one group → one note with no anchor; rows in two groups → two notes; a single row → anchored
- **`dm.test.ts`:** `changes` from a DM is scoped to the sender's groups; "Which group?" when ambiguous; refuses a group the sender isn't in.
- **`handler.test.ts` (FakeSock):**
  - DM `/add` posts a note to the group
  - replying "wrong" to that note deletes the entry
  - a group-made add posts no note
  - a failed post warns the sender and keeps the entry
  - handler tests use only `/commands` (the handler builds its real AI adapter from `.env`, so they must never reach the AI); multi-write combining is covered by the `groupNotes` unit test
- **`server.test.ts`:** Changes section renders with "Recorded since".
- **Existing tests** are updated mechanically for the new required `by` argument; their assertions are unchanged.

## Rollout

- Ships on the same `fix/dm-bugs` branch, after the five bug-fix tasks.
- The new table is created on first boot. If the deploy is reverted, the table is left behind, unused and harmless.
- After deploy, check manually: DM an add, see the note in the group, reply "wrong" to the note, then run `changes` in the group.
