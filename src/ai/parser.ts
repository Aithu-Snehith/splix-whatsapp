import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { config } from "../config.js";
import type { Intent } from "../core/intents.js";

const anthropic =
  config.provider === "anthropic" && config.anthropicApiKey
    ? new Anthropic({ apiKey: config.anthropicApiKey })
    : null;

const openai =
  config.provider === "openai" && config.openaiApiKey
    ? new OpenAI({ apiKey: config.openaiApiKey })
    : null;

export const aiAvailable = () => anthropic !== null || openai !== null;

/**
 * Cheap pre-filter so we don't call the LLM on every group message.
 * Returns true if the message plausibly concerns money / the bot.
 */
export function looksRelevant(text: string, wasAddressed: boolean): boolean {
  if (wasAddressed) return true;
  const t = text.toLowerCase();
  if (t.length > 300) return false;
  const money =
    /(?:₹|rs\.?|inr|\$|€|£)\s*\d/.test(t) ||
    /\b\d+(?:\.\d+)?\s*(?:rs|rupees|bucks|inr)\b/.test(t) ||
    /\b(paid|pays?|spent|spends?|sent|sends?|gave|gives?|got|received?|transferr?(ed|s)?|lent|lends?|borrowed?|returned?|repaid|owes?|owed|splits?|splitting|settles?|settled|balances?|expenses?|bills?|dues?|hisab|hisaab|udhaar|remind|history|totals?|stats)\b/.test(
      t
    );
  return money;
}

const TOOL_NAME = "record_intent";
const TOOL_DESCRIPTION =
  "Record the structured intent parsed from a WhatsApp message in an expense-splitting group.";

const INTENT_SCHEMA = {
  type: "object" as const,
  properties: {
      type: {
        type: "string",
        enum: [
          "add_expense",
          "settle",
          "balance",
          "history",
          "changes",
          "undo",
          "delete_entry",
          "edit_entry",
          "remind",
          "stats",
          "set_alias",
          "list_groups",
          "web_ledger",
          "overall",
          "help",
          "none",
        ],
      },
      amount: { type: "number", description: "Money amount in plain currency units" },
      description: { type: "string", description: "Short label for the expense, e.g. 'dinner'" },
      payer: { type: "string", description: "'me' if the sender paid, else the name used" },
      participants: {
        description:
          "Array of person names sharing the cost, or the string 'all' for the whole group. Include the payer if they share.",
        anyOf: [
          { type: "array", items: { type: "string" } },
          { type: "string", enum: ["all"] },
        ],
      },
      exclude: {
        type: "array",
        items: { type: "string" },
        description: "With participants='all': names to leave out",
      },
      splitMode: { type: "string", enum: ["equal", "exact", "shares", "percent"] },
      values: {
        type: "array",
        items: { type: "number" },
        description: "For exact/shares/percent: one value per participant, same order",
      },
      from: { type: "string", description: "settle: who paid ('me' or name)" },
      to: { type: "string", description: "settle: who received" },
      note: { type: "string" },
      groupName: {
        type: "string",
        description: "If the user names a group (mostly in DM), the group name as written",
      },
      limit: { type: "number", description: "history/changes: how many entries" },
      ref: {
        type: "string",
        description:
          "delete_entry/edit_entry: which entry — 'e5'/'s3' if known (from a ref in the message or reply context), else the user's description of it ('the dinner expense'). Omit when the user is replying to the entry's confirmation without naming it.",
      },
      newAmount: { type: "number", description: "edit_entry: corrected total amount" },
      newDescription: { type: "string", description: "edit_entry: corrected description" },
      breakdown: {
        type: "string",
        description:
          "add_expense from a bill photo: ONE short line explaining the allocation so humans can verify, e.g. 'drinks ₹800 → Ravi+me; food ₹2400 ÷ 4; taxes proportional'",
      },
      subtotal: {
        type: "number",
        description:
          "Bill photos: the printed PRE-TAX total (gross/subtotal line). Used to cross-check the item reading.",
      },
      charges: {
        type: "array",
        items: { type: "number" },
        description:
          "Bill photos: every printed line between subtotal and grand total, AS PRINTED — each tax, service charge, round-off; discounts negative. Used to cross-check the total.",
      },
      items: {
        type: "array",
        description:
          "Bill photos where the caption assigns items to specific people. EXACTLY one entry per printed line item — never merge lines into groups. amount = that line's printed total (price × qty). Do NOT include tax/service lines. Do NOT compute per-person totals yourself.",
        items: {
          type: "object",
          properties: {
            amount: { type: "number", description: "This item-group's price as printed" },
            people: {
              description: "Who shares this item: member names, or 'all'",
              anyOf: [
                { type: "array", items: { type: "string" } },
                { type: "string", enum: ["all"] },
              ],
            },
          },
          required: ["amount", "people"],
        },
      },
      alias: { type: "string", description: "set_alias: the nickname to assign" },
      target: {
        type: "string",
        description:
          "set_alias: WHO the nickname is for. Omit or 'me' if the sender is renaming themselves; otherwise the other person's name or @mention as written.",
      },
      rotate: {
        type: "boolean",
        description: "web_ledger: true if the user wants a NEW link (invalidating the old one)",
      },
      reply: {
        type: "string",
        description:
          "type='none' only: if the user directly addressed the bot with a question or chat, a brief helpful reply (1-2 sentences). Omit if the message simply isn't for the bot.",
      },
    },
    required: ["type"],
};

