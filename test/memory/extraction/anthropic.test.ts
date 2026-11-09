import { describe, expect, it } from "vitest";
import { apiFormSchema } from "../../../src/extraction/api-form.js";
import { anthropicModel, apiSchema } from "../../../src/extraction/anthropic.js";
import { outputSchema } from "../../../src/extraction/prompt.js";

/** The request body of one call of the internal runner, as bytes. */
async function sentBody(maxTokens: number): Promise<string> {
  let body = "";
  const fetchFn = ((_url: string, init: RequestInit) => {
    body = init.body as string;
    return Promise.resolve(new Response(JSON.stringify({ content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 }));
  }) as typeof fetch;
  await anthropicModel({ apiKey: "k", model: "claude-opus-5-5", fetch: fetchFn, price: { input_usd_per_mtok: 1, output_usd_per_mtok: 1 } }).complete(
    { system: "SYSTEM", user: "USER" },
    { maxTokens, schema: outputSchema() },
  );
  return body;
}

describe("the request body of the internal runner", () => {
  // Fixed bytes: a batch request carries the same parameters, so a change here changes both ways and the cache prefix.
  const schema = JSON.stringify(apiSchema(apiFormSchema()));
  const expected = (maxTokens: number): string =>
    `{"model":"claude-opus-5-5","max_tokens":${String(maxTokens)},` +
    `"system":[{"type":"text","text":"SYSTEM","cache_control":{"type":"ephemeral"}}],` +
    `"messages":[{"role":"user","content":"USER"}],` +
    `"output_config":{"format":{"type":"json_schema","schema":${schema}}}}`;

  it("keeps its bytes: model, max_tokens, cached system, user message, output_config, in this order", async () => {
    expect(await sentBody(500)).toBe(expected(500));
  });

  it("caps max_tokens at 16 000 and raises it to at least 1", async () => {
    expect(await sentBody(99_999)).toBe(expected(16_000));
    expect(await sentBody(0)).toBe(expected(1));
  });
});
