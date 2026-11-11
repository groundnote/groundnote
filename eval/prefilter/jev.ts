/**
 * M2: JEV (TypeSafe, USA) as a pre-filter in front of the extraction. One `noul` per mail: does it
 * carry anything worth storing? Scores against the labels of extraction jobs (`done` = useful).
 *
 *   pnpm eval:prefilter -- --dry-run                         # tokens and cost estimate, no key, no network
 *   pnpm eval:prefilter                                      # synthetic set mails.json, writes results/
 *   pnpm eval:prefilter -- --input <jsonl> --scopes sylvester-ug   # local labels, prints numbers only
 *
 * Items: `{ id, scope, label: 0|1, text }`, as JSON array or JSON lines. Only items of `--scopes`
 * (default `synthetic`) are sent; `privat` is refused outright. Hard cap `--cap-usd` (default 0.05):
 * a call whose estimate would pass it is not sent. Key from `TYPESAFE_API_KEY` or the keychain,
 * never printed. Prints and writes numbers only, never mail text.
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { estimatedInputTokens, JEV_MODELS, jevAskBody, jevClient, type JevAsk } from "../../src/search/rerank/jev-client.js";
import { typesafeKey } from "../semantic/harness.js";
import { auc, bestCut, cutAt, type Scored } from "./metrics.js";

const here = dirname(fileURLToPath(import.meta.url));
const MODEL = "jev-1.14.0";
const REFUSED = new Set(["privat"]);
const TIMEOUT_MS = 20_000;

/** Fixed text of the measurement; changing it is a re-measure. */
export const PREFILTER_QUESTION = {
  question: "Does this e-mail contain a statement, agreement, decision, deadline, price or fact that a company should store because it will still matter later?",
  criteria: {
    true: "The mail states something lasting: a rule, an agreement, a decision, a deadline, a price, a term or a fact about a customer, supplier or process, even if it is short.",
    false: "The mail carries nothing lasting: notification, newsletter, advertising, delivery or login notice, out-of-office reply, thanks, greeting or a bare yes without content.",
  },
} as const;

interface Item {
  id: string;
  scope: string;
  label: 0 | 1;
  text: string;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

function load(path: string): Item[] {
  const raw = readFileSync(path, "utf8").trim();
  const values: unknown[] = raw.startsWith("[") ? (JSON.parse(raw) as unknown[]) : raw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as unknown);
  return values.map((v) => {
    const o = v as Partial<Item>;
    if (typeof o.id !== "string" || typeof o.scope !== "string" || (o.label !== 0 && o.label !== 1) || typeof o.text !== "string") throw new Error("item without id, scope, label 0|1 and text");
    return { id: o.id, scope: o.scope, label: o.label, text: o.text };
  });
}

function askOf(text: string): Pick<JevAsk, "question" | "criteria" | "state" | "items"> {
  return { ...PREFILTER_QUESTION, state: { mail: text }, items: [{}] };
}

function usdOf(tokens: number): number {
  return (tokens * JEV_MODELS[MODEL].nanoUsdPerInputToken) / 1e9;
}

async function main(): Promise<void> {
  const synthetic = arg("--input") === undefined;
  const input = arg("--input") ?? join(here, "mails.json");
  const scopes = new Set((arg("--scopes") ?? "synthetic").split(","));
  for (const s of scopes) if (REFUSED.has(s)) throw new Error(`no JEV on scope ${s}`);
  const cap = Number(arg("--cap-usd") ?? "0.05");
  if (!(cap > 0 && cap <= 1)) throw new Error("--cap-usd must be in (0, 1]");
  const all = load(input);
  const items = all.filter((i) => scopes.has(i.scope) && !REFUSED.has(i.scope));
  const estimate = items.reduce((s, i) => s + estimatedInputTokens(jevAskBody(MODEL, askOf(i.text))), 0);
  const head = { input: synthetic ? "eval/prefilter/mails.json" : "local file", items: items.length, skippedOtherScope: all.length - items.length, useful: items.filter((i) => i.label === 1).length, empty: items.filter((i) => i.label === 0).length, estimatedTokens: estimate, estimatedUsd: Number(usdOf(estimate).toFixed(5)), capUsd: cap };
  if (process.argv.includes("--dry-run")) {
    console.log(JSON.stringify(head));
    return;
  }
  const key = typesafeKey();
  if (key === null) throw new Error("no TYPESAFE_API_KEY and no keychain item typesafe-api-key");
  const client = jevClient({ apiKey: key, model: MODEL, fetch: (i, init) => fetch(i, init), now: () => performance.now() });
  const scored: Scored[] = [];
  let spentTokens = 0;
  let failed = 0;
  let stoppedAtCap = false;
  const times: number[] = [];
  for (const item of items) {
    const ask = askOf(item.text);
    const next = estimatedInputTokens(jevAskBody(MODEL, ask));
    if (usdOf(spentTokens + next) > cap) {
      stoppedAtCap = true;
      break;
    }
    const t0 = performance.now();
    const result = await client.ask({ ...ask, deadline: performance.now() + TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    times.push(performance.now() - t0);
    spentTokens += result.usage.inputTokens + (result.usage.unmeteredCalls > 0 ? next * result.usage.unmeteredCalls : 0);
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
    model: MODEL,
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
  console.log(JSON.stringify(report));
  if (!synthetic) return;
  mkdirSync(join(here, "results"), { recursive: true });
  writeFileSync(join(here, "results/jev-synthetic.json"), JSON.stringify(report, null, 1) + "\n");
}

main().catch((error: unknown) => {
  // our own checks carry no data; a library message could
  const own = error instanceof Error && /^(no |--|item without)/.test(error.message);
  console.error(`failed: ${error instanceof Error ? error.name : typeof error}${own && error instanceof Error ? `: ${error.message}` : ""}`);
  process.exit(1);
});
