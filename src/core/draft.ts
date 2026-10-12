import { config } from "../config.js";
import { fmtMoney, type ActivityRow, type ExpenseSnap, type SettlementSnap } from "./ledger.js";
import { editDetail } from "./activity.js";
import type { Intent } from "./intents.js";

const toCents = (n: number) => Math.round(n * 100);

/**
 * Σ of a multi-payer intent's payer amounts, in cents — summed as integers
 * so this is not the one place in the codebase that adds money as floats.
 * undefined when the intent has no `payers` (or isn't a type that can).
 */
export function payersTotalCents(intent: Intent): number | undefined {
  if ((intent.type !== "add_expense" && intent.type !== "edit_entry") || !intent.payers?.length) return undefined;
  return intent.payers.reduce((a, p) => a + toCents(p.amount), 0);
}

/** The money figure a write carries, if any — what the safety brakes act on. */
export function amountOf(intent: Intent): number | undefined {
  switch (intent.type) {
    case "add_expense":
    case "edit_entry": {
      // The effective total: what was stated, else what the payers add up to.
      // Reading intent.amount alone would leave both brakes below silently
      // skipped whenever the total is derived from `payers`.
      const derivedCents = payersTotalCents(intent);
      return intent.amount ?? (derivedCents !== undefined ? derivedCents / 100 : undefined);
    }
    case "settle":
      return intent.amount;
    default:
      // settle_all carries no amount by design: its transfers are computed from
      // the ledger, never supplied by the model, so there is nothing to vet.
      return undefined;
  }
}

/**
 * Every money figure the sender's own message actually states, with Indian
 * shorthand expanded ("1.2k" → 1200, "5cr" → 5,00,00,000), counted by how
 * many times each value appears. Occurrence counts — not mere membership —
 * matter: one stated "400" must license exactly one payer entry of 400, not
 * an unbounded number of them (see `license` below).
 */
export function statedAmounts(text: string): Map<number, number> {
  const out = new Map<number, number>();
  const bump = (n: number) => out.set(n, (out.get(n) ?? 0) + 1);
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(cr(?:ore)?s?|lakhs?|lacs?|[klm])?/gi)) {
    const base = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(base)) continue;
    bump(base);
    const suffix = (m[2] ?? "").toLowerCase();
    if (suffix.startsWith("cr")) bump(base * 1e7);
    else if (suffix.startsWith("la") || suffix === "l") bump(base * 1e5); // lakh/lac/l
    else if (suffix === "k") bump(base * 1e3);
    else if (suffix === "m") bump(base * 1e6);
  }
  return out;
}

/** Consume one occurrence of `n` from `counts` (in place); false if none remain. */
export function license(counts: Map<number, number>, n: number): boolean {
  const c = counts.get(n) ?? 0;
  if (c <= 0) return false;
  counts.set(n, c - 1);
  return true;
}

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
        // A total equal to the (each individually licensed) payers' sum is
        // licensed by arithmetic — but only for 2+ payers: with one payer the
        // total and that payer's amount are the same number, so one stated
        // figure would license both claims.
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

/** "Split equally" only when every share is identical; otherwise each person's exact share. */
function splitLine(a: ExpenseSnap, nameOf: (j: string) => string): string {
  const per = a.splits[0]?.shareCents ?? 0;
  return a.splits.every((s) => s.shareCents === per)
    ? `Split equally: ${a.splits.map((s) => nameOf(s.jid)).join(", ")} (${fmtMoney(per)} each)`
    : `Split: ${a.splits.map((s) => `${nameOf(s.jid)} ${fmtMoney(s.shareCents)}`).join(" · ")}`;
}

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
      lines.push(splitLine(a, nameOf));
    } else if (row.action === "settle" && isSettlement(row.after)) {
      lines.push(`🤝 ${nameOf(row.after.fromJid)} → ${nameOf(row.after.toJid)} ${fmtMoney(row.after.amountCents)}`);
    } else if (row.action === "edit") {
      lines.push(`✏️ *${ref}*${editDetail(row.before, row.after, nameOf)}`);
      if (isExpense(row.after)) lines.push(splitLine(row.after, nameOf));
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