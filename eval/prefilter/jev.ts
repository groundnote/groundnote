/**
 * M2: JEV (TypeSafe, USA) as a pre-filter in front of the extraction. One `noul` per mail: does it
 * carry anything worth storing? Scores against the labels of extraction jobs (`done` = useful).
 *
 *   pnpm eval:prefilter -- --dry-run                         # tokens and cost estimate, no key, no network
 *   pnpm eval:prefilter                                      # synthetic set mails.json, writes results/jev-1.14.0-synthetic.json
 *   pnpm eval:prefilter -- --jev-model jev-1.16.0            # another JEV model (default jev-1.14.0), results/<model>-synthetic.json
 *   pnpm eval:prefilter -- --out <name>                      # results/<name>.json, for a repeated run
 *   pnpm eval:prefilter -- --input <jsonl> --scopes <scope>   # local labels, prints numbers only
 *
 * Items: `{ id, scope, label: 0|1, text }`, as JSON array or JSON lines. Only items of `--scopes`
 * (default `synthetic`) are sent; `privat` is refused outright, in any case and with spaces around it. Hard cap
 * `--cap-usd` (default 0.05): a call that could pass it with its ceiling (`bodyCeilingTokens`) is not sent. Key from `TYPESAFE_API_KEY` or the keychain,
 * never printed. Prints and writes numbers only, never mail text.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { estimatedInputTokens, jevAskBody, jevClient, type JevAsk } from "../../src/search/rerank/jev-client.js";
import { typesafeKey } from "../semantic/harness.js";
import { AnsweredModels, bodyCeilingTokens, bookedTokens, jevModelArg, jevUsd } from "../semantic/jev-model.js";
import { load, PREFILTER_QUESTION } from "./items.js";
import { auc, bestCut, cutAt, type Scored } from "./metrics.js";

const here = dirname(fileURLToPath(import.meta.url));
const REFUSED = new Set(["privat"]);
/** A scope typed by hand or written in a label file: `Privat` or ` privat ` is the same scope and must not pass (A-14371). */
const refused = (scope: string): boolean => REFUSED.has(scope.trim().toLowerCase());
const TIMEOUT_MS = 20_000;
/**
 * No production path (nothing in src/ imports eval/): the items come from a file (`--input <jsonl>`, which may hold real
 * labels of extraction jobs), not from a scope file, so no tombstone reaches them while a call waits (D472).
 */
const FROM_FILE = (): boolean => true;

/** What a run reaches outside its own code; the tests script it, so none of them has a network or a key. */
export interface PrefilterDeps {
  fetch: typeof fetch;
  key: () => string | null;
  out: (line: string) => void;
  resultsDir: string;
}

export function prefilterAskOf(text: string): Pick<JevAsk, "question" | "criteria" | "state" | "items"> {
  return { ...PREFILTER_QUESTION, state: { mail: text }, items: [{}] };
}

export async function prefilter(argv: readonly string[], deps: PrefilterDeps): Promise<void> {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : (argv[i + 1] ?? "");
  };
  const model = jevModelArg(argv);
  // the recorded jev-1.14.0 run, results/jev-synthetic.json, is named by no model, so no run overwrites it
  const out = arg("--out") ?? `${model}-synthetic`;
  if (!/^\w[\w.-]*$/.test(out)) throw new Error("--out must be a plain file name");
  const usdOf = (tokens: number): number => jevUsd(model, tokens);
  const synthetic = arg("--input") === undefined;
  const input = arg("--input") ?? join(here, "mails.json");
  const scopes = new Set((arg("--scopes") ?? "synthetic").split(","));
  for (const s of scopes) if (refused(s)) throw new Error(`no JEV on scope ${s}`);
  const cap = Number(arg("--cap-usd") ?? "0.05");
  if (!(cap > 0 && cap <= 1)) throw new Error("--cap-usd must be in (0, 1]");
  const all = load(input);
  const items = all.filter((i) => scopes.has(i.scope) && !refused(i.scope));
  const estimate = items.reduce((s, i) => s + estimatedInputTokens(jevAskBody(model, prefilterAskOf(i.text))), 0);
  const head = { input: synthetic ? "eval/prefilter/mails.json" : "local file", model, items: items.length, skippedOtherScope: all.length - items.length, useful: items.filter((i) => i.label === 1).length, empty: items.filter((i) => i.label === 0).length, estimatedTokens: estimate, estimatedUsd: Number(usdOf(estimate).toFixed(5)), capUsd: cap };
  if (argv.includes("--dry-run")) {
    deps.out(JSON.stringify(head));
    return;
  }
  const key = deps.key();
  if (key === null) throw new Error("no TYPESAFE_API_KEY and no keychain item typesafe-api-key");
  const answered = new AnsweredModels(deps.fetch);
  const client = jevClient({ apiKey: key, model, fetch: answered.fetch, now: () => performance.now() });
  const scored: Scored[] = [];
  let spentTokens = 0;
  let failed = 0;
  let stoppedAtCap = false;
  const times: number[] = [];
  for (const item of items) {
    const ask = prefilterAskOf(item.text);
    const most = bodyCeilingTokens(jevAskBody(model, ask));
    if (usdOf(spentTokens + most) > cap) {
      stoppedAtCap = true;
      break;
    }
    const t0 = performance.now();
    const result = await client.ask({ ...ask, deadline: performance.now() + TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS), stillSendable: FROM_FILE });
    times.push(performance.now() - t0);
    spentTokens += bookedTokens(result.usage, most);
    const score = result.ok ? result.scores[0] : undefined;
    if (score === undefined) {
      failed += 1;
      continue;
    }
    scored.push({ label: item.label, score });
  }
  times.sort((a, b) => a - b);
  const report = {
    ...head,
    answeredModels: answered.counts,
    scored: scored.length,
    failed,
    stoppedAtCap,
    spentTokens,
    spentUsd: Number(usdOf(spentTokens).toFixed(5)),
    p50Ms: Math.round(times[Math.floor(times.length / 2)] ?? NaN),
    auc: Number(auc(scored).toFixed(3)),
    best98: bestCut(scored, 0.98),
    cuts: [0.05, 0.1, 0.2, 0.3, 0.5].map((t) => cutAt(scored, t)),
  };
  deps.out(JSON.stringify(report));
  if (!synthetic) return;
  mkdirSync(deps.resultsDir, { recursive: true });
  writeFileSync(join(deps.resultsDir, `${out}.json`), JSON.stringify(report, null, 1) + "\n");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deps: PrefilterDeps = {
    fetch: (input, init) => fetch(input, init),
    key: typesafeKey,
    out: (line) => {
      console.log(line);
    },
    resultsDir: join(here, "results"),
  };
  prefilter(process.argv.slice(2), deps).catch((error: unknown) => {
    // our own checks carry no data; a library message could
    const own = error instanceof Error && /^(no |--|item without)/.test(error.message);
    console.error(`failed: ${error instanceof Error ? error.name : typeof error}${own && error instanceof Error ? `: ${error.message}` : ""}`);
    process.exit(1);
  });
}
