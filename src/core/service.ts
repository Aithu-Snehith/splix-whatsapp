import type { Ledger, SplitSpec, PayerSpec, Actor, EntryKind, ActivityRow } from "./ledger.js";
import { ceilingAmount, renderDraftBody, type Draft, type DraftReason } from "./draft.js";
import { AttachmentStore, sniffImage, MAX_PHOTO_BYTES, MAX_PHOTOS_PER_ENTRY } from "./attachments.js";
import { fmtMoney } from "./ledger.js";

import { intentGroupName, type Intent, type AddExpenseIntent, type SettleIntent, type EditEntryIntent, type AddNoteIntent } from "./intents.js";
import { resolvePerson, resolveGroup, NameResolutionError, type Member } from "./names.js";
import { weightedShares } from "./simplify.js";
import { config } from "../config.js";
import { describeActivityWithMeta, fmtDay } from "./activity.js";

/** The DM confirmation for a reminder; the transport swaps in the failure line if the post fails. */
export const reminderPostedLine = (groupName: string) => `Posted a reminder in *${groupName}* ✅`;
export const reminderFailedLine = (groupName: string) =>
  `⚠️ Couldn't post the reminder in *${groupName}* — am I still in that group?`;

export interface ExecContext {
  chatJid: string;
  isGroup: boolean;
  senderJid: string;
  mentionedJids: string[];
  /** Entry the sender's message refers to (they replied to its confirmation). */
  replyRef?: { kind: "expense" | "settlement"; id: number };
}

export interface ExecResult {
  reply?: string;
  /** Additional message to post into a group (e.g. DM-triggered reminder). */
  toGroup?: { jid: string; name: string; text: string };
  /**
   * Set when a person reference couldn't be resolved and the bot asked the
   * sender to clarify. The handler stashes the intent and, when the sender
   * answers, learns the nickname and re-executes.
   */
  clarify?: { ref: string; candidates: Member[] };
  /** Entry this reply confirms — the handler anchors the sent message to it. */
  txRef?: { kind: "expense" | "settlement"; id: number };
  /** Attachment a 📎/🗒️ reply confirms — the handler anchors the sent message to it. */
  attachmentId?: number;
  /** The intent failed (reply carries the ⚠️ message). Lets callers distinguish failure from confirmation. */
  error?: boolean;
  /**
   * Set on editEntry's benign "what should I change it to?" no-op: nothing
   * was written, but it is NOT a failure — just a clarifying question. Kept
   * separate from `error` (which stays true too, so the write-audit gate
   * below needs no other change) specifically so callers like tools.ts have
   * a structural way to tell "genuine failure" apart from "nothing to do
   * yet, ask" without guessing from the reply text (e.g. an ⚠️ prefix).
   */
  noop?: boolean;
  /**
   * The effective, resolved total for a write (in cents) — set by
   * add_expense/settle/edit_entry so the `[write]` audit line can always
   * carry an amount, even when the intent itself never stated one (e.g. a
   * total derived from several payers).
   */
  amountCents?: number;
}

const toCents = (amount: number) => Math.round(amount * 100);

/** Intents that change the ledger. Every one of these is logged when it succeeds. */
const WRITE_INTENTS = new Set<Intent["type"]>([
  "add_expense",
  "settle",
  "settle_all",
  "undo",
  "delete_entry",
  "edit_entry",
  "set_alias",
  "add_note",
  "remove_attachment",
]);

/**
 * The money/label detail worth keeping in the write log, per intent kind.
 * Prefers the write's own resolved `amountCents` (known at write time, e.g.
 * a total derived from several payers) over `intent.amount` (which may be
 * absent or, in principle, stale).
 */
function describeWrite(intent: Intent, result: ExecResult): string {
  switch (intent.type) {
    case "add_expense":
      return `${result.amountCents !== undefined ? ` ${fmtMoney(result.amountCents)}` : ""} "${intent.description}"`;
    case "settle":
      return ` ${fmtMoney(result.amountCents ?? toCents(intent.amount))} ${intent.from}→${intent.to}`;
    case "edit_entry":
      return `${intent.ref ? ` ${intent.ref}` : ""}${intent.amount ? ` →${fmtMoney(result.amountCents ?? toCents(intent.amount))}` : ""}${intent.description ? ` "${intent.description}"` : ""}`;
    case "delete_entry":
      return intent.ref ? ` ${intent.ref}` : "";
    case "add_note":
      return `${intent.ref ? ` ${intent.ref}` : ""} "${intent.text.slice(0, 40)}"`;
    case "remove_attachment":
      return ` a${intent.id}`;
    case "set_alias":
      return ` "${intent.alias}"${intent.target ? ` → ${intent.target}` : ""}`;
    default:
      return "";
  }
}

