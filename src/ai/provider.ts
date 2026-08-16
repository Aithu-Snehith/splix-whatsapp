/**
 * Provider-neutral chat adapter for the agent loop. The loop speaks one
 * normalized transcript shape; each adapter converts to/from its native wire
 * format per call, so agent.ts and its tests never touch an SDK.
 */
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { config } from "../config.js";
import type { ImageInput } from "./parser.js";

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for the tool's input (shared verbatim by both providers). */
  schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** OpenAI only: arguments weren't valid JSON — the loop returns an error tool_result. */
  malformed?: boolean;
}

export type AgentTurn =
  | { role: "user"; text: string; image?: ImageInput }
  | { role: "assistant"; text?: string; toolCalls: ToolCall[] }
  | { role: "tool"; results: { id: string; content: string; isError?: boolean }[] };

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  stop: "end" | "tool_use" | "length" | "other";
  usage: { in: number; out: number };
}

/** gpt-5* / o-series: temperature is fixed and reasoning eats into the output budget. */
export const isReasoningModel = (model: string) => /^(gpt-5|o\d)/.test(model);

export interface ProviderAdapter {
  readonly name: string;
  chat(opts: {
    system: string;
    turns: AgentTurn[];
    tools: ToolDef[];
    maxTokens: number;
    model: string;
  }): Promise<ChatResult>;
}

class AnthropicAdapter implements ProviderAdapter {
  readonly name = "anthropic";
  constructor(private client: Anthropic) {}

  async chat(opts: {
    system: string;
    turns: AgentTurn[];
    tools: ToolDef[];
    maxTokens: number;
    model: string;
  }): Promise<ChatResult> {
    const messages: Anthropic.MessageParam[] = opts.turns.map((t) => {
      if (t.role === "user") {
        const content: Anthropic.ContentBlockParam[] = [];
        if (t.image)
          content.push({
            type: "image",
            source: { type: "base64", media_type: t.image.mime as "image/jpeg", data: t.image.base64 },
          });
        content.push({ type: "text", text: t.text || "(no caption)" });
        return { role: "user", content };
      }
      if (t.role === "assistant") {
        const content: Anthropic.ContentBlockParam[] = [];
        if (t.text) content.push({ type: "text", text: t.text });
        for (const c of t.toolCalls)
          content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
        return { role: "assistant", content };
      }
      // tool results ride in a user message; parallel calls stay in ONE message
      return {
        role: "user",
        content: t.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.id,
          content: r.content,
          is_error: r.isError || undefined,
        })),
      };
    });

    const res = await this.client.messages.create({
      model: opts.model,
      max_tokens: opts.maxTokens,
      // Newer non-Haiku Anthropic models reject explicit temperature with tools.
      ...(opts.model.includes("haiku") ? { temperature: 0 } : {}),
      system: opts.system,
      tools: opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.schema as Anthropic.Tool["input_schema"],
      })),
      messages,
    });

    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const toolCalls: ToolCall[] = res.content
      .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
      .map((b) => ({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }));
    const stop =
      res.stop_reason === "tool_use"
        ? "tool_use"
        : res.stop_reason === "end_turn"
          ? "end"
          : res.stop_reason === "max_tokens"
            ? "length"
            : "other";
    return {
      text,
      toolCalls,
      stop,
      usage: { in: res.usage?.input_tokens ?? 0, out: res.usage?.output_tokens ?? 0 },
    };
  }
}

class OpenAIAdapter implements ProviderAdapter {
  readonly name = "openai";
  constructor(private client: OpenAI) {}

  async chat(opts: {
    system: string;
    turns: AgentTurn[];
    tools: ToolDef[];
    maxTokens: number;
    model: string;
  }): Promise<ChatResult> {
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: "system", content: opts.system },
    ];
    for (const t of opts.turns) {
      if (t.role === "user") {
        const content: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [];
        if (t.image)
          content.push({
            type: "image_url",
            image_url: { url: `data:${t.image.mime};base64,${t.image.base64}` },
          });
        content.push({ type: "text", text: t.text || "(no caption)" });
        messages.push({ role: "user", content });
      } else if (t.role === "assistant") {
        messages.push({
          role: "assistant",
          content: t.text || null,
          ...(t.toolCalls.length
            ? {
                tool_calls: t.toolCalls.map((c) => ({
                  id: c.id,
                  type: "function" as const,
                  function: { name: c.name, arguments: JSON.stringify(c.input) },
                })),
              }
            : {}),
        });
      } else {
        // OpenAI has no is_error flag — prefix the content instead
        for (const r of t.results)
          messages.push({
            role: "tool",
            tool_call_id: r.id,
            content: (r.isError ? "ERROR: " : "") + r.content,
          });
      }
    }

    const res = await this.client.chat.completions.create({
      model: opts.model,
      max_completion_tokens: opts.maxTokens,
      // Reasoning models (gpt-5*, o*) reject non-default temperature.
      ...(isReasoningModel(opts.model) ? {} : { temperature: 0 }),
      tools: opts.tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.schema },
      })),
      messages,
    });

    const choice = res.choices[0];
    const toolCalls: ToolCall[] = [];
    for (const c of choice?.message?.tool_calls ?? []) {
      if (c.type !== "function") continue;
      try {
        toolCalls.push({ id: c.id, name: c.function.name, input: JSON.parse(c.function.arguments) });
      } catch {
        toolCalls.push({ id: c.id, name: c.function.name, input: {}, malformed: true });
      }
    }
    const stop =
      choice?.finish_reason === "tool_calls"
        ? "tool_use"
        : choice?.finish_reason === "stop"
          ? "end"
          : choice?.finish_reason === "length"
            ? "length"
            : "other";
    return {
      text: choice?.message?.content ?? "",
      toolCalls,
      stop,
      usage: { in: res.usage?.prompt_tokens ?? 0, out: res.usage?.completion_tokens ?? 0 },
    };
  }
}

/** Build the adapter for the configured provider, or null when no key is set. */
export function makeAdapter(): ProviderAdapter | null {
  if (config.provider === "anthropic" && config.anthropicApiKey)
    return new AnthropicAdapter(new Anthropic({ apiKey: config.anthropicApiKey }));
  if (config.provider === "openai" && config.openaiApiKey)
    return new OpenAIAdapter(new OpenAI({ apiKey: config.openaiApiKey }));
  return null;
}
