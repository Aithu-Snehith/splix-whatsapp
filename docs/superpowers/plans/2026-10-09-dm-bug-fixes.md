# DM Bug Fixes, Mirroring and Change History — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make DM control of a group's ledger behave correctly. Fix three DM bugs: naming someone else renames the sender, "who do you mean?" dead-ends, and replying to a DM confirmation loses the group. Also fix two soft issues: a false "reminder posted ✅", and removed members keeping DM access.

**Architecture:** All group resolution in a DM already goes through `Service.targetGroup` (`src/core/service.ts:203`). The fixes teach it one more signal (the entry being replied to) and make the remaining DM paths use it (nicknames, clarify learning). Every WhatsApp-specific change stays in `src/wa/` and `src/index.ts`; `core/` gains no WhatsApp knowledge.

**Tech Stack:** TypeScript, Node 20, better-sqlite3, Baileys. Tests are plain `node:assert` scripts run with `tsx` (no framework). `npm test` runs them all.

**Spec:** Tasks 1–5: no separate spec; the findings are summarised under "Bugs" below. Tasks 6–10: `docs/superpowers/specs/2026-10-12-dm-mirroring-and-audit-design.md` (read it before Task 6).

**Goal (Tasks 6–10):** Record every ledger change in an append-only `activity_log` (who, when, group or DM, before/after). Announce DM changes in the group. Show the history through a `changes` command and a web "Changes" section.

## Bugs (the spec)

1. **set_alias in DM renames the sender.** "call Meera vids" in a DM sets the *sender's* display name to "vids" (`service.ts:136`: the target branch is group-only).
2. **DM clarify dead-ends.** In a DM, answering "who is X?" learns nothing (`handler.ts:205`). The rerun at `:213` fails on the same name, and the pending state is already gone.
3. **Reply-to-confirmation in a DM can't find the group** when the sender is in 2+ groups. `targetGroup` ignores the replied-to entry, so you get "Which group?". Also, `replyRef` is only computed when `contextInfo.participant` is the bot (`handler.ts:170-176`), which may not hold for DM quotes.
4. **"Posted a reminder ✅" is sent before the group post** (`handler.ts:307`, `:348`). If that post fails (e.g. the bot was removed), the user has already been told it worked.
5. **Removed members keep DM access** until someone speaks in the group. `group-participants.update` only clears a cache (`index.ts:32`), and `memberships.active` is only refreshed on a group message.

## Out of scope (decisions for the reviewer)

- **Mirroring DM writes into the group** ("📝 Ravi via DM: added …"). That's a feature, so it gets its own plan.
- **Bot removed from a group:** this plan stops lying about the reminder (Task 4) and refreshes rosters on removals (Task 5). It does **not** deactivate the group, so it stays visible in DMs/`overall`. Hiding it would also hide its history; that's a product call.
- **Nicknames in a DM when the sender is in several groups and names none:** Task 1 asks "Which group?" rather than learning the nickname in every shared group. It's simpler, never wrong, and costs at most one extra message.

## Global Constraints

- Money stays integer paise; no floats in the money path. (No task touches money math.)
- `core/` must not learn about WhatsApp. `service.ts`, `ledger.ts`, `intents.ts` changes use only ledger concepts.
- In-group behaviour must be unchanged: every existing test passes unmodified.
- Splix is real production. Commit per task and do not push or deploy until the user approves the finished branch. Deploy is `git push` then `./deploy.sh` on the box.
- Branch: `fix/dm-bugs` off `main` (already created; the plan and spec are committed there).
- Schema changes only ever ADD (`CREATE TABLE IF NOT EXISTS`); no existing table is altered.
- Every ledger write and its `activity_log` row commit in one transaction — never one without the other.

## Review Focus

1. **A DM reply whose quote carries no `participant`.** It should still count as a reply to that confirmation. Pinned in Task 2 (`/undo` reply without `participant`).
2. **A clarify that started from a reply, answered with a plain (non-reply) message.** The rerun must still target the original group and entry. Pinned in Task 3 (stored `replyRef`). This also fixes the same latent bug in groups.
3. **A DM clarify offering people from the wrong group.** Candidates must come from the target group only, or a learned nickname points at a non-member and the rerun fails again. Pinned in Task 3 (service pool test).
4. **Naming someone in a group chat** must behave exactly as before (reply says "here", no rename). Pinned in Task 1.
5. **Removing the bot itself from a group** must not crash the event handler or wipe memberships. Pinned in Task 5 (`groupMetadata` throws).
6. **A write that throws halfway through its transaction** (e.g. an edit whose payers don't add up) must leave no activity row. Pinned in Task 6.
7. **A DM that changes nothing** (`balance`, `history`, a failed write) must post no group note. Pinned in Task 9.
8. **A note for a delete or undo** must not be reply-anchored: replying "wrong" to it would target an entry that's already gone. Pinned in Task 7 (`groupNotes`).
9. **Entry descriptions containing HTML** must render escaped in the web Changes section. Pinned in Task 10.
10. **`changes` for a group the sender isn't in** must reveal nothing from that group. Pinned in Task 8.

## File map

| File | Change |
|---|---|
| `src/core/intents.ts` | `SetAliasIntent.groupName`; `intentGroupName()` helper |
| `src/core/ledger.ts` | `entryGroup(kind, id)` |
| `src/core/service.ts` | set_alias via `targetGroup`; `targetGroup` honours `replyRef`; `groupForIntent()`; clarify pool scoped to the target group; reminder line helpers; `toGroup.name` |
| `src/ai/tools.ts`, `src/ai/parser.ts` | pass `groupName` for set_alias; `toGroup` type gains `name` |
| `src/ai/agent.ts` | `toGroup` type gains `name` |
| `src/wa/handler.ts` | DM `replyRef`; clarify learns in the target group and keeps the original `replyRef`; `deliver()` posts to the group first; `refreshGroup()` |
| `src/index.ts` | refresh the roster on `remove` |
| `src/core/dm.test.ts` (new) | service-level DM tests |
| `src/wa/handler.test.ts` (new) | handler tests with a fake socket |
| `package.json` | add the new test files to `npm test` |
| `src/core/db.ts` | `activity_log` table + index |
| `src/core/ledger.ts` | `Actor`, snapshot types, `ActivityRow`; required `by` on every write; `activitySince`, `activityFor`, `lastActivityId`, `firstActivityAt` |
| `src/core/activity.ts` (new) | `describeActivity`, `describeActivityWithMeta`, `groupNotes`, `fmtDay` — pure formatting |
| `src/core/activity.test.ts` (new) | formatter + `groupNotes` tests |
| `src/commands.ts`, `src/core/intents.ts`, `src/ai/*` | the `changes` intent, `/changes`, `get_changes` tool |
| `src/web/server.ts` | Changes section |

---

### Task 0: Branch

- [ ] **Step 1:** `git checkout fix/dm-bugs` (already created; the plan and spec are committed there).
- [ ] **Step 2:** `npm test`. Expected: all suites pass (baseline).

---

### Task 1: Naming someone else from a DM never renames the sender

**Files:**
- Modify: `src/core/intents.ts:146-154` (SetAliasIntent)
- Modify: `src/core/service.ts:135-148` (set_alias case)
- Modify: `src/ai/tools.ts:108-119` (schema), `:416-424` (buildIntent)
- Modify: `src/ai/parser.ts:450-458`
- Create: `src/core/dm.test.ts`
- Modify: `package.json` (test script)

**Interfaces:**
- Produces: `SetAliasIntent.groupName?: string`, and `src/core/dm.test.ts` with fixtures `G` (Goa Trip: SNEH, RAVI, ANU), `H` (Flat 402: SNEH, KIRAN), `dmCtx(sender)`. Later tasks append to this file.

- [ ] **Step 1: Write the failing test.** Create `src/core/dm.test.ts`:

```ts
/**
 * DM-specific Service behaviour: a DM has no chat roster, so every
 * group-scoped action must find its group some other way. Run: npm test
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { Ledger } from "./ledger.js";
import { Service, type ExecContext } from "./service.js";

const ledger = new Ledger(openDb(join(mkdtempSync(join(tmpdir(), "splix-dm-test-")), "test.db")));
const service = new Service(ledger);

const G = "1111-2222@g.us";
const H = "3333-4444@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const ANU = "919000000003@s.whatsapp.net";
const KIRAN = "919000000004@s.whatsapp.net";

ledger.upsertGroup(G, "Goa Trip");
ledger.upsertGroup(H, "Flat 402");
ledger.upsertUser(SNEH, "Snehith");
ledger.upsertUser(RAVI, "Ravi");
ledger.upsertUser(ANU, "Anu");
ledger.upsertUser(KIRAN, "Kiran");
ledger.syncMembers(G, [SNEH, RAVI, ANU]);
ledger.syncMembers(H, [SNEH, KIRAN]);

const dmCtx = (sender: string, extra: Partial<ExecContext> = {}): ExecContext => ({
  chatJid: sender,
  isGroup: false,
  senderJid: sender,
  mentionedJids: [],
  ...extra,
});
const groupCtx = (group: string, sender: string): ExecContext => ({
  chatJid: group,
  isGroup: true,
  senderJid: sender,
  mentionedJids: [],
});

// ---- Task 1: naming someone else from a DM ----
{
  // Named group → nickname learned there; sender's own name untouched.
  const r = await service.execute(
    { type: "set_alias", alias: "vids", target: "Ravi", groupName: "Goa" },
    dmCtx(SNEH)
  );
  assert.ok(!r.error, r.reply);
  assert.equal(ledger.displayName(SNEH), "Snehith", "sender must not be renamed");
  assert.ok(ledger.nicknames(G).some((n) => n.nickname === "vids" && n.jid === RAVI));
  assert.ok(r.reply?.includes("Goa Trip"), r.reply);

  // Two groups, none named → asks which group, renames nobody.
  const r2 = await service.execute({ type: "set_alias", alias: "bhai", target: "Ravi" }, dmCtx(SNEH));
  assert.equal(r2.error, true);
  assert.match(r2.reply ?? "", /Which group/);
  assert.equal(ledger.displayName(SNEH), "Snehith");
  assert.ok(!ledger.nicknames(G).some((n) => n.nickname === "bhai"));

  // Single-group sender, no group named → that group.
  const r3 = await service.execute({ type: "set_alias", alias: "rav", target: "Ravi" }, dmCtx(ANU));
  assert.ok(!r3.error, r3.reply);
  assert.equal(ledger.displayName(ANU), "Anu");
  assert.ok(ledger.nicknames(G).some((n) => n.nickname === "rav" && n.jid === RAVI));

  // In a group: unchanged behaviour ("here", no rename).
  const r4 = await service.execute({ type: "set_alias", alias: "kanna", target: "Anu" }, groupCtx(G, SNEH));
  assert.match(r4.reply ?? "", /means Anu here/);
  assert.equal(ledger.displayName(SNEH), "Snehith");

  // Self-rename from a DM still works.
  await service.execute({ type: "set_alias", alias: "Sneh" }, dmCtx(SNEH));
  assert.equal(ledger.displayName(SNEH), "Sneh");
  ledger.setAlias(SNEH, "Snehith"); // restore for later blocks
}

console.log("dm tests passed");
```

Add it to `package.json` `scripts.test`, right after `tsx src/core/ledger.test.ts`:
`... && tsx src/core/dm.test.ts && ...`

- [ ] **Step 2: Run it and confirm it fails.** `npx tsx src/core/dm.test.ts`. Expected: a type error on `groupName` in the set_alias literal, or the assertion `sender must not be renamed`.

- [ ] **Step 3: Implement.**

`src/core/intents.ts`, add to `SetAliasIntent` after `target?: string;`:

```ts
  /** For DM: which group the nickname belongs to, by name. */
  groupName?: string;
```

`src/core/service.ts`, replace the whole `case "set_alias": { ... }` block (lines 135-148) with:

```ts
        case "set_alias": {
          if (intent.target) {
            // Teach a nickname for someone else — never changes their display
            // name. Nicknames live per group, so a DM resolves the group first
            // (asking "Which group?" when it can't tell) instead of falling
            // through to renaming the sender.
            const group = this.targetGroup(intent.groupName, ctx);
            const targetJid = this.resolve(intent.target, group.jid, ctx);
            if (targetJid === ctx.senderJid) {
              this.ledger.setAlias(ctx.senderJid, intent.alias);
              return { reply: `Got it — I'll call you *${intent.alias}* from now on.` };
            }
            this.ledger.learnNickname(group.jid, intent.alias, targetJid);
            const where = ctx.isGroup ? "here" : `in *${group.name}*`;
            return { reply: `Noted — "${intent.alias}" means ${this.ledger.displayName(targetJid)} ${where}. 👍` };
          }
          this.ledger.setAlias(ctx.senderJid, intent.alias);
          return { reply: `Got it — I'll call you *${intent.alias}* from now on.` };
        }
