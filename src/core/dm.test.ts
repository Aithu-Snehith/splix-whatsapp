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
