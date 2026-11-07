import { z } from "zod";
import type { ExtractionModel, RenderedPrompt, Usage } from "../contracts/extraction.js";

/**
 * The model of the internal runner: the Messages API with a key from `memory.extraction.api_key_env`
 * (prefix `GROUNDNOTE_EXTRACTION_`). No `tools` field is ever sent, and `ExtractionModel` has no
 * parameter that could carry one. The key goes into the header only, never into an error or a log.
 */

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const VERSION = "2023-06-01";
/** Largest answer read; an extraction result of 200 entries stays far below. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
/** Tokens one answer may use at most; the job limit can only lower it. */
const MAX_OUTPUT_TOKENS = 16_000;

const Answer = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({ input_tokens: z.number().int().min(0), output_tokens: z.number().int().min(0) }),
});

export class ModelCallError extends Error {
  constructor(readonly reason: "http" | "invalid" | "too-large", readonly status: number | null) {
    super(`model call failed: ${reason}${status === null ? "" : ` ${String(status)}`}`);
    this.name = "ModelCallError";
  }
}

export interface AnthropicModelDeps {
  apiKey: string;
  model: string;
  fetch: typeof fetch;
  /** USD per million input and output tokens: an API call always counts against the monthly cap (§2). */
  price: { input: number; output: number };
}

export function anthropicModel(deps: AnthropicModelDeps): ExtractionModel {
  return {
    async complete(prompt: RenderedPrompt, limits: { maxTokens: number; signal?: AbortSignal }): Promise<{ text: string; usage: Usage }> {
      const body = JSON.stringify({
        model: deps.model,
        max_tokens: Math.max(1, Math.min(MAX_OUTPUT_TOKENS, limits.maxTokens)),
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
      });
      const res = await deps.fetch(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers: { "x-api-key": deps.apiKey, "anthropic-version": VERSION, "content-type": "application/json" },
        body,
        ...(limits.signal === undefined ? {} : { signal: limits.signal }),
      });
      const text = await res.text();
      if (text.length > MAX_ANSWER_BYTES) throw new ModelCallError("too-large", res.status);
      if (!res.ok) throw new ModelCallError("http", res.status);
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new ModelCallError("invalid", res.status);
      }
      const parsed = Answer.safeParse(raw);
      if (!parsed.success) throw new ModelCallError("invalid", res.status);
      const { input_tokens, output_tokens } = parsed.data.usage;
      const cost = (input_tokens * deps.price.input + output_tokens * deps.price.output) / 1_000_000;
      return {
        text: parsed.data.content
          .filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join(""),
        usage: { input_tokens, output_tokens, cost_usd: cost },
      };
    },
  };
}
