/**
 * The agent loop: model ⇄ tools until the request is fully handled.
 * Provider-neutral (see provider.ts) so tests can script a MockAdapter.
 */
import { config } from "../config.js";
import type { Intent } from "../core/intents.js";
import type { Service, ExecContext } from "../core/service.js";
import type { Ledger } from "../core/ledger.js";
import type { Member } from "../core/names.js";
import type { ImageInput, ParseContext } from "./parser.js";
import { isReasoningModel, type AgentTurn, type ProviderAdapter } from "./provider.js";
import { AGENT_TOOLS, executeTool } from "./tools.js";
import { draftMessage, type Draft, type DraftReason } from "../core/draft.js";
import { agentSystemPrompt } from "./prompt.js";

export interface AgentDeps {
  adapter: ProviderAdapter;
  service: Service;
  ledger: Ledger;
}

export interface AgentResult {
  reply?: string;
  /** Last write's entry, for anchoring the sent confirmation message. */
  txRef?: { kind: "expense" | "settlement"; id: number };
  /** Every write's entry, in order — the handler keeps the bill photo on each. */
  txRefs?: { kind: "expense" | "settlement"; id: number }[];
  toGroup?: { jid: string; name: string; text: string };
  /** Loop stopped to ask "who did you mean?" — handler stashes this. */
  /** draftReason: the write was being drafted — the answer re-drafts it, never writes. */
  clarify?: { ref: string; candidates: Member[]; intent: Intent; draftReason?: DraftReason };
  /** Writes held as drafts until the sender says yes. */
  drafts?: Draft[];
}

const MAX_REPLY_CHARS = 1200;

/** Model free text is untrusted: strip links (outgoing URLs get auto-previewed → SSRF) and cap length. */
function sanitize(text: string): string | undefined {
  const t = text.replace(/https?:\/\/\S+/gi, "").trim();
  if (!t) return undefined;
  return t.length > MAX_REPLY_CHARS ? t.slice(0, MAX_REPLY_CHARS) + "…" : t;
}

