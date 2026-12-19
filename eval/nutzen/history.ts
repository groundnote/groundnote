import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ScopeName } from "../../src/config/scope-name.js";
import { Instant, RuleRef } from "../../src/domain/schemas.js";
import { UseCaseId, UseSetError, checkPrivateFile } from "../../src/quality/nutzen/cases.js";
import { CANDIDATE_FEATURES } from "../../src/search/rerank/probe.js";

/**
 * The files of stage 1 below `<evalDir>/nutzen` (eval/nutzen/SCHNITT.md §3.1): `verlauf.jsonl` (append only, all
 * scopes), and per scope `frozen.json` and `baseline.json`. Numbers, hashes, case ids and, from V5, the refs of the
 * unconfirmed heads shown (architecture.md §17.8); never content.
 */

export const HISTORY_FILE = "verlauf.jsonl";
export const BASELINE_FILE = "baseline.json";
export const FROZEN_FILE = "frozen.sqlite";
export const FROZEN_META_FILE = "frozen.json";

const Int = z.number().int().min(0);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const Fraction = z.object({ numerator: Int, denominator: Int }).strict();
const Metrics = z.object({ top1: Fraction, top5: Fraction, quote_fidelity: Fraction, false_hits: Fraction }).strict();
const MetricsV2 = Metrics.extend({ default_top1: Fraction, default_top5: Fraction }).strict();
const ArtNumbers = z.object({ top1: Fraction, top5: Fraction }).strict();
/**
 * `a`: lexical only, as production runs; `ab`: with an embedding model, for a comparison run; `abc`: with the JEV
 * reranker as well, an explicit comparison of JEV models (V-29).
 */
export const Stages = z.enum(["a", "ab", "abc"]);
export type Stages = z.infer<typeof Stages>;
/** The model of stage b; null with stages `a`. */
const ModelName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,79}$/).nullable();
/** The JEV model of stage c; null with stages `a` and `ab`, and in every line written before stage c could run. */
const JevModelName = z.string().regex(/^jev-[a-z0-9.-]{1,40}$/).nullable().default(null);
/** Per scope and run with stage c, both passes together: what JEV cost and how stage c ended, counts only. */
const JevNumbers = z
  .object({
    calls: Int,
    unmetered_calls: Int,
    /** As the provider reported them; an unmetered request adds nothing here. */
    input_tokens: Int,
    output_tokens: Int,
    /** Booked against the cap: reported tokens, the body ceiling where a request reported nothing. */
    usd: z.number().min(0),
    /** Searches per stage c state (`ran`, or state and reason), as eval/semantic tallies them. */
    stage_c: z.record(z.string().max(200), Int),
    /** Cases the two passes ranked differently; a network model may, so this is a number, not `unstable`. */
    rank_differs: Int,
    /** Calls answered from the pass's replay cache (SCHNITT §7.12); absent before it. */
    cache_hits: Int.optional(),
  })
  .strict();

/**
 * Per scope and run with stage c: what the server's bestand list withheld in the run copy (SCHNITT §7.11). The cases
 * counted in `cases` are those left after `faelle_ausgenommen`.
 */
const BestandNumbers = z
  .object({
    stand_utc: Int,
    gesperrt_aussagen: Int,
    gesperrt_quellen: Int,
    nicht_vorhanden_aussagen: Int,
    nicht_vorhanden_quellen: Int,
    fassung_fehlt_aussagen: Int,
    fassung_fehlt_quellen: Int,
    /** Rules and sources the copy holds in an older version than the server (`bestand.hoechste`); absent in older lines. */
    veraltet_aussagen: Int.optional(),
    veraltet_quellen: Int.optional(),
    faelle_ausgenommen: Int,
  })
  .strict();

/** SCHNITT §7.12: the variant of stage c, its features and request; absent in a line of a run without `--variant`. */
const VariantFields = {
  variant: z.enum(["production", "pool", "jev-only"]).optional(),
  features: z.array(z.enum(CANDIDATE_FEATURES)).min(1).optional(),
  request: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/).optional(),
};