```

`src/ai/tools.ts` set_alias schema: change `properties` to include `groupName`:

```ts
      properties: {
        alias: { type: "string", description: "The nickname to assign" },
        target: person("Who the nickname is for. Omit if the sender renames themselves."),
        groupName,
      },
```

`src/ai/tools.ts` `buildIntent` `case "set_alias"`: add `groupName: gn,` to the returned object.

`src/ai/parser.ts:453-457`: add `groupName: raw.groupName ? String(raw.groupName) : undefined,` to the returned object (the parser's shared schema already has `groupName`).

- [ ] **Step 4: Run the tests and confirm they pass.** `npx tsx src/core/dm.test.ts && npm test`. Expected: `dm tests passed`; all suites pass.

- [ ] **Step 5: Commit.**

```bash
git add src/core/intents.ts src/core/service.ts src/ai/tools.ts src/ai/parser.ts src/core/dm.test.ts package.json
git commit -m "Naming someone from a DM learns a group nickname, never renames the sender"
```

---

### Task 2: Replying to a DM confirmation targets that entry's group

**Files:**
- Modify: `src/core/ledger.ts` (add `entryGroup` next to `getEntry`, ~line 329)
- Modify: `src/core/service.ts:203-214` (`targetGroup`)
- Modify: `src/wa/handler.ts:170-176` (`replyRef`)
- Modify: `src/core/dm.test.ts` (append)
- Create: `src/wa/handler.test.ts`
- Modify: `package.json`

**Interfaces:**
- Produces: `Ledger.entryGroup(kind: "expense" | "settlement", id: number): string | undefined`. `targetGroup` honours `ctx.replyRef` in DMs. `src/wa/handler.test.ts` exports nothing, but defines `FakeSock`, `dm(from, text, reply?)`, `handler`, `sock`, `ledger` and the same G/H/user fixtures, which Tasks 3–5 append to.

- [ ] **Step 1: Write the failing tests.**

Append to `src/core/dm.test.ts`, before the final `console.log`:

```ts
// ---- Task 2: replying to a confirmation scopes a DM to that entry's group ----
{
  const e = ledger.addExpense({
    groupJid: G, payers: [{ userJid: SNEH, paidCents: 30000 }], amountCents: 30000,
    description: "snacks", createdBy: SNEH, split: { participants: [SNEH, RAVI], mode: "equal" },
  });
  // SNEH is in two groups and names none; the replied-to entry decides.
  const r = await service.execute(
    { type: "delete_entry" },
    dmCtx(SNEH, { replyRef: { kind: "expense", id: e.id } })
  );
  assert.ok(!r.error, r.reply);
  assert.equal(ledger.getEntry("expense", e.id, G), undefined, "entry should be deleted");

  // An explicit group name still wins over the reply.
  assert.equal(
    service.targetGroup("Flat", dmCtx(SNEH, { replyRef: { kind: "expense", id: e.id } })).jid,
    H
  );

  // A replyRef into a group the sender isn't in grants nothing.
  const Z = "5555-6666@g.us";
  ledger.upsertGroup(Z, "Other");
  ledger.syncMembers(Z, [RAVI, ANU]);
  const ez = ledger.addExpense({
    groupJid: Z, payers: [{ userJid: RAVI, paidCents: 10000 }], amountCents: 10000,
    description: "secret", createdBy: RAVI, split: { participants: [RAVI, ANU], mode: "equal" },
  });
  const rz = await service.execute(
    { type: "delete_entry" },
    dmCtx(SNEH, { replyRef: { kind: "expense", id: ez.id } })
  );
  assert.equal(rz.error, true);
  assert.match(rz.reply ?? "", /Which group/);
  assert.ok(ledger.getEntry("expense", ez.id, Z), "foreign entry must survive");
}
```

Create `src/wa/handler.test.ts`:

```ts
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

const ledger = new Ledger(openDb(join(mkdtempSync(join(tmpdir(), "splix-handler-test-")), "test.db")));

