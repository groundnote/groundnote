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
import { compareUse } from "../../src/quality/nutzen/compare.js";
import { measureUse, sameRanking, type UseNumbers } from "../../src/quality/nutzen/measure.js";
import { useQuotePort, useSearchPort } from "../../src/quality/nutzen/probe.js";
import type { Fraction } from "../../src/quality/suites.js";
import { appendHistory, baselineOf, FROZEN_FILE, historyOf, readBaseline, readFrozenMeta, writeBaseline, type HistoryLine } from "./history.js";
import { freeze, makeRunDir, openCopy, removeStaleRuns, useConfig, UseRunError, type HandleFactory } from "./instance.js";

export const EXIT = { ok: 0, loud: 1, noBaseline: 2, unstable: 3, usage: 64, cases: 65, missing: 69, failed: 70 } as const;

export interface RunDeps {
  evalDir: string;
  modelDir: string;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  commit: () => { commit: string; dirty: boolean };
  handleOf?: HandleFactory;
}

const USAGE = "usage: eval:nutzen freeze --scope <s> --from <file> | run [--scope <s>] | baseline set --scope <s> [--from-line <n>]";

/** §6: counts warn and error events by name and prints no field. */
export class CountingLogger implements Logger {
  readonly counts = new Map<string, number>();
  info(): void {
    return undefined;
  }
  warn(event: string): void {
    this.add(`warn:${event}`);
  }
  error(event: string): void {
    this.add(`error:${event}`);
  }
  private add(key: string): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }
}

const frac = (f: Fraction): string => `${String(f.numerator)}/${String(f.denominator)}`;

function numbersLine(scope: string, verdict: string, n: UseNumbers, durationMs: number): string {
  const r = n.reported;
  return [
    scope,
    `verdict=${verdict}`,
    `cases.question=${String(n.cases.question)}`,
    `cases.mail=${String(n.cases.mail)}`,
    `cases.negative=${String(n.cases.negative)}`,
    `top1=${frac(n.metrics.top1)}`,
    `top5=${frac(n.metrics.top5)}`,
    `quote_fidelity=${frac(n.metrics.quote_fidelity)}`,
    `false_hits=${frac(n.metrics.false_hits)}`,
    `question.top1=${frac(n.by_art.question.top1)}`,
    `question.top5=${frac(n.by_art.question.top5)}`,
    `mail.top1=${frac(n.by_art.mail.top1)}`,
    `mail.top5=${frac(n.by_art.mail.top5)}`,
    `recall_at_5=${frac(r.recall_at_5)}`,
    `wrong_top1_message=${frac(r.wrong_top1_message)}`,
    `fidelity_source_unknown=${String(r.fidelity_source_unknown)}`,
    `stage_b_ran=${String(r.stage_b_ran)}`,
    `vectors_missing=${String(r.vectors_missing)}`,
    `duration_ms=${String(durationMs)}`,
  ].join(" ");
}