const Common = {
  at: Instant,
  scope: ScopeName,
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  dirty: z.boolean(),
  cases_sha256: Sha256,
  /** SHA-256 of the ids of the cases measured, sorted, one per line; absent in lines written before it was kept. */
  kept_sha256: Sha256.optional(),
  frozen_sha256: Sha256,
  stages: Stages,
  model: ModelName,
  jev_model: JevModelName,
  cases: z.object({ question: Int, mail: Int, negative: Int }).strict(),
  verdict: z.enum(["ok", "drift", "loud", "no-baseline", "unstable"]),
  /** Case ids that lost or won a top-5 hit against the baseline: where to look, without content. */
  changed: z.object({ lost: z.array(UseCaseId), won: z.array(UseCaseId) }).strict(),
  /** Positive cases with a top-5 hit: what `changed` of a later run is counted against once this line is the baseline. */
  top5_hits: z.array(UseCaseId),
  ...VariantFields,
};
const Reported = {
  by_art: z.object({ question: ArtNumbers, mail: ArtNumbers }).strict(),
  recall_at_5: Fraction,
  wrong_top1_message: Fraction,
  fidelity_source_unknown: Int,
  stage_b_ran: Int,
  vectors_missing: Int,
  duration_ms: Int,
};

/** A line written before V5: `default_top5` was reported over `include_proposals: false` and alarmed nothing. */
const HistoryLineV1 = z
  .object({ v: z.literal(1), ...Common, metrics: Metrics, reported: z.object({ ...Reported, default_top5: Fraction }).strict() })
  .strict();

/** From V5 (architecture.md §17.8): the default request alarms, and the unconfirmed heads shown are kept as refs. */
export const HistoryLineV2 = z
  .object({
    v: z.literal(2),
    ...Common,
    metrics: MetricsV2,
    reported: z
      .object({
        ...Reported,
        default_confirmed_share: Fraction,
        unconfirmed_off_target: Fraction,
        /** Person verdicts on the unconfirmed heads of the previous line of the scope, read from this run's copy. */
        unconfirmed_wrong: Fraction,
        unconfirmed_unjudged: Int,
        jev: JevNumbers.optional(),
        bestand: BestandNumbers.optional(),
      })
      .strict(),
    /** The unconfirmed or disputed top-5 heads of the default request: ids only, never text (SCHNITT §1). */
    unconfirmed_refs: z.array(RuleRef),
    /** `unconfirmed_wrong` against the baseline, apart from `verdict` (compare.ts); `none` without a basis. */
    wrong_verdict: z.enum(["ok", "drift", "loud", "none"]),
  })
  .strict();
export type HistoryLineV2 = z.infer<typeof HistoryLineV2>;

export const HistoryLine = z.discriminatedUnion("v", [HistoryLineV1, HistoryLineV2]);
export type HistoryLine = z.infer<typeof HistoryLine>;

const BaselineCommon = {
  scope: ScopeName,
  /** `at` of the history line it was taken from. */
  from: Instant,
  set_at: Instant,
  cases_sha256: Sha256,
  /** Of the history line; a baseline without it is valid for no run (compare.ts `validFor`). */
  kept_sha256: Sha256.optional(),
  frozen_sha256: Sha256,
  stages: Stages,
  model: ModelName,
  jev_model: JevModelName,
  top5_hits: z.array(UseCaseId),
  ...VariantFields,
};

export const Baseline = z.discriminatedUnion("v", [
  z.object({ v: z.literal(1), ...BaselineCommon, metrics: Metrics }).strict(),
  z.object({ v: z.literal(2), ...BaselineCommon, metrics: MetricsV2, unconfirmed_wrong: Fraction }).strict(),
]);
export type Baseline = z.infer<typeof Baseline>;

/**
 * `data_at`: the latest change in the copy (rule versions, decisions, sources, tombstones), null when it holds none; a
 * `frozen.json` written before it has none, and `run --stages abc` asks to freeze again (SCHNITT §7.11).
 */
