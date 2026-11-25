import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { QUALITY_METRICS } from "../contracts/ports.js";
import { CommandError, CommandUsageError, EXIT, jsonLine, type CommandIo, visible } from "./cli-io.js";

/** `eval run`, `eval status`, `eval check` (docs/memory.md §10); the route table wires the calls to the ops socket. */
export interface EvalCalls {
  run(body: { scope?: string }): Promise<unknown>;
  use(body: { scope?: string }): Promise<unknown>;
  status(): Promise<unknown>;
  check(body: { scope: string; fingerprint: string }): Promise<unknown>;
}

const Metric = z.enum(QUALITY_METRICS);
const Outcome = z.enum(["green", "red", "incomplete"]);

export const EvalRunAnswer = z.object({
  scopes: z.array(
    z.object({
      scope: z.string(),
      outcome: Outcome,
      error: z.string().nullable(),
      cause: z.string().max(64).nullable(),
      cases: z.number().int(),
      metrics: z.array(z.object({ metric: Metric, status: z.enum(["green", "red", "unmeasured"]), numerator: z.number(), denominator: z.number() })),
    }),
  ),
});

export const EvalStatusAnswer = z.object({
  /** The profile `eval check --fingerprint` names; null while extraction is off. */
  fingerprint: z.string().nullable(),
  scopes: z.array(
    z.object({
      scope: z.string(),
      red: z.array(Metric),
      adoption_paused: z.boolean(),
      proactive_paused: z.boolean(),
      last: z.object({ outcome: Outcome, finished_at: z.string() }).nullable(),
    }),
  ),
});

export const EvalCheckAnswer = z.object({ green: z.boolean() });

const Int = z.number().int().min(0);
const Fraction = z.object({ numerator: Int, denominator: Int }).strict();
const ArtNumbers = z.object({ top1: Fraction, top5: Fraction }).strict();

/**
 * `POST /ops/eval/nutzen` (eval/nutzen/SCHNITT.md §4): numbers only, no case id, ref, text, quote or source id. The
 * four metrics count proposals; `default_top5` is top5 with an agent's default request (architecture.md §17.8, the
 * default view of §17.2 since V5); `stage_b_ran` counts the searches where the instance's stage b ran.
 */
export const EvalUseAnswer = z
  .object({
    scopes: z.array(
      z
        .object({
          scope: ScopeName,
          error: z.enum(["use-set-invalid", "too-many-cases", "time-budget", "run-failed"]).nullable(),
          cases: z.object({ question: Int, mail: Int, negative: Int }).strict(),
          metrics: z.object({ top1: Fraction, top5: Fraction, quote_fidelity: Fraction, false_hits: Fraction }).strict(),
          by_art: z.object({ question: ArtNumbers, mail: ArtNumbers }).strict(),
          reported: z
            .object({
              reachable: Fraction,
              recall_at_5: Fraction,
              default_top5: Fraction,
              default_top1: Fraction,
              default_confirmed_share: Fraction,
              unconfirmed_off_target: Fraction,
              wrong_top1_message: Fraction,
              fidelity_source_unknown: Int,
              stage_b_ran: Int,
              vectors_missing: Int,
              duration_ms: Int,
            })
            .strict(),
        })
        .strict(),
    ),
  })
  .strict();
export type EvalUseAnswer = z.infer<typeof EvalUseAnswer>;
export type EvalRunAnswer = z.infer<typeof EvalRunAnswer>;
export type EvalStatusAnswer = z.infer<typeof EvalStatusAnswer>;
export type EvalCheckAnswer = z.infer<typeof EvalCheckAnswer>;

const FINGERPRINT = /^[0-9a-f]{64}$/;

function flags(args: readonly string[], options: { scope?: boolean; fingerprint?: boolean }): { json: boolean; scope?: string; fingerprint?: string } {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      ...(options.scope === true ? { scope: { type: "string" } } : {}),
      ...(options.fingerprint === true ? { fingerprint: { type: "string" } } : {}),
    },
  });
  if (positionals.length > 0) throw new CommandUsageError(`unexpected argument ${positionals[0] ?? ""}`);
  const scope = typeof values.scope === "string" ? values.scope : undefined;
  if (scope !== undefined && !ScopeName.safeParse(scope).success) throw new CommandUsageError("a valid scope name is required (--scope)");
  const fingerprint = typeof values.fingerprint === "string" ? values.fingerprint : undefined;
  if (fingerprint !== undefined && !FINGERPRINT.test(fingerprint)) throw new CommandUsageError("--fingerprint is 64 hex characters");
  return { json: values.json === true, ...(scope === undefined ? {} : { scope }), ...(fingerprint === undefined ? {} : { fingerprint }) };
}

