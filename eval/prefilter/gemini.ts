/**
 * M2 with Gemini Decision 1 beside JEV: one `noul` per mail with the same question
 * (`PREFILTER_QUESTION`), scored like `jev.ts`.
 *
 *   pnpm eval:prefilter-gemini -- --dry-run     # tokens and list-price cost, no key, no network
 *   pnpm eval:prefilter-gemini                  # synthetic mails.json → results/gemini-synthetic.json
 *
 * Synthetic set only, on purpose: the free tier of the key may train on what it receives, so this
 * runner takes no `--input`. Key from ~/.config/groundnote/gemini-test.key only, never printed.
 * Paced below the free tier; hard cap `--cap-usd` (default 0.05) at list price. Prints and writes
 * numbers only, never mail text.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { estimatedInputTokens, type JevAsk } from "../../src/search/rerank/jev-client.js";
import { askBody, GEMINI_MODEL, geminiClient, geminiKey, Pacer, usdOf } from "../gemini/decisions.js";
import { load, PREFILTER_QUESTION } from "./items.js";
import { auc, bestCut, cutAt, type Scored } from "./metrics.js";

const here = dirname(fileURLToPath(import.meta.url));
const TIMEOUT_MS = 20_000;
/**
 * No production path (nothing in src/ imports eval/): the items come from a file (`--input <jsonl>`, which may hold real
 * labels of extraction jobs), not from a scope file, so no tombstone reaches them while a call waits (D472).
 */
const FROM_FILE = (): boolean => true;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

function askOf(text: string): Pick<JevAsk, "question" | "criteria" | "state" | "items"> {
  return { ...PREFILTER_QUESTION, state: { mail: text }, items: [{}] };
}

function percentile(xs: readonly number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN;
}

async function main(): Promise<void> {
  if (process.argv.includes("--input")) throw new Error("no --input: Gemini runs on the synthetic set only");
  const cap = Number(arg("--cap-usd") ?? "0.05");
  if (!(cap > 0 && cap <= 1)) throw new Error("--cap-usd must be in (0, 1]");
  const items = load(join(here, "mails.json"));
  if (items.some((i) => i.scope !== "synthetic")) throw new Error("no item outside scope synthetic may go to Gemini");
  const estimate = items.reduce((s, i) => s + estimatedInputTokens(askBody(askOf(i.text))), 0);
  const head = { input: "eval/prefilter/mails.json", items: items.length, useful: items.filter((i) => i.label === 1).length, empty: items.filter((i) => i.label === 0).length, estimatedTokens: estimate, estimatedUsd: Number(usdOf(estimate).toFixed(5)), capUsd: cap };
  if (process.argv.includes("--dry-run")) {
    console.log(JSON.stringify(head));
    return;
  }
  const pacer = new Pacer();
  const statuses: Record<string, number> = {};
  const client = geminiClient({
    apiKey: geminiKey(),
    judge: "relevance",
    fetch: (i, init) => fetch(i, init),
    now: () => performance.now(),
    onRequest: (tokens) => {
      pacer.record(tokens);
    },
    onStatus: (status) => {
      statuses[String(status)] = (statuses[String(status)] ?? 0) + 1;
    },
  });
  const scored: Scored[] = [];
  let spentTokens = 0;
  let failed = 0;
  let stoppedAtCap = false;
  const times: number[] = [];
  for (const item of items) {
    const ask = askOf(item.text);
    const next = estimatedInputTokens(askBody(ask));
    if (usdOf(spentTokens + next) > cap) {
      stoppedAtCap = true;
      break;
    }
    await pacer.before(next);
    const t0 = performance.now();
    const result = await client.ask({ ...ask, deadline: performance.now() + TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS), stillSendable: FROM_FILE });
    times.push(performance.now() - t0);
    spentTokens += result.usage.inputTokens;
    const score = result.ok ? result.scores[0] : undefined;
    if (score === undefined) {
      failed += 1;
      continue;
    }
    scored.push({ label: item.label, score });
  }
  const report = {
    ...head,
    model: GEMINI_MODEL,
    scored: scored.length,
    failed,
    statuses,
    stoppedAtCap,
    spentTokens,
    listPriceUsd: Number(usdOf(spentTokens).toFixed(5)),
    p50Ms: Math.round(percentile(times, 0.5)),
    p95Ms: Math.round(percentile(times, 0.95)),
    auc: Number(auc(scored).toFixed(3)),
    best98: bestCut(scored, 0.98),
    cuts: [0.05, 0.1, 0.2, 0.3, 0.5].map((t) => cutAt(scored, t)),
  };
  console.log(JSON.stringify(report));
  mkdirSync(join(here, "results"), { recursive: true });
  writeFileSync(join(here, "results/gemini-synthetic.json"), JSON.stringify(report, null, 1) + "\n");
}

main().catch((error: unknown) => {
  // our own checks carry no data; a library message could
  const own = error instanceof Error && /^(no |--|item without)/.test(error.message);
  console.error(`failed: ${error instanceof Error ? error.name : typeof error}${own && error instanceof Error ? `: ${error.message}` : ""}`);
  process.exit(1);
});