export async function runAgent(
  text: string,
  promptCtx: ParseContext,
  execCtx: ExecContext,
  deps: AgentDeps,
  image?: ImageInput,
  opts: { forceDraft?: boolean; imageFloor?: boolean } = {}
): Promise<AgentResult | null> {
  const system = agentSystemPrompt(promptCtx, !!image);
  const model = image ? config.visionModel : config.model;
  // Reasoning models spend hidden thinking tokens from the same budget.
  const baseTokens = (image ? 1500 : 1024) * (isReasoningModel(model) ? 4 : 1);
  const turns: AgentTurn[] = [
    { role: "user", text: `Message from ${promptCtx.senderName}: """${text || "(no text)"}"""`, image },
  ];

  const confirmations: string[] = [];
  const drafts: Draft[] = [];
  let txRef: AgentResult["txRef"];
  const txRefs: NonNullable<AgentResult["txRefs"]> = [];
  let toGroup: AgentResult["toGroup"];
  let closing: string | undefined;
  let totalIn = 0;
  let totalOut = 0;
  // Thrash guard: identical calls repeated across iterations get the cached
  // result (reads) or a refusal (writes — repeating one would double-record).
  const executed = new Map<string, { content: string; isWrite: boolean; drafted?: boolean }>();

  try {
    for (let iter = 1; iter <= config.agentMaxIter; iter++) {
      let maxTokens = baseTokens;
      let res = await deps.adapter.chat({ system, turns, tools: AGENT_TOOLS, maxTokens, model });
      if (res.stop === "length") {
        // Truncated output (partial tool calls) is garbage — one retry with more room.
        console.error(`[agent] iter=${iter} truncated at ${maxTokens} tokens, retrying at 2x`);
        maxTokens *= 2;
        res = await deps.adapter.chat({ system, turns, tools: AGENT_TOOLS, maxTokens, model });
      }
      totalIn += res.usage.in;
      totalOut += res.usage.out;
      if (process.env.SPLIX_DEBUG) {
        const calls = res.toolCalls.map((c) => `${c.name}${JSON.stringify(c.input).slice(0, 200)}`).join(" ");
        console.log(
          `[agent] iter=${iter} stop=${res.stop} in=${res.usage.in} out=${res.usage.out} text=${JSON.stringify(res.text.slice(0, 150))} calls=[${calls}]`
        );
      }

      if (res.stop === "length") {
        console.error(`[agent] iter=${iter} still truncated at ${maxTokens} tokens, giving up`);
        closing = "😵 That was a lot at once and I got cut off — try splitting it into smaller messages.";
        break;
      }

      if (res.toolCalls.length === 0) {
        closing = res.text;
        break;
      }

      turns.push({ role: "assistant", text: res.text || undefined, toolCalls: res.toolCalls });
      const results: { id: string; content: string; isError?: boolean }[] = [];
      let clarify: AgentResult["clarify"] | undefined;
      let pauseQuestion: string | undefined;

      for (const call of res.toolCalls) {
        if (clarify) {
          // Once we're waiting on the user, later calls in the same turn can't run.
          results.push({ id: call.id, content: "not executed — waiting for the user's answer", isError: true });
          continue;
        }
        if (call.malformed) {
          results.push({ id: call.id, content: "arguments were not valid JSON — retry with valid JSON", isError: true });
          continue;
        }
        // `confirm` only asks for a draft — it isn't part of what gets written.
        // Keyed with it, a drafted add re-called without the flag would record
        // straight away, and the pending draft would double it on "yes".
        const { confirm: _confirm, ...keyInput } = (call.input ?? {}) as Record<string, unknown>;
        const dedupeKey = `${call.name}:${JSON.stringify(keyInput)}`;
        const seen = executed.get(dedupeKey);
        if (seen) {
          results.push(
            seen.drafted
              ? { id: call.id, content: "already drafted this exact call — it's waiting for the user's yes. Don't call it again.", isError: true }
              : seen.isWrite
              ? { id: call.id, content: "already executed this exact call earlier — NOT repeated (it would double-record). Move on.", isError: true }
              : { id: call.id, content: seen.content + "\n(cached — you already called this with the same input)" }
          );
          continue;
        }
        const outcome = await executeTool(call.name, call.input, {
          exec: execCtx,
          service: deps.service,
          ledger: deps.ledger,
          userText: text,
          hasImage: !!image || !!opts.imageFloor,
          forceDraft: opts.forceDraft,
        });
        if (!outcome.isError && !outcome.clarify && !outcome.draft) {
          if (outcome.confirmation) {
            // A write changes ledger state — cached read results are now stale.
            for (const [k, v] of executed) if (!v.isWrite) executed.delete(k);
          }
          executed.set(dedupeKey, { content: outcome.content, isWrite: !!outcome.confirmation });
        }
        if (process.env.SPLIX_DEBUG) {
          console.log(
            `[agent]   tool=${call.name} ${outcome.isError ? "ERROR" : outcome.clarify ? "CLARIFY" : outcome.draft ? "DRAFT" : "ok"}: ${outcome.content.slice(0, 200)}`
          );
        }
        if (outcome.draft) {
          drafts.push(outcome.draft);
          executed.set(dedupeKey, { content: outcome.content, isWrite: true, drafted: true }); // a repeat must not draft twice
          results.push({ id: call.id, content: outcome.content });
          continue;
        }
        if (outcome.clarify) {
          clarify = {
            ref: outcome.clarify.ref, candidates: outcome.clarify.candidates, intent: outcome.clarify.intent,
            draftReason: outcome.clarify.draftReason,
          };
          pauseQuestion = outcome.clarify.question;
          results.push({ id: call.id, content: outcome.content, isError: true });
          continue;
        }
        if (outcome.confirmation) confirmations.push(outcome.confirmation);
        if (outcome.txRef) {
          txRef = outcome.txRef;
          txRefs.push(outcome.txRef);
        }
        if (outcome.toGroup) toGroup = outcome.toGroup;
        results.push({ id: call.id, content: outcome.content, isError: outcome.isError });
      }

      if (clarify) {
        // Ask now; the pending flow in the handler resumes the stashed intent on answer.
        const draftBlock = drafts.length ? draftMessage(drafts) : undefined;
        const reply = [...confirmations, draftBlock, pauseQuestion].filter(Boolean).join("\n\n");
        console.log(`[agent] done iters=${iter} tokens=${totalIn}/${totalOut} outcome=clarify drafts=${drafts.length}`);
        return {
          reply,
          txRef,
          txRefs: txRefs.length ? txRefs : undefined,
          toGroup,
          clarify,
          drafts: drafts.length ? drafts : undefined,
        };
      }

      turns.push({ role: "tool", results });

      if (iter === config.agentMaxIter) {
        console.error(`[agent] iteration cap (${config.agentMaxIter}) hit`);
        closing = confirmations.length ? "⚠️ I had to stop early — the above is what I completed." : undefined;
      }
    }
  } catch (err) {
    console.error("[agent] failed:", err);
    if (confirmations.length === 0 && drafts.length === 0) return null; // handler sends the generic fallback
    // Only claim completed work when something was actually recorded.
    closing = confirmations.length
      ? "⚠️ Something went wrong partway — the above is what I completed."
      : "⚠️ Something went wrong partway.";
  }

  console.log(`[agent] done tokens=${totalIn}/${totalOut} confirmations=${confirmations.length} drafts=${drafts.length}`);
  const draftBlock = drafts.length ? draftMessage(drafts) : undefined;
  const reply = [...confirmations, closing ? sanitize(closing) : undefined, draftBlock].filter(Boolean).join("\n\n");
  return {
    reply: reply || undefined,
    txRef,
    txRefs: txRefs.length ? txRefs : undefined,
    toGroup,
    drafts: drafts.length ? drafts : undefined,
  };
}
