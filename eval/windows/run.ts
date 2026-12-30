// Windows of 20 000 against 60 000 characters (D447) on the invented mails of corpus.ts, through the subscription CLI
// (`claude -p`, as the extraction runner calls it): no key, no list price paid. Prints and stores numbers only.
//   pnpm eval:windows -- --dry-run                       windows and estimated tokens, no call
//   pnpm eval:windows -- [--model claude-opus-5-5] [--concurrency 3] [--command claude]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { GraphConfig } from "../../src/graph/config.js";
import { MemoryConfig } from "../../src/config/memory/index.js";
import { LIST_PRICES, listCostUsd } from "../../src/config/memory/prices.js";
import { FakeIdentityPort } from "../../src/contracts/fakes/identity.js";
import { INVALID_OUTPUT_RETRIES, type ExtractionModel, type Usage } from "../../src/contracts/extraction.js";
import type { ExtractedEntry } from "../../src/contracts/kinds.js";
import { checkWindow, dedupeAcrossWindows, remedyOf, type CheckedEntry } from "../../src/extraction/check.js";
import { claudeCliModel } from "../../src/extraction/claude-cli.js";
import { inputFactorOf, grantEstimateUsd, neededWithRetry, promptNeed } from "../../src/extraction/estimate.js";
import { buildPacks, type BuiltWindow } from "../../src/extraction/pack.js";
import type { ExtractionSettings } from "../../src/extraction/profile.js";
import { outputSchema, renderPrompt, withRemedy } from "../../src/extraction/prompt.js";
import { corpus, type Mail, type Planted } from "./corpus.js";

const SIZES = [20_000, 60_000] as const;
const SCOPE = "windows";
const MAX_OUTPUT_TOKENS = 16_000;

const { values } = parseArgs({
  // `pnpm eval:windows -- …` passes the separator on.
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    "dry-run": { type: "boolean" },
    model: { type: "string", default: "claude-opus-5-5" },
    command: { type: "string", default: "claude" },
    concurrency: { type: "string", default: "3" },
  },
});
const model = values.model;
const concurrency = Number(values.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency takes a whole number from 1");

const settings: ExtractionSettings = {
  ruleset: "eval",
  connectors: [],
  graph: GraphConfig.parse({}),
  zone: "Europe/Berlin",
  scopes: [{ name: SCOPE, providers_allowed: ["anthropic"], reranker: false, search_order: "reranker", accept_mcp_sources: false, connected_externally: [] }],
  memory: MemoryConfig.parse({ extraction: { enabled: true, model } }),
};
const deps = {
  settings,
  identity: new FakeIdentityPort(),
  entries: { candidates: () => Promise.resolve([]), ofSource: () => Promise.resolve([]) },
  sightings: () => [],
};

interface WindowResult {
  entries: CheckedEntry[];
  usage: Usage;
  calls: number;
  /** Issue codes of every refused answer, without the text of the issue. */
  issues: string[];
  rejected: boolean;
}

const NO_USAGE: Usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: null };

function add(a: Usage, b: Usage): Usage {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_input_tokens: (a.cache_read_input_tokens ?? 0) + (b.cache_read_input_tokens ?? 0),
    cache_creation_input_tokens: (a.cache_creation_input_tokens ?? 0) + (b.cache_creation_input_tokens ?? 0),
    cost_usd: null,
  };
}

/** The code of an issue (`quote-not-in-segment`, `schema-invalid`, …), never the path or a value. */
const codeOf = (issue: string): string => /: ([a-z-]+)/u.exec(issue)?.[1] ?? "other";

/** One window as `ModelExtractionProbe` runs it: render, call, check, one more attempt with the remedy. */
async function runWindow(llm: ExtractionModel, built: BuiltWindow): Promise<WindowResult> {
  const { pack } = built;
  const frame = {
    bounds: pack.window,
    segments: pack.segments.map((s) => ({ ...s, start_s: 0, timed: false })),
    refs: [],
    participants: [],
    traitKeys: pack.trait_keys,
    entityTypes: pack.entity_types,
    relationKinds: settings.graph.relation_kinds,
    kinds: pack.kinds,
  };
  let prompt = renderPrompt(pack, settings.graph.relation_kinds);
  let usage = NO_USAGE;
  const issues: string[] = [];
  for (let attempt = 0; attempt <= INVALID_OUTPUT_RETRIES; attempt += 1) {
    const answer = await llm.complete(prompt, { maxTokens: MAX_OUTPUT_TOKENS, schema: outputSchema() });
    usage = add(usage, answer.usage);
    const checked = checkWindow(frame, answer.text);
    if (checked.ok) return { entries: checked.entries, usage, calls: attempt + 1, issues, rejected: false };
    issues.push(...checked.issues.map(codeOf));
    prompt = withRemedy(renderPrompt(pack, settings.graph.relation_kinds), remedyOf(checked.issues));
  }
  return { entries: [], usage, calls: INVALID_OUTPUT_RETRIES + 1, issues, rejected: true };
}