const G = "1111-2222@g.us";
const H = "3333-4444@g.us";
const SNEH = "919000000001@s.whatsapp.net";
const RAVI = "919000000002@s.whatsapp.net";
const ANU = "919000000003@s.whatsapp.net";
const KIRAN = "919000000004@s.whatsapp.net";
const BOT = "919999999999@s.whatsapp.net";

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
  });
  // The handler anchors DM confirmations to the DM chat JID.
  const confirmId = `confirm-${e.id}`;
  ledger.rememberMessageRef(confirmId, SNEH, "expense", e.id);
  await handler.onMessage(dm(SNEH, "/undo", { stanzaId: confirmId, participant }));
  assert.match(lastTo(SNEH), /Removed e\d+/, `participant=${participant}: ${lastTo(SNEH)}`);
  assert.equal(ledger.getEntry("expense", e.id, G), undefined);
}

console.log("handler tests passed");
```

Add `tsx src/wa/handler.test.ts` to `package.json` `scripts.test` (after `src/web/server.test.ts`).

- [ ] **Step 2: Run them and confirm they fail.** `npx tsx src/core/dm.test.ts`: fails on `Which group?` for the first delete. `npx tsx src/wa/handler.test.ts`: fails `participant=919999999999@s.whatsapp.net: ⚠️ Which group? …`.

- [ ] **Step 3: Implement.**

`src/core/ledger.ts`, add directly above `getEntry`:

```ts
  /** The group an entry belongs to (deleted or not), or undefined if no such entry. */
  entryGroup(kind: "expense" | "settlement", id: number): string | undefined {
    const table = kind === "expense" ? "expenses" : "settlements";
    const row = this.db.prepare(`SELECT group_jid AS g FROM ${table} WHERE id = ?`).get(id) as
      | { g: string }
      | undefined;
    return row?.g;
  }
```

`src/core/service.ts` `targetGroup`, replace the body after `if (ctx.isGroup) {...}`:

```ts
    const groups = this.ledger.groupsOf(ctx.senderJid);
    if (groups.length === 0) throw new Error("I don't see you in any groups yet — add me to one first.");
    if (groupName) return resolveGroup(groupName, groups);
    // Replying to a confirmation scopes the DM to that entry's group — but
    // only a group the sender is still in.
    if (ctx.replyRef) {
      const g = this.ledger.entryGroup(ctx.replyRef.kind, ctx.replyRef.id);
      const mine = groups.find((x) => x.jid === g);
      if (mine) return mine;
    }
    if (groups.length === 1) return groups[0];
    throw new Error(
      `Which group? You're in: ${groups.map((g) => g.name).join(", ")}. Say e.g. "balance in ${groups[0].name}".`
    );
```

`src/wa/handler.ts` around line 170, the `replyRef` computation. Replace `isReplyToBot && ctxInfo?.stanzaId` with `(isReplyToBot || !isGroup) && ctxInfo?.stanzaId`, and add a comment line above:

```ts
    // In a DM, any quote is of this 1:1 chat, and message_refs only holds the
    // bot's own confirmations (looked up per chat) — so don't depend on
    // WhatsApp filling contextInfo.participant for DM quotes.
```

- [ ] **Step 4: Run the tests and confirm they pass.** `npm test`. Expected: all suites pass, including `dm tests passed` and `handler tests passed`.

- [ ] **Step 5: Commit.**

```bash
git add src/core/ledger.ts src/core/service.ts src/wa/handler.ts src/core/dm.test.ts src/wa/handler.test.ts package.json
git commit -m "DM replies to a confirmation act on that entry's group"
```

---

### Task 3: Answering "who do you mean?" in a DM completes the request

**Files:**
- Modify: `src/core/intents.ts` (add `intentGroupName`)
- Modify: `src/core/service.ts:174-199` (clarify pool), add `groupForIntent` below `targetGroup`
- Modify: `src/wa/handler.ts` (`PendingClarify` at :21-26, answer branch :196-221, both `pendingClarify.set` calls ~:284 and ~:340)
- Modify: `src/core/dm.test.ts`, `src/wa/handler.test.ts` (append)

**Interfaces:**
- Consumes: `targetGroup` with `replyRef` support (Task 2).
- Produces: `intentGroupName(intent: Intent): string | undefined`; `Service.groupForIntent(intent: Intent, ctx: ExecContext): { jid: string; name: string } | undefined`; `PendingClarify.replyRef?: ExecContext["replyRef"]`.

- [ ] **Step 1: Write the failing tests.**

Append to `src/core/dm.test.ts`:

```ts
// ---- Task 3: a DM clarify only offers people from the target group ----
{
  const r = await service.execute(
    { type: "settle", amount: 300, from: "me", to: "bujji", groupName: "Flat" },
    dmCtx(SNEH)
  );
  assert.ok(r.clarify, r.reply);
  const names = r.clarify!.candidates.map((c) => c.name);
  assert.deepEqual(names, ["Kiran"], `got ${names.join(", ")}`);
}
```

Append to `src/wa/handler.test.ts`, before the final `console.log`:

```ts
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
  });
  ledger.rememberMessageRef(`confirm-${e.id}`, SNEH, "expense", e.id);
  const before = ledger.settlementHistory(G, 100).length;
  // SNEH is in two groups; only the replied-to entry says "Goa Trip".
  await handler.onMessage(dm(SNEH, "/paid chinni 150", { stanzaId: `confirm-${e.id}`, participant: BOT }));
  assert.match(lastTo(SNEH), /chinni/);
  await handler.onMessage(dm(SNEH, "Anu")); // not a reply
  assert.match(lastTo(SNEH), /Settled: Snehith paid Anu ₹150/, lastTo(SNEH));
  assert.equal(ledger.settlementHistory(G, 100).length, before + 1);
}
```

- [ ] **Step 2: Run them and confirm they fail.** `npx tsx src/core/dm.test.ts`: candidates include Ravi/Anu (all groups). `npx tsx src/wa/handler.test.ts`: 3a fails with no `Learned` line (the same question repeats).

- [ ] **Step 3: Implement.**

`src/core/intents.ts`, append:

```ts
/** The group an intent names explicitly, if its type carries one. */
export function intentGroupName(intent: Intent): string | undefined {
  return "groupName" in intent ? intent.groupName : undefined;
}
```

`src/core/service.ts`:
- Import: `import { intentGroupName, type Intent, type AddExpenseIntent, type SettleIntent, type EditEntryIntent } from "./intents.js";` (replace the existing type-only import).
- Add below `targetGroup`:

```ts
  /** The group an intent would act on, or undefined while that's still open (DM, several groups, none named). */
  groupForIntent(intent: Intent, ctx: ExecContext): { jid: string; name: string } | undefined {
    try {
      return this.targetGroup(intentGroupName(intent), ctx);
    } catch {
      return undefined;
    }
  }
```

- In `run`'s catch, replace the `const pool = ...` expression with:

```ts
        // In a DM, offer the target group's people — someone from another
        // group would make the learned nickname point at a non-member.
        const scoped = ctx.isGroup ? undefined : this.groupForIntent(intent, ctx);
        const pool = ctx.isGroup
          ? this.ledger.members(ctx.chatJid)
          : scoped
            ? this.ledger.members(scoped.jid)
            : [
                ...new Map(
                  this.ledger.groupsOf(ctx.senderJid).flatMap((g) => this.ledger.members(g.jid)).map((m) => [m.jid, m])
                ).values(),
              ];
```

`src/wa/handler.ts`:
- `PendingClarify`: add `/** The entry the original message replied to — the answer usually isn't a reply. */ replyRef?: ExecContext["replyRef"];`. Import `type ExecContext` is already there.
- Both `this.pendingClarify.set(pkey, { ... })` calls: add `replyRef: execCtx.replyRef,`.
- Answer branch: replace from `// Learn the nickname from this exchange` through `const result = await this.service.execute(pending.intent, execCtx);` with:

```ts
        // Rerun in the original message's context: its reply anchor, not
        // this answer's (which usually quotes nothing).
        const rerunCtx = { ...execCtx, replyRef: pending.replyRef };
        // Learn the nickname where the request acts: this group, or — from a
        // DM — the group the pending request resolves to. Without it a DM
        // rerun fails on the same name and the conversation dead-ends.
        const target = isGroup
          ? { jid: chatJid, name: "" }
          : this.service.groupForIntent(pending.intent, rerunCtx);
        let learned: string | undefined;
        if (target) {
          try {
            this.ledger.learnNickname(target.jid, pending.ref, answeredJid);
            learned =
              `👍 Learned: "${pending.ref}" = ${this.ledger.displayName(answeredJid)}` +
              (isGroup ? "." : ` in *${target.name}*.`);
          } catch (err) {
            console.error("learnNickname failed:", err);
          }
        }
        const result = await this.service.execute(pending.intent, rerunCtx);
```

