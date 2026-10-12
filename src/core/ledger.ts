import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { equalShares, weightedShares, simplifyDebts, type Transfer } from "./simplify.js";
import { config } from "../config.js";

export interface SplitSpec {
  /** JIDs participating in the split. */
  participants: string[];
  /** How to divide. */
  mode: "equal" | "exact" | "shares" | "percent";
  /** For exact: amounts in cents aligned with participants. For shares/percent: weights. */
  values?: number[];
}

export interface PayerSpec {
  userJid: string;
  paidCents: number;
}

export interface ExpenseRecord {
  id: number;
  payers: PayerSpec[];
  amountCents: number;
  description: string;
  createdAt: number;
  splits: { userJid: string; shareCents: number }[];
}

export function fmtMoney(cents: number, cur = config.currency): string {
  const v = Math.abs(cents) / 100;
  const s = Number.isInteger(v) ? v.toLocaleString("en-IN") : v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${cur}${s}`;
}

/**
 * Divide an amount into integer shares per the split spec. Always sums exactly
 * to the total. Shared by the initial split and by any later re-split, so the
 * two can never drift apart.
 */
function computeShares(amountCents: number, split: SplitSpec): number[] {
  const { participants, mode, values } = split;
  if (participants.length === 0) throw new Error("No participants for split");
  switch (mode) {
    case "equal":
      return equalShares(amountCents, participants.length);
    case "exact": {
      if (!values || values.length !== participants.length)
        throw new Error("Exact split needs an amount per participant");
      const sum = values.reduce((a, b) => a + b, 0);
      if (sum !== amountCents)
        throw new Error(`Exact shares sum to ${sum / 100} but the expense is ${amountCents / 100}`);
      return values;
    }
    case "shares":
    case "percent":
      if (!values || values.length !== participants.length)
        throw new Error("Weighted split needs a weight per participant");
      return weightedShares(amountCents, values);
  }
}

export interface Actor { jid: string; via: "group" | "dm" }
export interface ExpenseSnap {
  description: string; amountCents: number;
  payers: { jid: string; paidCents: number }[];
  splits: { jid: string; shareCents: number }[];
}
export interface SettlementSnap { fromJid: string; toJid: string; amountCents: number; note?: string }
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

export interface ActivityRow {
  id: number; groupJid: string; actorJid: string; via: "group" | "dm";
  action: ActivityAction; kind?: EntryKind; txId?: number;
  before?: Snap; after?: Snap;
  at: number; // unix seconds
}

interface ActivityDbRow {
  id: number; group_jid: string; actor_jid: string; via: "group" | "dm"; action: ActivityAction;
  kind: EntryKind | null; tx_id: number | null;
  before_json: string | null; after_json: string | null; at: number;
}

/** A snapshot that won't parse reads back as undefined — history must never crash a reply. */
function parseSnap(json: string | null): Snap | undefined {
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

export class Ledger {
  constructor(private db: Database.Database) {}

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
    entry?: { kind: EntryKind; id: number },
    before?: Snap,
    after?: Snap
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

  upsertUser(jid: string, pushName?: string) {
    this.db
      .prepare(
        `INSERT INTO users (jid, push_name) VALUES (?, ?)
         ON CONFLICT(jid) DO UPDATE SET push_name = COALESCE(excluded.push_name, users.push_name)`
      )
      .run(jid, pushName ?? null);
  }

  setAlias(jid: string, alias: string) {
    this.upsertUser(jid);
    this.db.prepare(`UPDATE users SET alias = ? WHERE jid = ?`).run(alias, jid);
  }

  /** Remember that "nickname" means this member in this group (learned from chat). */
  learnNickname(groupJid: string, nickname: string, userJid: string) {
    const key = nickname.trim().toLowerCase();
    if (!key) return;
    this.db
      .prepare(
        `INSERT INTO nicknames (group_jid, nickname, user_jid) VALUES (?, ?, ?)
         ON CONFLICT(group_jid, nickname) DO UPDATE SET user_jid = excluded.user_jid`
      )
      .run(groupJid, key, userJid);
  }

  nicknames(groupJid: string): { nickname: string; jid: string }[] {
    return this.db
      .prepare(`SELECT nickname, user_jid AS jid FROM nicknames WHERE group_jid = ?`)
      .all(groupJid) as { nickname: string; jid: string }[];
  }

  upsertGroup(jid: string, name?: string) {
    this.db
      .prepare(
        `INSERT INTO groups (jid, name) VALUES (?, ?)
         ON CONFLICT(jid) DO UPDATE SET name = COALESCE(excluded.name, groups.name)`
      )
      .run(jid, name ?? null);
  }

  syncMembers(groupJid: string, memberJids: string[]) {
    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE memberships SET active = 0 WHERE group_jid = ?`).run(groupJid);
      const stmt = this.db.prepare(
        `INSERT INTO memberships (group_jid, user_jid, active) VALUES (?, ?, 1)
         ON CONFLICT(group_jid, user_jid) DO UPDATE SET active = 1`
      );
      for (const m of memberJids) {
        this.upsertUser(m);
        stmt.run(groupJid, m);
      }
    });
    tx();
  }

  members(groupJid: string): { jid: string; name: string }[] {
    const rows = this.db
      .prepare(
        `SELECT u.jid, COALESCE(u.alias, u.push_name, u.jid) AS name
         FROM memberships m JOIN users u ON u.jid = m.user_jid
         WHERE m.group_jid = ? AND m.active = 1`
      )
      .all(groupJid) as { jid: string; name: string }[];
    // Members who never messaged have no push_name — show "+91…" not a raw JID.
    return rows.map((r) =>
      r.name.includes("@") ? { ...r, name: "+" + r.name.split("@")[0].split(":")[0] } : r
    );
  }

  /** Raw name sources per member — for debugging where names come from. */
  rosterDetails(groupJid: string): { jid: string; pushName: string | null; alias: string | null }[] {
    return this.db
      .prepare(
        `SELECT u.jid, u.push_name AS pushName, u.alias
         FROM memberships m JOIN users u ON u.jid = m.user_jid
         WHERE m.group_jid = ? AND m.active = 1`
      )
      .all(groupJid) as { jid: string; pushName: string | null; alias: string | null }[];
  }

  /** Currently stored push name (null if the user never messaged). */
  pushNameOf(jid: string): string | null {
    const row = this.db.prepare(`SELECT push_name AS n FROM users WHERE jid = ?`).get(jid) as
      | { n: string | null }
      | undefined;
    return row?.n ?? null;
  }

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

  /** Groups a user belongs to (active). */
  groupsOf(userJid: string): { jid: string; name: string }[] {
    return this.db
      .prepare(
        `SELECT g.jid, COALESCE(g.name, g.jid) AS name
         FROM memberships m JOIN groups g ON g.jid = m.group_jid
         WHERE m.user_jid = ? AND m.active = 1`
      )
      .all(userJid) as { jid: string; name: string }[];
  }

  displayName(jid: string): string {
    const row = this.db
      .prepare(`SELECT COALESCE(alias, push_name) AS name FROM users WHERE jid = ?`)
      .get(jid) as { name: string | null } | undefined;
    return row?.name ?? "+" + jid.split("@")[0].split(":")[0];
  }

  /** "Snehith", "Snehith & Arjun", "Snehith +2 others" — for lists and history. */
  payerNames(payers: PayerSpec[]): string {
    const names = payers.map((p) => this.displayName(p.userJid));
    if (names.length === 0) return "someone";
    if (names.length === 1) return names[0];
    if (names.length === 2) return `${names[0]} & ${names[1]}`;
    return `${names[0]} +${names.length - 1} others`;
  }

  /** "Snehith ₹1,087 + Arjun ₹670" — for confirmations. One payer: just the name. */
  payerBreakdown(payers: PayerSpec[]): string {
    if (payers.length <= 1) return this.payerNames(payers);
    return payers
      .map((p) => `${this.displayName(p.userJid)} ${fmtMoney(p.paidCents)}`)
      .join(" + ");
  }

  addExpense(opts: {
    groupJid: string;
    payers: PayerSpec[];
    amountCents: number;
    description: string;
    createdBy: string;
    split: SplitSpec;
  }, by: Actor): ExpenseRecord {
    if (opts.payers.length === 0) throw new Error("An expense needs at least one payer");
    if (opts.payers.some((p) => p.paidCents <= 0)) throw new Error("Every payer must have paid something");
    const paid = opts.payers.reduce((a, p) => a + p.paidCents, 0);
    if (paid !== opts.amountCents)
      throw new Error(`Payments add up to ${paid / 100} but the expense is ${opts.amountCents / 100}`);
    const { participants } = opts.split;
    const shares = computeShares(opts.amountCents, opts.split);
    const tx = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO expenses (group_jid, amount_cents, description, created_by)
           VALUES (?, ?, ?, ?)`
        )
        .run(opts.groupJid, opts.amountCents, opts.description, opts.createdBy);
      const id = Number(info.lastInsertRowid);
      const payStmt = this.db.prepare(
        `INSERT INTO expense_payers (expense_id, user_jid, paid_cents) VALUES (?, ?, ?)`
      );
      for (const p of opts.payers) payStmt.run(id, p.userJid, p.paidCents);
      const stmt = this.db.prepare(
        `INSERT INTO expense_splits (expense_id, user_jid, share_cents) VALUES (?, ?, ?)`
      );
      participants.forEach((p, i) => stmt.run(id, p, shares[i]));
      this.record(opts.groupJid, by, "add", { kind: "expense", id }, undefined, this.snapshot("expense", id));
      return id;
    });
    const id = tx();
    return this.getExpense(id)!;
  }

  getExpense(id: number): ExpenseRecord | undefined {
    const e = this.db
      .prepare(
        `SELECT id, amount_cents, description, created_at
         FROM expenses WHERE id = ? AND deleted = 0`
      )
      .get(id) as
      | { id: number; amount_cents: number; description: string; created_at: number }
      | undefined;
    if (!e) return undefined;
    const payers = this.db
      .prepare(
        `SELECT user_jid, paid_cents FROM expense_payers WHERE expense_id = ? ORDER BY paid_cents DESC`
      )
      .all(id) as { user_jid: string; paid_cents: number }[];
    const splits = this.db
      .prepare(`SELECT user_jid, share_cents FROM expense_splits WHERE expense_id = ?`)
      .all(id) as { user_jid: string; share_cents: number }[];
    return {
      id: e.id,
      payers: payers.map((p) => ({ userJid: p.user_jid, paidCents: p.paid_cents })),
      amountCents: e.amount_cents,
      description: e.description,
      createdAt: e.created_at,
      splits: splits.map((s) => ({ userJid: s.user_jid, shareCents: s.share_cents })),
    };
  }

  /** Soft-delete the most recent expense in a group. Returns it, or undefined. */
  undoLastExpense(groupJid: string, by: Actor): ExpenseRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id FROM expenses WHERE group_jid = ? AND deleted = 0 ORDER BY id DESC LIMIT 1`
      )
      .get(groupJid) as { id: number } | undefined;
    if (!row) return undefined;
    const rec = this.getExpense(row.id);
    this.db.transaction(() => {
      const before = this.snapshot("expense", row.id);
      this.db.prepare(`UPDATE expenses SET deleted = 1 WHERE id = ?`).run(row.id);
      this.record(groupJid, by, "undo", { kind: "expense", id: row.id }, before);
    })();
    return rec;
  }

  /**
   * Soft-delete the most recent activity (expense OR settlement, whichever is
   * newer). Returns a human-readable description of what was removed.
   */
  undoLastActivity(
    groupJid: string,
    by: Actor
  ): { kind: "expense" | "settlement"; text: string; amountCents: number } | undefined {
    const exp = this.db
      .prepare(
        `SELECT id, created_at AS at FROM expenses WHERE group_jid = ? AND deleted = 0 ORDER BY id DESC LIMIT 1`
      )
      .get(groupJid) as { id: number; at: number } | undefined;
    const set = this.db
      .prepare(
        `SELECT id, created_at AS at FROM settlements WHERE group_jid = ? AND deleted = 0 ORDER BY id DESC LIMIT 1`
      )
      .get(groupJid) as { id: number; at: number } | undefined;
    if (!exp && !set) return undefined;
    const useSettlement = !!set && (!exp || set.at >= exp.at);
    if (useSettlement) {
      const s = this.db
        .prepare(`SELECT from_jid AS f, to_jid AS t, amount_cents AS a FROM settlements WHERE id = ?`)
        .get(set!.id) as { f: string; t: string; a: number };
      this.db.transaction(() => {
        const before = this.snapshot("settlement", set!.id);
        this.db.prepare(`UPDATE settlements SET deleted = 1 WHERE id = ?`).run(set!.id);
        this.record(groupJid, by, "undo", { kind: "settlement", id: set!.id }, before);
      })();
      return {
        kind: "settlement",
        text: `${this.displayName(s.f)} paid ${this.displayName(s.t)}`,
        amountCents: s.a,
      };
    }
    const rec = this.undoLastExpense(groupJid, by)!;
    return { kind: "expense", text: `*${rec.description}*`, amountCents: rec.amountCents };
  }

  addSettlement(opts: {
    groupJid: string;
    fromJid: string;
    toJid: string;
    amountCents: number;
    note?: string;
  }, by: Actor): number {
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
  }

  getSettlement(
    id: number
  ): { id: number; groupJid: string; fromJid: string; toJid: string; amountCents: number; deleted: number } | undefined {
    return this.db
      .prepare(
        `SELECT id, group_jid AS groupJid, from_jid AS fromJid, to_jid AS toJid,
                amount_cents AS amountCents, deleted FROM settlements WHERE id = ?`
      )
      .get(id) as ReturnType<Ledger["getSettlement"]>;
  }

  /** The group an entry belongs to (deleted or not), or undefined if no such entry. */
  entryGroup(kind: "expense" | "settlement", id: number): string | undefined {
    const table = kind === "expense" ? "expenses" : "settlements";
    const row = this.db.prepare(`SELECT group_jid AS g FROM ${table} WHERE id = ?`).get(id) as
      | { g: string }
      | undefined;
    return row?.g;
  }

  /** A live (non-deleted) entry of either kind, verified to belong to the group. */
  getEntry(
    kind: "expense" | "settlement",
    id: number,
    groupJid: string
  ): { kind: "expense" | "settlement"; id: number; amountCents: number; text: string } | undefined {
    if (kind === "expense") {
      const e = this.getExpense(id);
      const row = this.db.prepare(`SELECT group_jid AS g, deleted AS d FROM expenses WHERE id = ?`).get(id) as
        | { g: string; d: number }
        | undefined;
      if (!e || !row || row.g !== groupJid || row.d) return undefined;
      return {
        kind,
        id,
        amountCents: e.amountCents,
        text: `*${e.description}* (paid by ${this.payerNames(e.payers)})`,
      };
    }
    const s = this.getSettlement(id);
    if (!s || s.groupJid !== groupJid || s.deleted) return undefined;
    return {
      kind,
      id,
      amountCents: s.amountCents,
      text: `${this.displayName(s.fromJid)} paid ${this.displayName(s.toJid)}`,
    };
  }

  deleteEntry(kind: "expense" | "settlement", id: number, groupJid: string, by: Actor): boolean {
    if (!this.getEntry(kind, id, groupJid)) return false;
    const table = kind === "expense" ? "expenses" : "settlements";
    this.db.transaction(() => {
      const before = this.snapshot(kind, id);
      this.db.prepare(`UPDATE ${table} SET deleted = 1 WHERE id = ?`).run(id);
      this.record(groupJid, by, "delete", { kind, id }, before);
    })();
    return true;
  }

  /**
   * Correct an entry. Expense amount changes rescale every split
   * proportionally (rounding drift goes to the largest share).
   */
  editEntry(
    kind: "expense" | "settlement",
    id: number,
    groupJid: string,
    changes: {
      amountCents?: number;
      description?: string;
      /** Expenses: who paid. */
      payers?: PayerSpec[];
      /** Expenses: recompute shares from scratch, instead of rescaling them. */
      split?: SplitSpec;
      /** Settlements: who paid / who received. */
      fromJid?: string;
      toJid?: string;
    },
    by: Actor
  ): boolean {
    const entry = this.getEntry(kind, id, groupJid);
    if (!entry) return false;
    const tx = this.db.transaction(() => {
      const before = this.snapshot(kind, id);
      if (kind === "expense") {
        if (changes.description)
          this.db.prepare(`UPDATE expenses SET description = ? WHERE id = ?`).run(changes.description, id);

        const amountCents = changes.amountCents ?? entry.amountCents;
        if (changes.payers) {
          if (changes.payers.length === 0) throw new Error("An expense needs at least one payer");
          if (changes.payers.some((p) => p.paidCents <= 0))
            throw new Error("Every payer must have paid something");
          const paid = changes.payers.reduce((a, p) => a + p.paidCents, 0);
          if (paid !== amountCents)
            throw new Error(`Payments add up to ${paid / 100} but the expense is ${amountCents / 100}`);
          this.db.prepare(`DELETE FROM expense_payers WHERE expense_id = ?`).run(id);
          const ins = this.db.prepare(
            `INSERT INTO expense_payers (expense_id, user_jid, paid_cents) VALUES (?, ?, ?)`
          );
          for (const p of changes.payers) ins.run(id, p.userJid, p.paidCents);
        } else if (changes.amountCents && changes.amountCents !== entry.amountCents) {
          // Amount-only correction → preserve whatever ratio is already there,
          // same shape as the split rescale below. For a single payer this
          // just sets them to the new total (the pre-migration behaviour).
          const payers = this.db
            .prepare(`SELECT user_jid AS u, paid_cents AS c FROM expense_payers WHERE expense_id = ?`)
            .all(id) as { u: string; c: number }[];
          const factor = changes.amountCents / entry.amountCents;
          const scaled = payers.map((p) => ({ u: p.u, c: Math.round(p.c * factor) }));
          const drift = changes.amountCents - scaled.reduce((a, p) => a + p.c, 0);
          scaled.sort((a, b) => b.c - a.c)[0].c += drift; // keep the sum exact
          // A payer's row must never end up at zero or below — addExpense
          // already requires every payer to have paid something positive,
          // so the rescale can't quietly create a payer who paid nothing.
          if (scaled.some((p) => p.c <= 0))
            throw new Error(
              `${fmtMoney(changes.amountCents)} is too small to divide across ${scaled.length} payers — delete it and re-add with the right amounts.`
            );
          const upd = this.db.prepare(`UPDATE expense_payers SET paid_cents = ? WHERE expense_id = ? AND user_jid = ?`);
          for (const p of scaled) upd.run(p.c, id, p.u);
        }
        if (changes.split) {
          // Who shares it changed → the old shares mean nothing. Rebuild them
          // through the same math the original split used.
          const shares = computeShares(amountCents, changes.split);
          this.db.prepare(`DELETE FROM expense_splits WHERE expense_id = ?`).run(id);
          const ins = this.db.prepare(
            `INSERT INTO expense_splits (expense_id, user_jid, share_cents) VALUES (?, ?, ?)`
          );
          changes.split.participants.forEach((p, i) => ins.run(id, p, shares[i]));
        } else if (changes.amountCents && changes.amountCents !== entry.amountCents) {
          // Amount-only correction → preserve whatever ratio is already there.
          const splits = this.db
            .prepare(`SELECT user_jid AS u, share_cents AS c FROM expense_splits WHERE expense_id = ?`)
            .all(id) as { u: string; c: number }[];
          const factor = changes.amountCents / entry.amountCents;
          const scaled = splits.map((s) => ({ u: s.u, c: Math.round(s.c * factor) }));
          const drift = changes.amountCents - scaled.reduce((a, s) => a + s.c, 0);
          scaled.sort((a, b) => b.c - a.c)[0].c += drift; // keep the sum exact
          // A share may legitimately be zero (equalShares itself produces
          // zeros when the total is smaller than the participant count) —
          // only a NEGATIVE share is nonsense money.
          if (scaled.some((s) => s.c < 0))
            throw new Error(
              `${fmtMoney(changes.amountCents)} is too small to divide across ${scaled.length} people — delete it and re-add with the right amounts.`
            );
          const upd = this.db.prepare(`UPDATE expense_splits SET share_cents = ? WHERE expense_id = ? AND user_jid = ?`);
          for (const s of scaled) upd.run(s.c, id, s.u);
        }
        if (changes.amountCents)
          this.db.prepare(`UPDATE expenses SET amount_cents = ? WHERE id = ?`).run(changes.amountCents, id);
      } else {
        if (changes.amountCents)
          this.db.prepare(`UPDATE settlements SET amount_cents = ? WHERE id = ?`).run(changes.amountCents, id);
        if (changes.description)
          this.db.prepare(`UPDATE settlements SET note = ? WHERE id = ?`).run(changes.description, id);
        if (changes.fromJid)
          this.db.prepare(`UPDATE settlements SET from_jid = ? WHERE id = ?`).run(changes.fromJid, id);
        if (changes.toJid)
          this.db.prepare(`UPDATE settlements SET to_jid = ? WHERE id = ?`).run(changes.toJid, id);
      }
      const after = this.snapshot(kind, id);
      // An edit that left everything as it was is not a change worth recording.
      if (JSON.stringify(before) !== JSON.stringify(after))
        this.record(groupJid, by, "edit", { kind, id }, before, after);
    });
    tx();
    return true;
  }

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

  /** Map a bot confirmation message to the entry it confirms (survives restarts). */
  rememberMessageRef(msgId: string, groupJid: string, kind: EntryKind | "attachment", txId: number) {
    this.db
      .prepare(
        `INSERT INTO message_refs (msg_id, group_jid, kind, tx_id) VALUES (?, ?, ?, ?)
         ON CONFLICT(msg_id) DO NOTHING`
      )
      .run(msgId, groupJid, kind, txId);
  }

  lookupMessageRef(msgId: string): { groupJid: string; kind: EntryKind | "attachment"; txId: number } | undefined {
    return this.db
      .prepare(`SELECT group_jid AS groupJid, kind, tx_id AS txId FROM message_refs WHERE msg_id = ?`)
      .get(msgId) as ReturnType<Ledger["lookupMessageRef"]>;
  }

  /** Stable web-ledger link token for a group (capability URL). */
  getOrCreateWebToken(groupJid: string): string {
    const row = this.db.prepare(`SELECT token FROM web_tokens WHERE group_jid = ?`).get(groupJid) as
      | { token: string }
      | undefined;
    if (row) return row.token;
    const token = randomBytes(16).toString("base64url");
    this.db.prepare(`INSERT INTO web_tokens (group_jid, token) VALUES (?, ?)`).run(groupJid, token);
    return token;
  }

  /** Invalidate the old link and mint a new one. */
  rotateWebToken(groupJid: string, by: Actor): string {
    return this.db.transaction(() => {
      this.db.prepare(`DELETE FROM web_tokens WHERE group_jid = ?`).run(groupJid);
      const token = this.getOrCreateWebToken(groupJid);
      this.record(groupJid, by, "link_rotate");
      return token;
    })();
  }

  groupByToken(token: string): { jid: string; name: string } | undefined {
    return this.db
      .prepare(
        `SELECT g.jid, COALESCE(g.name, g.jid) AS name
         FROM web_tokens t JOIN groups g ON g.jid = t.group_jid WHERE t.token = ?`
      )
      .get(token) as { jid: string; name: string } | undefined;
  }

  /** Recent live expenses whose description matches free text (for "delete the dinner one"). */
  findExpensesByDescription(groupJid: string, q: string): ExpenseRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM expenses WHERE group_jid = ? AND deleted = 0 AND LOWER(description) LIKE ?
         ORDER BY id DESC LIMIT 5`
      )
      .all(groupJid, `%${q.toLowerCase()}%`) as { id: number }[];
    return rows.map((r) => this.getExpense(r.id)!).filter(Boolean);
  }

  /** Net balance per member in a group. Positive = is owed. Sums to zero. */
  balances(groupJid: string): Map<string, number> {
    const bal = new Map<string, number>();
    const add = (jid: string, amt: number) => bal.set(jid, (bal.get(jid) ?? 0) + amt);
    const expenses = this.db
      .prepare(`SELECT e.id FROM expenses e WHERE e.group_jid = ? AND e.deleted = 0`)
      .all(groupJid) as { id: number }[];
    const payStmt = this.db.prepare(`SELECT user_jid, paid_cents FROM expense_payers WHERE expense_id = ?`);
    const splitStmt = this.db.prepare(`SELECT user_jid, share_cents FROM expense_splits WHERE expense_id = ?`);
    for (const e of expenses) {
      for (const p of payStmt.all(e.id) as { user_jid: string; paid_cents: number }[])
        add(p.user_jid, p.paid_cents);
      for (const s of splitStmt.all(e.id) as { user_jid: string; share_cents: number }[])
        add(s.user_jid, -s.share_cents);
    }
    const settlements = this.db
      .prepare(
        `SELECT from_jid, to_jid, amount_cents FROM settlements
         WHERE group_jid = ? AND deleted = 0`
      )
      .all(groupJid) as { from_jid: string; to_jid: string; amount_cents: number }[];
    for (const s of settlements) {
      add(s.from_jid, s.amount_cents);
      add(s.to_jid, -s.amount_cents);
    }
    return bal;
  }

  settlementPlan(groupJid: string): Transfer[] {
    return simplifyDebts(this.balances(groupJid));
  }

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

  history(groupJid: string, limit = 10): ExpenseRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM expenses WHERE group_jid = ? AND deleted = 0
         ORDER BY id DESC LIMIT ?`
      )
      .all(groupJid, limit) as { id: number }[];
    return rows.map((r) => this.getExpense(r.id)!).filter(Boolean);
  }

  settlementHistory(
    groupJid: string,
    limit = 10
  ): { id: number; fromJid: string; toJid: string; amountCents: number; note: string | null; createdAt: number }[] {
    return this.db
      .prepare(
        `SELECT id, from_jid AS fromJid, to_jid AS toJid, amount_cents AS amountCents, note, created_at AS createdAt
         FROM settlements WHERE group_jid = ? AND deleted = 0
         ORDER BY id DESC LIMIT ?`
      )
      .all(groupJid, limit) as ReturnType<Ledger["settlementHistory"]>;
  }

  totalSpent(groupJid: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS t FROM expenses
         WHERE group_jid = ? AND deleted = 0`
      )
      .get(groupJid) as { t: number };
    return row.t;
  }

  /** Net position of one user across all their groups. */
  overallPosition(userJid: string): { group: { jid: string; name: string }; net: number }[] {
    const out: { group: { jid: string; name: string }; net: number }[] = [];
    for (const g of this.groupsOf(userJid)) {
      const net = this.balances(g.jid).get(userJid) ?? 0;
      if (net !== 0) out.push({ group: g, net });
    }
    return out;
  }
}
