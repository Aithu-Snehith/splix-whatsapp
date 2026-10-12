/**
 * Agent tool surface. Definitions (one shared JSON-schema set, used verbatim
 * by both providers) plus executors that bridge each call to the existing
 * Intent/Service machinery — the LLM never touches the ledger directly.
 *
 * Read tools return data (with a preformatted `display` string) for the model
 * to reason over. Write tools execute immediately; their Service confirmation
 * line is collected by the loop and shown to the user verbatim.
 */
import type { Intent } from "../core/intents.js";
import type { Service, ExecContext } from "../core/service.js";
import type { Ledger } from "../core/ledger.js";
import type { Member } from "../core/names.js";
import type { ToolDef } from "./provider.js";
import { fmtMoney } from "../core/service.js";
import { config } from "../config.js";

const person = (desc: string) => ({ type: "string", description: desc });
const groupName = {
  type: "string",
  description: "Only when the user names a specific group (mostly in DM). Omit in a group chat.",
};

export const AGENT_TOOLS: ToolDef[] = [
  // ---- write tools ----
  {
    name: "add_expense",
    description:
      "Record a shared expense. Call once per distinct expense the user states. The confirmation is shown to the user automatically.",
    schema: {
      type: "object",
      properties: {
        amount: {
          type: "number",
          description:
            "Total amount in plain currency units, decimals preserved exactly. May be omitted when `payers` states what each person paid — the total is derived from them.",
        },
        description: { type: "string", description: "Short label, e.g. 'dinner'" },
        payer: person("'me' if the sender paid, else the name EXACTLY as the user wrote it — never substitute 'me' for a named payer"),
        payers: {
          type: "array",
          description:
            "ONLY when more than one person paid this one expense. One entry per payer with the exact amount THEY paid; the amounts must add up to the total. If a single person paid, omit this and use `payer`. Never guess an amount — if the message doesn't say who paid what, ask.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "The payer, exactly as the user wrote it" },
              amount: { type: "number", description: "What this person paid, in plain currency units" },
            },
            required: ["name", "amount"],
          },
        },
        participants: {
          description: "Names sharing the cost, or 'all' for the whole group. Include the payer unless the user says otherwise.",
          anyOf: [{ type: "array", items: { type: "string" } }, { type: "string", enum: ["all"] }],
        },
        exclude: { type: "array", items: { type: "string" }, description: "With participants='all': names to leave out" },
        splitMode: { type: "string", enum: ["equal", "exact", "shares", "percent"] },
        values: { type: "array", items: { type: "number" }, description: "For exact/shares/percent: one value per participant, same order" },
        groupName,
        breakdown: { type: "string", description: "Bill photos: ONE short line explaining the allocation so humans can verify" },
        subtotal: { type: "number", description: "Bill photos: the printed PRE-TAX total, used to cross-check the item reading" },
        charges: { type: "array", items: { type: "number" }, description: "Bill photos: every printed line between subtotal and grand total, as printed; discounts negative" },
        items: {
          type: "array",
          description: "Bill photos where the caption assigns items to people. One entry per printed line item; amount = that line's printed total. No tax/service lines.",
          items: {
            type: "object",
            properties: {
              amount: { type: "number" },
              people: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "string", enum: ["all"] }] },
            },
            required: ["amount", "people"],
          },
        },
      },
      // `amount` is intentionally NOT required: when several people paid
      // (see `payers`), the total is derived from what they each paid —
      // requiring `amount` here would push the model to invent one to
      // satisfy the schema. buildIntent rejects the call only when BOTH
      // `amount` and `payers` are missing.
      required: ["description"],
    },
  },
  {
    name: "settle",
    description:
      "Record a repayment (settlement): one person paid another back. NOT a shared expense. If the user didn't state the amount, call get_balances first and use its exact transfer amounts — never guess.",
    schema: {
      type: "object",
      properties: {
        amount: { type: "number", description: "Amount in currency units, decimals exact" },
        from: person("Who paid — 'me' or the name EXACTLY as written"),
        to: person("Who received the money"),
        note: { type: "string" },
        groupName,
      },
      required: ["amount", "to"],
    },
  },
  {
    name: "settle_all",
    description:
      "Clear ALL outstanding debts in the group at once ('settle everything', 'clear all dues'). The system computes and records every transfer with exact amounts — you never supply them.",
    schema: { type: "object", properties: { groupName } },
  },
  {
    name: "set_alias",
    description:
      "Set a name. Sender renames themselves ('call me X') → alias only. Naming SOMEONE ELSE ('@9198... is Ravi', 'call Meera vids') → alias = the NEW nickname, target = who already exists (name or @mention as written). Call once per person being named.",
    schema: {
      type: "object",
      properties: {
        alias: { type: "string", description: "The nickname to assign" },
        target: person("Who the nickname is for. Omit if the sender renames themselves."),
        groupName,
      },
      required: ["alias"],
    },
  },
  {
    name: "undo",
    description: "Remove the most recent ledger entry (or the entry the user is replying to).",
    schema: { type: "object", properties: { groupName } },
  },
  {
    name: "delete_entry",
    description:
      "Delete a specific entry. ref = 'e5'/'s3' if known (from the message or the reply context), else the user's description ('the dinner expense'). Omit ref when the user replied to the entry's confirmation.",
    schema: { type: "object", properties: { ref: { type: "string" }, groupName } },
  },
  {
    name: "edit_entry",
    description:
      "Correct ANY part of an existing entry — amount, label, who paid, or who shares it. This is the only edit tool; use it for every correction. Same ref rules as delete_entry. Changing the people recomputes the shares exactly; changing only the amount keeps the existing proportions.",
    schema: {
      type: "object",
      properties: {
        ref: { type: "string" },
        newAmount: { type: "number", description: "Corrected total, in plain currency units" },
        newDescription: { type: "string", description: "Corrected label" },
        newPayer: person("Expenses: who actually paid, if that was wrong"),
        newPayers: {
          type: "array",
          description: "Expenses: the CORRECTED set of payers — replaces all of them. One entry per payer with the exact amount THEY paid; the amounts must add up to the total. Never guess an amount — if the message doesn't say what someone paid, ask.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "The payer, exactly as the user wrote it" },
              amount: { type: "number", description: "What this person paid, in plain currency units" },
            },
            required: ["name", "amount"],
          },
        },
        participants: {
          description:
            "Expenses: the CORRECTED set of people sharing this expense, or 'all'. Use for 'shouldn't be split', 'only me and Ravi', 'X owes the whole thing' — for one person, pass just that one name.",
          anyOf: [{ type: "array", items: { type: "string" } }, { type: "string", enum: ["all"] }],
        },
        exclude: { type: "array", items: { type: "string" }, description: "With participants='all': names to leave out" },
        splitMode: { type: "string", enum: ["equal", "exact", "shares", "percent"] },
        values: { type: "array", items: { type: "number" }, description: "For exact/shares/percent: one value per participant, same order" },
        newFrom: person("Settlements: who paid, if that was wrong"),
        newTo: person("Settlements: who received, if that was wrong"),
        groupName,
      },
    },
  },
  {
    name: "remind",
    description: "Post a payment reminder listing pending dues (who should pay whom).",
    schema: { type: "object", properties: { groupName } },
  },
  {
    name: "web_ledger",
    description: "Share the read-only web ledger link. rotate=true only if the user wants a NEW link invalidating the old one.",
    schema: { type: "object", properties: { rotate: { type: "boolean" }, groupName } },
  },
  // ---- read tools ----
  {
    name: "get_balances",
    description:
      "Current balances for the group: who owes / gets back what, plus the exact simplest settlement transfers. Use for any 'who owes what' question and to ground settlements with unstated amounts.",
    schema: { type: "object", properties: { groupName } },
  },
  {
    name: "get_history",
    description: "Recent ledger activity (expenses and settlements with their e#/s# refs).",
    schema: { type: "object", properties: { limit: { type: "number" }, groupName } },
  },
  {
    name: "get_changes",
    description:
      "Who changed what in the ledger: recent adds, edits (with old → new values), deletes, undos and settlements — who did it, when, and whether from a DM. Use for 'who deleted…', 'what changed', 'audit'.",
    schema: { type: "object", properties: { limit: { type: "number" }, groupName } },
  },
  {
    name: "get_roster",
    description: "Who is in this group: display names, phone numbers, and learned nicknames.",
    schema: { type: "object", properties: {} },
  },
  {
    name: "get_stats",
    description: "Total spend and expense count for the group.",
    schema: { type: "object", properties: { groupName } },
  },
  {
    name: "get_overall",
    description: "DM only: the sender's net position across all their groups.",
    schema: { type: "object", properties: {} },
  },
  {
    name: "list_groups",
    description: "DM only: the groups the sender shares with the bot.",
    schema: { type: "object", properties: {} },
  },
];