- [ ] **Step 4: Run the tests and confirm they pass.** `npm test`. Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add src/core/intents.ts src/core/service.ts src/wa/handler.ts src/core/dm.test.ts src/wa/handler.test.ts
git commit -m "DM clarify answers learn the nickname in the target group and finish the request"
```

---

### Task 4: Only claim "reminder posted" after it was posted

**Files:**
- Modify: `src/core/service.ts:17-20` (`toGroup` type), `:677-687` (`remind`), plus new exported line helpers
- Modify: `src/ai/tools.ts:219`, `src/ai/agent.ts:25` (`toGroup` type)
- Modify: `src/wa/handler.ts` (new `deliver`; call sites :300-307 and :341-348)
- Modify: `src/wa/handler.test.ts`

**Interfaces:**
- Produces: `reminderPostedLine(groupName: string): string`, `reminderFailedLine(groupName: string): string` exported from `service.ts`; `toGroup: { jid: string; name: string; text: string }` everywhere.

- [ ] **Step 1: Write the failing test.** Append to `src/wa/handler.test.ts`:

```ts
// ---- Task 4: remind from DM — truthful when the group post fails ----
{
  ledger.addExpense({
    groupJid: H, payers: [{ userJid: KIRAN, paidCents: 40000 }], amountCents: 40000,
    description: "groceries", createdBy: KIRAN, split: { participants: [SNEH, KIRAN], mode: "equal" },
  });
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
```

- [ ] **Step 2: Run it and confirm it fails.** `npx tsx src/wa/handler.test.ts`. Expected: the test throws `not-authorized`. Today the "Posted a reminder ✅" reply goes out first, then the group send throws and `onMessage` rejects.

- [ ] **Step 3: Implement.**

`src/core/service.ts`:
- `ExecResult.toGroup` becomes `toGroup?: { jid: string; name: string; text: string };`
- Add near `fmtMoney` re-export:

```ts
/** The DM confirmation for a reminder; the transport swaps in the failure line if the post fails. */
export const reminderPostedLine = (groupName: string) => `Posted a reminder in *${groupName}* ✅`;
export const reminderFailedLine = (groupName: string) =>
  `⚠️ Couldn't post the reminder in *${groupName}* — am I still in that group?`;
```

- `remind`'s last line: `return { reply: reminderPostedLine(group.name), toGroup: { jid: group.jid, name: group.name, text } };`

`src/ai/tools.ts:219` and `src/ai/agent.ts:25`: `toGroup?: { jid: string; name: string; text: string };`

`src/wa/handler.ts`:
- Import `reminderPostedLine, reminderFailedLine` from `../core/service.js`.
- Add a private method next to `send`:

```ts
  /**
   * Post to the other group FIRST, then tell the sender what actually
   * happened — a failed post (e.g. the bot was removed) must not leave a
   * "posted ✅" behind.
   */
  private async deliver(
    chatJid: string,
    reply: string | undefined,
    toGroup: { jid: string; name: string; text: string } | undefined,
    quoted: WAMessage
  ) {
    let text = reply;
    if (toGroup) {
      try {
        await this.send(toGroup.jid, toGroup.text);
      } catch (err) {
        console.error(`post to ${toGroup.jid} failed:`, err);
        text = text?.replace(reminderPostedLine(toGroup.name), reminderFailedLine(toGroup.name));
      }
    }
    return text ? this.send(chatJid, text, quoted) : undefined;
  }
```

- Agent path: replace `if (a.reply) { const sent = await this.send(chatJid, a.reply, msg); ... }` and `if (a.toGroup) await this.send(...)` with:

```ts
      const sent = await this.deliver(chatJid, a.reply, a.toGroup, msg);
      if (a.txRef && sent?.key?.id) {
        this.ledger.rememberMessageRef(sent.key.id, chatJid, a.txRef.kind, a.txRef.id);
      }
```

- Intent path: same shape with `result.reply`, `result.toGroup`, `result.txRef`; keep the `SPLIX_DEBUG` reply log above it.

- [ ] **Step 4: Run the tests and confirm they pass.** `npm test`, then `npx tsc --noEmit`. Expected: all pass, no type errors.

- [ ] **Step 5: Commit.**

```bash
git add src/core/service.ts src/ai/tools.ts src/ai/agent.ts src/wa/handler.ts src/wa/handler.test.ts
git commit -m "Post DM-triggered reminders before confirming, and say so when the post fails"
```

---

### Task 5: Removing someone from a group revokes their DM access immediately

**Files:**
- Modify: `src/wa/handler.ts` (add `refreshGroup` next to `invalidateGroup`)
- Modify: `src/index.ts:31-46`
- Modify: `src/wa/handler.test.ts`

**Interfaces:**
- Produces: `MessageHandler.refreshGroup(jid: string): Promise<void>` (never throws).

- [ ] **Step 1: Write the failing test.** Append to `src/wa/handler.test.ts`:

```ts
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
```

- [ ] **Step 2: Run it and confirm it fails.** `npx tsx src/wa/handler.test.ts`. Expected: `handler.refreshGroup is not a function`.

- [ ] **Step 3: Implement.**

`src/wa/handler.ts`, below `invalidateGroup`:

```ts
  /**
   * Re-read a group's roster now, so DM access follows membership the moment
   * someone is removed — not whenever the group next speaks. Never throws:
   * if the bot itself was removed the fetch fails and memberships stay as-is.
   */
  async refreshGroup(jid: string) {
    try {
      await this.groupMeta(jid, true);
    } catch (err) {
      console.error(`roster refresh failed for ${jid}:`, err);
    }
  }
```

`src/index.ts`, inside the `group-participants.update` handler, right after `handler.invalidateGroup(ev.id);`:

```ts
      if (ev.action === "remove") await handler.refreshGroup(ev.id);
```

- [ ] **Step 4: Run the tests and confirm they pass.** `npm test && npx tsc --noEmit`. Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add src/wa/handler.ts src/index.ts src/wa/handler.test.ts
git commit -m "Re-sync a group's roster when someone is removed"
```

---

### Task 6: Record every ledger change in `activity_log`

**Files:**
- Modify: `src/core/db.ts` (schema)
- Modify: `src/core/ledger.ts` (types; write methods `addExpense` ~:189, `undoLastExpense` ~:255, `undoLastActivity` ~:271, `addSettlement` ~:301, `deleteEntry` ~:357, `editEntry` ~:368, `rotateWebToken` ~:498; new read API)
- Modify: `src/core/service.ts` (every ledger write call passes an actor)
- Modify (mechanical): `src/core/ledger.test.ts`, `src/ai/agent.test.ts`, `src/web/server.test.ts`, `src/core/dm.test.ts`, `src/wa/handler.test.ts`
- Test: append to `src/core/ledger.test.ts`, `src/core/dm.test.ts`

**Interfaces:**
- Produces (exported from `src/core/ledger.ts`):

```ts
export interface Actor { jid: string; via: "group" | "dm" }
export interface ExpenseSnap {
  description: string; amountCents: number;
  payers: { jid: string; paidCents: number }[];
  splits: { jid: string; shareCents: number }[];
}
export interface SettlementSnap { fromJid: string; toJid: string; amountCents: number; note?: string }
export type ActivityAction = "add" | "settle" | "edit" | "delete" | "undo" | "link_rotate";
export interface ActivityRow {
  id: number; groupJid: string; actorJid: string; via: "group" | "dm";
  action: ActivityAction; kind?: "expense" | "settlement"; txId?: number;
  before?: ExpenseSnap | SettlementSnap; after?: ExpenseSnap | SettlementSnap;
  at: number; // unix seconds
}
```

- Write methods gain a trailing required `by: Actor`: `addExpense(opts, by)`, `addSettlement(opts, by)`, `undoLastExpense(groupJid, by)`, `undoLastActivity(groupJid, by)`, `deleteEntry(kind, id, groupJid, by)`, `editEntry(kind, id, groupJid, changes, by)`, `rotateWebToken(groupJid, by)`.
- Reads: `lastActivityId(): number`, `activitySince(afterId: number, actorJid: string, via: "group" | "dm"): ActivityRow[]` (oldest first), `activityFor(groupJid: string, limit: number): ActivityRow[]` (newest first), `firstActivityAt(): number | undefined`.

- [ ] **Step 1: Write the failing tests.**

Append to `src/core/ledger.test.ts`, at the end, before its final `console.log`:

```ts
// ---- activity log: every write records who, how and what ----
{
  const A = "7777-8888@g.us";
  ledger.upsertGroup(A, "Audit");
  ledger.syncMembers(A, [SNEH, RAVI, ANU]);
  const by = { jid: RAVI, via: "dm" } as const;
  const start = ledger.lastActivityId();

  const e = ledger.addExpense({
    groupJid: A, payers: [{ userJid: SNEH, paidCents: 60000 }], amountCents: 60000,
    description: "hotel", createdBy: RAVI, split: { participants: [SNEH, RAVI], mode: "equal" },
  }, by);
  ledger.editEntry("expense", e.id, A, { amountCents: 54000 }, by);
  const s = ledger.addSettlement({ groupJid: A, fromJid: RAVI, toJid: SNEH, amountCents: 10000 }, by);
  ledger.deleteEntry("settlement", s, A, by);
  ledger.undoLastActivity(A, by); // the settlement is gone, so this undoes e
  ledger.rotateWebToken(A, by);

  const rows = ledger.activitySince(start, RAVI, "dm");
  assert.deepEqual(rows.map((r) => r.action), ["add", "edit", "settle", "delete", "undo", "link_rotate"]);
  assert.ok(rows.every((r) => r.groupJid === A && r.actorJid === RAVI && r.via === "dm"));
  assert.equal(rows[0].kind, "expense");
  assert.equal(rows[0].txId, e.id);
  assert.equal(rows[0].before, undefined);
  assert.equal((rows[0].after as ExpenseSnap).description, "hotel");
  // the edit keeps the OLD values
  assert.equal((rows[1].before as ExpenseSnap).amountCents, 60000);
  assert.deepEqual((rows[1].before as ExpenseSnap).splits.map((x) => x.shareCents), [30000, 30000]);
  assert.equal((rows[1].after as ExpenseSnap).amountCents, 54000);
  assert.equal((rows[2].after as SettlementSnap).amountCents, 10000);
  assert.equal((rows[3].before as SettlementSnap).fromJid, RAVI);
  assert.equal(rows[4].txId, e.id);
  assert.equal((rows[4].before as ExpenseSnap).amountCents, 54000);
  assert.equal(rows[5].kind, undefined);
  assert.equal(rows[5].txId, undefined);

  // filtering and ordering
  assert.equal(ledger.activitySince(start, RAVI, "group").length, 0);
  assert.equal(ledger.activitySince(start, SNEH, "dm").length, 0);
  assert.equal(ledger.activityFor(A, 2)[0].action, "link_rotate");
  assert.equal(ledger.activityFor(A, 2).length, 2);
  assert.ok(ledger.firstActivityAt());

  // writes that fail or do nothing record nothing
  const e2 = ledger.addExpense({
    groupJid: A, payers: [{ userJid: SNEH, paidCents: 5000 }], amountCents: 5000,
    description: "ice", createdBy: SNEH, split: { participants: [SNEH, ANU], mode: "equal" },
  }, by);
  const count = ledger.activitySince(start, RAVI, "dm").length;
  assert.equal(ledger.deleteEntry("expense", e.id, A, by), false); // already undone
  assert.equal(ledger.editEntry("expense", e.id, A, { amountCents: 1 }, by), false);
  assert.throws(() =>
    ledger.editEntry("expense", e2.id, A, { payers: [{ userJid: SNEH, paidCents: 1 }] }, by)
  ); // throws INSIDE the transaction
  assert.throws(() =>
    ledger.addExpense({
      groupJid: A, payers: [{ userJid: SNEH, paidCents: 1 }], amountCents: 2,
      description: "bad", createdBy: SNEH, split: { participants: [SNEH], mode: "equal" },
    }, by)
  );
  assert.equal(ledger.activitySince(start, RAVI, "dm").length, count);
  assert.equal(ledger.getExpense(e2.id)!.payers[0].paidCents, 5000, "failed edit rolled back");

  // an unreadable snapshot reads back as undefined, never throws
  db.prepare(
    `INSERT INTO activity_log (group_jid, actor_jid, via, action, kind, tx_id, before_json)
     VALUES (?, ?, 'dm', 'edit', 'expense', 999, '{not json')`
  ).run(A, RAVI);
  const bad = ledger.activityFor(A, 1)[0];
  assert.equal(bad.txId, 999);
  assert.equal(bad.before, undefined);
}
```

Add `type ExpenseSnap, type SettlementSnap` to that file's `./ledger.js` import.

Append to `src/core/dm.test.ts` (before its final `console.log`):

```ts
// ---- Task 6: the Service records who and from where ----
{
  const mark = ledger.lastActivityId();
  await service.execute(
    { type: "add_expense", amount: 100, description: "tea", payer: "me", participants: "all", splitMode: "equal", groupName: "Flat" },
    dmCtx(SNEH)
  );
  await service.execute(
    { type: "add_expense", amount: 100, description: "tea2", payer: "me", participants: "all", splitMode: "equal" },
    groupCtx(H, KIRAN)
  );
  assert.deepEqual(ledger.activitySince(mark, SNEH, "dm").map((r) => r.groupJid), [H]);
  assert.deepEqual(ledger.activitySince(mark, KIRAN, "group").map((r) => r.groupJid), [H]);
}
```

- [ ] **Step 2: Run them and confirm they fail.** `npx tsx src/core/ledger.test.ts`. Expected: TypeScript/runtime failure — `lastActivityId is not a function`.

- [ ] **Step 3: Add the table.** In `src/core/db.ts`, inside the `db.exec(...)` block, after the `settlements` index lines:

```sql
    CREATE TABLE IF NOT EXISTS activity_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      group_jid   TEXT    NOT NULL REFERENCES groups(jid),
      actor_jid   TEXT    NOT NULL REFERENCES users(jid),
      via         TEXT    NOT NULL,          -- 'group' | 'dm'
      action      TEXT    NOT NULL,          -- add | settle | edit | delete | undo | link_rotate
      kind        TEXT,                      -- 'expense' | 'settlement' | NULL
      tx_id       INTEGER,
      before_json TEXT,                      -- entry snapshot before the change
      after_json  TEXT,                      -- entry snapshot after the change
      at          INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_activity_group ON activity_log(group_jid, id);
```

- [ ] **Step 4: Add the types and private helpers to `src/core/ledger.ts`.** Put the exported types from **Interfaces** above `export class Ledger`. Inside the class, after `constructor`:

```ts
  /** Entry state as plain JSON for the activity log (deleted rows included). */
  private snapshot(kind: "expense" | "settlement", id: number): ExpenseSnap | SettlementSnap | undefined {
    if (kind === "expense") {
      const e = this.db.prepare(`SELECT description, amount_cents AS a FROM expenses WHERE id = ?`).get(id) as
        | { description: string; a: number }
        | undefined;
      if (!e) return undefined;
      const payers = this.db
        .prepare(`SELECT user_jid AS jid, paid_cents AS paidCents FROM expense_payers WHERE expense_id = ? ORDER BY rowid`)
        .all(id) as { jid: string; paidCents: number }[];
      const splits = this.db
        .prepare(`SELECT user_jid AS jid, share_cents AS shareCents FROM expense_splits WHERE expense_id = ? ORDER BY rowid`)
        .all(id) as { jid: string; shareCents: number }[];
      return { description: e.description, amountCents: e.a, payers, splits };
    }
    const s = this.db
      .prepare(`SELECT from_jid AS fromJid, to_jid AS toJid, amount_cents AS amountCents, note FROM settlements WHERE id = ?`)
      .get(id) as { fromJid: string; toJid: string; amountCents: number; note: string | null } | undefined;
    if (!s) return undefined;
    return { fromJid: s.fromJid, toJid: s.toJid, amountCents: s.amountCents, ...(s.note ? { note: s.note } : {}) };
  }

  /** Append one activity row. Callers run this inside the write's own transaction. */
  private record(
    groupJid: string,
    by: Actor,
    action: ActivityAction,
    entry?: { kind: "expense" | "settlement"; id: number },
    before?: ExpenseSnap | SettlementSnap,
    after?: ExpenseSnap | SettlementSnap
  ) {
    this.upsertUser(by.jid); // actor_jid is a foreign key
    this.db
      .prepare(
        `INSERT INTO activity_log (group_jid, actor_jid, via, action, kind, tx_id, before_json, after_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        groupJid, by.jid, by.via, action, entry?.kind ?? null, entry?.id ?? null,
        before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null
      );
  }
