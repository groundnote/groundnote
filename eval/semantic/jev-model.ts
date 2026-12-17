/**
 * Which JEV model a measurement asks, shared by `eval:semantic`, `eval:prefilter` and `eval:support`. Only the
 * measurements can choose: a server takes its model from `search.reranker.model`, whose schema knows jev-1.14.0 alone.
 */
import { z } from "zod";
import { JEV_MODELS, MAX_ANSWER_BYTES, MAX_REQUESTS_PER_SCORE, type JevModel, type JevUsage } from "../../src/search/rerank/jev-client.js";

export const DEFAULT_JEV_MODEL: JevModel = "jev-1.14.0";
const FLAG = "--jev-model";

/**
 * `--jev-model <id>` or `--jev-model=<id>`; the default only where the flag is absent, so a flag without a value never
 * measures the wrong model. The refusal does not repeat the value: whatever was pasted there stays out of the output.
 */
export function jevModelArg(argv: readonly string[]): JevModel {
  const at = argv.findIndex((a) => a === FLAG || a.startsWith(`${FLAG}=`));
  if (at < 0) return DEFAULT_JEV_MODEL;
  const given = argv[at] ?? "";
  const wanted = given === FLAG ? (argv[at + 1] ?? "") : given.slice(FLAG.length + 1);
  if (!Object.hasOwn(JEV_MODELS, wanted)) throw new Error(`${FLAG} must be one of ${Object.keys(JEV_MODELS).join(", ")}`);
  return wanted as JevModel;
}

export function jevUsd(model: JevModel, tokens: number): number {
  return (tokens * JEV_MODELS[model].nanoUsdPerInputToken) / 1e9;
}

/**
 * The most input tokens one ask can cost: a token per byte of its body, for the request and its one retry. The estimate of
 * the JEV client (four characters per token) is no ceiling: on short bodies the provider counted 2.3 times as much
 * (eval/prefilter/results/jev-synthetic.json, the recorded jev-1.14.0 run, 17485 tokens against 7669; no run writes that
 * file, see `--out` of eval:prefilter).
 */
export function bodyCeilingTokens(body: string): number {
  return Buffer.byteLength(body, "utf8") * MAX_REQUESTS_PER_SCORE;
}

/** Tokens one ask is booked with against a cap: what the provider reported, or the ceiling where a request reported nothing, since the client books only its estimate for those. */
export function bookedTokens(usage: JevUsage, ceiling: number): number {
  return usage.unmeteredCalls === 0 ? usage.inputTokens : Math.max(ceiling, usage.inputTokens);
}

/** A model id as the provider writes it; anything else does not go into a result file. */
const Named = z.object({ model: z.string().regex(/^jev-[a-z0-9.-]{1,40}$/) });

/**
 * The copy of an answer as text, read no further than the JEV client reads the answer itself (`MAX_ANSWER_BYTES`); null
 * past it. An endless answer would otherwise be read here to the end, before the client could refuse it.
 */
async function readCopy(response: Response): Promise<string | null> {
  // A cancel of the copy is not awaited: a branch of a cloned body cancels only once the other branch, which the JEV client
  // reads after this, is cancelled or done too. The copy must be cancelled all the same, or the client's own cancel waits.
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return "";
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

function modelOf(text: string | null): string {
  if (text === null) return "unreported";
  try {
    const parsed = Named.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.model : "unreported";
  } catch {
    return "unreported";
  }
}

/**
 * Counts the model each successful answer names, beside the one that was asked. It reads a copy of the answer in front of
 * the JEV client, which keeps scores and usage only, so the server's client stays as it is.
 */
export class AnsweredModels {
  readonly counts: Record<string, number> = {};

  constructor(private readonly send: typeof fetch) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const response = await this.send(input, init);
    if (!response.ok) return response;
    const model = modelOf(await readCopy(response.clone()));
    this.counts[model] = (this.counts[model] ?? 0) + 1;
    return response;
  };
}