function sha256Of(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** The two passes of one scope; the run directory is gone when this returns or throws. */
async function measureTwice(deps: RunDeps, scope: string, log: Logger, fallbackAt: Date, cases: Parameters<typeof measureUse>[1]): Promise<{ first: UseNumbers; stable: boolean; model: string }> {
  const useDir = useDirOf(deps.evalDir);
  const runDir = makeRunDir(useDir);
  try {
    const config = useConfig(scope, deps.modelDir);
    const opened = await openCopy(runDir, join(useDir, scope, FROZEN_FILE), scope, config, log, deps.handleOf);
    try {
      const ports = { search: useSearchPort(opened.db, { config, b: opened.b, log }), quotes: useQuotePort(opened.db), vectorsMissing: opened.vectorsMissing };
      const first = await measureUse(scope, cases, ports, fallbackAt);
      const second = first.ok ? await measureUse(scope, cases, ports, fallbackAt) : first;
      if (!first.ok || !second.ok) throw new UseRunError("stage-b-missing", `scope ${scope}: stage b did not run for every search`);
      return { first: first.numbers, stable: sameRanking(first.numbers, second.numbers), model: opened.model.id };
    } finally {
      opened.close();
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

async function runScope(deps: RunDeps, scope: string, log: Logger): Promise<number> {
  const started = performance.now();
  const useDir = useDirOf(deps.evalDir);
  const scopeDir = join(useDir, scope);
  const loaded = loadUseCases(deps.evalDir, scope);
  const meta = readFrozenMeta(scopeDir, scope);
  const frozen = join(scopeDir, FROZEN_FILE);
  if (meta === null || !existsSync(frozen)) throw new UseRunError("frozen-missing", `scope ${scope}: no frozen copy; run freeze first`);
  if (sha256Of(frozen) !== meta.sha256) throw new UseRunError("frozen-missing", `scope ${scope}: ${FROZEN_FILE} does not match frozen.json; freeze again`);
  const { first, stable, model } = await measureTwice(deps, scope, log, new Date(meta.frozen_at), loaded.file.cases);
  const durationMs = Math.round(performance.now() - started);
  const measured = { cases_sha256: loaded.sha256, frozen_sha256: meta.sha256, model, metrics: first.metrics, top5_hits: first.top5_hits };
  const comparison = compareUse(readBaseline(scopeDir, scope), measured);
  const verdict = stable ? comparison.verdict : "unstable";
  const { commit, dirty } = deps.commit();
  const line: HistoryLine = {
    v: 1,
    at: deps.now().toISOString(),
    scope,
    commit,
    dirty,
    cases_sha256: loaded.sha256,
    frozen_sha256: meta.sha256,
    model: "bge-m3",
    cases: first.cases,
    metrics: first.metrics,
    reported: { by_art: first.by_art, ...first.reported, duration_ms: durationMs },
    verdict,
    changed: comparison.changed,
    top5_hits: first.top5_hits,
  };
  if (model !== line.model) throw new UseRunError("model-missing", `scope ${scope}: the model is not bge-m3`);
  appendHistory(useDir, line);
  deps.out(numbersLine(scope, verdict, first, durationMs));
  return { ok: EXIT.ok, drift: EXIT.ok, loud: EXIT.loud, "no-baseline": EXIT.noBaseline, unstable: EXIT.unstable }[verdict];
}

/** The exit code of an error; the message is printed only for our own errors, which never carry a value. */
function failure(deps: RunDeps, scope: string, error: unknown): number {
  if (error instanceof UseSetError) {
    deps.err(`${scope} error=${error.code} ${error.message}`);
    return EXIT.cases;
  }
  if (error instanceof UseRunError) {
    deps.err(`${scope} error=${error.code} ${error.message}`);
    return error.code === "usage" ? EXIT.usage : EXIT.missing;
  }
  deps.err(`${scope} error=run-failed class=${error instanceof Error ? error.name : typeof error}`);
  return EXIT.failed;
}

/** Errors first (they leave a scope unmeasured), then unstable, loud and no-baseline. */
const SEVERITY: readonly number[] = [EXIT.failed, EXIT.missing, EXIT.cases, EXIT.unstable, EXIT.loud, EXIT.noBaseline, EXIT.ok];

function worst(codes: readonly number[]): number {
  return SEVERITY.find((code) => codes.includes(code)) ?? EXIT.ok;
}

async function run(deps: RunDeps, only: string | undefined): Promise<number> {
  const useDir = useDirOf(deps.evalDir);
  checkPrivateDir(deps.evalDir, "the eval directory");
  checkPrivateDir(useDir, "nutzen/");
  removeStaleRuns(useDir, deps.now());
  const scopes = only === undefined ? useScopes(deps.evalDir) : [only];
  if (scopes.length === 0) {
    deps.err("error=usage no scope below nutzen/ holds cases.json");
    return EXIT.usage;
  }
  const log = new CountingLogger();
  const codes: number[] = [];
  for (const scope of scopes) {
    try {
      codes.push(await runScope(deps, scope, log));
    } catch (error) {
      codes.push(failure(deps, scope, error));
    }
  }
  for (const [key, n] of [...log.counts].sort()) deps.err(`event ${key}=${String(n)}`);
  return worst(codes);
}

function baselineSet(deps: RunDeps, scope: string, fromLine: number | undefined): number {
  const useDir = useDirOf(deps.evalDir);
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
    options: { scope: { type: "string" }, from: { type: "string" }, "from-line": { type: "string" } },
  });
  const [command, sub] = positionals;
  if (command === "freeze" && positionals.length === 1) {
    const scope = scopeArg(values.scope, true) ?? "";
    if (values.from === undefined) throw new UseRunError("usage", "--from is required");
    const meta = freeze(deps.evalDir, scope, values.from, deps.now());
    deps.out(`${scope} frozen bytes=${String(meta.bytes)} schema_version=${String(meta.schema_version)}`);
    return EXIT.ok;
  }
  if (command === "run" && positionals.length === 1) return run(deps, scopeArg(values.scope, false));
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
  };
  process.exitCode = await main(process.argv.slice(2), deps);
}