```

- [ ] **Step 5: Thread `by` through every write.** In `src/core/ledger.ts`:

`addExpense(opts: {...}, by: Actor)`: inside its `tx`, just before `return id;`:
```ts
      this.record(opts.groupJid, by, "add", { kind: "expense", id }, undefined, this.snapshot("expense", id));
```

`undoLastExpense(groupJid: string, by: Actor)`: replace the two lines after `if (!row) return undefined;` with:
```ts
    const rec = this.getExpense(row.id);
    this.db.transaction(() => {
      const before = this.snapshot("expense", row.id);
      this.db.prepare(`UPDATE expenses SET deleted = 1 WHERE id = ?`).run(row.id);
      this.record(groupJid, by, "undo", { kind: "expense", id: row.id }, before);
    })();
    return rec;
```

`undoLastActivity(groupJid: string, by: Actor)`: in the settlement branch, replace `this.db.prepare(\`UPDATE settlements SET deleted = 1 WHERE id = ?\`).run(set!.id);` with:
```ts
      this.db.transaction(() => {
        const before = this.snapshot("settlement", set!.id);
        this.db.prepare(`UPDATE settlements SET deleted = 1 WHERE id = ?`).run(set!.id);
        this.record(groupJid, by, "undo", { kind: "settlement", id: set!.id }, before);
      })();
```
and the expense branch call becomes `this.undoLastExpense(groupJid, by)!` (it records the row; don't record twice).

`addSettlement(opts: {...}, by: Actor): number`: replace the body with:
```ts
    return this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO settlements (group_jid, from_jid, to_jid, amount_cents, note)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(opts.groupJid, opts.fromJid, opts.toJid, opts.amountCents, opts.note ?? null);
      const id = Number(res.lastInsertRowid);
      this.record(opts.groupJid, by, "settle", { kind: "settlement", id }, undefined, this.snapshot("settlement", id));
      return id;
    })();
```

`deleteEntry(kind, id, groupJid, by: Actor)`: replace the last two lines with:
```ts
    this.db.transaction(() => {
      const before = this.snapshot(kind, id);
      this.db.prepare(`UPDATE ${table} SET deleted = 1 WHERE id = ?`).run(id);
      this.record(groupJid, by, "delete", { kind, id }, before);
    })();
    return true;
```

`editEntry(kind, id, groupJid, changes, by: Actor)`: first line inside the existing `tx` arrow: `const before = this.snapshot(kind, id);`. Last line inside it (after the `if/else`): `this.record(groupJid, by, "edit", { kind, id }, before, this.snapshot(kind, id));`.

`rotateWebToken(groupJid: string, by: Actor)`:
```ts
    return this.db.transaction(() => {
      this.db.prepare(`DELETE FROM web_tokens WHERE group_jid = ?`).run(groupJid);
      const token = this.getOrCreateWebToken(groupJid);
      this.record(groupJid, by, "link_rotate");
      return token;
    })();
```

- [ ] **Step 6: Add the read API** to `Ledger` (next to `history`):

```ts
  /** Highest activity id so far (0 when empty) — a bookmark for activitySince. */
  lastActivityId(): number {
    return (this.db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM activity_log`).get() as { m: number }).m;
  }

  /** One actor's changes after a bookmark, oldest first. */
  activitySince(afterId: number, actorJid: string, via: "group" | "dm"): ActivityRow[] {
    return (
      this.db
        .prepare(`SELECT * FROM activity_log WHERE id > ? AND actor_jid = ? AND via = ? ORDER BY id`)
        .all(afterId, actorJid, via) as ActivityDbRow[]
    ).map(toActivityRow);
  }

  /** A group's most recent changes, newest first. */
  activityFor(groupJid: string, limit: number): ActivityRow[] {
    return (
      this.db
        .prepare(`SELECT * FROM activity_log WHERE group_jid = ? ORDER BY id DESC LIMIT ?`)
        .all(groupJid, limit) as ActivityDbRow[]
    ).map(toActivityRow);
  }

  /** When recording began (the first row anywhere) — "history is recorded from …". */
  firstActivityAt(): number | undefined {
    const r = this.db.prepare(`SELECT MIN(at) AS at FROM activity_log`).get() as { at: number | null };
    return r.at ?? undefined;
  }