const ANTHROPIC_TOOL: Anthropic.Tool = {
  name: TOOL_NAME,
  description: TOOL_DESCRIPTION,
  input_schema: INTENT_SCHEMA,
};

const OPENAI_TOOL: OpenAI.Chat.Completions.ChatCompletionTool = {
  type: "function",
  function: {
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: INTENT_SCHEMA,
  },
};

const BILL_RULES = `
The user attached a PHOTO — most likely a bill/receipt. Read it carefully and combine it with their caption:
- amount = the FINAL payable figure PRINTED on the bill (Net Amount / Grand Total / Total — the last, largest total after all taxes and charges). COPY it as printed; NEVER compute it yourself, NEVER use a subtotal, NEVER guess — if it's unreadable, return type "none" with a reply saying exactly what's unclear.
- Also report "subtotal" (the printed pre-tax total) and "charges" (every printed line between subtotal and the final total, as printed: each tax, service charge, round-off; discounts negative). The system verifies subtotal + charges ≈ amount and refuses if they disagree.
- If the caption assigns specific items to specific people ("drinks are just me and Ravi", "veg for X, non-veg for Y"), DO NOT compute anyone's share — you only READ the bill:
  - "items": EXACTLY one entry per printed line item, amount = that line's printed total (price × qty, as printed). Assign each line's people from the caption rules, using your knowledge of dishes (e.g. chicken dishes are non-veg, cocktails are drinks). Leave out tax/service/charge lines entirely.
  - "subtotal": the printed pre-tax total. Your items MUST sum to it — if they don't, you misread a line; re-read before answering.
  - The system distributes taxes (amount − subtotal) proportionally and computes every share exactly. Use splitMode "equal" and participants "all" as placeholders; "items" takes precedence.
- If the caption gives no item rules, use splitMode "equal" (participants "all" unless the caption names them).
- Always include "breakdown": one short line explaining what you read and how you allocated, so the group can verify.
- If the photo is not a bill (random image), type "none" — with a brief reply if the sender addressed the bot.`;