export interface ToolOutcome {
  /** Fed back to the model as the tool_result. */
  content: string;
  isError?: boolean;
  /** User-visible confirmation line (write tools) — shown verbatim. */
  confirmation?: string;
  txRef?: { kind: "expense" | "settlement"; id: number };
  toGroup?: { jid: string; name: string; text: string };
  /** Unresolvable person reference: the loop aborts and the handler asks. */
  clarify?: { ref: string; candidates: Member[]; intent: Intent; question: string };
  /** Suspiciously large amount: nothing was written; the handler asks for a "yes". */
  needsConfirm?: { intent: Intent; question: string };
}

export interface ToolCtx {
  exec: ExecContext;
  service: Service;
  ledger: Ledger;
  /**
   * The sender's raw message. Lets a write be checked against what the human
   * actually said, rather than trusting the model's arguments alone.
   */
  userText: string;
}

const WRITE_TOOLS = new Set([
  "add_expense",
  "settle",
  "settle_all",
  "set_alias",
  "undo",
  "delete_entry",
  "edit_entry",
  "remind",
  "web_ledger",
]);

const err = (msg: string): ToolOutcome => ({ content: msg, isError: true });

const toCents = (n: number) => Math.round(n * 100);

/**
 * Σ of a multi-payer intent's payer amounts, in cents — summed as integers
 * so this is not the one place in the codebase that adds money as floats.
 * undefined when the intent has no `payers` (or isn't a type that can).
 */