```

And at module level, below the exported types:

```ts
interface ActivityDbRow {
  id: number; group_jid: string; actor_jid: string; via: "group" | "dm"; action: ActivityAction;
  kind: "expense" | "settlement" | null; tx_id: number | null;
  before_json: string | null; after_json: string | null; at: number;
}

/** A snapshot that won't parse reads back as undefined — history must never crash a reply. */
function parseSnap(json: string | null): ExpenseSnap | SettlementSnap | undefined {
  if (!json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function toActivityRow(r: ActivityDbRow): ActivityRow {
  return {
    id: r.id, groupJid: r.group_jid, actorJid: r.actor_jid, via: r.via, action: r.action,
    kind: r.kind ?? undefined, txId: r.tx_id ?? undefined,
    before: parseSnap(r.before_json), after: parseSnap(r.after_json), at: r.at,
  };
}
```

- [ ] **Step 7: Pass the actor from the Service.** In `src/core/service.ts`, import `type Actor` from `./ledger.js` and add to `Service`:

```ts
  private actor(ctx: ExecContext): Actor {
    return { jid: ctx.senderJid, via: ctx.isGroup ? "group" : "dm" };
  }
```

Then pass `this.actor(ctx)` as the new last argument at every write call. There are nine: `addExpense` ×2, `addSettlement` ×2 (`settle`, `settleAll`), `undoLastActivity`, `deleteEntry`, `editEntry` ×2, `rotateWebToken`. `npx tsc --noEmit` lists any you miss.

- [ ] **Step 8: Update the existing tests mechanically.** In each test file, add right after the user constants: `const BY = { jid: SNEH, via: "group" } as const;`. Files: `src/core/ledger.test.ts`, `src/ai/agent.test.ts`, `src/web/server.test.ts`, `src/core/dm.test.ts`, `src/wa/handler.test.ts`. Then append `, BY` to every direct write call:

```bash
# [^;]*? keeps each match inside one statement: calls that already pass an
# actor end in "}, by)" and must not be matched (or spanned across).
perl -0pi -e 's/(ledger\.(?:addExpense|addSettlement)\(\{[^;]*?\}\))/substr($1,0,-1) . ", BY)"/gse' \
  src/core/ledger.test.ts src/ai/agent.test.ts src/web/server.test.ts src/core/dm.test.ts src/wa/handler.test.ts
npx tsc --noEmit
```

Fix any remaining calls `tsc` reports by hand (expected: `undoLastExpense(G)` at `ledger.test.ts:78` and the two `editEntry(..., { amountCents: 2 })` near `:268`/`:295` → add `, BY`). Don't change any assertion. **Don't** add `, BY` to the new Task 6 block above: it already passes `by`.

- [ ] **Step 9: Run everything.** `npx tsc --noEmit && npm test`. Expected: no type errors; all suites pass.

- [ ] **Step 10: Commit.**

```bash
git add src/core/db.ts src/core/ledger.ts src/core/service.ts src/core/ledger.test.ts src/ai/agent.test.ts src/web/server.test.ts src/core/dm.test.ts src/wa/handler.test.ts
git commit -m "Record every ledger change in an append-only activity log"
```

---

### Task 7: One line per change — the activity formatter

**Files:**
- Create: `src/core/activity.ts`
- Create: `src/core/activity.test.ts`
- Modify: `package.json` (add `tsx src/core/activity.test.ts` after `src/core/dm.test.ts`)

**Interfaces:**
- Consumes: `ActivityRow`, `ExpenseSnap`, `SettlementSnap`, `fmtMoney` from `./ledger.js` (Task 6).
- Produces:

```ts
export type NameOf = (jid: string) => string;
export function fmtDay(ts: number): string;                       // "12 Oct"
export function describeActivity(row: ActivityRow, nameOf: NameOf): string;
export function describeActivityWithMeta(row: ActivityRow, nameOf: NameOf): string; // "12 Oct · Ravi (DM) ✏️ edited …"
export interface GroupNote { groupJid: string; text: string; anchor?: { kind: "expense" | "settlement"; txId: number } }
export function groupNotes(rows: ActivityRow[], nameOf: NameOf, actorName: string): GroupNote[];
```

- [ ] **Step 1: Write the failing test.** Create `src/core/activity.test.ts`:

```ts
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
}

console.log("activity tests passed");
```

- [ ] **Step 2: Run it and confirm it fails.** `npx tsx src/core/activity.test.ts`. Expected: `Cannot find module './activity.js'`.

- [ ] **Step 3: Implement** `src/core/activity.ts`:

```ts
/**
 * Turns activity_log rows into the one-line WhatsApp text used everywhere a
 * change is shown: the group note for DM changes, the `changes` reply and the
 * web ledger. One formatter, so the three can never word a change differently.
 */
import { fmtMoney, type ActivityRow, type ExpenseSnap, type SettlementSnap } from "./ledger.js";

export type NameOf = (jid: string) => string;

const isExpense = (s: unknown): s is ExpenseSnap => !!s && typeof s === "object" && "description" in s;
const isSettlement = (s: unknown): s is SettlementSnap => !!s && typeof s === "object" && "fromJid" in s;

const refOf = (row: ActivityRow) =>
  row.kind && row.txId !== undefined ? `${row.kind === "expense" ? "e" : "s"}${row.txId}` : "";

export const fmtDay = (ts: number) =>
  new Date(ts * 1000).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

function summary(snap: unknown, nameOf: NameOf): string {
  if (isExpense(snap)) return `*${snap.description}* ${fmtMoney(snap.amountCents)}`;
  if (isSettlement(snap)) return `${nameOf(snap.fromJid)} → ${nameOf(snap.toJid)} ${fmtMoney(snap.amountCents)}`;
  return "";
}

const withSummary = (head: string, snap: unknown, nameOf: NameOf) => {
  const s = summary(snap, nameOf);
  return s ? `${head} · ${s}` : head;
};

/** What an edit changed — only the fields that differ. */
function editDetail(b: unknown, a: unknown, nameOf: NameOf): string {
  if (isExpense(b) && isExpense(a)) {
    const parts: string[] = [];
    if (b.amountCents !== a.amountCents) parts.push(`${fmtMoney(b.amountCents)} → ${fmtMoney(a.amountCents)}`);
    if (b.description !== a.description) parts.push(`"${b.description}" → "${a.description}"`);
    const payers = (s: ExpenseSnap) => s.payers.map((p) => nameOf(p.jid)).join(" + ");
    if (payers(b) !== payers(a)) parts.push(`paid by ${payers(b)} → ${payers(a)}`);
    const who = (s: ExpenseSnap) => s.splits.map((x) => nameOf(x.jid)).sort().join(", ");
    if (who(b) !== who(a)) parts.push(`now split ${who(a)}`);
    return ` · *${a.description}*${parts.length ? " " + parts.join(" · ") : ""}`;
  }
  if (isSettlement(b) && isSettlement(a)) {
    const parts: string[] = [];
    if (b.amountCents !== a.amountCents) parts.push(`${fmtMoney(b.amountCents)} → ${fmtMoney(a.amountCents)}`);
    if (b.fromJid !== a.fromJid || b.toJid !== a.toJid)
      parts.push(`was ${nameOf(b.fromJid)} → ${nameOf(b.toJid)}`);
    return ` · ${nameOf(a.fromJid)} → ${nameOf(a.toJid)}${parts.length ? " " + parts.join(" · ") : ""}`;
  }
  return "";
}

export function describeActivity(row: ActivityRow, nameOf: NameOf): string {
  const ref = refOf(row);
  switch (row.action) {
    case "add": {
      const a = row.after;
      if (isExpense(a))
        return `➕ added ${ref} · *${a.description}* ${fmtMoney(a.amountCents)}, paid by ${a.payers.map((p) => nameOf(p.jid)).join(" + ")}`;
      return `➕ added ${ref}`;
    }
    case "settle":
      return withSummary(`🤝 settled ${ref}`, row.after, nameOf);
    case "edit":
      return `✏️ edited ${ref}${editDetail(row.before, row.after, nameOf)}`;
    case "delete":
      return withSummary(`🗑️ deleted ${ref}`, row.before, nameOf);
    case "undo":
      return withSummary(`↩️ undid ${ref}`, row.before, nameOf);
    case "link_rotate":
      return "🔄 made a new dashboard link";
  }
}

/** History-view line: when, who, from where, then the change. */
export function describeActivityWithMeta(row: ActivityRow, nameOf: NameOf): string {
  return `${fmtDay(row.at)} · ${nameOf(row.actorJid)}${row.via === "dm" ? " (DM)" : ""} ${describeActivity(row, nameOf)}`;
}

export interface GroupNote {
  groupJid: string;
  text: string;
  /** Set when the note covers one entry that still exists, so replying "wrong" to it targets that entry. */
  anchor?: { kind: "expense" | "settlement"; txId: number };
}

/** One note per affected group for the changes a sender made from a DM. */
export function groupNotes(rows: ActivityRow[], nameOf: NameOf, actorName: string): GroupNote[] {
  const byGroup = new Map<string, ActivityRow[]>();
  for (const r of rows) byGroup.set(r.groupJid, [...(byGroup.get(r.groupJid) ?? []), r]);
  return [...byGroup].map(([groupJid, rs]) => {
    const only = rs.length === 1 ? rs[0] : undefined;
    const live = only && ["add", "settle", "edit"].includes(only.action) && only.kind && only.txId !== undefined;
    return {
      groupJid,
      text: `📝 *${actorName}* (via DM):\n${rs.map((r) => describeActivity(r, nameOf)).join("\n")}`,
      anchor: live ? { kind: only!.kind!, txId: only!.txId! } : undefined,
    };
  });
}
```

- [ ] **Step 4: Run the tests and confirm they pass.** `npx tsx src/core/activity.test.ts && npm test`. Expected: `activity tests passed`; all suites pass.

- [ ] **Step 5: Commit.**

```bash
git add src/core/activity.ts src/core/activity.test.ts package.json
git commit -m "Format activity-log rows as one-line change descriptions"
```

---

### Task 8: The `changes` command

**Files:**
- Modify: `src/core/intents.ts` (new `ChangesIntent`, add to the `Intent` union)
- Modify: `src/core/service.ts` (`case "changes"`, `changes()`, help text)
- Modify: `src/commands.ts` (`/changes`, `/audit`)
- Modify: `src/wa/handler.ts` (quick keywords)
- Modify: `src/ai/parser.ts` (enum, `limit` description, build case)
- Modify: `src/ai/tools.ts` (`get_changes` read tool + build case)
- Modify: `src/ai/prompt.ts` (one routing line)
- Test: append to `src/core/dm.test.ts`

**Interfaces:**
- Consumes: `activityFor`, `firstActivityAt` (Task 6); `describeActivityWithMeta`, `fmtDay` (Task 7).
- Produces: `ChangesIntent { type: "changes"; groupName?: string; limit?: number }`; agent tool `get_changes { limit?, groupName? }`.

- [ ] **Step 1: Write the failing test.** Append to `src/core/dm.test.ts`:

```ts
// ---- Task 8: changes ----
{
  await service.execute(
    { type: "add_expense", amount: 900, description: "kayak", payer: "me", participants: "all", splitMode: "equal", groupName: "Goa" },
    dmCtx(SNEH)
  );
  const r = await service.execute({ type: "changes", groupName: "Goa" }, dmCtx(SNEH));
  assert.match(r.reply ?? "", /\*Changes — Goa Trip\*/);
  assert.match(r.reply ?? "", /Snehith \(DM\) ➕ added e\d+ · \*kayak\* ₹900/);
  assert.match(r.reply ?? "", /History is recorded from \d{1,2} \w{3}/);

  // two groups, none named → asks
  assert.match((await service.execute({ type: "changes" }, dmCtx(SNEH))).reply ?? "", /Which group/);

  // not a member → nothing from that group leaks
  const r3 = await service.execute({ type: "changes", groupName: "Goa" }, dmCtx(KIRAN));
  assert.ok(r3.error || r3.clarify, r3.reply);
  assert.doesNotMatch(r3.reply ?? "", /kayak|Goa Trip/);

  // in a group: no name needed; limit respected; nonsense limit falls back to 10
  const lines = (s?: string) => (s ?? "").split("\n").filter((l) => /^\d{1,2} \w{3} · /.test(l));
  assert.equal(lines((await service.execute({ type: "changes", limit: 1 }, groupCtx(G, RAVI))).reply).length, 1);
  assert.ok(lines((await service.execute({ type: "changes", limit: NaN }, groupCtx(G, RAVI))).reply).length >= 1);
}
```

- [ ] **Step 2: Run it and confirm it fails.** `npx tsx src/core/dm.test.ts`. Expected: a type error, because `"changes"` isn't an `Intent` type.

- [ ] **Step 3: Implement.**

`src/core/intents.ts`: add `| ChangesIntent` to the `Intent` union (after `HistoryIntent`), and:
```ts
/** Who changed what: the group's activity log, newest first. */
export interface ChangesIntent {
  type: "changes";
  groupName?: string;
  limit?: number;
}
```

`src/core/service.ts`:
- import `{ describeActivityWithMeta, fmtDay } from "./activity.js"`;
- in `run`'s switch, after `history`: `case "changes": return this.changes(intent.limit, intent.groupName, ctx);`
- method, after `history()`:
```ts
  private changes(limit: number | undefined, groupName: string | undefined, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(groupName, ctx);
    const n = limit !== undefined && Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 50) : 10;
    const since = this.ledger.firstActivityAt();
    const rows = this.ledger.activityFor(group.jid, n);
    if (rows.length === 0)
      return { reply: since ? `No changes recorded yet — history started ${fmtDay(since)}.` : "No changes recorded yet." };
    const nameOf = (j: string) => this.ledger.displayName(j);
    return {
      reply:
        `*Changes — ${group.name}*\n${rows.map((r) => describeActivityWithMeta(r, nameOf)).join("\n")}` +
        (since ? `\n_History is recorded from ${fmtDay(since)}._` : ""),
    };
  }
