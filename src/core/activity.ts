/**
 * Turns activity_log rows into the one-line WhatsApp text used everywhere a
 * change is shown: the group note for DM changes, the `changes` reply and the
 * web ledger. One formatter, so the three can never word a change differently.
 */
import { fmtMoney, type ActivityRow, type AttachmentSnap, type ExpenseSnap, type SettlementSnap } from "./ledger.js";

export type NameOf = (jid: string) => string;

const isExpense = (s: unknown): s is ExpenseSnap => !!s && typeof s === "object" && "description" in s;
const isAttachment = (s: unknown): s is AttachmentSnap => !!s && typeof s === "object" && "attachmentId" in s;
const quoted = (t?: string) => (t ? ` · “${t}”` : "");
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
export function editDetail(b: unknown, a: unknown, nameOf: NameOf): string {
  if (isExpense(b) && isExpense(a)) {
    const parts: string[] = [];
    if (b.amountCents !== a.amountCents) parts.push(`${fmtMoney(b.amountCents)} → ${fmtMoney(a.amountCents)}`);
    if (b.description !== a.description) parts.push(`"${b.description}" → "${a.description}"`);
    const payers = (s: ExpenseSnap) => s.payers.map((p) => nameOf(p.jid)).join(" + ");
    if (payers(b) !== payers(a)) parts.push(`paid by ${payers(b)} → ${payers(a)}`);
    const amountSame = b.amountCents === a.amountCents;
    const paid = (s: ExpenseSnap) => s.payers.map((p) => `${nameOf(p.jid)} ${fmtMoney(p.paidCents)}`).join(" + ");
    if (amountSame && payers(b) === payers(a) && paid(b) !== paid(a))
      parts.push(`paid ${paid(b)} → ${paid(a)}`);
    const who = (s: ExpenseSnap) => s.splits.map((x) => nameOf(x.jid)).sort().join(", ");
    if (who(b) !== who(a)) parts.push(`now split ${who(a)}`);
    const shares = (s: ExpenseSnap) =>
      s.splits.map((x) => `${nameOf(x.jid)} ${fmtMoney(x.shareCents)}`).sort().join(", ");
    if (amountSame && who(b) === who(a) && shares(b) !== shares(a)) parts.push(`shares now ${shares(a)}`);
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
    default:
      return `${(row as ActivityRow).action} ${refOf(row)}`.trim();
  }
}

/** History-view line: when, who, from where, then the change. */
export function describeActivityWithMeta(row: ActivityRow, nameOf: NameOf): string {
  return `${fmtDay(row.at)} · ${nameOf(row.actorJid)}${row.via === "dm" ? " (DM)" : ""} ${describeActivity(row, nameOf)}`;
}

export interface GroupNote {
  groupJid: string;
  text: string;
  /**
   * Set when the note covers one entry that still exists, so replying "wrong"
   * to it targets that entry — or one added photo/note, so "wrong" removes
   * only that attachment (txId is then the attachment's id).
   */
  anchor?: { kind: "expense" | "settlement" | "attachment"; txId: number };
}

/** One note per affected group for the changes a sender made from a DM. */
export function groupNotes(rows: ActivityRow[], nameOf: NameOf, actorName: string): GroupNote[] {
  const byGroup = new Map<string, ActivityRow[]>();
  for (const r of rows) byGroup.set(r.groupJid, [...(byGroup.get(r.groupJid) ?? []), r]);
  return [...byGroup].map(([groupJid, rs]) => {
    const only = rs.length === 1 ? rs[0] : undefined;
    const live = only && ["add", "settle", "edit"].includes(only.action) && only.kind && only.txId !== undefined;
    const attached = only && only.action === "attach" && isAttachment(only.after) ? only.after : undefined;
    return {
      groupJid,
      text: `📝 *${actorName}* (via DM):\n${rs.map((r) => describeActivity(r, nameOf)).join("\n")}`,
      anchor: attached
        ? { kind: "attachment" as const, txId: attached.attachmentId }
        : live
        ? { kind: only!.kind!, txId: only!.txId! }
        : undefined,
    };
  });
}