function systemPrompt(ctx: ParseContext): string {
  return `You parse WhatsApp messages for "${config.botName}", an expense-splitting bot, into ONE structured intent via the record_intent tool. Always call the tool exactly once.

Context:
- Chat type: ${ctx.isGroup ? "GROUP chat" : "private DM with the bot"}
- Sender: ${ctx.senderName}
- ${ctx.isGroup ? `Group members: ${ctx.memberNames.join(", ")}` : `Sender's groups: ${ctx.groupNames.join(", ") || "(none known)"}\n- People across their groups: ${ctx.memberNames.join(", ") || "(none known)"}`}
- Default currency: ${config.currency}${
    ctx.quotedFromBot
      ? `\n- The sender is REPLYING to this earlier message from you (the bot): """${ctx.quotedFromBot}"""\n  Interpret their message in the context of that reply.`
      : ""
  }

Rules:
- "paid X for Y" with no participants mentioned → participants "all" (whole group), payer "me".
- If the message NAMES the payer ("Arjun paid 300 for chai"), payer = that name copied as written — NEVER substitute "me" for a named payer, even when the name matches no listed member (the system will ask the sender who it is and learn the name).
- The payer usually shares the cost; include them in participants unless the message says otherwise (e.g. "I paid for their tickets, not mine").
- "split between/among A, B, C" → those exact people. "everyone except A" → participants "all" with exclude [A].
- Person references: match them against the group members list — people use short forms, nicknames, and misspellings ("sneh", "ravi bhai" → the member they obviously mean). When a reference clearly points to ONE listed member, output that member's name EXACTLY as listed (drop any "(aka ...)" part). STRICT threshold: the reference must visibly derive from the member's name or a listed nickname (shared prefix, contained substring, obvious typo). Random initials or unrelated words ("bj", "xy") match NOBODY — copy them as written; the system will ask the sender who they meant. A wrong guess silently corrupts the ledger; asking costs one message. When in doubt, copy as written.
- Ledger entries have refs: e<id> for expenses, s<id> for settlements (shown in confirmations and history).
- Removing an entry → delete_entry. "delete e5" / "remove s3" → ref as given. "delete the dinner expense" → ref "dinner". If the sender is REPLYING to a confirmation (reply context above, which may name its entry ref) and says it was wrong / a mistake / cancel (ANY language — "wrong", "galat", "tappu") → delete_entry with that entry's ref (or no ref; the system knows which message they replied to).
- Correcting an entry → edit_entry: "it was 200 not 2000" / "make e5 350" / "actually that was for drinks" → newAmount and/or newDescription, ref same rules as delete_entry.
- "undo" alone (no reply context) → undo (removes the latest entry). A bare complaint like "this is wrong" with NO reply context → type "none" with a reply asking which entry they mean (they can quote it or give its ref).
- Amounts like "1.2k" → 1200. Ignore currency symbols; just the number. Preserve decimals EXACTLY: "449.99" → 449.99, never round or truncate.
- "I paid B 500" / "sent B 500" / "settled with B" / "gave B 500 back" / "A transferred 500 to B" → settle intent (from A or "me", to B). A settlement repays a debt; it is NOT a shared expense.
- Questions like "who owes what", "hisab", "balance?" → balance. "what did we spend" → stats. "show expenses" → history. "who changed/deleted X", "what changed", "audit" → changes.
- "how much do I owe" / "my balance": in a GROUP → balance; in a DM → overall. NEVER refuse a money question — every owe/balance/spend question maps to balance, overall, history, or stats.
- DM only: "what do I owe overall / across groups" → overall; "my groups" → list_groups. If the user names a group ("in goa trip"), set groupName.
- "web ledger" / "dashboard" / "link to the ledger" → web_ledger. "new link" / "rotate the link" → web_ledger with rotate true.
- "call me X" / "my name is X" → set_alias, alias X, no target (the sender).
- Renaming SOMEONE ELSE → set_alias, alias = the new nickname, target = the existing person. "call Ravi 'bhai'" → alias "bhai", target "Ravi". "rohan is @9198..." / "X ka naam rohan" → alias "rohan", target the other person (@mention or name). The alias is the NEW nickname; the target is who already exists.
- Anything that is not clearly one of these intents → type "none". In a group, casual chat between humans is ALWAYS "none" with no reply. Only include a reply if the sender directly addressed the bot (${ctx.wasAddressed ? "they did" : "they did NOT"}).
- Replies must NEVER invent capabilities: there is no app and no notifications — only the intents listed here, inside WhatsApp, plus a read-only web ledger page (web_ledger intent shares its link). Asked for something that doesn't exist → say you don't have it and point to the closest real thing.
- Never guess an amount. If someone discusses money without a clear loggable expense ("we should split the hotel later"), that's "none".`;
}

export interface ParseContext {
  isGroup: boolean;
  senderName: string;
  memberNames: string[];
  groupNames: string[];
  wasAddressed: boolean;
  /** If the sender is replying to a bot message, that message's text. */
  quotedFromBot?: string;
  /** Recent chat transcript block (agent loop only) so follow-ups have context. */
  recentChat?: string;
  /** Unrecorded drafts + their intents JSON, when the sender is replying to a draft. */
  pendingDraft?: string;
}

/** A photo attached to (or quoted by) the message, e.g. a bill/receipt. */
export interface ImageInput {
  base64: string;
  mime: string;
}

export async function parseWithAI(
  text: string,
  ctx: ParseContext,
  image?: ImageInput
): Promise<Intent | null> {
  try {
    if (anthropic) return await parseWithAnthropic(anthropic, text, ctx, image);
    if (openai) return await parseWithOpenAI(openai, text, ctx, image);
    return null;
  } catch (err) {
    console.error("AI parse failed:", err);
    return null; // caller falls back to command parser
  }
}