```
- `helpText`: after the `"balance" · "history" …` bullet add `• "changes" — who changed what, and when`.

`src/commands.ts`, new case before `case "help"`:
```ts
    case "changes":
    case "audit": {
      const n = parseInt(arg, 10);
      return Number.isFinite(n)
        ? { type: "changes", limit: n }
        : { type: "changes", groupName: arg || undefined };
    }
```
Add `/changes [n]` to the doc comment at the top of the file.

`src/wa/handler.ts` `quick` map: add `changes: { type: "changes" },` and `audit: { type: "changes" },`.

`src/ai/parser.ts`: add `"changes"` to the `type` enum after `"history"`. Change the `limit` description to `"history/changes: how many entries"`. Add a build case after `history`'s:
```ts
    case "changes":
      return {
        type: "changes",
        limit: raw.limit ? Number(raw.limit) : undefined,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
      };
```
In its system prompt rules (near the `history` mention), add: `- "who changed/deleted X", "what changed", "audit" → changes.`

`src/ai/tools.ts`: after `get_history`'s definition:
```ts
  {
    name: "get_changes",
    description:
      "Who changed what in the ledger: recent adds, edits (with old → new values), deletes, undos and settlements — who did it, when, and whether from a DM. Use for 'who deleted…', 'what changed', 'audit'.",
    schema: { type: "object", properties: { limit: { type: "number" }, groupName } },
  },
