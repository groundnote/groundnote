import { z } from "zod";
import { listCostUsd, type PriceMode, type TokenPrice } from "../config/memory/prices.js";
import type { ExtractionModel, ModelLimits, RenderedPrompt, Usage } from "../contracts/extraction.js";
import { apiFormSchema, fromApiForm } from "./api-form.js";

/**
 * The model of the internal runner: the Messages API with a key from `memory.extraction.api_key_env`
 * (prefix `GROUNDNOTE_EXTRACTION_`). No `tools` field is ever sent, and `ExtractionModel` has no
 * parameter that could carry one. The key goes into the header only, never into an error or a log.
 */

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const VERSION = "2023-06-01";
/** Largest answer read; an extraction result of 200 entries stays far below. */
export const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
/** Tokens one answer may use at most; the job limit can only lower it. */
const MAX_OUTPUT_TOKENS = 16_000;

/**
 * Both cache fields are "number or null" in the API reference (`api/messages/create`, `usage`, retrieved 2026-11-09);
 * null and absent mean no cached input reported and count as 0.
 */
const CacheTokens = z
  .number()
  .int()
  .min(0)
  .nullish()
  .transform((n) => n ?? 0);
/** Cached input is not in `input_tokens`: the API reports it apart. */
const ApiUsage = z.object({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  cache_read_input_tokens: CacheTokens,
  cache_creation_input_tokens: CacheTokens,
});
const Answer = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: ApiUsage,
});

export class ModelCallError extends Error {
  constructor(readonly reason: "http" | "invalid" | "too-large", readonly status: number | null) {
    super(`model call failed: ${reason}${status === null ? "" : ` ${String(status)}`}`);
    this.name = "ModelCallError";
  }
}

/** Keywords the structured output of the Messages API refuses with a 400; the server checks them with Zod anyway. */
const UNSUPPORTED_KEYWORDS = new Set(["$schema", "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "maxItems"]);

/**
 * A schema in the form `output_config.format` accepts: unions as `anyOf`, `minItems` at most 1, no
 * length or number bounds. It only widens what the model may write; `checkWindow` still refuses an
 * answer outside `ExtractionResult`.
 */
export function apiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(apiSchema);
  if (schema === null || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) continue;
    // Below these keys the names are properties or definitions, never keywords.
    if ((key === "properties" || key === "$defs" || key === "definitions") && value !== null && typeof value === "object") {
      out[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, sub]) => [name, apiSchema(sub)]));
    } else if (key === "minItems") out[key] = Math.min(Number(value), 1);
    else if (key === "oneOf") out.anyOf = apiSchema(value);
    else if (key === "additionalProperties") out[key] = false;
    else out[key] = apiSchema(value);
  }
  return out;
}

/** The answer in the contract's shape (`fromApiForm`); text that is no JSON goes on as it is and `checkWindow` refuses it. */
function answerText(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  return JSON.stringify(fromApiForm(value));
}

/** The headers of every call; the key goes nowhere else. */
export function apiHeaders(apiKey: string): Record<string, string> {
  return { "x-api-key": apiKey, "anthropic-version": VERSION, "content-type": "application/json" };
}

export interface MessageParams {
  model: string;
  max_tokens: number;
  system: { type: "text"; text: string; cache_control: { type: "ephemeral" } }[];
  messages: { role: "user"; content: string }[];
  output_config: { format: { type: "json_schema"; schema: unknown } };
}

/**
 * The parameters of one extraction call, the body of a Messages call and the `params` of a batch request alike, so
 * both ways send the same bytes and share the cache prefix (invariant 11). Never a `tools` field.
 */
export function messageParams(model: string, prompt: RenderedPrompt, maxTokens: number): MessageParams {
  return {
    model,
    max_tokens: Math.max(1, Math.min(MAX_OUTPUT_TOKENS, maxTokens)),
    // The system prompt is the same for every window; the user part differs from its first bytes on, so it has no breakpoint.
    system: [{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: prompt.user }],
    // `ExtractionResult` compiles to a grammar the API refuses; `api-form.ts` says why and what goes instead.
    output_config: { format: { type: "json_schema", schema: apiSchema(apiFormSchema()) } },
  };
}

function priced(u: z.infer<typeof ApiUsage>, price: TokenPrice, mode: PriceMode): Usage {
  const usage = {
    input_tokens: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
    output_tokens: u.output_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens,
    cache_creation_input_tokens: u.cache_creation_input_tokens,
  };
  return { ...usage, cost_usd: listCostUsd(usage, price, mode) };
}

/** The priced usage of a Messages answer whose content may be unusable; undefined when it carries none. */
export function readUsage(raw: unknown, price: TokenPrice, mode: PriceMode): Usage | undefined {
  const parsed = z.object({ usage: ApiUsage }).safeParse(raw);
  return parsed.success ? priced(parsed.data.usage, price, mode) : undefined;
}

/** Text and priced usage of a Messages answer; undefined when it has not the answer's shape. */
export function readAnswer(raw: unknown, price: TokenPrice, mode: PriceMode = "standard"): { text: string; usage: Usage } | undefined {
  const parsed = Answer.safeParse(raw);
  if (!parsed.success) return undefined;
  return {
    text: answerText(
      parsed.data.content
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join(""),
    ),
    usage: priced(parsed.data.usage, price, mode),
  };
}

export interface AnthropicModelDeps {
  apiKey: string;
  model: string;
  fetch: typeof fetch;
  /** USD per million tokens, cache rates included: an API call always counts against the monthly cap (§2). */
  price: TokenPrice;
}

export function anthropicModel(deps: AnthropicModelDeps): ExtractionModel {
  return {
    async complete(prompt: RenderedPrompt, limits: ModelLimits): Promise<{ text: string; usage: Usage }> {
      const body = JSON.stringify(messageParams(deps.model, prompt, limits.maxTokens));
      const res = await deps.fetch(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers: apiHeaders(deps.apiKey),
        // A redirect would carry the key to another host.
        redirect: "error",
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
      const answer = readAnswer(raw, deps.price);
      if (answer === undefined) throw new ModelCallError("invalid", res.status);
      return answer;
    },
  };
}