const squash = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** An extracted quote matches a planted sentence when one holds the other and is at most twice as long (eval/quality). */
function quoteMatches(quote: string, sentence: string): boolean {
  const [q, s] = [squash(quote), squash(sentence)];
  if (s.includes(q)) return s.length <= 2 * q.length;
  if (q.includes(s)) return q.length <= 2 * s.length;
  return false;
}

const digits = (text: string): string => text.replace(/[^0-9,]/gu, "");

function scoreItem(item: Planted, entries: readonly ExtractedEntry[]): { found: boolean; commitment: boolean; due: boolean; amount: boolean; hits: number } {
  const hits = entries.filter((e) => quoteMatches(e.quote, item.sentence));
  const commitments = hits.filter((e) => e.kind === "commitment");
  return {
    found: hits.length > 0,
    commitment: commitments.length > 0,
    due: commitments.some((e) => "due" in e.details && e.details.due === item.due),
    // The statement only: a matching quote holds the amount anyway, so it would prove the copy, not the reading.
    amount: hits.some((e) => digits(e.statement).includes(digits(item.amount))),
    hits: hits.length,
  };
}

/** The planted sentence stands in the first or last segment of a 20 000 window (a seam of the old size). */
function atSeam(item: Planted, windows: readonly BuiltWindow[]): boolean {
  return windows.some((w) => {
    const edge = [w.pack.segments[0], w.pack.segments.at(-1)];
    return w.pack.window.count > 1 && edge.some((s) => s?.text.includes(item.sentence) === true);
  });
}

async function pool<T>(tasks: readonly (() => Promise<T>)[], size: number): Promise<T[]> {
  const out: T[] = new Array<T>(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next;
      next += 1;
      const task = tasks[i];
      if (task !== undefined) out[i] = await task();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, size) }, worker));
  return out;
}

const ratio = (n: number, d: number): string => `${String(n)}/${String(d)}`;

