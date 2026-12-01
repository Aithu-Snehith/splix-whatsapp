import "dotenv/config";
import { dirname, join } from "node:path";

export type Provider = "anthropic" | "openai" | "none";

const anthropicKey = process.env.ANTHROPIC_API_KEY ?? "";
const openaiKey = process.env.OPENAI_API_KEY ?? "";

/**
 * Pick the LLM provider. Explicit SPLIX_PROVIDER wins; otherwise we infer
 * from whichever key is present (preferring Anthropic if both are set).
 */
function resolveProvider(): Provider {
  const explicit = (process.env.SPLIX_PROVIDER ?? "").toLowerCase().trim();
  if (explicit === "anthropic" || explicit === "openai") return explicit;
  if (explicit && explicit !== "none") {
    console.warn(`Unknown SPLIX_PROVIDER="${explicit}", ignoring.`);
  }
  if (anthropicKey) return "anthropic";
  if (openaiKey) return "openai";
  return "none";
}

const provider = resolveProvider();

/** Sensible per-provider default model when SPLIX_MODEL is not set. */
const defaultModel: Record<Provider, string> = {
  anthropic: "claude-haiku-4-5",
  // 4o-mini was measurably too weak for the agent loop (refusals, payer
  // mix-ups in prod logs). Full 4.1: strongest tool-following at chat
  // prices the user accepted; SPLIX_MODEL overrides.
  openai: "gpt-4.1",
  none: "",
};

export const config = {
  /** Which LLM backend to use for natural-language parsing. */
  provider,
  /** Anthropic API key. Used when provider === "anthropic". */
  anthropicApiKey: anthropicKey,
  /** OpenAI API key. Used when provider === "openai". */
  openaiApiKey: openaiKey,
  /** Model used for parsing messages into intents. Defaults depend on provider. */
  model: process.env.SPLIX_MODEL ?? defaultModel[provider],
  /**
   * Model for bill-photo reading. Real receipts need a stronger eye than chat
   * parsing: default gpt-4.1 on OpenAI (only image messages pay for it).
   */
  visionModel:
    process.env.SPLIX_VISION_MODEL ??
    (provider === "openai" ? "gpt-4.1" : (process.env.SPLIX_MODEL ?? defaultModel[provider])),
  /** Where the SQLite DB lives. */
  dbPath: process.env.SPLIX_DB ?? "./data/splix.db",
  /** Where attachment photos live. Back this up with the DB (see DEPLOY.md). */
  attachDir: process.env.SPLIX_ATTACH_DIR ?? join(dirname(process.env.SPLIX_DB ?? "./data/splix.db"), "attachments"),
  /** Where the WhatsApp auth session lives (never commit this). */
  authDir: process.env.SPLIX_AUTH ?? "./data/auth",
  /**
   * The bot's own number, digits only with country code (e.g. 919876543210).
   * When set, linking prints a pairing code instead of a QR. Only used while
   * the session isn't linked yet.
   */
  pairPhone: (process.env.SPLIX_PAIR_PHONE ?? "").replace(/\D/g, ""),
  /** Default currency symbol for display. */
  currency: process.env.SPLIX_CURRENCY ?? "₹",
  /** Bot display name, used in help text and to detect being addressed by name. */
  botName: process.env.SPLIX_NAME ?? "Splix",
  /**
   * When true, the bot also watches un-mentioned group messages for expenses
   * (keyword pre-filter + LLM). Default off: it only acts when @mentioned,
   * replied to, or called by name — simple and deterministic.
   */
  autoCapture: process.env.SPLIX_AUTO_CAPTURE === "1",
  /**
   * Agentic tool-use loop instead of the single-shot intent parser. Handles
   * multi-action messages and grounds answers in ledger data. Off by default
   * until it has soaked in prod (Phase 4 removes the flag).
   */
  agentEnabled: process.env.SPLIX_AGENT === "1",
  /** Max model⇄tools iterations per message before the loop bails out. */
  agentMaxIter: Number(process.env.SPLIX_AGENT_MAX_ITER ?? 8),
  /** Amounts above this require an explicit user confirmation before writing. */
  maxAmount: Number(process.env.SPLIX_MAX_AMOUNT ?? 100000),
  /** Port for the read-only web ledger. 0 disables it. */
  webPort: Number(process.env.SPLIX_WEB_PORT ?? 8080),
  /** Public base URL used when sharing web-ledger links. */
  webBase: process.env.SPLIX_WEB_BASE ?? `http://localhost:${process.env.SPLIX_WEB_PORT ?? 8080}`,
};
