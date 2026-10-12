/**
 * Structured intents. Both the LLM parser and the /command parser
 * produce these; the service layer executes them. Person references
 * are raw strings ("me", "Ravi", "@919..." ) resolved later against
 * the group roster.
 */
export type Intent =
  | AddExpenseIntent
  | SettleIntent
  | SettleAllIntent
  | BalanceIntent
  | HistoryIntent
  | ChangesIntent
  | UndoIntent
  | DeleteEntryIntent
  | EditEntryIntent
  | AddNoteIntent
  | RemoveAttachmentIntent
  | RemindIntent
  | StatsIntent
  | SetAliasIntent
  | ListGroupsIntent
  | WebLedgerIntent
  | OverallIntent
  | HelpIntent
  | NoneIntent;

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

export interface AddExpenseIntent {
  type: "add_expense";
  amount?: number; // in currency units, e.g. 1200.50; derived from `payers` when absent
  description: string;
  payer: string; // "me" or a name
  /**
   * Several people paid this one expense. Wins over `payer` when present.
   * Amounts must sum to `amount`; when `amount` is absent it is derived
   * from them.
   */
  payers?: { name: string; amount: number }[];
  participants: string[] | "all"; // names, or "all" for whole group
  exclude?: string[]; // used with "all": everyone except these
  splitMode: "equal" | "exact" | "shares" | "percent";
  values?: number[]; // aligned with participants for exact/shares/percent
  /** For DM entry: which group this belongs to, by name. */
  groupName?: string;
  /** One-line allocation explanation (bill photos): shown so humans can verify. */
  breakdown?: string;
  /**
   * Bill photos with item rules: the LLM READS line items, the code does the
   * math. Each entry: an item(-group)'s pre-tax price and who shares it.
   * Taxes/charges (amount − Σitems) are distributed proportionally in code.
   */
  items?: { amount: number; people: string[] | "all" }[];
  /** Bill photos: the printed pre-tax total. Used to validate the item reading. */
  subtotal?: number;
  /** Bill photos: every printed non-item line (taxes, service, round-off; discounts negative). */
  charges?: number[];
}

export interface SettleIntent {
  type: "settle";
  amount: number;
  from: string; // "me" or name
  to: string;
  note?: string;
  groupName?: string;
}

/**
 * Clear ALL outstanding debts at once. Amounts come from the ledger's
 * settlement plan computed in code — never from the model (no hallucinations).
 */
export interface SettleAllIntent {
  type: "settle_all";
  groupName?: string;
}

export interface BalanceIntent {
  type: "balance";
  groupName?: string;
}

export interface HistoryIntent {
  type: "history";
  limit?: number;
  groupName?: string;
}

/** Who changed what: the group's activity log, newest first. */
export interface ChangesIntent {
  type: "changes";
  groupName?: string;
  limit?: number;
}

export interface UndoIntent {
  type: "undo";
  groupName?: string;
}

/**
 * Delete a specific entry. `ref` is "e5"/"s3"/"#5" or free text matching a
 * description ("the dinner expense"). When absent, the entry comes from the
 * reply context (user replied to that entry's confirmation message).
 */
export interface DeleteEntryIntent {
  type: "delete_entry";
  ref?: string;
  groupName?: string;
}

/** Correct a specific entry (same ref rules as delete_entry). */
/**
 * Correct any part of an entry. One intent covers every editable field —
 * there is deliberately no per-field tool.
 *
 * Two split semantics, and the difference matters: an amount-only edit
 * RESCALES the existing shares proportionally (so correcting a typo keeps a
 * custom 70/30 split), while any participant/mode change RECOMPUTES shares
 * from scratch.
 */
export interface EditEntryIntent {
  type: "edit_entry";
  ref?: string;
  /** New total amount in currency units. */
  amount?: number;
  description?: string;
  /** Expenses: who paid. */
  payer?: string;
  /** Expenses: replace the whole payer set. Must sum to the amount. */
  payers?: { name: string; amount: number }[];
  /** Expenses: who shares it. Triggers a full recompute of the shares. */
  participants?: string[] | "all";
  /** With participants "all": who to leave out. */
  exclude?: string[];
  /** Expenses: how to divide. Defaults to equal when people change. */
  splitMode?: "equal" | "exact" | "shares" | "percent";
  /** Expenses: aligned with participants, for exact/shares/percent. */
  values?: number[];
  /** Settlements: who paid. */
  from?: string;
  /** Settlements: who received. */
  to?: string;
  groupName?: string;
}

export interface RemindIntent {
  type: "remind";
  groupName?: string;
}

export interface StatsIntent {
  type: "stats";
  groupName?: string;
}

export interface SetAliasIntent {
  type: "set_alias";
  alias: string;
  /**
   * Who the alias applies to. Omitted or "me" → the sender renames themselves.
   * Otherwise a reference to another group member ("Snehith", "@9198...").
   */
  target?: string;
  /** For DM: which group the nickname belongs to, by name. */
  groupName?: string;
}

export interface ListGroupsIntent {
  type: "list_groups";
}

/** Share the group's read-only web-ledger link (rotate = invalidate old link). */
export interface WebLedgerIntent {
  type: "web_ledger";
  rotate?: boolean;
  groupName?: string;
}

/** DM: net position across all groups. */
export interface OverallIntent {
  type: "overall";
}

export interface HelpIntent {
  type: "help";
}

export interface NoneIntent {
  type: "none";
  /** Optional reply if the bot was directly addressed but no action matched. */
  reply?: string;
}

/** The group an intent names explicitly, if its type carries one. */
export function intentGroupName(intent: Intent): string | undefined {
  return "groupName" in intent ? intent.groupName : undefined;
}