export const FrozenMeta = z.object({ sha256: Sha256, bytes: Int, schema_version: Int, frozen_at: Instant, data_at: Instant.nullable().optional() }).strict();
export type FrozenMeta = z.infer<typeof FrozenMeta>;

/** Writes a file of mode 600 by a rename, so a reader never sees half of it. */
export function writePrivate(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  // "wx": never write through a file or link someone left at the temporary name
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

function readJson<T>(path: string, name: string, schema: z.ZodType<T>): T | null {
  if (!existsSync(path)) return null;
  checkPrivateFile(path, name);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new UseSetError("use-set-invalid", `${name} is no JSON`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new UseSetError("use-set-invalid", `${name}: ${parsed.error.issues.slice(0, 5).map((i) => i.path.join(".")).join(", ")}`);
  return parsed.data;
}

export function appendHistory(useDir: string, line: HistoryLineV2): void {
  const path = join(useDir, HISTORY_FILE);
  if (existsSync(path)) checkPrivateFile(path, HISTORY_FILE);
  // O_NOFOLLOW: a link swapped in after the check is refused, not followed
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if ((fstatSync(fd).mode & 0o777) !== 0o600) throw new UseSetError("use-dir-unsafe", `${HISTORY_FILE} must be mode 600`);
    writeSync(fd, `${JSON.stringify(HistoryLineV2.parse(line))}\n`);
  } finally {
    closeSync(fd);
  }
}

/** The lines of one scope in file order with their line number in the file; a line that does not parse is an error naming its number. */
export function historyOf(useDir: string, scope: string): { line: number; entry: HistoryLine }[] {
  const path = join(useDir, HISTORY_FILE);
  if (!existsSync(path)) return [];
  checkPrivateFile(path, HISTORY_FILE);
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((text, i) => {
      if (text === "") return [];
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new UseSetError("use-set-invalid", `${HISTORY_FILE}: line ${String(i + 1)}`);
      }
      const parsed = HistoryLine.safeParse(raw);
      if (!parsed.success) throw new UseSetError("use-set-invalid", `${HISTORY_FILE}: line ${String(i + 1)}`);
      return parsed.data.scope === scope ? [{ line: i + 1, entry: parsed.data }] : [];
    });
}

export function readBaseline(scopeDir: string, scope: string): Baseline | null {
  return readJson(join(scopeDir, BASELINE_FILE), `${scope}/${BASELINE_FILE}`, Baseline);
}

/** The baseline of a history line; a line before V5 gives a baseline without the default request and the verdicts. */
export function baselineOf(line: HistoryLine, setAt: Date): Baseline {
  const { scope, at, cases_sha256, kept_sha256, frozen_sha256, stages, model, jev_model, top5_hits, variant, features, request } = line;
  const variantOf = { ...(variant === undefined ? {} : { variant }), ...(features === undefined ? {} : { features }), ...(request === undefined ? {} : { request }) };
  const common = { scope, from: at, set_at: setAt.toISOString(), cases_sha256, ...(kept_sha256 === undefined ? {} : { kept_sha256 }), frozen_sha256, stages, model, jev_model, top5_hits, ...variantOf };
  return line.v === 1 ? { v: 1, ...common, metrics: line.metrics } : { v: 2, ...common, metrics: line.metrics, unconfirmed_wrong: line.reported.unconfirmed_wrong };
}

export function writeBaseline(scopeDir: string, baseline: Baseline): void {
  writePrivate(join(scopeDir, BASELINE_FILE), `${JSON.stringify(Baseline.parse(baseline), null, 2)}\n`);
}

export function readFrozenMeta(scopeDir: string, scope: string): FrozenMeta | null {
  return readJson(join(scopeDir, FROZEN_META_FILE), `${scope}/${FROZEN_META_FILE}`, FrozenMeta);
}

export function writeFrozenMeta(scopeDir: string, meta: FrozenMeta): void {
  writePrivate(join(scopeDir, FROZEN_META_FILE), `${JSON.stringify(FrozenMeta.parse(meta), null, 2)}\n`);
}