// Surfaced (when addressed) instead of a silent 🤷 whenever the model's reply
// was cut off or unparseable — the user should know it wasn't understood *why*.
const TRUNCATED_REPLY =
  "😵 That was a lot at once and my reply got cut off — try splitting it into smaller messages.";

function logCall(
  provider: string,
  model: string,
  stop: string | null | undefined,
  inTok: number | undefined,
  outTok: number | undefined,
  ms: number,
  rawInput: unknown
) {
  if (!process.env.SPLIX_DEBUG) return;
  const raw = rawInput ? JSON.stringify(rawInput).slice(0, 600) : "null";
  console.log(
    `[ai] provider=${provider} model=${model} stop=${stop} in_tok=${inTok} out_tok=${outTok} ms=${ms} raw=${raw}`
  );
}

async function parseWithAnthropic(
  client: Anthropic,
  text: string,
  ctx: ParseContext,
  image?: ImageInput
): Promise<Intent> {
  const content: Anthropic.ContentBlockParam[] = [];
  if (image)
    content.push({
      type: "image",
      source: { type: "base64", media_type: image.mime as "image/jpeg", data: image.base64 },
    });
  content.push({ type: "text", text: text || "(no caption)" });
  const model = image ? config.visionModel : config.model;
  const t0 = Date.now();
  const res = await client.messages.create({
    model,
    max_tokens: image ? 1500 : 1024,
    temperature: 0, // extraction task — determinism over creativity
    system: systemPrompt(ctx) + (image ? BILL_RULES : ""),
    tools: [ANTHROPIC_TOOL],
    tool_choice: { type: "tool", name: TOOL_NAME },
    messages: [{ role: "user", content }],
  });
  const toolUse = res.content.find((b) => b.type === "tool_use");
  const rawInput = toolUse?.type === "tool_use" ? toolUse.input : null;
  logCall("anthropic", model, res.stop_reason, res.usage?.input_tokens, res.usage?.output_tokens, Date.now() - t0, rawInput);
  if (res.stop_reason === "max_tokens") {
    // Truncated tool input is garbage — never trust or silently drop it.
    console.error(`[ai] TRUNCATED at max_tokens (out=${res.usage?.output_tokens})`);
    return { type: "none", reply: TRUNCATED_REPLY };
  }
  if (!toolUse || toolUse.type !== "tool_use") return { type: "none" };
  return normalizeIntent(toolUse.input as Record<string, unknown>);
}

async function parseWithOpenAI(
  client: OpenAI,
  text: string,
  ctx: ParseContext,
  image?: ImageInput
): Promise<Intent> {
  const userContent: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [];
  if (image)
    userContent.push({
      type: "image_url",
      image_url: { url: `data:${image.mime};base64,${image.base64}` },
    });
  userContent.push({ type: "text", text: text || "(no caption)" });
  const model = image ? config.visionModel : config.model;
  const t0 = Date.now();
  const reasoning = /^(gpt-5|o\d)/.test(model);
  const res = await client.chat.completions.create({
    model,
    max_completion_tokens: (image ? 1500 : 1024) * (reasoning ? 4 : 1),
    // determinism over creativity; reasoning models reject explicit temperature
    ...(reasoning ? {} : { temperature: 0 }),
    tools: [OPENAI_TOOL],
    tool_choice: { type: "function", function: { name: TOOL_NAME } },
    messages: [
      { role: "system", content: systemPrompt(ctx) + (image ? BILL_RULES : "") },
      { role: "user", content: userContent },
    ],
  });
  const choice = res.choices[0];
  const call = choice?.message?.tool_calls?.[0];
  logCall(
    "openai", model, choice?.finish_reason,
    res.usage?.prompt_tokens, res.usage?.completion_tokens, Date.now() - t0,
    call?.type === "function" ? call.function.arguments : null
  );
  if (choice?.finish_reason === "length") {
    console.error(`[ai] TRUNCATED at max_tokens (out=${res.usage?.completion_tokens})`);
    return { type: "none", reply: TRUNCATED_REPLY };
  }
  if (!call || call.type !== "function") return { type: "none" };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(call.function.arguments) as Record<string, unknown>;
  } catch {
    console.error(`[ai] UNPARSEABLE tool arguments: ${call.function.arguments.slice(0, 300)}`);
    return { type: "none", reply: TRUNCATED_REPLY };
  }
  return normalizeIntent(raw);
}

