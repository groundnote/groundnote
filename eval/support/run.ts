/**
 * The quote-support judge (`src/extraction/support.ts`) on 60 invented German cases: the server's own question and its own
 * boundaries, one JEV call per case.
 *
 *   pnpm eval:support -- --dry-run                      # tokens and cost, no key, no network
 *   pnpm eval:support                                   # jev-1.14.0, writes results/jev-1.14.0.json
 *   pnpm eval:support -- --jev-model jev-1.16.0         # the same cases with another JEV model
 *   pnpm eval:support -- --out <name>                   # results/<name>.json, for a repeated run
 *
 * Hard cap `--cap-usd`, default and most 0.05: a call that could pass it is not sent. Key from `TYPESAFE_API_KEY` or the
 * keychain, never printed. Prints and writes numbers, case ids and model names only, never the text of a case.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SUPPORT_QUESTION, SUPPORT_TIMEOUT_MS, supportAskCost } from "../../src/extraction/support.js";
import { jevAskBody, jevClient, MAX_REQUESTS_PER_SCORE, type JevAsk, type JevModel, type JevResult } from "../../src/search/rerank/jev-client.js";
import { percentile, typesafeKey } from "../semantic/harness.js";
import { AnsweredModels, jevModelArg, jevUsd } from "../semantic/jev-model.js";
import { loadCases, type SupportCase } from "./cases.js";
import { supportMetrics, type ScoredCase } from "./metrics.js";

const here = dirname(fileURLToPath(import.meta.url));
export const MAX_CAP_USD = 0.05;
/** No scope file and no production path: the cases are invented and come from `cases.json`, so nothing can be erased meanwhile. */
const FROM_FILE = (): boolean => true;

/** What a run reaches outside its own code; the tests script it, so none of them has a network or a key. */
export interface SupportDeps {
  fetch: typeof fetch;
  key: () => string | null;
  out: (line: string) => void;
  resultsDir: string;
}

/** The ask as the server sends it (`supportAsk` in src/memory/runtime.ts); test/eval/support.test.ts compares the two bodies. */
export function supportAskOf(c: Pick<SupportCase, "window" | "statement">): Pick<JevAsk, "question" | "criteria" | "state" | "items"> {
  return { ...SUPPORT_QUESTION, state: { source: c.window }, items: [{ statement: c.statement }] };
}

/**
 * The most input tokens one case can cost: a token per byte of the body, for the request and its one retry. The estimate of
 * the JEV client (four characters per token) is no ceiling: on short bodies the provider counted 2.3 times as much
 * (eval/prefilter/results/jev-synthetic.json, 17485 tokens against 7669).
 */
export function ceilingTokens(model: JevModel, c: Pick<SupportCase, "window" | "statement">): number {
  return Buffer.byteLength(jevAskBody(model, supportAskOf(c)), "utf8") * MAX_REQUESTS_PER_SCORE;
}

const usd = (x: number): number => Number(x.toFixed(5));

function failureOf(result: Extract<JevResult, { ok: false }>): string {
  return result.status === null || result.reason !== "http" ? result.reason : `http ${String(result.status)}`;
}

export async function supportEval(argv: readonly string[], deps: SupportDeps): Promise<void> {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : (argv[i + 1] ?? "");
  };
  const model = jevModelArg(argv);
  const cap = Number(arg("--cap-usd") ?? String(MAX_CAP_USD));
  if (!(cap > 0 && cap <= MAX_CAP_USD)) throw new Error(`--cap-usd must be above 0 and at most ${String(MAX_CAP_USD)}`);
  const out = arg("--out") ?? model;
  if (!/^\w[\w.-]*$/.test(out)) throw new Error("--out must be a plain file name");
  const cases = loadCases(join(here, "cases.json"), join(here, "reference.json"));
  const estimate = cases.reduce((s, c) => s + supportAskCost(model, c.window, c.statement).tokens, 0);
  const ceiling = cases.reduce((s, c) => s + ceilingTokens(model, c), 0);
  const head = { model, cases: cases.length, estimatedTokens: estimate, estimatedUsd: usd(jevUsd(model, estimate)), ceilingTokens: ceiling, ceilingUsd: usd(jevUsd(model, ceiling)), capUsd: cap };
  if (argv.includes("--dry-run")) {
    deps.out(JSON.stringify(head));
    return;
  }
  const key = deps.key();
  if (key === null) throw new Error("no TYPESAFE_API_KEY and no keychain item typesafe-api-key");
  const answered = new AnsweredModels(deps.fetch);
  const client = jevClient({ apiKey: key, model, fetch: answered.fetch, now: () => performance.now() });
  const scored: ScoredCase[] = [];
  const scores: Record<string, number> = {};
  const failures: Record<string, number> = {};
  const times: number[] = [];
  let spentTokens = 0;
  let stoppedAtCap = false;
  for (const c of cases) {
    const most = ceilingTokens(model, c);
    if (jevUsd(model, spentTokens + most) > cap) {
      stoppedAtCap = true;
      break;
    }
    const t0 = performance.now();
    const result = await client.ask({ ...supportAskOf(c), deadline: t0 + SUPPORT_TIMEOUT_MS, signal: AbortSignal.timeout(SUPPORT_TIMEOUT_MS), stillSendable: FROM_FILE });
    times.push(performance.now() - t0);
    // a request without reported usage counts with its ceiling, since the client books only its estimate
    spentTokens += result.usage.unmeteredCalls === 0 ? result.usage.inputTokens : Math.max(most, result.usage.inputTokens);
    const score = result.ok ? result.scores[0] : undefined;
    if (score === undefined) {
      const reason = result.ok ? "invalid" : failureOf(result);
      failures[reason] = (failures[reason] ?? 0) + 1;
      continue;
    }
    scores[c.id] = score;
    scored.push({ support: c.support, kind: c.kind, score });
  }
  const report = {
    ...head,
    answeredModels: answered.counts,
    scored: scored.length,
    failures,
    stoppedAtCap,
    spentTokens,
    spentUsd: usd(jevUsd(model, spentTokens)),
    p50Ms: Math.round(percentile(times, 0.5)),
    p95Ms: Math.round(percentile(times, 0.95)),
    ...supportMetrics(scored),
    scores,
  };
  deps.out(JSON.stringify(report));
  mkdirSync(deps.resultsDir, { recursive: true });
  writeFileSync(join(deps.resultsDir, `${out}.json`), JSON.stringify(report, null, 1) + "\n");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deps: SupportDeps = {
    fetch: (input, init) => fetch(input, init),
    key: typesafeKey,
    out: (line) => {
      console.log(line);
    },
    resultsDir: join(here, "results"),
  };
  supportEval(process.argv.slice(2), deps).catch((error: unknown) => {
    // our own checks carry no data; a library message could
    const own = error instanceof Error && /^(no |--|support cases)/.test(error.message);
    console.error(`failed: ${error instanceof Error ? error.name : typeof error}${own ? `: ${error.message}` : ""}`);
    process.exitCode = 1;
  });
}
