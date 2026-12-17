/**
 * Which JEV model a measurement asks, shared by `eval:semantic`, `eval:prefilter` and `eval:support`. Only the
 * measurements can choose: a server takes its model from `search.reranker.model`, whose schema knows jev-1.14.0 alone.
 */
import { z } from "zod";
import { readLimited } from "../../src/feeders/provider-http.js";
import { JEV_MODELS, type JevModel } from "../../src/search/rerank/jev-client.js";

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

/** A model id as the provider writes it; anything else does not go into a result file. */
const Named = z.object({ model: z.string().regex(/^jev-[a-z0-9.-]{1,40}$/) });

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
    const model = modelOf(await readLimited(response.clone()));
    this.counts[model] = (this.counts[model] ?? 0) + 1;
    return response;
  };
}
