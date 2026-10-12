import type { Intent } from "./core/intents.js";

/**
 * Deterministic /command parser. Works with or without the LLM.
 *
 *   /add 500 lunch                     → equal split, whole group, sender paid
 *   /add 500 lunch @Ravi @Anu          → equal split between sender's mention set? No:
 *                                        participants are exactly the names given (include "me" to join)
 *   /add 500 lunch me Ravi Anu
 *   /paid Ravi 300                     → settlement: sender paid Ravi 300
 *   /balance   /history [n]   /changes [n]   /undo   /stats   /remind
 *   /iam Sneh                          → set alias
 *   /groups    /overall                (DM)
 *   /help
 */
export function parseCommand(text: string): Intent | null {
  const t = text.trim();
  if (!t.startsWith("/")) return null;
  const [cmd, ...rest] = t.slice(1).split(/\s+/);
  const arg = rest.join(" ");
  switch (cmd.toLowerCase()) {
    case "add":
    case "expense": {
      const m = arg.match(/^(\d+(?:\.\d+)?)\s+(.*)$/s);
      if (!m) return { type: "help" };
      const amount = parseFloat(m[1]);
      const restStr = m[2];
      // names are tokens starting with @ or after keyword "with"
      const nameTokens = restStr.match(/@\S+/g) ?? [];
      const description = restStr.replace(/@\S+/g, "").trim() || "expense";
      const participants =
        nameTokens.length > 0 ? nameTokens.map((n) => n.replace(/^@/, "")).concat(["me"]) : "all";
      return {
        type: "add_expense",
        amount,
        description,
        payer: "me",
        participants,
        splitMode: "equal",
      };
    }
    case "paid":
    case "settle": {
      const m = arg.match(/^@?(\S+)\s+(\d+(?:\.\d+)?)/);
      if (!m) return { type: "help" };
      return { type: "settle", amount: parseFloat(m[2]), from: "me", to: m[1] };
    }
    case "balance":
    case "bal":
      return { type: "balance", groupName: arg || undefined };
    case "history":
    case "log": {
      const n = parseInt(arg, 10);
      return { type: "history", limit: Number.isFinite(n) ? n : undefined };
    }
    case "changes":
    case "audit": {
      const n = parseInt(arg, 10);
      return Number.isFinite(n)
        ? { type: "changes", limit: n }
        : { type: "changes", groupName: arg || undefined };
    }
    case "undo":
      return { type: "undo" };
    case "stats":
    case "total":
      return { type: "stats" };
    case "remind":
      return { type: "remind", groupName: arg || undefined };
    case "iam":
    case "alias":
      return arg ? { type: "set_alias", alias: arg } : { type: "help" };
    case "groups":
      return { type: "list_groups" };
    case "overall":
    case "net":
      return { type: "overall" };
    case "help":
    case "start":
      return { type: "help" };
    default:
      return { type: "help" };
  }
}