export { fmtMoney } from "./ledger.js";

export class Service {
  constructor(private ledger: Ledger, private store = new AttachmentStore(config.attachDir)) {}

  private actor(ctx: ExecContext): Actor {
    return { jid: ctx.senderJid, via: ctx.isGroup ? "group" : "dm" };
  }

  async execute(intent: Intent, ctx: ExecContext): Promise<ExecResult> {
    const result = this.runSync(intent, ctx);
    // Audit trail for every ledger write, on every path — including the handler's
    // "yes" confirmation, which bypasses the agent loop and so logged nothing at
    // all. Deliberately not behind SPLIX_DEBUG: a silent write is the one event
    // we can never reconstruct afterwards.
    // `!result.noop` is redundant today — `noop: true` is only ever set
    // alongside `error: true`, so `!result.error` already excludes it — but
    // both are checked explicitly so this stays correct if a future noop
    // path ever sets `noop` without `error`.
    if (WRITE_INTENTS.has(intent.type) && !result.error && !result.noop && !result.clarify) {
      const ref = result.txRef
        ? `${result.txRef.kind === "expense" ? "e" : "s"}${result.txRef.id}`
        : "—";
      console.log(
        `[write] ${ref} ${intent.type}${describeWrite(intent, result)} by ${this.ledger.displayName(ctx.senderJid)}` +
          (ctx.isGroup ? "" : " (via DM)")
      );
    }
    return result;
  }

