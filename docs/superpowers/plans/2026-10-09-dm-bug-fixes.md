# DM Bug Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make DM control of a group's ledger behave correctly. Fix three DM bugs: naming someone else renames the sender, "who do you mean?" dead-ends, and replying to a DM confirmation loses the group. Also fix two soft issues: a false "reminder posted ✅", and removed members keeping DM access.

**Architecture:** All group resolution in a DM already goes through `Service.targetGroup` (`src/core/service.ts:203`). The fixes teach it one more signal (the entry being replied to) and make the remaining DM paths use it (nicknames, clarify learning). Every WhatsApp-specific change stays in `src/wa/` and `src/index.ts`; `core/` gains no WhatsApp knowledge.

**Tech Stack:** TypeScript, Node 20, better-sqlite3, Baileys. Tests are plain `node:assert` scripts run with `tsx` (no framework). `npm test` runs them all.

**Spec:** No separate spec. The findings are from the DM evaluation in this session, summarised under "Bugs" below.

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
- Branch: `fix/dm-bugs` off `main`.

## Review Focus

1. **A DM reply whose quote carries no `participant`.** It should still count as a reply to that confirmation. Pinned in Task 2 (`/undo` reply without `participant`).
2. **A clarify that started from a reply, answered with a plain (non-reply) message.** The rerun must still target the original group and entry. Pinned in Task 3 (stored `replyRef`). This also fixes the same latent bug in groups.
3. **A DM clarify offering people from the wrong group.** Candidates must come from the target group only, or a learned nickname points at a non-member and the rerun fails again. Pinned in Task 3 (service pool test).
4. **Naming someone in a group chat** must behave exactly as before (reply says "here", no rename). Pinned in Task 1.
5. **Removing the bot itself from a group** must not crash the event handler or wipe memberships. Pinned in Task 5 (`groupMetadata` throws).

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
| `package.json` | add both test files to `npm test` |

---

### Task 0: Branch

- [ ] **Step 1:** `git checkout -b fix/dm-bugs` (from a clean `main`).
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
  sent: { jid: string; text: string }[] = [];
  /** Sends to these JIDs throw, like a group the bot was removed from. */
  failFor = new Set<string>();
  /** groupMetadata answers; a missing JID throws. */
  meta = new Map<string, { subject: string; participants: { id: string }[] }>();
  private n = 0;
  async sendMessage(jid: string, content: { text?: string; react?: unknown }) {
    if (content.react) return undefined;
    if (this.failFor.has(jid)) throw new Error("not-authorized");
    this.sent.push({ jid, text: content.text ?? "" });
    return { key: { id: `bot-${++this.n}` } };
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

### Task 6: Docs, review, ship (after user approval)

- [ ] **Step 1:** `USAGE.md` "DM the bot directly": add `• reply to any of my confirmations to fix or undo that entry` and `• "call Ravi bhai in Goa Trip" — teach a nickname`. `README.md` DM list: add the nickname line. Commit: `Document DM replies and nicknames`.
- [ ] **Step 2:** Run the whole-branch review, then `npm test && npx tsc --noEmit`.
- [ ] **Step 3:** **Stop and ask the user** before merging to `main`, pushing, and running `./deploy.sh`.
- [ ] **Step 4 (post-deploy, manual):** From a test number in 2+ groups, DM the bot to add an expense to one group, then reply "wrong" to its confirmation. Check the `[debug]` line shows the reply was recognised and the entry deleted. This confirms how real DM quotes carry `contextInfo`, which the fake socket can't prove.
