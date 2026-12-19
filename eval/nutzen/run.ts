/**
 * `pnpm eval:nutzen -- freeze|run|baseline set` (eval/nutzen/SCHNITT.md §3.1, §3.2): stage 1 of the use watch.
 * Prints numbers, scope names, verdicts and codes only; never a case text, a quote, a source id or a ref.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ScopeName } from "../../src/config/scope-name.js";
import type { Logger } from "../../src/log.js";
import { evalDirOf } from "../../src/quality/eval-set.js";
import { loadUseCases, useDirOf, UseSetError, useScopes, checkPrivateDir } from "../../src/quality/nutzen/cases.js";
import { compareUse, type Measured, type WrongVerdict } from "../../src/quality/nutzen/compare.js";
import { measureUse, rankingDiffs, type FirstHeads, type UseMeasure, type UseNumbers, type UseSearchPort } from "../../src/quality/nutzen/measure.js";
import { useQuotePort, useRecordPort, useSearchPort } from "../../src/quality/nutzen/probe.js";
import { judgeShown, type UseVerdicts } from "../../src/quality/nutzen/verdicts.js";
import type { Fraction } from "../../src/quality/suites.js";
import { appendHistory, baselineOf, FROZEN_FILE, historyOf, readBaseline, readFrozenMeta, writeBaseline, type Baseline, type HistoryLine, type HistoryLineV2 } from "./history.js";
import { freeze, frozenCounts, makeRunDir, openCopy, removeStaleRuns, stagesOf, useConfig, UseRunError, type HandleFactory, type UseStages } from "./instance.js";
import { DryRunJev, JevGuard, useStageC } from "./jev.js";
import { parseFeatureSets, parseVariants, probeOf, releaseCheck, searchOrderOf, variantRuns, type VariantRun } from "./variants.js";
import type { Config } from "../../src/config/file.js";
import type { SearchOrder } from "../../src/config/file.js";
import { PseudonymTable } from "../../src/search/rerank/pseudonyms.js";
import { bestandPaths, checkNotBehind, checkReach, isBlocked, readBestand, type Bestand, type Withheld } from "./bestand.js";
import { typesafeKey } from "../semantic/harness.js";
import { jevUsd } from "../semantic/jev-model.js";
import type { JevModel } from "../../src/search/rerank/jev-client.js";

/** What the bestand list withheld in one scope's copy, and the cases it left out. */
type Held = Withheld & { casesLeftOut: number };

export const EXIT = { ok: 0, loud: 1, noBaseline: 2, unstable: 3, usage: 64, cases: 65, missing: 69, failed: 70 } as const;

export interface RunDeps {
  evalDir: string;
  modelDir: string;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  commit: () => { commit: string; dirty: boolean };
  handleOf?: HandleFactory;
  /** Asked only by `run --stages abc`, before anything runs; never printed. */
  typesafeKey: () => string | null;
  /** The network of stage c; only `run --stages abc` sends. */
  fetch: typeof fetch;
}

const USAGE =
  "usage: eval:nutzen freeze --scope <s> --from <file> | run [--scope <s>] [--stages a|ab|abc --model <id> [--jev-model <jev>] [--max-usd <n>] --bestand <s>=<file> ... [--variant production,pool,jev-only [--features <f,...>[;<f,...>]] [--request <name>] [--dry-run]]] | report [--scope <s>] [--last <n>] | baseline set --scope <s> [--from-line <n>]";

/** §6: counts warn and error events by name and prints no field. */
export class CountingLogger implements Logger {
  readonly counts = new Map<string, number>();
  info(): void {
    return undefined;
  }
  warn(event: string): void {
    this.#add(`warn:${event}`);
  }
  error(event: string): void {
    this.#add(`error:${event}`);
  }
  #add(key: string): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }
}

const frac = (f: Fraction): string => `${String(f.numerator)}/${String(f.denominator)}`;

function numbersLine(scope: string, verdict: string, wrong: WrongVerdict, what: UseStages, n: UseNumbers, judged: UseVerdicts, durationMs: number): string {
  const r = n.reported;
  return [
    scope,
    `verdict=${verdict}`,
    `wrong_verdict=${wrong}`,
    `stages=${what.stages}`,
    ...(what.model === null ? [] : [`model=${what.model}`]),
    ...(what.jevModel === null ? [] : [`jev_model=${what.jevModel}`]),
    `cases.question=${String(n.cases.question)}`,
    `cases.mail=${String(n.cases.mail)}`,
    `cases.negative=${String(n.cases.negative)}`,
    `top1=${frac(n.metrics.top1)}`,
    `top5=${frac(n.metrics.top5)}`,
    `quote_fidelity=${frac(n.metrics.quote_fidelity)}`,
    `false_hits=${frac(n.metrics.false_hits)}`,
    `default_top1=${frac(n.metrics.default_top1)}`,
    `default_top5=${frac(n.metrics.default_top5)}`,
    `question.top1=${frac(n.by_art.question.top1)}`,
    `question.top5=${frac(n.by_art.question.top5)}`,
    `mail.top1=${frac(n.by_art.mail.top1)}`,
    `mail.top5=${frac(n.by_art.mail.top5)}`,
    `reachable=${frac(n.reachable)}`,
    `recall_at_5=${frac(r.recall_at_5)}`,
    `default_confirmed_share=${frac(r.default_confirmed_share)}`,
    `unconfirmed_wrong=${frac(judged.unconfirmed_wrong)}`,
    `unconfirmed_unjudged=${String(judged.unconfirmed_unjudged)}`,
    `unconfirmed_off_target=${frac(r.unconfirmed_off_target)}`,
    `wrong_top1_message=${frac(r.wrong_top1_message)}`,
    `fidelity_source_unknown=${String(r.fidelity_source_unknown)}`,
    `stage_b_ran=${String(r.stage_b_ran)}`,
    `vectors_missing=${String(r.vectors_missing)}`,
    `duration_ms=${String(durationMs)}`,
  ].join(" ");
}