function payersTotalCents(intent: Intent): number | undefined {
  if ((intent.type !== "add_expense" && intent.type !== "edit_entry") || !intent.payers?.length) return undefined;
  return intent.payers.reduce((a, p) => a + toCents(p.amount), 0);
}

/** The money figure a write carries, if any — what the safety brakes act on. */
function amountOf(intent: Intent): number | undefined {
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
function statedAmounts(text: string): Map<number, number> {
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
function license(counts: Map<number, number>, n: number): boolean {
  const c = counts.get(n) ?? 0;
  if (c <= 0) return false;
  counts.set(n, c - 1);
  return true;
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function normalizeItems(raw: unknown): { amount: number; people: string[] | "all" }[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const items: { amount: number; people: string[] | "all" }[] = [];
  for (const it of raw as Record<string, unknown>[]) {
    const amount = num(it?.amount);
    if (!amount) return undefined; // one bad item → distrust all
    const people =
      it.people === "all" || (Array.isArray(it.people) && it.people.length === 1 && it.people[0] === "all")
        ? ("all" as const)
        : Array.isArray(it.people) && it.people.length > 0
          ? it.people.map(String)
          : undefined;
    if (!people) return undefined;
    items.push({ amount, people });
  }
  return items;
}

/** Payer entries from the model: one name + one amount each, all positive. */
function normalizePayers(raw: unknown): { name: string; amount: number }[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: { name: string; amount: number }[] = [];
  for (const p of raw as Record<string, unknown>[]) {
    const amount = num(p?.amount);
    const name = p?.name ? String(p.name).trim() : "";
    if (!amount || !name) return undefined; // one bad entry → distrust all
    out.push({ name, amount });
  }
  return out;
}

/**
 * A `payers` (or `newPayers`) array the model sent that fails validation
 * (bad name, non-positive/missing amount) must not be silently treated the
 * same as "no payers given" — that would fall back to the single-`payer`
 * path and record the WHOLE amount against one person, reporting success
 * while quietly misattributing every other stated payer's share.
 */
function invalidPayersError(raw: unknown): string | undefined {
  return Array.isArray(raw) && raw.length > 0 && !normalizePayers(raw)
    ? "payers entries each need a name and a positive amount"
    : undefined;
}

/** Build the Intent for a tool call, or an error message when the input is invalid. */
function buildIntent(name: string, a: Record<string, unknown>): Intent | string {
  const gn = a.groupName ? String(a.groupName) : undefined;
  switch (name) {
    case "add_expense": {
      const badPayers = invalidPayersError(a.payers);
      if (badPayers) return badPayers;
      const amount = num(a.amount);
      const payers = normalizePayers(a.payers);
      // A total can be stated directly (`amount`) OR derived from what each
      // payer paid (`payers`) — Task 2 made `amount` optional on the intent
      // for exactly this. Reject only when NEITHER is present; when `amount`
      // is absent, pass it through as undefined so the service derives it.
      if (amount === undefined && !payers) return "invalid amount — must be a positive number, or supply payers";
      return {
        type: "add_expense",
        amount,
        description: String(a.description ?? "expense").slice(0, 100),
        payer: String(a.payer ?? "me"),
        payers,
        participants:
          a.participants === "all" ||
          (Array.isArray(a.participants) && a.participants.length === 1 && a.participants[0] === "all")
            ? "all"
            : Array.isArray(a.participants) && a.participants.length
              ? a.participants.map(String)
              : "all",
        exclude: Array.isArray(a.exclude) ? a.exclude.map(String) : undefined,
        splitMode: (a.splitMode as "equal" | "exact" | "shares" | "percent") ?? "equal",
        values: Array.isArray(a.values) ? a.values.map(Number) : undefined,
        groupName: gn,
        breakdown: a.breakdown ? String(a.breakdown).slice(0, 300) : undefined,
        items: normalizeItems(a.items),
        subtotal: num(a.subtotal),
        charges:
          Array.isArray(a.charges) && a.charges.every((c) => Number.isFinite(Number(c)))
            ? a.charges.map(Number)
            : undefined,
      };
    }
    case "settle": {
      const amount = num(a.amount);
      if (!amount) return "invalid amount — must be a positive number";
      if (!a.to) return "missing 'to' — who received the money?";
      return {
        type: "settle",
        amount,
        from: String(a.from ?? "me"),
        to: String(a.to),
        note: a.note ? String(a.note) : undefined,
        groupName: gn,
      };
    }
    case "set_alias": {
      if (!a.alias) return "missing alias";
      const target = a.target ? String(a.target).trim() : undefined;
      return {
        type: "set_alias",
        alias: String(a.alias).slice(0, 40),
        target: target && !/^(me|i|myself|self)$/i.test(target) ? target : undefined,
        groupName: gn,
      };
    }
    case "settle_all":
      return { type: "settle_all", groupName: gn };
    case "undo":
      return { type: "undo", groupName: gn };
    case "delete_entry":
      return { type: "delete_entry", ref: a.ref ? String(a.ref) : undefined, groupName: gn };
    case "edit_entry": {
      const badPayers = invalidPayersError(a.newPayers);
      if (badPayers) return badPayers;
      return {
        type: "edit_entry",
        ref: a.ref ? String(a.ref) : undefined,
        amount: num(a.newAmount),
        description: a.newDescription ? String(a.newDescription).slice(0, 100) : undefined,
        payer: a.newPayer ? String(a.newPayer) : undefined,
        payers: normalizePayers(a.newPayers),
        participants:
          a.participants === "all" ||
          (Array.isArray(a.participants) && a.participants.length === 1 && a.participants[0] === "all")
            ? "all"
            : Array.isArray(a.participants) && a.participants.length
              ? a.participants.map(String)
              : undefined,
        exclude: Array.isArray(a.exclude) ? a.exclude.map(String) : undefined,
        splitMode: (a.splitMode as "equal" | "exact" | "shares" | "percent") ?? undefined,
        values: Array.isArray(a.values) ? a.values.map(Number) : undefined,
        from: a.newFrom ? String(a.newFrom) : undefined,
        to: a.newTo ? String(a.newTo) : undefined,
        groupName: gn,
      };
    }
    case "remind":
      return { type: "remind", groupName: gn };
    case "web_ledger":
      return { type: "web_ledger", rotate: a.rotate === true, groupName: gn };
    case "get_balances":
      return { type: "balance", groupName: gn };
    case "get_changes":
      return { type: "changes", limit: a.limit ? Number(a.limit) : undefined, groupName: gn };
    case "get_history":
      return { type: "history", limit: a.limit ? Number(a.limit) : undefined, groupName: gn };
    case "get_stats":
      return { type: "stats", groupName: gn };
    case "get_overall":
      return { type: "overall" };
    case "list_groups":
      return { type: "list_groups" };
    default:
      return `unknown tool "${name}"`;
  }
}

export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  tctx: ToolCtx
): Promise<ToolOutcome> {
  const { exec, service, ledger } = tctx;

  if ((name === "get_overall" || name === "list_groups") && exec.isGroup)
    return err("only available in a private DM with the bot, not in a group chat");

  // Roster is answered straight from the ledger — no Intent exists for it.
  if (name === "get_roster") {
    const members = exec.isGroup
      ? ledger.members(exec.chatJid)
      : [
          ...new Map(
            ledger.groupsOf(exec.senderJid).flatMap((g) => ledger.members(g.jid)).map((m) => [m.jid, m])
          ).values(),
        ];
    const nicks = new Map<string, string[]>();
    if (exec.isGroup) {
      for (const n of ledger.nicknames(exec.chatJid))
        nicks.set(n.jid, [...(nicks.get(n.jid) ?? []), n.nickname]);
    }
    const roster = members.map((m) => ({
      name: m.name,
      phone: "+" + m.jid.split("@")[0].split(":")[0],
      aka: nicks.get(m.jid) ?? [],
    }));
    return { content: JSON.stringify({ members: roster }) };
  }

  const intent = buildIntent(name, input ?? {});
  if (typeof intent === "string") return err(intent);

  // Sanity brakes. Neither one writes anything until the sender confirms.
  const amount = amountOf(intent);
  if (amount !== undefined) {
    // 1. Amounts this large are usually a misread or a hallucination. When
    //    `payers` are present, gate on the LARGER of the stated total and
    //    what the payers add up to — a small stated `amount` paired with
    //    huge payer entries must not be able to slip under the ceiling
    //    (they'd otherwise only be caught later, and less gracefully, by
    //    resolvePayers' sum-mismatch error).
    const derivedCents = payersTotalCents(intent);
    const ceilingAmount = derivedCents !== undefined ? Math.max(amount, derivedCents / 100) : amount;
    if (ceilingAmount > config.maxAmount) {
      const q = `⚠️ That's ${fmtMoney(Math.round(ceilingAmount * 100))} — unusually large. Reply *yes* to record it, or rephrase.`;
      return {
        content: `amount ${ceilingAmount} exceeds the safety threshold — the user has been asked to confirm; nothing was recorded`,
        needsConfirm: { intent, question: q },
      };
    }
    // 2. An amount on an EDIT that the sender never actually said is the model
    //    inventing a figure for an entry they already agreed to — how a confirmed
    //    ₹5cr silently became ₹50cr in production. Corrections that name their
    //    number ("it was 200 not 2000") pass straight through. With `payers`,
    //    EVERY payer amount must be individually licensed by an occurrence in
    //    the message — one stated "400" licenses exactly one payer of 400,
    //    not two ([400, 400] against a message saying "400 … 200" is NOT
    //    licensed). If a total is ALSO stated (newAmount alongside newPayers),
    //    it's licensed either by its own separate occurrence, OR — for TWO OR
    //    MORE payers only — by being arithmetically equal to the (already,
    //    individually licensed) payers' total. That's pure arithmetic over
    //    numbers each already passed their own occurrence check, so it cannot
    //    reopen the exploit: [400,400] against "400 … 200" still fails at the
    //    per-payer check (400 can't license twice) regardless of what
    //    newAmount is. Restricted to 2+ payers deliberately: with exactly one
    //    payer, "the total" and "that payer's amount" are the SAME number, so
    //    the equality would hold trivially and let one stated figure silently
    //    stand in for BOTH claims — that's the inherent occurrence-counting
    //    limit the reviewer flagged as fine-as-is, not something to loosen.
    if (intent.type === "edit_entry") {
      const stated = statedAmounts(tctx.userText);
      const licensed = intent.payers?.length
        ? intent.payers.every((p) => license(stated, p.amount)) &&
          (intent.amount === undefined ||
            // `payers.length > 1` is load-bearing, not decorative: with a
            // single payer, newAmount and that payer's amount are the same
            // number, so dropping this qualifier would let the equality
            // hold trivially and re-license a total that was only ever
            // stated once (already consumed by the per-payer check above).
            // Covered by the single-payer test in agent.test.ts.
            (intent.payers.length > 1 && toCents(intent.amount) === payersTotalCents(intent)) ||
            license(stated, intent.amount))
        : license(stated, amount);
      if (!licensed) {
        const q = `⚠️ You didn't mention an amount — change it to ${fmtMoney(Math.round(amount * 100))}? Reply *yes* to confirm.`;
        return {
          content: `the sender's message states no such amount (${amount}) — asked them to confirm; nothing was changed`,
          needsConfirm: { intent, question: q },
        };
      }
    }
  }

  const result = await service.execute(intent, exec);

  if (result.clarify) {
    return {
      content: result.reply ?? "unknown person",
      clarify: {
        ref: result.clarify.ref,
        candidates: result.clarify.candidates,
        intent,
        question: result.reply ?? `Who is "${result.clarify.ref}"?`,
      },
    };
  }
  if (result.noop) {
    // editEntry's benign "what should I change it to?" no-op (Task 3) sets
    // BOTH `error: true` (existing tests pin this, and it's what keeps
    // Service.execute's write-audit gate from logging a false [write]) and
    // `noop: true` — the structural signal, not a guess from the reply
    // text, that this isn't a failure. Surface it as ordinary tool content
    // so the model relays the question instead of reporting a failed call.
    // (Anthropic rejects an empty tool_result content block, hence the
    // fallback text.)
    return { content: result.reply || "Nothing to change yet — ask the user what they'd like to update." };
  }
  if (result.error) return err(result.reply ?? "failed");

  if (WRITE_TOOLS.has(name)) {
    return {
      content: JSON.stringify({ ok: true, ref: result.txRef ? (result.txRef.kind === "expense" ? "e" : "s") + result.txRef.id : undefined }),
      confirmation: result.reply,
      txRef: result.txRef,
      toGroup: result.toGroup,
    };
  }

  // Read tools: preformatted display text plus structured data where it helps.
  if (name === "get_balances") {
    let transfers: { from: string; to: string; amount: number }[] = [];
    try {
      const group = service.targetGroup(intent.type === "balance" ? intent.groupName : undefined, exec);
      transfers = ledger.settlementPlan(group.jid).map((t) => ({
        from: ledger.displayName(t.from),
        to: ledger.displayName(t.to),
        amount: t.amountCents / 100,
      }));
    } catch {
      /* display alone is enough */
    }
    return {
      content: JSON.stringify({
        display: result.reply,
        transfers,
        note: transfers.length
          ? `To settle everything: ${transfers.map((t) => `${t.from} pays ${t.to} ${fmtMoney(Math.round(t.amount * 100))}`).join("; ")}`
          : "all settled",
      }),
    };
  }
  return { content: JSON.stringify({ display: result.reply }) };
}