function normalizeItems(raw: unknown): { amount: number; people: string[] | "all" }[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const items: { amount: number; people: string[] | "all" }[] = [];
  for (const it of raw as Record<string, unknown>[]) {
    const amount = Number(it?.amount);
    if (!Number.isFinite(amount) || amount <= 0) return undefined; // one bad item → distrust all
    const people =
      it.people === "all" || (Array.isArray(it.people) && it.people[0] === "all" && it.people.length === 1)
        ? ("all" as const)
        : Array.isArray(it.people) && it.people.length > 0
          ? it.people.map(String)
          : undefined;
    if (!people) return undefined;
    items.push({ amount, people });
  }
  return items;
}

/** The model produced a structurally invalid intent — log why before dropping it. */
function invalid(reason: string, raw: Record<string, unknown>): Intent {
  console.error(`[ai] intent dropped (${reason}): ${JSON.stringify(raw).slice(0, 300)}`);
  return { type: "none" };
}

function normalizeIntent(raw: Record<string, unknown>): Intent {
  const t = raw.type as string;
  switch (t) {
    case "add_expense": {
      const amount = Number(raw.amount);
      if (!Number.isFinite(amount) || amount <= 0) return invalid("bad amount", raw);
      return {
        type: "add_expense",
        amount,
        description: String(raw.description ?? "expense").slice(0, 100),
        payer: String(raw.payer ?? "me"),
        participants:
          raw.participants === "all" ||
          (Array.isArray(raw.participants) && raw.participants.length === 1 && raw.participants[0] === "all")
            ? "all"
            : ((raw.participants as string[]) ?? "all"),
        exclude: (raw.exclude as string[]) ?? undefined,
        splitMode: (raw.splitMode as "equal" | "exact" | "shares" | "percent") ?? "equal",
        values: (raw.values as number[]) ?? undefined,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
        breakdown: raw.breakdown ? String(raw.breakdown).slice(0, 300) : undefined,
        items: normalizeItems(raw.items),
        subtotal:
          Number.isFinite(Number(raw.subtotal)) && Number(raw.subtotal) > 0
            ? Number(raw.subtotal)
            : undefined,
        charges:
          Array.isArray(raw.charges) && raw.charges.every((c) => Number.isFinite(Number(c)))
            ? (raw.charges as number[]).map(Number)
            : undefined,
      };
    }
    case "settle": {
      const amount = Number(raw.amount);
      if (!Number.isFinite(amount) || amount <= 0) return invalid("bad amount", raw);
      return {
        type: "settle",
        amount,
        from: String(raw.from ?? "me"),
        to: String(raw.to ?? ""),
        note: raw.note ? String(raw.note) : undefined,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
      };
    }
    case "delete_entry":
      return {
        type: "delete_entry",
        ref: raw.ref ? String(raw.ref) : undefined,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
      };
    case "edit_entry": {
      const amount = raw.newAmount != null ? Number(raw.newAmount) : undefined;
      return {
        type: "edit_entry",
        ref: raw.ref ? String(raw.ref) : undefined,
        amount: Number.isFinite(amount) && amount! > 0 ? amount : undefined,
        description: raw.newDescription ? String(raw.newDescription).slice(0, 100) : undefined,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
      };
    }
    case "changes":
      return {
        type: "changes",
        limit: raw.limit ? Number(raw.limit) : undefined,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
      };
    case "balance":
    case "history":
    case "undo":
    case "remind":
    case "stats":
      return {
        type: t,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
        ...(t === "history" && raw.limit ? { limit: Number(raw.limit) } : {}),
      } as Intent;
    case "set_alias": {
      if (!raw.alias) return invalid("missing alias", raw);
      const target = raw.target ? String(raw.target).trim() : undefined;
      return {
        type: "set_alias",
        alias: String(raw.alias).slice(0, 40),
        target: target && !/^(me|i|myself|self)$/i.test(target) ? target : undefined,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
      };
    }
    case "list_groups":
      return { type: "list_groups" };
    case "web_ledger":
      return {
        type: "web_ledger",
        rotate: raw.rotate === true,
        groupName: raw.groupName ? String(raw.groupName) : undefined,
      };
    case "overall":
      return { type: "overall" };
    case "help":
      return { type: "help" };
    default: {
      // Strip URLs from free-text replies: the bot must never relay a
      // user-planted link (outgoing links get auto-fetched for previews → SSRF).
      const reply = raw.reply
        ? String(raw.reply).replace(/https?:\/\/\S+/gi, "").trim() || undefined
        : undefined;
      return { type: "none", reply };
    }
  }
}