async function main(): Promise<void> {
  const mails: Mail[] = corpus();
  const kinds = settings.memory.extraction.kinds;
  const price = LIST_PRICES[model];
  const built = new Map<string, BuiltWindow[]>();
  for (const size of SIZES) {
    for (const mail of mails) built.set(`${String(size)} ${mail.version.id}`, (await buildPacks(deps, SCOPE, mail.version, undefined, kinds, size)).windows);
  }
  const seam = new Set(mails.flatMap((m) => m.planted.filter((p) => atSeam(p, built.get(`20000 ${m.version.id}`) ?? [])).map((p) => p.id)));
  const chars = mails.reduce((n, m) => n + (m.version.excerpt?.length ?? 0) + m.version.attachments.reduce((a, x) => a + (x.text?.length ?? 0), 0), 0);
  const planted = mails.reduce((n, m) => n + m.planted.length, 0);
  console.log(`mails ${String(mails.length)}, characters ${String(chars)}, planted ${String(planted)}, at a 20 000 seam ${String(seam.size)}`);
  for (const size of SIZES) {
    const windows = mails.flatMap((m) => built.get(`${String(size)} ${m.version.id}`) ?? []);
    const needs = mails.map((m) => promptNeed((built.get(`${String(size)} ${m.version.id}`) ?? []).map((w) => renderPrompt(w.pack, settings.graph.relation_kinds)), outputSchema(), inputFactorOf("internal", "live")));
    const need = needs.reduce((n, x) => n + neededWithRetry(x), 0);
    const estimate = price === undefined ? null : needs.reduce((n, x) => n + grantEstimateUsd(neededWithRetry(x), x.windows, price), 0);
    console.log(`windows ${String(size)}: ${String(windows.length)} windows, need_tokens ${String(need)}, estimate_usd ${estimate === null ? "n/a" : estimate.toFixed(2)}`);
  }
  if (values["dry-run"] === true) return;

  const llm = claudeCliModel({ command: values.command, model, timeoutMs: 15 * 60_000 });
  const report: Record<string, unknown> = { model, path: "claude -p (subscription)", mails: mails.length, characters: chars, planted, at_seam_20000: seam.size, arms: {} };
  for (const size of SIZES) {
    const jobs = mails.flatMap((m) => (built.get(`${String(size)} ${m.version.id}`) ?? []).map((w) => ({ mail: m, window: w })));
    const started = performance.now();
    const results = await pool(
      jobs.map((j) => () => runWindow(llm, j.window)),
      concurrency,
    );
    const seconds = Math.round((performance.now() - started) / 1000);
    const usage = results.reduce((u, r) => add(u, r.usage), NO_USAGE);
    const kept = mails.map((m) => ({ mail: m, entries: dedupeAcrossWindows(results.filter((_, i) => jobs[i]?.mail === m).flatMap((r) => r.entries)).map((c) => c.entry) }));
    const items = kept.flatMap(({ mail, entries }) => mail.planted.map((p) => ({ id: p.id, seam: seam.has(p.id), ...scoreItem(p, entries) })));
    const raw = results.reduce((n, r) => n + r.entries.length, 0);
    // Counted after the dedupe, as the delivery keeps them; what the overlap repeated is counted apart.
    const entries = kept.reduce((n, k) => n + k.entries.length, 0);
    const matched = kept.reduce((n, k) => n + k.entries.filter((e) => k.mail.planted.some((p) => quoteMatches(e.quote, p.sentence))).length, 0);
    const perWindow = results.map((r, i) => ({ chars: (jobs[i]?.window.pack.segments ?? []).reduce((n, x) => n + x.text.length, 0), output_tokens: r.usage.output_tokens, calls: r.calls }));
    const full = perWindow.filter((w) => w.chars >= size / 2);
    const issues = results.flatMap((r) => r.issues);
    const arm = {
      windows: jobs.length,
      calls: results.reduce((n, r) => n + r.calls, 0),
      windows_retried: results.filter((r) => r.calls > 1).length,
      windows_rejected: results.filter((r) => r.rejected).length,
      refused_issue_codes: Object.fromEntries([...new Set(issues)].map((code) => [code, issues.filter((c) => c === code).length])),
      recall_any: ratio(items.filter((i) => i.found).length, items.length),
      recall_commitment: ratio(items.filter((i) => i.commitment).length, items.length),
      due_correct: ratio(items.filter((i) => i.due).length, items.length),
      amount_correct: ratio(items.filter((i) => i.amount).length, items.length),
      recall_at_seam: ratio(items.filter((i) => i.seam && i.found).length, items.filter((i) => i.seam).length),
      recall_inside: ratio(items.filter((i) => !i.seam && i.found).length, items.filter((i) => !i.seam).length),
      entries_accepted: entries,
      entries_removed_as_overlap: raw - entries,
      entries_not_planted: entries - matched,
      duplicates_of_planted: items.reduce((n, i) => n + Math.max(0, i.hits - 1), 0),
      tokens: usage,
      output_tokens_per_call: Math.round(usage.output_tokens / Math.max(1, results.reduce((n, r) => n + r.calls, 0))),
      /** Windows of at least half the size: the short mail text and a short rest of an attachment would thin the mean. */
      full_windows: full.length,
      output_tokens_per_full_window: Math.round(full.reduce((n, w) => n + w.output_tokens / w.calls, 0) / Math.max(1, full.length)),
      /** The largest mean per call of a window; a window of one call gives its call. */
      output_tokens_max_call: Math.max(0, ...perWindow.map((w) => Math.ceil(w.output_tokens / w.calls))),
      per_window: perWindow,
      list_usd_of_cli_usage: price === undefined ? null : Number(listCostUsd(usage, price).toFixed(2)),
      seconds,
    };
    (report.arms as Record<string, unknown>)[String(size)] = arm;
    console.log(`windows ${String(size)}:`, JSON.stringify(arm));
  }
  const dir = join(import.meta.dirname, "results");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `windows-${model}.json`), `${JSON.stringify(report, null, 2)}\n`);
}

await main();