  /** What `intent` would do, without doing it: the result and the history rows it would record. */
  preview(intent: Intent, ctx: ExecContext): { result: ExecResult; rows: ActivityRow[] } {
    // Only pure-DB writes may be dry-run: others (e.g. remove_attachment) touch the disk, which a rollback can't undo.
    if (intent.type !== "add_expense" && intent.type !== "edit_entry" && intent.type !== "settle")
      return { result: { reply: "⚠️ Can't preview that.", error: true }, rows: [] };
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
    if (result.clarify || result.error || result.noop) return { result };
    // A "successful" dry run that records nothing (e.g. an edit to values the
    // entry already has) must not come back as a success: it was rolled back,
    // and a success would read as a write — confirmation, txRef, photo kept.
    if (rows.length === 0)
      return { result: { reply: "Nothing to change — that's already how it is.", error: true, noop: true } };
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

  private runSync(intent: Intent, ctx: ExecContext): ExecResult {
    try {
      switch (intent.type) {
        case "add_expense":
          return this.addExpense(intent, ctx);
        case "settle":
          return this.settle(intent, ctx);
        case "settle_all":
          return this.settleAll(intent.groupName, ctx);
        case "balance":
          return this.balance(intent, ctx);
        case "history":
          return this.history(intent.limit ?? 10, intent.groupName, ctx);
        case "changes":
          return this.changes(intent.limit, intent.groupName, ctx);
        case "undo":
          return this.undo(intent.groupName, ctx);
        case "add_note":
          return this.addNote(intent, ctx);
        case "remove_attachment":
          return this.removeAttachment(intent.id, ctx);
        case "delete_entry":
          return this.deleteEntry(intent.ref, intent.groupName, ctx);
        case "edit_entry":
          return this.editEntry(intent, ctx);
        case "remind":
          return this.remind(intent.groupName, ctx);
        case "stats":
          return this.stats(intent.groupName, ctx);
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
        case "list_groups": {
          const groups = this.ledger.groupsOf(ctx.senderJid);
          if (groups.length === 0)
            return { reply: "I don't see you in any groups yet. Add me to a WhatsApp group and log an expense!" };
          return { reply: "*Your groups:*\n" + groups.map((g) => `• ${g.name}`).join("\n") };
        }
        case "web_ledger": {
          const group = this.targetGroup(intent.groupName, ctx);
          const token = intent.rotate
            ? this.ledger.rotateWebToken(group.jid, this.actor(ctx))
            : this.ledger.getOrCreateWebToken(group.jid);
          const url = `${config.webBase}/g/${token}`;
          return {
            reply: intent.rotate
              ? `🔄 New web ledger link (the old one no longer works):\n${url}`
              : `📊 Web ledger — *${group.name}*:\n${url}\n_Read-only, live. Anyone with the link can view; say "new link" to rotate it._`,
          };
        }
        case "overall":
          return this.overall(ctx);
        case "help":
          return { reply: helpText(ctx.isGroup) };
        case "none":
          return intent.reply ? { reply: intent.reply } : {};
      }
    } catch (err) {
      if (err instanceof NameResolutionError) {
        // Don't dead-end — ask, so the answer can teach us the nickname.
        // In a DM there's no chat roster: offer the target group's people when
        // it's known, else people from the sender's groups. Within a known target
        // group, never someone from another group: that would make the learned nickname point at a non-member.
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
        const candidates = err.candidates.length
          ? err.candidates
          : pool.filter((m) => m.jid !== ctx.senderJid);
        if (candidates.length > 0) {
          const list = candidates.map((c) => c.name).join(", ");
          const q = err.candidates.length
            ? `🤔 "${err.ref}" could be ${list} — which one?`
            : `🤔 I don't know "${err.ref}" yet — who do you mean? (${list})`;
          return { reply: q, clarify: { ref: err.ref, candidates } };
        }
      }
      if (err instanceof NameResolutionError) return { reply: `⚠️ ${err.message}`, error: true };
      if (err instanceof Error) return { reply: `⚠️ ${err.message}`, error: true };
      throw err;
    }
  }

  /** The group an intent would act on, or undefined while that's still open (DM, several groups, none named). */
  groupForIntent(intent: Intent, ctx: ExecContext): { jid: string; name: string } | undefined {
    try {
      return this.targetGroup(intentGroupName(intent), ctx);
    } catch {
      return undefined;
    }
  }

  /** Resolve which group a DM-issued (or group) intent targets. */
  targetGroup(groupName: string | undefined, ctx: ExecContext): { jid: string; name: string } {
    if (ctx.isGroup) {
      return { jid: ctx.chatJid, name: "this group" };
    }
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
  }

  private roster(groupJid: string): Member[] {
    return this.ledger.members(groupJid);
  }

  /** Nickname-aware person resolution within a group. */
  private resolve(ref: string, groupJid: string, ctx: ExecContext): string {
    return resolvePerson(
      ref,
      ctx.senderJid,
      this.roster(groupJid),
      ctx.mentionedJids,
      this.ledger.nicknames(groupJid)
    );
  }

  /**
   * Turn stated payers into resolved payments and settle the total.
   * Every name resolves BEFORE anything is written, so an unknown one
   * aborts the whole expense as a clarify rather than half-applying it.
   */
  private resolvePayers(
    stated: { name: string; amount: number }[],
    statedTotal: number | undefined,
    groupJid: string,
    ctx: ExecContext
  ): { payers: PayerSpec[]; amountCents: number } {
    const byJid = new Map<string, number>();
    for (const p of stated) {
      const cents = toCents(p.amount);
      if (cents <= 0) throw new Error(`${p.name} can't have paid ${fmtMoney(cents)}.`);
      const jid = this.resolve(p.name, groupJid, ctx);
      byJid.set(jid, (byJid.get(jid) ?? 0) + cents); // same person twice → sum
    }
    const payers = [...byJid].map(([userJid, paidCents]) => ({ userJid, paidCents }));
    const paid = payers.reduce((a, p) => a + p.paidCents, 0);
    if (statedTotal !== undefined) {
      const total = toCents(statedTotal);
      if (paid !== total)
        throw new Error(
          `Those payments add up to ${fmtMoney(paid)}, not ${fmtMoney(total)} — which is right?`
        );
      return { payers, amountCents: total };
    }
    return { payers, amountCents: paid };
  }

  private addExpense(intent: AddExpenseIntent, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(intent.groupName, ctx);
    const members = this.roster(group.jid);
    const resolve = (ref: string) => this.resolve(ref, group.jid, ctx);

    const multi = intent.payers?.length
      ? this.resolvePayers(intent.payers, intent.amount, group.jid, ctx)
      : undefined;
    const payers: PayerSpec[] = multi
      ? multi.payers
      : [{ userJid: resolve(intent.payer || "me"), paidCents: 0 }]; // filled in below

    // Bill photos with item allocations: the LLM read the items; we do the
    // math. Per-person pre-tax weights → the grand total (incl. taxes) is
    // distributed proportionally and exactly by weightedShares.
    if (intent.items?.length) {
      const amountCents = multi ? multi.amountCents : toCents(intent.amount!);
      if (!multi) payers[0].paidCents = amountCents;
      // Trust gate: the model reports both line items and the printed subtotal.
      // If its own numbers disagree, the reading is unreliable — refuse to log.
      const itemsSumCheck = intent.items.reduce((a, i) => a + toCents(i.amount), 0);
      if (intent.subtotal) {
        const subCents = toCents(intent.subtotal);
        const tolerance = Math.max(500, Math.round(subCents * 0.01)); // ₹5 or 1%
        if (Math.abs(itemsSumCheck - subCents) > tolerance)
          throw new Error(
            // `intent.amount` is optional (Task 2 derives it from `payers`
            // when absent) and must never be interpolated raw here — use the
            // already-resolved `amountCents` instead, converted back to plain
            // units (not rounded, so a single-payer decimal amount still
            // reads exactly as the sender typed it) in the same plain-units
            // style as every other typed-command example in this file.
            `I couldn't read the bill reliably (items I read total ${fmtMoney(itemsSumCheck)} but the printed subtotal is ${fmtMoney(subCents)}). Nothing logged — try a clearer photo, or type it, e.g. "paid ${amountCents / 100} for dinner, split all".`
          );
        // Total triangle: printed subtotal + printed charges must reach the
        // claimed grand total, or the model misread one of them.
        if (intent.charges) {
          const expected = subCents + intent.charges.reduce((a, c) => a + toCents(c), 0);
          const tTol = Math.max(500, Math.round(amountCents * 0.01));
          if (Math.abs(expected - amountCents) > tTol)
            throw new Error(
              `I couldn't read the bill's total reliably (subtotal ${fmtMoney(subCents)} + charges ${fmtMoney(expected - subCents)} ≠ total ${fmtMoney(amountCents)} I read). Nothing logged — try a clearer photo, or type it manually.`
            );
        }
      }
      const weights = new Map<string, number>();
      for (const item of intent.items) {
        const jids =
          item.people === "all"
            ? members.map((m) => m.jid)
            : [...new Set(item.people.map(resolve))];
        for (const j of jids) weights.set(j, (weights.get(j) ?? 0) + toCents(item.amount) / jids.length);
      }
      const itemsSum = intent.items.reduce((a, i) => a + toCents(i.amount), 0);
      if (itemsSum > amountCents + 1)
        throw new Error(
          `The items I read (${fmtMoney(itemsSum)}) add up to more than the bill total (${fmtMoney(amountCents)}) — I likely misread the photo. Check it, or type the expense manually.`
        );
      const parts = [...weights.keys()];
      const shares = weightedShares(amountCents, parts.map((j) => weights.get(j)!));
      const rec = this.ledger.addExpense({
        groupJid: group.jid,
        payers,
        amountCents,
        description: intent.description,
        createdBy: ctx.senderJid,
        split: { participants: parts, mode: "exact", values: shares },
      }, this.actor(ctx));
      const perLine = rec.splits
        .map((s) => `${this.ledger.displayName(s.userJid)} ${fmtMoney(s.shareCents)}`)
        .join(", ");
      return {
        reply:
          `✅ *${intent.description}* — ${fmtMoney(amountCents)}, paid by ${this.ledger.payerBreakdown(rec.payers)}\n` +
          `↳ ${perLine}\n` +
          (intent.breakdown ? `📋 ${intent.breakdown}\n` : "") +
          `_(e${rec.id} · reply "wrong" or "delete e${rec.id}" to fix)_` +
          (ctx.isGroup ? "" : `\n📌 logged to *${group.name}*`),
        txRef: { kind: "expense", id: rec.id },
        amountCents,
      };
    }

    // Value-based splits need named people — values aligned to an implicit
    // "everyone" roster order would assign amounts to the wrong members.
    if (intent.participants === "all" && intent.splitMode !== "equal" && intent.values?.length)
      throw new Error(
        'For exact/share splits, name the people in order, e.g. "900: 500 Ravi, 400 me".'
      );

    let participants: string[];
    if (intent.participants === "all") {
      const excluded = new Set((intent.exclude ?? []).map(resolve));
      participants = members.map((m) => m.jid).filter((j) => !excluded.has(j));
    } else {
      participants = [...new Set(intent.participants.map(resolve))];
    }
    if (participants.length === 0) throw new Error("Nobody left to split with!");

    const amountCents = multi ? multi.amountCents : toCents(intent.amount!);
    if (!multi) payers[0].paidCents = amountCents;
    const values =
      intent.splitMode === "exact"
        ? intent.values?.map(toCents)
        : intent.values;

    const rec = this.ledger.addExpense({
      groupJid: group.jid,
      payers,
      amountCents,
      description: intent.description,
      createdBy: ctx.senderJid,
      split: { participants, mode: intent.splitMode, values },
    }, this.actor(ctx));

    const per = rec.splits[0]?.shareCents ?? 0;
    const uniform = rec.splits.every((s) => Math.abs(s.shareCents - per) <= 1);
    const names = (jids: string[]) => jids.map((j) => this.ledger.displayName(j)).join(", ");
    const splitLine = uniform
      ? `${fmtMoney(Math.round(amountCents / participants.length))}/head × ${participants.length} (${names(participants)})`
      : rec.splits.map((s) => `${this.ledger.displayName(s.userJid)} ${fmtMoney(s.shareCents)}`).join(", ");

    return {
      reply:
        `✅ *${intent.description}* — ${fmtMoney(amountCents)}, paid by ${this.ledger.payerBreakdown(rec.payers)}\n` +
        `↳ ${splitLine}\n` +
        (intent.breakdown ? `📋 ${intent.breakdown}\n` : "") +
        `_(e${rec.id} · reply "wrong" or "delete e${rec.id}" to fix)_` +
        (ctx.isGroup ? "" : `\n📌 logged to *${group.name}*`),
      txRef: { kind: "expense", id: rec.id },
      amountCents,
    };
  }

  private settle(intent: SettleIntent, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(intent.groupName, ctx);
    const from = this.resolve(intent.from || "me", group.jid, ctx);
    const to = this.resolve(intent.to, group.jid, ctx);
    if (from === to) throw new Error("Can't settle with yourself 🙂");
    const amountCents = toCents(intent.amount);
    const id = this.ledger.addSettlement({ groupJid: group.jid, fromJid: from, toJid: to, amountCents, note: intent.note }, this.actor(ctx));
    return {
      reply:
        `🤝 Settled: ${this.ledger.displayName(from)} paid ${this.ledger.displayName(to)} ${fmtMoney(amountCents)} _(s${id})_` +
        (ctx.isGroup ? "" : ` in *${group.name}*`),
      txRef: { kind: "settlement", id },
      amountCents,
    };
  }

  /**
   * Record one settlement per transfer in the computed plan. Amounts are the
   * ledger's own numbers — the caller (LLM or command) supplies none.
   */
  private settleAll(groupName: string | undefined, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(groupName, ctx);
    const plan = this.ledger.settlementPlan(group.jid);
    if (plan.length === 0) return { reply: "✨ Already all settled — nothing to do." };
    const lines: string[] = [];
    let lastId = 0;
    for (const t of plan) {
      lastId = this.ledger.addSettlement({
        groupJid: group.jid,
        fromJid: t.from,
        toJid: t.to,
        amountCents: t.amountCents,
        note: "settle all",
      }, this.actor(ctx));
      lines.push(
        `🤝 ${this.ledger.displayName(t.from)} paid ${this.ledger.displayName(t.to)} ${fmtMoney(t.amountCents)} _(s${lastId})_`
      );
    }
    return {
      reply: `*Settled everything:*\n${lines.join("\n")}\n✨ All square now.`,
      txRef: { kind: "settlement", id: lastId },
    };
  }

  private balance(intent: { groupName?: string }, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(intent.groupName, ctx);
    const balances = this.ledger.balances(group.jid);
    const nonZero = [...balances.entries()].filter(([, v]) => v !== 0);
    if (nonZero.length === 0) return { reply: "✨ All settled up — nobody owes anything." };
    nonZero.sort((a, b) => b[1] - a[1]);
    const lines = nonZero.map(([jid, v]) =>
      v > 0
        ? `🟢 ${this.ledger.displayName(jid)} gets back ${fmtMoney(v)}`
        : `🔴 ${this.ledger.displayName(jid)} owes ${fmtMoney(v)}`
    );
    const plan = this.ledger.settlementPlan(group.jid);
    const planLines = plan.map(
      (t) => `   ${this.ledger.displayName(t.from)} → ${this.ledger.displayName(t.to)}: ${fmtMoney(t.amountCents)}`
    );
    return {
      reply:
        `*Balances — ${group.name}*\n${lines.join("\n")}\n\n*Simplest way to settle:*\n${planLines.join("\n")}`,
    };
  }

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

  private history(limit: number, groupName: string | undefined, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(groupName, ctx);
    const fmtDate = (ts: number) =>
      new Date(ts * 1000).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
    // Unified activity feed: expenses AND settlements, newest first.
    const items = [
      ...this.ledger.history(group.jid, limit).map((e) => ({
        at: e.createdAt,
        line: `💸 ${fmtDate(e.createdAt)} · *${e.description}* ${fmtMoney(e.amountCents)} — paid by ${this.ledger.payerNames(e.payers)} _(e${e.id})_`,
      })),
      ...this.ledger.settlementHistory(group.jid, limit).map((s) => ({
        at: s.createdAt,
        line: `🤝 ${fmtDate(s.createdAt)} · ${this.ledger.displayName(s.fromJid)} paid ${this.ledger.displayName(s.toJid)} ${fmtMoney(s.amountCents)} _(s${s.id})_`,
      })),
    ]
      .sort((a, b) => b.at - a.at)
      .slice(0, limit);
    if (items.length === 0) return { reply: "No activity yet. Try: \"paid 500 for chai, split all\"" };
    return { reply: `*Recent activity — ${group.name}*\n${items.map((i) => i.line).join("\n")}` };
  }

  private undo(groupName: string | undefined, ctx: ExecContext): ExecResult {
    // "undo" while replying to a specific confirmation targets THAT entry.
    if (ctx.replyRef) return this.deleteEntry(undefined, groupName, ctx);
    const group = this.targetGroup(groupName, ctx);
    const rec = this.ledger.undoLastActivity(group.jid, this.actor(ctx));
    if (!rec) return { reply: "Nothing to undo." };
    const what = rec.kind === "settlement" ? "settlement" : "expense";
    return { reply: `🗑️ Removed last ${what}: ${rec.text} ${fmtMoney(rec.amountCents)}` };
  }

  /**
   * Resolve which entry the user means: an explicit ref ("e5", "s3", "#5",
   * bare id) > the confirmation they replied to > a description match.
   */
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

  private resolveEntry(
    ref: string | undefined,
    groupJid: string,
    ctx: ExecContext
  ): { kind: "expense" | "settlement"; id: number; amountCents: number; text: string } {
    const tryGet = (kind: "expense" | "settlement", id: number) => this.ledger.getEntry(kind, id, groupJid);
    if (ref) {
      const m = ref.trim().toLowerCase().match(/^#?([es])?\s?(\d+)$/);
      if (m) {
        const id = Number(m[2]);
        const hit = m[1]
          ? tryGet(m[1] === "e" ? "expense" : "settlement", id)
          : (tryGet("expense", id) ?? tryGet("settlement", id));
        if (hit) return hit;
        throw new Error(`Can't find entry "${ref}" here — say "history" to see refs like e5 / s3.`);
      }
      // free-text: match against expense descriptions
      const matches = this.ledger.findExpensesByDescription(groupJid, ref.trim());
      if (matches.length === 1) {
        return this.ledger.getEntry("expense", matches[0].id, groupJid)!;
      }
      if (matches.length > 1) {
        const list = matches
          .map((e) => `e${e.id} · *${e.description}* ${fmtMoney(e.amountCents)}`)
          .join("\n");
        throw new Error(`Which one? Matches:\n${list}\nSay e.g. "delete e${matches[0].id}".`);
      }
      throw new Error(`Can't find an entry matching "${ref}" — say "history" to see refs like e5 / s3.`);
    }
    if (ctx.replyRef) {
      const hit = tryGet(ctx.replyRef.kind, ctx.replyRef.id);
      if (hit) return hit;
      throw new Error("That entry is already deleted.");
    }
    throw new Error(`Which entry? Reply to its confirmation, or say "history" and use its ref (e5 / s3).`);
  }

  private deleteEntry(ref: string | undefined, groupName: string | undefined, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(groupName, ctx);
    const entry = this.resolveEntry(ref, group.jid, ctx);
    this.ledger.deleteEntry(entry.kind, entry.id, group.jid, this.actor(ctx));
    const tag = (entry.kind === "expense" ? "e" : "s") + entry.id;
    return { reply: `🗑️ Removed ${tag}: ${entry.text} ${fmtMoney(entry.amountCents)}` };
  }

  private editEntry(intent: EditEntryIntent, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(intent.groupName, ctx);
    const entry = this.resolveEntry(intent.ref, group.jid, ctx);
    const resolve = (ref: string) => this.resolve(ref, group.jid, ctx);
    const tag = (entry.kind === "expense" ? "e" : "s") + entry.id;

    // A change to who shares it, or how, means the shares get rebuilt rather
    // than rescaled — see EditEntryIntent for why the two differ.
    const resplit =
      intent.participants !== undefined ||
      intent.splitMode !== undefined ||
      intent.values !== undefined;
    if (
      !intent.amount && !intent.description && !intent.payer && !intent.payers?.length &&
      !resplit && !intent.from && !intent.to
    )
      // Not an error the user needs an ⚠️ for — but it wrote nothing, so it
      // must not be logged as a write either. `error: true` opts out of the
      // write-audit gate in Service.execute (and is pinned by existing
      // tests); `noop: true` is the structural signal callers like tools.ts
      // use to also avoid presenting this to the model as a failed call.
      return {
        reply: 'What should I change it to? e.g. "it was 200", "Ravi paid", or "just me and Anu".',
        error: true,
        noop: true,
      };

    if (entry.kind === "settlement") {
      // Every name is resolved BEFORE the write, so an unknown one aborts the
      // whole edit (as a clarify) rather than half-applying it.
      const fromJid = intent.from ? resolve(intent.from) : undefined;
      const toJid = intent.to ? resolve(intent.to) : undefined;
      const before = this.ledger.getSettlement(entry.id)!;
      if ((fromJid ?? before.fromJid) === (toJid ?? before.toJid))
        throw new Error("Can't settle with yourself 🙂");
      this.ledger.editEntry("settlement", entry.id, group.jid, {
        amountCents: intent.amount ? toCents(intent.amount) : undefined,
        description: intent.description,
        fromJid,
        toJid,
      }, this.actor(ctx));
      const s = this.ledger.getSettlement(entry.id)!;
      return {
        reply: `✏️ Updated ${tag}: ${this.ledger.displayName(s.fromJid)} paid ${this.ledger.displayName(s.toJid)} ${fmtMoney(s.amountCents)}`,
        txRef: { kind: entry.kind, id: entry.id },
        amountCents: s.amountCents,
      };
    }

    let split: SplitSpec | undefined;
    if (resplit) {
      const members = this.roster(group.jid);
      let participants: string[];
      if (intent.participants === "all") {
        const excluded = new Set((intent.exclude ?? []).map(resolve));
        participants = members.map((m) => m.jid).filter((j) => !excluded.has(j));
      } else if (intent.participants) {
        participants = [...new Set(intent.participants.map(resolve))];
      } else {
        // Only the mode/values moved — keep the same people, in stored order.
        participants = this.ledger.getExpense(entry.id)!.splits.map((s) => s.userJid);
      }
      if (participants.length === 0) throw new Error("Nobody left to split with!");
      const mode = intent.splitMode ?? "equal";
      split = {
        participants,
        mode,
        values: mode === "exact" ? intent.values?.map(toCents) : intent.values,
      };
    }

    const rec0 = this.ledger.getExpense(entry.id)!;
    // Use the EFFECTIVE new amount (stated correction if any, else the
    // current one) for a stated payer's paidCents — not the pre-edit amount,
    // or a combined payer+amount edit fails the Σpaid=amount invariant.
    const newAmount = intent.amount ? toCents(intent.amount) : rec0.amountCents;

    // Compose a stated payer/payers with a stated amount correctly: whichever
    // payer set the user names must end up owing the NEW total. Order matters
    // here — `intent.payer`/`intent.payers` must be checked before the
    // amount-only branch, or a stated amount alongside a stated payer would
    // change the total but silently leave the OLD payer set in place.
    let payers: PayerSpec[] | undefined;
    if (intent.payers?.length) {
      payers = this.resolvePayers(
        intent.payers,
        intent.amount ?? rec0.amountCents / 100,
        group.jid,
        ctx
      ).payers;
    } else if (intent.payer) {
      payers = [{ userJid: resolve(intent.payer), paidCents: newAmount }];
    } else if (intent.amount) {
      // The total moved but nobody said who paid what now. Fine for a single
      // payer (they obviously paid the new total); with several payers we'd
      // be guessing who covers the delta, so refuse instead of inventing it.
      if (rec0.payers.length === 1) {
        payers = [{ userJid: rec0.payers[0].userJid, paidCents: newAmount }];
      } else {
        throw new Error(
          `${tag} has ${rec0.payers.length} payers — tell me what each paid now, e.g. "${this.ledger.displayName(rec0.payers[0].userJid)} 1187, ${this.ledger.displayName(rec0.payers[1].userJid)} 670".`
        );
      }
    }

    this.ledger.editEntry("expense", entry.id, group.jid, {
      amountCents: intent.amount ? toCents(intent.amount) : undefined,
      description: intent.description,
      payers,
      split,
    }, this.actor(ctx));

    // Show the resulting split in full: the bot claiming a change it didn't
    // make is exactly what this reply exists to make impossible.
    const rec = this.ledger.getExpense(entry.id)!;
    const perLine = rec.splits
      .map((s) => `${this.ledger.displayName(s.userJid)} ${fmtMoney(s.shareCents)}`)
      .join(", ");
    return {
      reply:
        `✏️ Updated ${tag}: *${rec.description}* — ${fmtMoney(rec.amountCents)}, paid by ${this.ledger.payerBreakdown(rec.payers)}\n` +
        `↳ ${perLine}`,
      txRef: { kind: entry.kind, id: entry.id },
      amountCents: rec.amountCents,
    };
  }

  private stats(groupName: string | undefined, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(groupName, ctx);
    const total = this.ledger.totalSpent(group.jid);
    const n = this.ledger.history(group.jid, 1000).length;
    return {
      reply: `*${group.name}* — ${n} expense${n === 1 ? "" : "s"}, ${fmtMoney(total)} total spend.`,
    };
  }

  private remind(groupName: string | undefined, ctx: ExecContext): ExecResult {
    const group = this.targetGroup(groupName, ctx);
    const plan = this.ledger.settlementPlan(group.jid);
    if (plan.length === 0) return { reply: "✨ All settled — nothing to remind anyone about." };
    const lines = plan.map(
      (t) => `• ${this.ledger.displayName(t.from)} → ${this.ledger.displayName(t.to)}: ${fmtMoney(t.amountCents)}`
    );
    const text = `🔔 *Gentle reminder — pending dues:*\n${lines.join("\n")}\n_Say "I paid <name> <amount>" once done._`;
    if (ctx.isGroup) return { reply: text };
    return { reply: reminderPostedLine(group.name), toGroup: { jid: group.jid, name: group.name, text } };
  }

  private overall(ctx: ExecContext): ExecResult {
    const positions = this.ledger.overallPosition(ctx.senderJid);
    if (positions.length === 0) return { reply: "✨ You're all square everywhere." };
    let net = 0;
    const lines = positions.map((p) => {
      net += p.net;
      return p.net > 0
        ? `🟢 *${p.group.name}*: you get back ${fmtMoney(p.net)}`
        : `🔴 *${p.group.name}*: you owe ${fmtMoney(p.net)}`;
    });
    const netLine =
      net === 0
        ? "Net: even overall."
        : net > 0
          ? `Net: *you're owed ${fmtMoney(net)}* overall.`
          : `Net: *you owe ${fmtMoney(net)}* overall.`;
    return { reply: `*Your money, everywhere:*\n${lines.join("\n")}\n\n${netLine}` };
  }
}

export function helpText(isGroup: boolean): string {
  const base = `👋 I'm *${config.botName}* — I keep track of who owes what.

${isGroup ? `*Mention me* (@${config.botName} or reply to me), then talk normally:` : `Just talk to me normally:`}
• "paid 1200 for dinner, split between me, Ravi and Anu"
• "add 3000 hotel, split all"
• "Ravi paid 800 for cabs, everyone except Anu"
• "I paid Ravi 500" _(records a settlement)_
• "balance" · "history" · "undo" · "total"
• "changes" — who changed what, and when
• Tricky ones (bill photos, uneven splits) get a draft first — reply *yes* to record
• "note e5: paid by card" — or reply to my confirmation with a photo
• "dashboard" — live web ledger link
• "call me <name>" to set your name

Commands work too: /add 500 lunch · /paid Ravi 300 · /balance · /help`;
  const dm = `

In DM you can also ask:
• "what do I owe overall?" — across all groups
• "balance in Goa Trip" · "add 500 chai to Goa Trip, me and Ravi"
• "remind everyone in Flat 402"`;
  return isGroup ? base : base + dm;
}