```
and in `buildIntent`: `case "get_changes": return { type: "changes", limit: a.limit ? Number(a.limit) : undefined, groupName: gn };`

`src/ai/prompt.ts`, the "Money questions NEVER get refused" line: append ` "who changed/deleted X" / "audit" → get_changes.`

- [ ] **Step 4: Run the tests and confirm they pass.** `npx tsc --noEmit && npm test`. Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add src/core/intents.ts src/core/service.ts src/commands.ts src/wa/handler.ts src/ai/parser.ts src/ai/tools.ts src/ai/prompt.ts src/core/dm.test.ts
git commit -m "Add the changes command: who changed what, in chat"
```

---

### Task 9: Announce DM changes in the group

**Files:**
- Modify: `src/wa/handler.ts` (`onMessage`, new `handleAndMirror`, `mirrorDmChanges`)
- Test: append to `src/wa/handler.test.ts`

**Interfaces:**
- Consumes: `lastActivityId`, `activitySince` (Task 6); `groupNotes` (Task 7); `rememberMessageRef` (existing).

- [ ] **Step 1: Write the failing test.** Append to `src/wa/handler.test.ts`:

```ts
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
```

- [ ] **Step 2: Run it and confirm it fails.** `npx tsx src/wa/handler.test.ts`. Expected: `group should get a note`.

- [ ] **Step 3: Implement** in `src/wa/handler.ts`:
- import `{ groupNotes } from "../core/activity.js"`.
- In `onMessage`, call `this.handleAndMirror(msg)` instead of `this.handleMessage(msg)` (both branches of the `.then`).
- Add, next to `handleMessage`:

```ts
  /**
   * Handle a message; if it was a DM, tell each affected group what the
   * sender changed. Rows are collected afterwards (by actor + via='dm'), so
   * every write path is covered: agent tool calls, "yes" confirmations and
   * clarify answers alike. One chat's messages run one at a time, so the
   * bookmark can't pick up another message's writes.
   */
  private async handleAndMirror(msg: WAMessage): Promise<void> {
    const chatJid = msg.key.remoteJid;
    const isDm = !!chatJid && !msg.key.fromMe && !isGroupJid(chatJid) &&
      chatJid !== "status@broadcast" && !chatJid.endsWith("@newsletter");
    const mark = isDm ? this.ledger.lastActivityId() : 0;
    try {
      await this.handleMessage(msg);
    } finally {
      if (isDm) await this.mirrorDmChanges(chatJid!, canonicalJid(msg.key.remoteJidAlt, chatJid!), mark);
    }
  }

  private async mirrorDmChanges(chatJid: string, senderJid: string, mark: number) {
    const rows = this.ledger.activitySince(mark, senderJid, "dm");
    if (rows.length === 0) return;
    const nameOf = (j: string) => this.ledger.displayName(j);
    for (const note of groupNotes(rows, nameOf, nameOf(senderJid))) {
      try {
        const sent = await this.send(note.groupJid, note.text);
        if (note.anchor && sent?.key?.id)
          this.ledger.rememberMessageRef(sent.key.id, note.groupJid, note.anchor.kind, note.anchor.txId);
      } catch (err) {
        console.error(`DM change note to ${note.groupJid} failed:`, err);
        const name = this.ledger.groupsOf(senderJid).find((g) => g.jid === note.groupJid)?.name ?? "the group";
        try {
          await this.send(chatJid, `⚠️ Saved, but I couldn't tell *${name}* — am I still in it?`);
        } catch {
          /* the DM itself is unreachable — nothing more to do */
        }
      }
    }
  }
```

- [ ] **Step 4: Run the tests and confirm they pass.** `npx tsc --noEmit && npm test`. Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add src/wa/handler.ts src/wa/handler.test.ts
git commit -m "Post a note in the group whenever its ledger is changed from a DM"
```

---

### Task 10: "Changes" on the web ledger

**Files:**
- Modify: `src/web/server.ts` (`renderPage`)
- Test: `src/web/server.test.ts`

**Interfaces:**
- Consumes: `activityFor`, `firstActivityAt` (Task 6); `describeActivityWithMeta`, `fmtDay` (Task 7).

- [ ] **Step 1: Write the failing test.** In `src/web/server.test.ts`, just before `// Capability URLs:`:

```ts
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
```

- [ ] **Step 2: Run it and confirm it fails.** `npx tsx src/web/server.test.ts`. Expected: `Changes section missing`.

- [ ] **Step 3: Implement** in `src/web/server.ts`:
- import `{ describeActivityWithMeta, fmtDay } from "../core/activity.js"`;
- below `esc`:
```ts
/** Escape first, then turn WhatsApp *bold* into <b> — never the other way round. */
const waToHtml = (s: string) => esc(s).replace(/\*([^*\n]+)\*/g, "<b>$1</b>");
```
- in `renderPage`, after `activityRows`:
```ts
  const changes = ledger.activityFor(group.jid, 50);
  const since = ledger.firstActivityAt();
  const changeRows =
    (changes.length === 0
      ? `<p class="empty">No changes recorded yet</p>`
      : changes
          .map((r) => `<div class="row act"><span class="what">${waToHtml(describeActivityWithMeta(r, (j) => ledger.displayName(j)))}</span></div>`)
          .join("")) + (since ? `<p class="empty">Recorded since ${fmtDay(since)}.</p>` : "");
```
- after the Activity `<section>`: `<section><h2>Changes</h2>${changeRows}</section>`

- [ ] **Step 4: Run the tests and confirm they pass.** `npm test`. Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add src/web/server.ts src/web/server.test.ts
git commit -m "Show the change history on the web ledger"
```

---

### Task 11: Docs, review, ship (after user approval)

- [ ] **Step 1:** `USAGE.md` "DM the bot directly": add `• reply to any of my confirmations to fix or undo that entry` and `• "call Ravi bhai in Goa Trip" — teach a nickname`. `README.md` DM list: add the nickname line. In both files, add `changes` / `audit` (who changed what) to the command lists, and a line under DM usage: "changes you make from a DM are announced in that group". Commit: `Document DM replies, nicknames, notes and changes`.
- [ ] **Step 2:** Run the whole-branch review, then `npm test && npx tsc --noEmit`.
- [ ] **Step 3:** **Stop and ask the user** before merging to `main`, pushing, and running `./deploy.sh`.
- [ ] **Step 4b (post-deploy, manual):** DM an add to a group; check the 📝 note appears in the group; reply "wrong" to the note there and check the entry is gone; send `changes` in the group and check both rows show.
- [ ] **Step 4 (post-deploy, manual):** From a test number in 2+ groups, DM the bot to add an expense to one group, then reply "wrong" to its confirmation. Check the `[debug]` line shows the reply was recognised and the entry deleted. This confirms how real DM quotes carry `contextInfo`, which the fake socket can't prove.
