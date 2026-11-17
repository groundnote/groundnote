import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ScopeName } from "../../src/config/scope-name.js";
import { Instant } from "../../src/domain/schemas.js";
import { UseCaseId, UseSetError, checkPrivateFile } from "../../src/quality/nutzen/cases.js";

/**
 * The files of stage 1 below `<evalDir>/nutzen` (eval/nutzen/SCHNITT.md §3.1): `verlauf.jsonl` (append only, all
 * scopes), and per scope `frozen.json` and `baseline.json`. Numbers, hashes and case ids only, never content.
 */

export const HISTORY_FILE = "verlauf.jsonl";
export const BASELINE_FILE = "baseline.json";
export const FROZEN_FILE = "frozen.sqlite";
export const FROZEN_META_FILE = "frozen.json";

const Int = z.number().int().min(0);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const Fraction = z.object({ numerator: Int, denominator: Int }).strict();
const Metrics = z.object({ top1: Fraction, top5: Fraction, quote_fidelity: Fraction, false_hits: Fraction }).strict();
const ArtNumbers = z.object({ top1: Fraction, top5: Fraction }).strict();
/** `a`: lexical only, as production runs; `ab`: with an embedding model, for a comparison run. */
export const Stages = z.enum(["a", "ab"]);
export type Stages = z.infer<typeof Stages>;
/** The model of stage b; null with stages `a`. */
const ModelName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,79}$/).nullable();

export const HistoryLine = z
  .object({
    v: z.literal(1),
    at: Instant,
    scope: ScopeName,
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    dirty: z.boolean(),
    cases_sha256: Sha256,
    frozen_sha256: Sha256,
    stages: Stages,
    model: ModelName,
    cases: z.object({ question: Int, mail: Int, negative: Int }).strict(),
    metrics: Metrics,
    reported: z
      .object({
        by_art: z.object({ question: ArtNumbers, mail: ArtNumbers }).strict(),
        recall_at_5: Fraction,
        default_top5: Fraction,
        wrong_top1_message: Fraction,
        fidelity_source_unknown: Int,
        stage_b_ran: Int,
        vectors_missing: Int,
        duration_ms: Int,
      })
      .strict(),
    verdict: z.enum(["ok", "drift", "loud", "no-baseline", "unstable"]),
    /** Case ids that lost or won a top-5 hit against the baseline: where to look, without content. */
    changed: z.object({ lost: z.array(UseCaseId), won: z.array(UseCaseId) }).strict(),
    /** Positive cases with a top-5 hit: what `changed` of a later run is counted against once this line is the baseline. */
    top5_hits: z.array(UseCaseId),
  })
  .strict();
export type HistoryLine = z.infer<typeof HistoryLine>;

export const Baseline = z
  .object({
    v: z.literal(1),
    scope: ScopeName,
    /** `at` of the history line it was taken from. */
    from: Instant,
    set_at: Instant,
    cases_sha256: Sha256,
    frozen_sha256: Sha256,
    stages: Stages,
    model: ModelName,
    metrics: Metrics,
    top5_hits: z.array(UseCaseId),
  })
  .strict();
export type Baseline = z.infer<typeof Baseline>;

export const FrozenMeta = z.object({ sha256: Sha256, bytes: Int, schema_version: Int, frozen_at: Instant }).strict();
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

export function appendHistory(useDir: string, line: HistoryLine): void {
  const path = join(useDir, HISTORY_FILE);
  if (existsSync(path)) checkPrivateFile(path, HISTORY_FILE);
  // O_NOFOLLOW: a link swapped in after the check is refused, not followed
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if ((fstatSync(fd).mode & 0o777) !== 0o600) throw new UseSetError("use-dir-unsafe", `${HISTORY_FILE} must be mode 600`);
    writeSync(fd, `${JSON.stringify(HistoryLine.parse(line))}\n`);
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

export function baselineOf(line: HistoryLine, setAt: Date): Baseline {
  const { scope, at, cases_sha256, frozen_sha256, stages, model, metrics, top5_hits } = line;
  return { v: 1, scope, from: at, set_at: setAt.toISOString(), cases_sha256, frozen_sha256, stages, model, metrics, top5_hits };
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
