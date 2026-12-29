import { describe, expect, it } from "vitest";
import { ENTRY_KINDS } from "../../../src/contracts/kinds.js";
import { BATCH_MIN_WINDOW_TOKENS, batchWindowTokens } from "../../../src/extraction/batch.js";
import { neededWithRetry, OUTPUT_TOKENS_EXPECTED, promptNeed } from "../../../src/extraction/estimate.js";
import { outputSchema, renderPrompt } from "../../../src/extraction/prompt.js";
import { DEFAULT_RELATION_KINDS } from "../../../src/graph/config.js";

/** An invented mail window of `chars` characters in segments of 10 000. */
function pack(index: number, count: number, chars: number): Parameters<typeof renderPrompt>[0] {
  const text = "Die Rechnung der Beispiel Energie GmbH ist am Monatsende fällig. ".repeat(Math.ceil(chars / 66)).slice(0, chars);
  const segments = Array.from({ length: Math.ceil(chars / 10_000) }, (_, i) => ({ n: i + 1, speaker: null, text: text.slice(i * 10_000, (i + 1) * 10_000) }));
  return {
    scope: "acme",
    source: { id: "mail:rechnung@example.org", version: 1, kind: "mail", title: "Rechnung", occurred_at: "2026-11-01T10:00:00Z" },
    window: { index, count, first: 1, last: segments.length },
    segments,
    participants: [],
    candidates: [],
    previous: null,
    trait_keys: [],
    entity_types: ["organisation", "person"],
    kinds: [...ENTRY_KINDS],
    today: "2026-11-01",
  };
}

describe("the output share of a window in a batch (D436, R2)", () => {
  it("leaves a job of 3 windows of 20 000 characters in the batch with about the expected output per window", () => {
    const schema = outputSchema();
    const windows = [1, 2, 3].map((i) => ({ pack: pack(i, 3, 20_000), prompt: renderPrompt(pack(i, 3, 20_000), DEFAULT_RELATION_KINDS) }));
    const granted = neededWithRetry(promptNeed(windows.map((w) => w.prompt), schema, 1));
    const share = batchWindowTokens({ max_tokens: granted, windows, output_schema: schema, charge: { cache_read: 1, cache_write: 1, input_factor: 1 } });
    expect(share).toBeGreaterThanOrEqual(Math.max(BATCH_MIN_WINDOW_TOKENS, OUTPUT_TOKENS_EXPECTED));
  });
});