function parsed<T>(schema: z.ZodType<T>, answer: unknown, what: string): T {
  const result = schema.safeParse(answer);
  if (!result.success) throw new CommandError("unexpected-response", `${what} answer has an unknown shape`);
  return result.data;
}

const ratio = (n: number, d: number): string => (d === 0 ? "–" : `${String(n)}/${String(d)}`);

/**
 * `groundnote eval run [--scope s] [--json]`: exit 0 only when every scope ran green. `--json` here and
 * below prints the parsed answer, so a field the schema does not know never reaches a journal.
 */
export async function evalRun(args: readonly string[], io: CommandIo, calls: EvalCalls): Promise<number> {
  const { json, scope } = flags(args, { scope: true });
  const answer = await calls.run(scope === undefined ? {} : { scope });
  const run = parsed(EvalRunAnswer, answer, "eval run");
  if (json) io.stdout(`${jsonLine(run)}\n`);
  else {
    for (const s of run.scopes) {
      const why = s.error === null ? "" : `: ${visible(s.error)}${s.cause === null ? "" : ` (${visible(s.cause)})`}`;
      io.stderr(`${s.outcome.padEnd(10)} ${visible(s.scope)} (${String(s.cases)} cases)${why}\n`);
      for (const m of s.metrics) if (m.status !== "green") io.stderr(`  ${m.status.padEnd(10)} ${m.metric} ${ratio(m.numerator, m.denominator)}\n`);
    }
    if (run.scopes.length === 0) io.stderr("no scope has an eval set\n");
  }
  return run.scopes.length > 0 && run.scopes.every((s) => s.outcome === "green") ? EXIT.ok : EXIT.failed;
}

const frac = (f: { numerator: number; denominator: number }): string => `${String(f.numerator)}/${String(f.denominator)}`;

/** `groundnote eval nutzen [--scope s] [--json]`: exit 0 only when every scope was measured. */
export async function evalUse(args: readonly string[], io: CommandIo, calls: EvalCalls): Promise<number> {
  const { json, scope } = flags(args, { scope: true });
  const answer = parsed(EvalUseAnswer, await calls.use(scope === undefined ? {} : { scope }), "eval nutzen");
  if (json) io.stdout(`${jsonLine(answer)}\n`);
  else {
    for (const s of answer.scopes) {
      if (s.error !== null) {
        io.stderr(`${visible(s.scope)} error ${s.error}\n`);
        continue;
      }
      const m = s.metrics;
      io.stderr(`${visible(s.scope)} top1 ${frac(m.top1)} top5 ${frac(m.top5)} zitat ${frac(m.quote_fidelity)} falsch ${frac(m.false_hits)} standard ${frac(s.reported.default_top5)} stufe_b ${String(s.reported.stage_b_ran)}\n`);
    }
    if (answer.scopes.length === 0) io.stderr("no scope has use watch cases\n");
  }
  return answer.scopes.length > 0 && answer.scopes.every((s) => s.error === null) ? EXIT.ok : EXIT.failed;
}

/** `groundnote eval status [--json]`: exit 1 while any metric is red. */
export async function evalStatus(args: readonly string[], io: CommandIo, calls: EvalCalls): Promise<number> {
  const { json } = flags(args, {});
  const answer = await calls.status();
  const status = parsed(EvalStatusAnswer, answer, "eval status");
  if (json) io.stdout(`${jsonLine(status)}\n`);
  else {
    io.stderr(`profile ${status.fingerprint === null ? "none (extraction off)" : visible(status.fingerprint)}\n`);
    for (const s of status.scopes) {
      const last = s.last === null ? "never ran" : `${s.last.outcome} at ${visible(s.last.finished_at)}`;
      io.stderr(`${visible(s.scope)}: ${s.red.length === 0 ? "nothing red" : `red ${s.red.join(", ")}`}; last run ${last}\n`);
      if (s.adoption_paused) io.stderr("  auto-adoption paused for every kind (hard limit)\n");
      if (s.proactive_paused) io.stderr("  proactive hints paused\n");
    }
  }
  return status.scopes.some((s) => s.red.length > 0) ? EXIT.failed : EXIT.ok;
}

/** `groundnote eval check --scope s --fingerprint h`: exit 0 only with a green run of that profile (§10 step 4). */
export async function evalCheck(args: readonly string[], io: CommandIo, calls: EvalCalls): Promise<number> {
  const { json, scope, fingerprint } = flags(args, { scope: true, fingerprint: true });
  if (scope === undefined || fingerprint === undefined) throw new CommandUsageError("--scope and --fingerprint are required");
  const answer = await calls.check({ scope, fingerprint });
  const { green } = parsed(EvalCheckAnswer, answer, "eval check");
  if (json) io.stdout(`${jsonLine({ green })}\n`);
  else io.stderr(green ? "a green run measured this profile\n" : "no green run of this profile: it does not go live\n");
  return green ? EXIT.ok : EXIT.failed;
}