/** Per scope with stage c, both passes together: JEV calls, tokens, cost, stage c states and differing ranks; counts only. */
function jevLine(scope: string, jev: JevNumbers): string {
  return [
    scope,
    "jev",
    `calls=${String(jev.calls)}`,
    `unmetered_calls=${String(jev.unmetered_calls)}`,
    `input_tokens=${String(jev.input_tokens)}`,
    `output_tokens=${String(jev.output_tokens)}`,
    `usd=${jev.usd.toFixed(5)}`,
    `rank_differs=${String(jev.rank_differs)}`,
    `stage_c=${JSON.stringify(jev.stage_c)}`,
  ].join(" ");
}

type JevNumbers = NonNullable<HistoryLineV2["reported"]["jev"]>;

/** Counts the stage c state of every search, as eval/semantic tallies them. */
function tallied(port: UseSearchPort, tally: Record<string, number>): UseSearchPort {
  return {
    async search(...args) {
      const answer = await port.search(...args);
      tally[answer.stageC] = (tally[answer.stageC] ?? 0) + 1;
      return answer;
    },
  };
}

function sha256Of(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The two passes of one scope, and the verdicts on the heads the previous run showed unconfirmed (`shown`), read from
 * this copy (§17.8); the run directory is gone when this returns or throws.
 */
async function measureTwice(
  deps: RunDeps,
  scope: string,
  what: UseStages,
  log: Logger,
  fallbackAt: Date,
  cases: Parameters<typeof measureUse>[1],
  shown: readonly string[],
  guard: JevGuard | null,
  bestand: Bestand | null,
): Promise<{ first: UseNumbers; differs: number; judged: UseVerdicts; stageC: Record<string, number>; held: Held | null; keptSha256: string }> {
  return withCopy(deps, scope, what, log, cases, bestand, async ({ opened, config, kept, held }) => {
    const c = guard === null ? null : useStageC(config, guard, opened.ops, log);
    const stageC: Record<string, number> = {};
    const search = tallied(useSearchPort(opened.db, { config, b: opened.b, c, log }), stageC);
    const ports = { search, quotes: useQuotePort(opened.db), record: useRecordPort(opened.db), vectorsMissing: opened.vectorsMissing };
    const requireB = what.stages !== "a";
    // a stopped guard ends the pass at the next case; its own code, not stage-b-missing, says why
    const stopped = (): UseRunError | null => guard?.stopped ?? null;
    const stop = (): boolean => stopped() !== null;
    // one replay cache per pass (SCHNITT.md §7.12): across both, rank_differs would be 0 by construction
    guard?.newPass();
    const first = await measureUse(scope, kept, ports, fallbackAt, requireB, stop);
    guard?.newPass();
    const second = first.ok ? await measureUse(scope, kept, ports, fallbackAt, requireB, stop) : first;
    const why = stopped();
    if (why !== null) throw why;
    if (!first.ok || !second.ok) throw new UseRunError("stage-b-missing", `scope ${scope}: stage b did not run for every search`);
    // a comparison of JEV models that fell back to stage b measured no JEV model; "nothing to rerank" is `ran`
    const without = Object.entries(stageC).filter(([state]) => state !== "ran");
    if (guard !== null && without.length > 0) throw new UseRunError("stage-c-missing", `scope ${scope}: stage c did not run for every search: ${JSON.stringify(Object.fromEntries(without))}`);
    return { first: first.numbers, differs: rankingDiffs(first.numbers, second.numbers), judged: judgeShown(opened.db, shown), stageC, held, keptSha256: keptSha256Of(kept) };
  });
}

type Opened = Awaited<ReturnType<typeof openCopy>>;

/**
 * One run copy of a scope with stage b loaded, and the cases left after the bestand list: a case whose expected source
 * the server blocks, or holds a blocked statement of, would measure what may no longer be read: left out, counted; the
 * hash catches an expected source the copy does not hold. The run directory is gone when this returns or throws.
 */
async function withCopy<T>(
  deps: RunDeps,
  scope: string,
  what: UseStages,
  log: Logger,
  cases: Parameters<typeof measureUse>[1],
  bestand: Bestand | null,
  body: (copy: { opened: Opened; config: Config; kept: Parameters<typeof measureUse>[1]; held: Held | null }) => Promise<T>,
): Promise<T> {
  const useDir = useDirOf(deps.evalDir);
  const runDir = makeRunDir(useDir);
  try {
    const config = useConfig(scope, deps.modelDir, what);
    const opened = await openCopy(runDir, join(useDir, scope, FROZEN_FILE), scope, config, log, deps.handleOf, bestand);
    try {
      if (opened.model !== what.model) throw new UseRunError("model-missing", `scope ${scope}: stage b loaded another model`);
      const { withheld } = opened;
      const kept = withheld === null || bestand === null ? cases : cases.filter((useCase) => !useCase.expected.some((e) => withheld.tainted.has(e.source.id) || isBlocked(bestand, `source/${e.source.id}`)));
      return await body({ opened, config, kept, held: withheld === null ? null : { ...withheld, casesLeftOut: cases.length - kept.length } });
    } finally {
      opened.close();
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

/** The key of {@link Measured} `kept_sha256`: the ids of the cases measured, sorted, one per line. */
function keptSha256Of(cases: readonly { id: string }[]): string {
  return createHash("sha256").update(cases.map((useCase) => useCase.id).sort().join("\n"), "utf8").digest("hex");
}

interface ScopeResult {
  code: number;
  /** The one line of the scope for an Orca comment: verdict and the numbers, or the error code. */
  summary: string;
}

/**
 * `acme ok top1 9/10 top5 10/10 zitat 40/40 falsch 1/5 standard 0/10` (invented numbers), and `unbestätigt_falsch
 * <verdict>` when `unconfirmed_wrong` had a basis (§17.8).
 */
export function summaryOf(scope: string, verdict: string, metrics: UseNumbers["metrics"], defaultTop5: Fraction, wrong: WrongVerdict): string {
  const line = `${scope} ${verdict} top1 ${frac(metrics.top1)} top5 ${frac(metrics.top5)} zitat ${frac(metrics.quote_fidelity)} falsch ${frac(metrics.false_hits)} standard ${frac(defaultTop5)}`;
  return wrong === "none" ? line : `${line} unbestätigt_falsch ${wrong}`;
}

async function runScope(deps: RunDeps, scope: string, what: UseStages, log: Logger, guard: JevGuard | null, bestand: Bestand | null): Promise<ScopeResult> {
  const started = performance.now();
  const useDir = useDirOf(deps.evalDir);
  const scopeDir = join(useDir, scope);
  const loaded = loadUseCases(deps.evalDir, scope);
  const meta = readFrozenMeta(scopeDir, scope);
  const frozen = join(scopeDir, FROZEN_FILE);
  if (meta === null || !existsSync(frozen)) throw new UseRunError("frozen-missing", `scope ${scope}: no frozen copy; run freeze first`);
  if (sha256Of(frozen) !== meta.sha256) throw new UseRunError("frozen-missing", `scope ${scope}: ${FROZEN_FILE} does not match frozen.json; freeze again`);
  const before = guard === null ? null : { ...guard.totals };
  const twice = await measureTwice(deps, scope, what, log, new Date(meta.frozen_at), loaded.file.cases, shownBefore(useDir, scope), guard, bestand);
  const { first, differs, judged, stageC } = twice;
  const held = bestand === null || twice.held === null ? undefined : {
          stand_utc: bestand.standUtc,
          gesperrt_aussagen: twice.held.rules,
          gesperrt_quellen: twice.held.sources,
          nicht_vorhanden_aussagen: twice.held.absentRules,
          nicht_vorhanden_quellen: twice.held.absentSources,
          fassung_fehlt_aussagen: twice.held.versionRules,
          fassung_fehlt_quellen: twice.held.versionSources,
          veraltet_aussagen: twice.held.outdatedRules,
          veraltet_quellen: twice.held.outdatedSources,
          faelle_ausgenommen: twice.held.casesLeftOut,
        };
  const durationMs = Math.round(performance.now() - started);
  const measured: Measured = {
    cases_sha256: loaded.sha256,
    kept_sha256: twice.keptSha256,
    frozen_sha256: meta.sha256,
    stages: what.stages,
    model: what.model,
    jev_model: what.jevModel,
    metrics: first.metrics,
    top5_hits: first.top5_hits,
    unconfirmed_wrong: judged.unconfirmed_wrong,
  };
  const comparison = compareUse(measuredOf(readBaseline(scopeDir, scope), keptSha256Of(loaded.file.cases)), measured);
  // with stage c a network model scores: differing passes are expected and reported as `rank_differs`, not `unstable`
  const verdict = differs === 0 || guard !== null ? comparison.verdict : "unstable";
  const jev = guard === null || before === null ? undefined : jevNumbers(guard, before, stageC, differs);
  const { commit, dirty } = deps.commit();
  const line: HistoryLineV2 = {
    v: 2,
    at: deps.now().toISOString(),
    scope,
    commit,
    dirty,
    cases_sha256: loaded.sha256,
    kept_sha256: twice.keptSha256,
    frozen_sha256: meta.sha256,
    stages: what.stages,
    model: what.model,
    jev_model: what.jevModel,
    cases: first.cases,
    metrics: first.metrics,
    reported: { by_art: first.by_art, ...first.reported, ...judged, duration_ms: durationMs, ...(jev === undefined ? {} : { jev }), ...(held === undefined ? {} : { bestand: held }) },
    verdict,
    changed: comparison.changed,
    top5_hits: first.top5_hits,
    unconfirmed_refs: first.unconfirmed_refs,
    wrong_verdict: comparison.wrong,
  };
  appendHistory(useDir, line);
  if (held !== undefined) deps.out(`${scope} bestand gesperrt_aussagen=${String(held.gesperrt_aussagen)} gesperrt_quellen=${String(held.gesperrt_quellen)} nicht_vorhanden_aussagen=${String(held.nicht_vorhanden_aussagen)} nicht_vorhanden_quellen=${String(held.nicht_vorhanden_quellen)} fassung_fehlt_aussagen=${String(held.fassung_fehlt_aussagen)} fassung_fehlt_quellen=${String(held.fassung_fehlt_quellen)} veraltet_aussagen=${String(held.veraltet_aussagen)} veraltet_quellen=${String(held.veraltet_quellen)} faelle_ausgenommen=${String(held.faelle_ausgenommen)}`);
  deps.out(numbersLine(scope, verdict, comparison.wrong, what, first, judged, durationMs));
  if (jev !== undefined) deps.out(jevLine(scope, jev));
  const code = { ok: EXIT.ok, drift: EXIT.ok, loud: EXIT.loud, "no-baseline": EXIT.noBaseline, unstable: EXIT.unstable }[verdict];
  // a loud unconfirmed_wrong is an alarm of its own, also beside no-baseline (§17.8)
  const wrongCode = comparison.wrong === "loud" ? EXIT.loud : EXIT.ok;
  return { code: worst([code, wrongCode]), summary: summaryOf(scope, verdict, first.metrics, first.metrics.default_top5, comparison.wrong) };
}

/** Spending of the stage c client so far: what a variant added is the difference around its measure. */
interface Spend {
  calls: number;
  cacheHits: number;
  unmetered: number;
  input: number;
  output: number;
  /** The guard's booked tokens; the dry run's ceiling tokens. */
  booked: number;
}

type StageCClient = JevGuard | DryRunJev;

function spendOf(client: StageCClient): Spend {
  if (client instanceof DryRunJev) return { calls: client.calls, cacheHits: client.cacheHits, unmetered: 0, input: 0, output: 0, booked: client.ceilingTokens };
  const t = client.totals;
  return { calls: t.calls, cacheHits: client.cacheHits, unmetered: t.unmeteredCalls, input: t.inputTokens, output: t.outputTokens, booked: t.bookedTokens };
}

function addSpend(to: Spend, before: Spend, after: Spend): void {
  for (const key of Object.keys(to) as (keyof Spend)[]) to[key] += after[key] - before[key];
}

/**
 * One pseudonym table per measured case (variant D): a case asks with its text at its moment, once with proposals and
 * once as an agent's default request; both searches, every candidate and every call of them share the table, the
 * next case starts a new one. Never one table per text, never one over the whole run.
 */
function caseTables(): { current: () => PseudonymTable; per: (port: UseSearchPort) => UseSearchPort } {
  let key: string | null = null;
  let table = new PseudonymTable();
  return {
    current: () => table,
    per: (port) => ({
      search(scope, text, purpose, now, proposals) {
        const next = JSON.stringify([scope, text, purpose, now.toISOString()]);
        if (next !== key) {
          key = next;
          table = new PseudonymTable();
        }
        return port.search(scope, text, purpose, now, proposals);
      },
    }),
  };
}

/** The run copy's config with the scope's `search_order` of the variant: production as the server's default, pool as #592. */
function withOrder(config: Config, scope: string, order: SearchOrder): Config {
  return { ...config, scopes: config.scopes.map((entry) => (entry.name === scope ? { ...entry, search_order: order } : entry)) };
}

interface VariantResult {
  run: VariantRun;
  first: UseNumbers;
  differs: number;
  judged: UseVerdicts;
  stageC: Record<string, number>;
  spend: Spend;
}

const featuresCell = (run: VariantRun): string => run.features.join(",");

/**
 * The history lines of a scope that measured the same variant, features and request as `run`. A line without a variant
 * is production as the server runs, as `variantKey` of compare.ts reads it (review of #594, R4).
 */
function sameVariant(entry: HistoryLine, run: VariantRun): boolean {
  return (entry.variant ?? "production") === run.variant && (entry.features ?? ["statement"]).join(",") === featuresCell(run) && entry.request === run.request;
}

/**
 * Every variant of one scope on one run copy (SCHNITT §7.12), in two passes. Each pass starts the client's replay cache
 * empty and runs the variants in order, so pool reads production's answers to the same bodies (T9 of #592) and a pass
 * never reads the other's. Production and pool carry no probe: they run the server's stage c byte for byte.
 */
async function measureVariants(deps: RunDeps, scope: string, what: UseStages, log: Logger, fallbackAt: Date, cases: Parameters<typeof measureUse>[1], client: StageCClient, bestand: Bestand | null, runs: readonly VariantRun[]): Promise<{ results: VariantResult[]; held: Held | null; keptSha256: string }> {
  const useDir = useDirOf(deps.evalDir);
  return withCopy(deps, scope, what, log, cases, bestand, async ({ opened, config, kept, held }) => {
    const measured = runs.map((run) => {
      const variantConfig = withOrder(config, scope, searchOrderOf(run.variant));
      const cases = caseTables();
      const c = useStageC(variantConfig, client, opened.ops, log, probeOf(run.variant, run.features, run.request, cases.current));
      const stageC: Record<string, number> = {};
      const search = cases.per(tallied(useSearchPort(opened.db, { config: variantConfig, b: opened.b, c, log }), stageC));
      const spend: Spend = { calls: 0, cacheHits: 0, unmetered: 0, input: 0, output: 0, booked: 0 };
      return { run, stageC, spend, ports: { search, quotes: useQuotePort(opened.db), record: useRecordPort(opened.db), vectorsMissing: opened.vectorsMissing }, passes: [] as UseMeasure[] };
    });
    const stopped = (): UseRunError | null => client.stopped;
    const stop = (): boolean => stopped() !== null;
    for (let pass = 0; pass < 2; pass += 1) {
      client.newPass();
      for (const m of measured) {
        const before = spendOf(client);
        m.passes.push(await measureUse(scope, kept, m.ports, fallbackAt, true, stop, true));
        addSpend(m.spend, before, spendOf(client));
      }
    }
    const why = stopped();
    if (why !== null) throw why;
    const results = measured.map((m): VariantResult => {
      const [first, second] = m.passes;
      if (first?.ok !== true || second?.ok !== true) throw new UseRunError("stage-b-missing", `scope ${scope}: stage b did not run for every search`);
      const without = Object.entries(m.stageC).filter(([state]) => state !== "ran");
      if (without.length > 0) throw new UseRunError("stage-c-missing", `scope ${scope}: stage c did not run for every search of ${m.run.variant}: ${JSON.stringify(Object.fromEntries(without))}`);
      const shown = historyOf(useDir, scope).filter(({ entry }) => sameVariant(entry, m.run)).at(-1)?.entry;
      return { run: m.run, first: first.numbers, differs: rankingDiffs(first.numbers, second.numbers), judged: judgeShown(opened.db, shown?.v === 2 ? shown.unconfirmed_refs : []), stageC: m.stageC, spend: m.spend };
    });
    return { results, held, keptSha256: keptSha256Of(kept) };
  });
}

const firstCells = (heads: FirstHeads): string => `rank1_confirmed=${String(heads.confirmed)} rank1_unconfirmed_marked=${String(heads.unconfirmed_marked)} rank1_unconfirmed_unmarked=${String(heads.unconfirmed_unmarked)}`;

/**
 * What the server shows unasked for each mail case, against production's: cases, cases with a head shown, heads shown,
 * cases whose answer abstained (every head below the proactive threshold; the best one stays, marked weak, Q10), cases
 * whose shown set equals production's (`-` without production in the run). Ruben's criterion „proaktive Schwellen
 * bleiben wie vereinbart“.
 */
function proactiveLine(head: string, n: UseNumbers, production: UseNumbers | undefined): string {
  const ids = Object.keys(n.proactive);
  const shown = ids.filter((id) => (n.proactive[id] ?? []).length > 0).length;
  const heads = ids.reduce((sum, id) => sum + (n.proactive[id] ?? []).length, 0);
  const setOf = (refs: readonly string[] | undefined): string => JSON.stringify([...(refs ?? [])].sort());
  const same = production === undefined ? "-" : String(ids.filter((id) => setOf(n.proactive[id]) === setOf(production.proactive[id])).length);
  return `${head} group=mail proactive cases=${String(ids.length)} shown=${String(shown)} heads_shown=${String(heads)} abstained=${String(n.proactive_abstained.length)} same_as_production=${same}`;
}

/**
 * Numbers only, per variant and case group: relevance with proposals, the rank-1 head of the default request, the
 * negative cases, and what the server shows unasked for each mail case.
 */
function groupLines(scope: string, run: VariantRun, n: UseNumbers, production: UseNumbers | undefined): string[] {
  const head = `${scope} variant=${run.variant}`;
  const neg = n.groups.negative;
  return [
    `${head} group=frage cases=${String(n.cases.question)} top1=${frac(n.by_art.question.top1)} top5=${frac(n.by_art.question.top5)} ${firstCells(n.groups.first.question)}`,
    `${head} group=mail cases=${String(n.cases.mail)} top1=${frac(n.by_art.mail.top1)} top5=${frac(n.by_art.mail.top5)} ${firstCells(n.groups.first.mail)}`,
    `${head} group=negativ cases=${String(n.cases.negative)} with_head=${String(neg.with_head)} scored_head=${String(neg.scored_head)} abstained=${String(neg.abstained)} below_reranker_threshold=${String(neg.below_reranker_threshold)} coverage_covered=${String(neg.coverage.covered)} coverage_partial=${String(neg.coverage.partial)} coverage_none=${String(neg.coverage.none)}`,
    proactiveLine(head, n, production),
  ];
}

const variantCells = (run: VariantRun): string => `variant=${run.variant} features=${featuresCell(run)} request=${run.request ?? "none"}`;

async function runVariantScope(deps: RunDeps, scope: string, what: UseStages, log: Logger, client: StageCClient, bestand: Bestand | null, runs: readonly VariantRun[]): Promise<ScopeResult[]> {
  const started = performance.now();
  const useDir = useDirOf(deps.evalDir);
  const scopeDir = join(useDir, scope);
  const loaded = loadUseCases(deps.evalDir, scope);
  const meta = readFrozenMeta(scopeDir, scope);
  const frozen = join(scopeDir, FROZEN_FILE);
  if (meta === null || !existsSync(frozen)) throw new UseRunError("frozen-missing", `scope ${scope}: no frozen copy; run freeze first`);
  if (sha256Of(frozen) !== meta.sha256) throw new UseRunError("frozen-missing", `scope ${scope}: ${FROZEN_FILE} does not match frozen.json; freeze again`);
  const { results, held, keptSha256 } = await measureVariants(deps, scope, what, log, new Date(meta.frozen_at), loaded.file.cases, client, bestand, runs);
  if (client instanceof DryRunJev) {
    for (const { run, spend } of results) {
      deps.out(`${scope} dry ${variantCells(run)} calls=${String(spend.calls)} cache_hits=${String(spend.cacheHits)} ceiling_tokens=${String(spend.booked)} usd_ceiling=${jevUsd(client.model, spend.booked).toFixed(5)}`);
    }
    return [];
  }
  const bestandNumbers = bestand === null || held === null ? undefined : {
    stand_utc: bestand.standUtc,
    gesperrt_aussagen: held.rules,
    gesperrt_quellen: held.sources,
    nicht_vorhanden_aussagen: held.absentRules,
    nicht_vorhanden_quellen: held.absentSources,
    fassung_fehlt_aussagen: held.versionRules,
    fassung_fehlt_quellen: held.versionSources,
    veraltet_aussagen: held.outdatedRules,
    veraltet_quellen: held.outdatedSources,
    faelle_ausgenommen: held.casesLeftOut,
  };
  if (bestandNumbers !== undefined) deps.out(`${scope} bestand gesperrt_aussagen=${String(bestandNumbers.gesperrt_aussagen)} gesperrt_quellen=${String(bestandNumbers.gesperrt_quellen)} nicht_vorhanden_aussagen=${String(bestandNumbers.nicht_vorhanden_aussagen)} nicht_vorhanden_quellen=${String(bestandNumbers.nicht_vorhanden_quellen)} fassung_fehlt_aussagen=${String(bestandNumbers.fassung_fehlt_aussagen)} fassung_fehlt_quellen=${String(bestandNumbers.fassung_fehlt_quellen)} veraltet_aussagen=${String(bestandNumbers.veraltet_aussagen)} veraltet_quellen=${String(bestandNumbers.veraltet_quellen)} faelle_ausgenommen=${String(bestandNumbers.faelle_ausgenommen)}`);
  const durationMs = Math.round(performance.now() - started);
  const baseline = readBaseline(scopeDir, scope);
  const production = results.find((result) => result.run.variant === "production")?.first;
  return results.map(({ run, first, differs, judged, stageC, spend }): ScopeResult => {
    const variantOf = { variant: run.variant, features: [...run.features], ...(run.request === undefined ? {} : { request: run.request }) };
    const measured: Measured = { cases_sha256: loaded.sha256, kept_sha256: keptSha256, frozen_sha256: meta.sha256, stages: what.stages, model: what.model, jev_model: what.jevModel, metrics: first.metrics, top5_hits: first.top5_hits, unconfirmed_wrong: judged.unconfirmed_wrong, ...variantOf };
    const comparison = compareUse(measuredOf(baseline, keptSha256Of(loaded.file.cases)), measured);
    // a network model scores: differing passes are reported as rank_differs, never unstable
    const verdict = comparison.verdict;
    const jev: JevNumbers = { calls: spend.calls, unmetered_calls: spend.unmetered, input_tokens: spend.input, output_tokens: spend.output, usd: jevUsd(client.model, spend.booked), stage_c: stageC, rank_differs: differs, cache_hits: spend.cacheHits };
    const { commit, dirty } = deps.commit();
    appendHistory(useDir, {
      v: 2,
      at: deps.now().toISOString(),
      scope,
      commit,
      dirty,
      cases_sha256: loaded.sha256,
      kept_sha256: keptSha256,
      frozen_sha256: meta.sha256,
      stages: what.stages,
      model: what.model,
      jev_model: what.jevModel,
      cases: first.cases,
      metrics: first.metrics,
      reported: { by_art: first.by_art, ...first.reported, ...judged, duration_ms: durationMs, jev, ...(bestandNumbers === undefined ? {} : { bestand: bestandNumbers }) },
      verdict,
      changed: comparison.changed,
      top5_hits: first.top5_hits,
      unconfirmed_refs: first.unconfirmed_refs,
      wrong_verdict: comparison.wrong,
      ...variantOf,
    });
    deps.out(`${numbersLine(scope, verdict, comparison.wrong, what, first, judged, durationMs)} ${variantCells(run)}`);
    for (const line of groupLines(scope, run, first, production)) deps.out(line);
    deps.out(`${scope} jev ${variantCells(run)} calls=${String(spend.calls)} cache_hits=${String(spend.cacheHits)} unmetered_calls=${String(spend.unmetered)} input_tokens=${String(spend.input)} output_tokens=${String(spend.output)} usd=${jev.usd.toFixed(5)} rank_differs=${String(differs)} stage_c=${JSON.stringify(stageC)}`);
    const code = { ok: EXIT.ok, drift: EXIT.ok, loud: EXIT.loud, "no-baseline": EXIT.noBaseline }[verdict];
    const wrongCode = comparison.wrong === "loud" ? EXIT.loud : EXIT.ok;
    return { code: worst([code, wrongCode]), summary: `${summaryOf(scope, verdict, first.metrics, first.metrics.default_top5, comparison.wrong)} variant=${run.variant} features=${featuresCell(run)}` };
  });
}

/**
 * `run --stages abc --variant …` (SCHNITT §7.12): the release check before anything, the client (no key in a dry run),
 * the bestand list of every scope for every variant, the dry run included, then every scope's variants on one copy.
 */
async function runVariants(deps: RunDeps, only: string | undefined, what: Extract<UseStages, { stages: "abc" }>, paths: ReadonlyMap<string, string>, runs: readonly VariantRun[], request: string | undefined, dryRun: boolean): Promise<number> {
  const useDir = useDirOf(deps.evalDir);
  checkPrivateDir(deps.evalDir, "the eval directory");
  checkPrivateDir(useDir, "nutzen/");
  const scopes = only === undefined ? useScopes(deps.evalDir) : [only];
  if (scopes.length === 0) {
    deps.err("error=usage no scope below nutzen/ holds cases.json");
    return EXIT.usage;
  }
  releaseCheck({ variants: [...new Set(runs.map((run) => run.variant))], features: [...new Set(runs.flatMap((run) => run.features))], request, scopes, dryRun });
  const client: StageCClient = dryRun ? new DryRunJev(what.jevModel) : jevGuardOf(deps, what.jevModel, what.capUsd);
  removeStaleRuns(useDir, deps.now());
  for (const scope of paths.keys()) if (!scopes.includes(scope)) throw new UseRunError("usage", `--bestand names scope ${scope}, which this run does not measure`);
  const stocks = new Map<string, Bestand>();
  const refusals: ScopeResult[] = [];
  for (const scope of scopes) {
    try {
      stocks.set(scope, bestandOf(deps, useDir, scope, paths.get(scope)));
    } catch (error) {
      refusals.push({ code: failure(deps, scope, error), summary: `${scope} fehler ${errorCode(error)}` });
    }
  }
  if (refusals.length > 0) {
    for (const refusal of refusals) deps.out(refusal.summary);
    return worst(refusals.map((refusal) => refusal.code));
  }
  const log = new CountingLogger();
  const results: ScopeResult[] = [];
  for (const scope of scopes) {
    try {
      results.push(...(await runVariantScope(deps, scope, what, log, client, stocks.get(scope) ?? null, runs)));
    } catch (error) {
      results.push({ code: failure(deps, scope, error), summary: `${scope} fehler ${errorCode(error)}` });
    }
  }
  for (const [key, n] of [...log.counts].sort()) deps.err(`event ${key}=${String(n)}`);
  for (const result of results) deps.out(result.summary);
  if (client instanceof DryRunJev) deps.out(`dry total usd_ceiling=${client.usd.toFixed(5)} max_usd=${String(what.capUsd)} fits=${client.usd <= what.capUsd ? "yes" : "no"}`);
  else deps.out(costLine(client));
  return worst(results.map((result) => result.code));
}

/** What this scope's two passes added to the guard's totals. */
function jevNumbers(guard: JevGuard, before: JevGuard["totals"], stageC: Record<string, number>, differs: number): JevNumbers {
  const t = guard.totals;
  return {
    calls: t.calls - before.calls,
    unmetered_calls: t.unmeteredCalls - before.unmeteredCalls,
    input_tokens: t.inputTokens - before.inputTokens,
    output_tokens: t.outputTokens - before.outputTokens,
    usd: jevUsd(guard.model, t.bookedTokens - before.bookedTokens),
    stage_c: stageC,
    rank_differs: differs,
  };
}

/** The unconfirmed heads the scope's previous run showed; a line before V5 kept none (§17.8: the verdicts lag one run). */
function shownBefore(useDir: string, scope: string): string[] {
  const previous = historyOf(useDir, scope).at(-1)?.entry;
  return previous?.v === 2 ? previous.unconfirmed_refs : [];
}

/**
 * A baseline set before `kept_sha256` (review R11): stages `a` and `ab` never take a bestand list, so they measured every
 * case of the file `cases_sha256` names, and `allCases` (the hash of this file's ids) stands for it; `validFor` checks
 * `cases_sha256` beside it. A stage c baseline without it may have measured fewer cases and holds for no run.
 */
function measuredOf(baseline: Baseline | null, allCases: string): Measured | null {
  if (baseline === null) return null;
  const kept = baseline.kept_sha256 ?? (baseline.stages === "abc" ? null : allCases);
  return { ...baseline, kept_sha256: kept, unconfirmed_wrong: baseline.v === 2 ? baseline.unconfirmed_wrong : null };
}

/**
 * The `standard` cell of `report`: `default_top5`, a metric from V5 on; before it counted confirmed heads only
 * (`include_proposals: false`), marked `*` so the step at V5 does not read as a change of quality (R6 of the V5 review).
 */
const standardCell = (entry: HistoryLine): string => (entry.v === 2 ? frac(entry.metrics.default_top5) : `${frac(entry.reported.default_top5)}*`);
const STANDARD_BEFORE_V5 = "* standard before V5: top 5 over confirmed heads only";

/** The exit code of an error; the message is printed only for our own errors, which never carry a value. */
function failure(deps: RunDeps, scope: string, error: unknown): number {
  if (error instanceof UseSetError) {
    deps.err(`${scope} error=${error.code} ${error.message}`);
    return EXIT.cases;
  }
  if (error instanceof UseRunError) {
    deps.err(`${scope} error=${error.code} ${error.message}`);
    // key-missing, cost-cap, jev-model-mismatch, stage-c-missing and bestand-refused are 69 as well: the run could not
    // measure what was asked
    return error.code === "usage" || error.code === "model-refused" ? EXIT.usage : EXIT.missing;
  }
  deps.err(`${scope} error=run-failed class=${error instanceof Error ? error.name : typeof error}`);
  return EXIT.failed;
}

/** Errors first (they leave a scope unmeasured), then unstable, loud and no-baseline. */
const SEVERITY: readonly number[] = [EXIT.failed, EXIT.missing, EXIT.cases, EXIT.unstable, EXIT.loud, EXIT.noBaseline, EXIT.ok];

function worst(codes: readonly number[]): number {
  return SEVERITY.find((code) => codes.includes(code)) ?? EXIT.ok;
}

async function run(deps: RunDeps, only: string | undefined, what: UseStages, paths: ReadonlyMap<string, string>): Promise<number> {
  // before any directory, copy or model: without a key nothing runs
  const guard = what.stages === "abc" ? jevGuardOf(deps, what.jevModel, what.capUsd) : null;
  const useDir = useDirOf(deps.evalDir);
  checkPrivateDir(deps.evalDir, "the eval directory");
  checkPrivateDir(useDir, "nutzen/");
  removeStaleRuns(useDir, deps.now());
  const scopes = only === undefined ? useScopes(deps.evalDir) : [only];
  if (scopes.length === 0) {
    deps.err("error=usage no scope below nutzen/ holds cases.json");
    return EXIT.usage;
  }
  const stocks = new Map<string, Bestand>();
  if (guard !== null) {
    // every scope's list before the first copy: one missing, stale or unreadable list stops the run before any call
    for (const scope of paths.keys()) if (!scopes.includes(scope)) throw new UseRunError("usage", `--bestand names scope ${scope}, which this run does not measure`);
    const refusals: ScopeResult[] = [];
    for (const scope of scopes) {
      try {
        stocks.set(scope, bestandOf(deps, useDir, scope, paths.get(scope)));
      } catch (error) {
        refusals.push({ code: failure(deps, scope, error), summary: `${scope} fehler ${errorCode(error)}` });
      }
    }
    if (refusals.length > 0) {
      for (const refusal of refusals) deps.out(refusal.summary);
      deps.out(costLine(guard));
      return worst(refusals.map((refusal) => refusal.code));
    }
  }
  const log = new CountingLogger();
  const results: ScopeResult[] = [];
  for (const scope of scopes) {
    try {
      results.push(await runScope(deps, scope, what, log, guard, stocks.get(scope) ?? null));
    } catch (error) {
      const code = failure(deps, scope, error);
      results.push({ code, summary: `${scope} fehler ${errorCode(error)}` });
    }
  }
  for (const [key, n] of [...log.counts].sort()) deps.err(`event ${key}=${String(n)}`);
  for (const result of results) deps.out(result.summary);
  if (guard !== null) deps.out(costLine(guard));
  return worst(results.map((result) => result.code));
}

/** The checked list of one scope; it must reach back to the data state of the scope's frozen copy (without one `runScope` refuses anyway). */
function bestandOf(deps: RunDeps, useDir: string, scope: string, path: string | undefined): Bestand {
  if (path === undefined) throw new UseRunError("bestand-refused", `scope ${scope}: no --bestand file; --stages abc sends only what the server still holds`);
  const bestand = readBestand(path, scope, deps.now());
  const meta = readFrozenMeta(join(useDir, scope), scope);
  if (meta === null) return bestand;
  if (meta.data_at === undefined) throw new UseRunError("bestand-refused", `scope ${scope}: frozen.json has no data state; freeze again`);
  // a copy without any dated row holds nothing to send; frozen_at is then the only bound
  checkReach(bestand, scope, new Date(meta.data_at ?? meta.frozen_at));
  checkNotBehind(bestand, scope, frozenCounts(useDir, scope, bestand.seitUtc));
  return bestand;
}

function jevGuardOf(deps: RunDeps, model: JevModel, capUsd: number): JevGuard {
  const key = deps.typesafeKey();
  if (key === null) throw new UseRunError("key-missing", "no TYPESAFE_API_KEY and no keychain item typesafe-api-key");
  return new JevGuard(model, key, deps.fetch, capUsd);
}

/** The cost of the whole run, also after an error: tokens as the provider reported them, booked with the ceiling, USD. */
function costLine(guard: JevGuard): string {
  const t = guard.totals;
  return `jev total jev_model=${guard.model} calls=${String(t.calls)} unmetered_calls=${String(t.unmeteredCalls)} input_tokens=${String(t.inputTokens)} booked_tokens=${String(t.bookedTokens)} usd=${guard.usd.toFixed(5)} max_usd=${String(guard.capUsd)}`;
}

function errorCode(error: unknown): string {
  return error instanceof UseSetError || error instanceof UseRunError ? error.code : "run-failed";
}

const stagesCell = (entry: HistoryLine): string => {
  if (entry.stages === "a") return "a";
  const base = `${entry.stages}:${entry.model ?? ""}`;
  return entry.jev_model === null ? base : `${base}+${entry.jev_model}`;
};

const REPORT_HEADER = ["datum_utc", "commit", "stufen", "top1", "top5", "zitat", "falsch", "standard", "urteil"];

/** `report`: per scope the last `last` history lines as a table of numbers, oldest first. */
function report(deps: RunDeps, only: string | undefined, last: number): number {
  const useDir = useDirOf(deps.evalDir);
  checkPrivateDir(deps.evalDir, "the eval directory");
  checkPrivateDir(useDir, "nutzen/");
  const scopes = only === undefined ? useScopes(deps.evalDir) : [only];
  for (const scope of scopes) {
    const entries = historyOf(useDir, scope).slice(-last);
    const rows = entries.map(({ entry }) => [
        `${entry.at.slice(0, 16).replace("T", " ")}Z`,
        entry.commit.slice(0, 7) + (entry.dirty ? "+" : ""),
        stagesCell(entry),
        frac(entry.metrics.top1),
        frac(entry.metrics.top5),
        frac(entry.metrics.quote_fidelity),
        frac(entry.metrics.false_hits),
        standardCell(entry),
        entry.verdict,
      ]);
    const table = [REPORT_HEADER, ...rows];
    const widths = REPORT_HEADER.map((_, i) => Math.max(...table.map((row) => (row[i] ?? "").length)));
    deps.out(`${scope} (${String(rows.length)} of the last ${String(last)} runs)`);
    for (const row of table) deps.out(`  ${row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd()}`);
    if (entries.some(({ entry }) => entry.v === 1)) deps.out(`  ${STANDARD_BEFORE_V5}`);
  }
  return EXIT.ok;
}

function baselineSet(deps: RunDeps, scope: string, fromLine: number | undefined): number {
  const useDir = useDirOf(deps.evalDir);
  checkPrivateDir(deps.evalDir, "the eval directory");
  checkPrivateDir(useDir, "nutzen/");
  checkPrivateDir(join(useDir, scope), `nutzen/${scope}/`);
  const lines = historyOf(useDir, scope);
  const picked = fromLine === undefined ? lines.at(-1) : lines.find((l) => l.line === fromLine);
  if (picked === undefined) {
    deps.err(`${scope} error=usage no history line of this scope${fromLine === undefined ? "" : ` at line ${String(fromLine)}`}`);
    return EXIT.usage;
  }
  if (picked.entry.verdict === "unstable") {
    deps.err(`${scope} error=usage line ${String(picked.line)} is unstable`);
    return EXIT.usage;
  }
  // the rule of measuredOf: a stage c line without the cases it measured would give a baseline that never holds
  if (picked.entry.stages === "abc" && picked.entry.kept_sha256 === undefined) {
    deps.err(`${scope} error=usage line ${String(picked.line)} measured stage c before the cases measured were kept; run again and set that line`);
    return EXIT.usage;
  }
  writeBaseline(join(useDir, scope), baselineOf(picked.entry, deps.now()));
  deps.out(`${scope} baseline=line-${String(picked.line)} top1=${frac(picked.entry.metrics.top1)} top5=${frac(picked.entry.metrics.top5)}`);
  return EXIT.ok;
}

function scopeArg(value: string | undefined, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) throw new UseRunError("usage", "--scope is required");
    return undefined;
  }
  if (!ScopeName.safeParse(value).success) throw new UseRunError("usage", "--scope is no scope name");
  return value;
}

async function dispatch(argv: readonly string[], deps: RunDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : [...argv],
    allowPositionals: true,
    options: {
      scope: { type: "string" },
      from: { type: "string" },
      "from-line": { type: "string" },
      stages: { type: "string" },
      model: { type: "string" },
      "jev-model": { type: "string" },
      "max-usd": { type: "string" },
      bestand: { type: "string", multiple: true },
      last: { type: "string" },
      variant: { type: "string" },
      features: { type: "string" },
      request: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const [command, sub] = positionals;
  if (command === "freeze" && positionals.length === 1) {
    const scope = scopeArg(values.scope, true) ?? "";
    if (values.from === undefined) throw new UseRunError("usage", "--from is required");
    const meta = freeze(deps.evalDir, scope, values.from, deps.now());
    deps.out(`${scope} frozen bytes=${String(meta.bytes)} schema_version=${String(meta.schema_version)}`);
    return EXIT.ok;
  }
  if (command === "run" && positionals.length === 1) {
    const what = stagesOf(values.stages, values.model, values["jev-model"], values["max-usd"]);
    const variantFlags = values.variant !== undefined || values.features !== undefined || values.request !== undefined || values["dry-run"] === true;
    if (!variantFlags) return run(deps, scopeArg(values.scope, false), what, bestandPaths(values.bestand, what.stages));
    if (what.stages !== "abc") throw new UseRunError("usage", "--variant, --features, --request and --dry-run need --stages abc");
    if (values.variant === undefined) throw new UseRunError("usage", "--features, --request and --dry-run need --variant");
    const variants = parseVariants(values.variant);
    if ((values.features !== undefined || values.request !== undefined) && !variants.includes("jev-only")) throw new UseRunError("usage", "--features and --request belong to jev-only");
    const runs = variantRuns(variants, parseFeatureSets(values.features), values.request);
    return runVariants(deps, scopeArg(values.scope, false), what, bestandPaths(values.bestand, what.stages), runs, values.request, values["dry-run"] === true);
  }
  if (command === "report" && positionals.length === 1) {
    const last = values.last ?? "10";
    if (!/^[1-9]\d{0,4}$/.test(last)) throw new UseRunError("usage", "--last is a count of runs");
    return report(deps, scopeArg(values.scope, false), Number(last));
  }
  if (command === "baseline" && sub === "set" && positionals.length === 2) {
    const line = values["from-line"];
    if (line !== undefined && !/^[1-9]\d{0,8}$/.test(line)) throw new UseRunError("usage", "--from-line is no line number");
    return baselineSet(deps, scopeArg(values.scope, true) ?? "", line === undefined ? undefined : Number(line));
  }
  throw new UseRunError("usage", USAGE);
}

/** Runs one command under umask 077 (§3.1) and answers its exit code. */
export async function main(argv: readonly string[], deps: RunDeps): Promise<number> {
  const umask = process.umask(0o077);
  try {
    return await dispatch(argv, deps);
  } catch (error) {
    if (error instanceof TypeError && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS")) {
      deps.err(`error=usage ${USAGE}`);
      return EXIT.usage;
    }
    return failure(deps, "-", error);
  } finally {
    process.umask(umask);
  }
}

function gitState(): { commit: string; dirty: boolean } {
  const cwd = join(import.meta.dirname, "../..");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }).trim() !== "";
  return { commit, dirty };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const evalDir = evalDirOf(process.env);
  const deps: RunDeps = {
    evalDir,
    modelDir: join(evalDir, "models"),
    now: () => new Date(),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    commit: gitState,
    typesafeKey,
    fetch: (input, init) => fetch(input, init),
  };
  process.exitCode = await main(process.argv.slice(2), deps);
}
