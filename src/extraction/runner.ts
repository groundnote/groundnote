import { EXTRACTION_SOURCE_KINDS, type TokensPerKind } from "../config/memory/index.js";
import {
  INVALID_OUTPUT_RETRIES,
  TOKEN_LIMIT,
  type Charge,
  type ClaimedJob,
  type ContextPack,
  type ExtractionModel,
  type ExtractionOutcome,
  type ExtractionRunner,
  type RenderedPrompt,
  type ResultWindow,
  type Usage,
} from "../contracts/extraction.js";
import type { ExtractedEntry } from "../contracts/kinds.js";
import type { ExtractionProbe } from "../contracts/ports.js";
import type { Logger } from "../log.js";
import { checkWindow, dedupeAcrossWindows, remedyOf } from "./check.js";
import { inputTokens } from "./estimate.js";
import { outputSchema, renderPrompt, withRemedy } from "./prompt.js";
import type { DeliverAnswer, Withdrawal } from "./service.js";
import { addUsage, chargedTokens } from "./usage.js";

/**
 * The runner and the probe. One runner class serves both ways: internal with the service as job source
 * and an API model, external with `HttpJobSource` and the subscription CLI. Either claims, makes one
 * model call per window, delivers, and tries once more with the remedy. The probe runs one pack
 * without proposing, for the capture cases of package 6.
 */

export interface JobSource {
  claim(request: { runner: string; scopes: string[]; limit: number }): Promise<ClaimedJob[]>;
  deliver(job: string, request: { lease: string; windows: ResultWindow[]; usage: Usage }): Promise<DeliverAnswer>;
  /**
   * Asked before every window (D473): null while everything the job's prompts carry may still go to the model; else the
   * source or one of the rules in them was erased since the claim, the job source has taken the job back with `usage`
   * (what this attempt sent so far) and the runner sends and delivers nothing more. The service answers from its scope
   * file; `HttpJobSource` has none: the external runner's prompts left the server with the claim, and `deliver` checks.
   */
  withdrawnBeforeSend?(job: ClaimedJob, usage: Usage): Withdrawal | null;
}

const NO_USAGE: Usage = { input_tokens: 0, output_tokens: 0, cost_usd: null };

const MAX_LOGGED_CODES = 30;
const MAX_CODE_LENGTH = 200;
const UNRECOGNIZED = "unrecognized";

/** `<path>: <code>` with an optional fixed reason, a bare code after the window, or a refusal of the intake. */
const ISSUE_FORM = /^(?:(?:\(root\)|[a-z_]+(?:\[\])*(?:\.[a-z_]+(?:\[\])*)*): )?[a-z][a-z0-9_-]*(?: \([a-z ]{1,80}\))?$/u;
const INTAKE_FORM = /^entries: refused by intake \([a-z][a-z0-9_-]*\)$/u;

/**
 * Issues name paths and codes by design, but the log must hold even if one ever carried text of the
 * output: only the known forms pass, anything else counts as `unrecognized`. The window number and
 * whatever follows a comma (the remedy's list of allowed values) go, indexes become `[]`, so the same
 * mistake counts once per job.
 */
function issueCodes(issues: readonly string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const issue of issues) {
    const stripped = issue.replace(/^window \d+(?:, |: )/u, "").split(",", 1)[0] ?? "";
    const normalized = stripped.replaceAll(/\[\d+\]/gu, "[]");
    const known = normalized.length <= MAX_CODE_LENGTH && (ISSUE_FORM.test(normalized) || INTAKE_FORM.test(normalized));
    const code = known ? normalized : UNRECOGNIZED;
    if (!counts.has(code) && counts.size >= MAX_LOGGED_CODES) continue;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

async function runWindows(
  model: ExtractionModel,
  prompts: readonly RenderedPrompt[],
  left: number,
  schema: Record<string, unknown>,
  charge: Charge,
  withdrawn: (usage: Usage) => Withdrawal | null,
): Promise<{ outputs: (string | null)[]; usage: Usage } | { withdrawn: Withdrawal }> {
  let usage = NO_USAGE;
  const outputs: (string | null)[] = [];
  // The job's limit holds over every window and attempt, also when the estimate of the claim fell short (D436): a call
  // gets at most what is left after its estimated input, and a window whose input no longer fits is not called (null),
  // delivered as `not_called`, so the server ends the job as failed(token-estimate-exhausted:<mark>), or token-limit once
  // the limit is reached (D451). What was spent counts as the
  // server charges it (D449), cache reads and writes at their price over the input price.
  for (const prompt of prompts) {
    // An erasure committed while an earlier window or job ran stops this window and every later one (D473).
    const taken = withdrawn(usage);
    if (taken !== null) return { withdrawn: taken };
    const input = inputTokens(prompt, schema, charge.input_factor);
    const rest = left - chargedTokens(usage, charge) - input;
    if (rest <= 0) {
      outputs.push(null);
      continue;
    }
    const answer = await model.complete(prompt, { maxTokens: rest, schema });
    outputs.push(answer.text);
    usage = addUsage(usage, answer.usage);
  }
  return { outputs, usage };
}

export interface RunnerDeps {
  /** The service itself (internal) or `HttpJobSource` (external): the same steps either way. */
  jobs: JobSource;
  model: ExtractionModel;
  scopes: string[];
  /** The runner's name in `extraction_job.runner`. */
  name: string;
  log: Logger;
}

export class ModelRunner implements ExtractionRunner {
  constructor(private readonly deps: RunnerDeps) {}

  async tick(limit: number): Promise<number> {
    const jobs = await this.deps.jobs.claim({ runner: this.deps.name, scopes: this.deps.scopes, limit });
    let delivered = 0;
    for (const job of jobs) {
      try {
        if (await this.run(job)) delivered += 1;
      } catch (error) {
        // A failed call leaves the lease to run out: the server then counts a transient failure.
        this.deps.log.warn("extraction-runner-failed", { job: job.job, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    return delivered;
  }

  private async run(job: ClaimedJob): Promise<boolean> {
    const held = new Map<number, string | null>();
    let due = job.windows;
    let remedy: string | null = null;
    let budget = job.max_tokens;
    const { jobs } = this.deps;
    const withdrawn = (usage: Usage): Withdrawal | null => jobs.withdrawnBeforeSend?.(job, usage) ?? null;
    for (let attempt = 0; attempt <= INVALID_OUTPUT_RETRIES; attempt += 1) {
      const prompts = due.map((w) => (remedy === null ? w.prompt : withRemedy(w.prompt, remedy)));
      const ran = await runWindows(this.deps.model, prompts, budget, job.output_schema, job.charge, withdrawn);
      if ("withdrawn" in ran) {
        // The outputs of this attempt go with the job: a later claim builds its windows anew, and a delivery of part of
        // them would be refused as incomplete. The job source booked what was sent.
        this.deps.log.info("extraction-runner-withdrawn", { job: job.job, reason: ran.withdrawn });
        return false;
      }
      const { outputs, usage } = ran;
      due.forEach((w, i) => held.set(w.pack.window.index, outputs[i] ?? null));
      const windows = job.windows.map((w): ResultWindow => {
        const output = held.get(w.pack.window.index);
        return output === null || output === undefined ? { index: w.pack.window.index, not_called: TOKEN_LIMIT } : { index: w.pack.window.index, output };
      });
      const answer = await this.deps.jobs.deliver(job.job, { lease: job.lease, windows, usage });
      if (!answer.ok) return false;
      const retry = answer.response.retry;
      if (retry === null) return true;
      // The server drops the remedy once the retry succeeds; this line is what stays of why it was needed.
      const { outcome } = answer.response;
      this.deps.log.warn("extraction-output-retry", { job: job.job, attempt, issues: issueCodes(outcome.state === "rejected_output" ? outcome.issues : []) });
      // Only the refused windows run again (D436); the others keep the output already delivered.
      remedy = retry.remedy;
      budget -= chargedTokens(usage, job.charge);
      due = job.windows.filter((w) => retry.windows.includes(w.pack.window.index));
    }
    return true;
  }
}

/** One pack, checked like a delivered window, nothing proposed. */
export class ModelExtractionProbe implements ExtractionProbe {
  constructor(
    private readonly model: ExtractionModel,
    private readonly maxTokens: TokensPerKind,
    /** `graph.relation_kinds`, for the prompt and the check (D501). */
    private readonly relationKinds: readonly string[],
  ) {}

  async extract(pack: ContextPack): Promise<{ outcome: ExtractionOutcome; entries: readonly ExtractedEntry[] }> {
    const kind = EXTRACTION_SOURCE_KINDS.find((k) => k === pack.source.kind);
    if (kind === undefined) throw new TypeError(`no token limit for a source of kind ${pack.source.kind}`);
    const frame = {
      bounds: pack.window,
      segments: pack.segments.map((s) => ({ ...s, start_s: 0, timed: false })),
      refs: [...pack.candidates.map((c) => c.ref), ...(pack.previous?.entries.map((e) => e.ref) ?? [])],
      participants: pack.participants.map((p) => ({ n: p.n, entity: p.entity })),
      traitKeys: pack.trait_keys,
      entityTypes: pack.entity_types,
      relationKinds: this.relationKinds,
      kinds: pack.kinds,
    };
    let prompt = renderPrompt(pack, this.relationKinds);
    let issues: string[] = [];
    for (let attempt = 0; attempt <= INVALID_OUTPUT_RETRIES; attempt += 1) {
      const answer = await this.model.complete(prompt, { maxTokens: this.maxTokens[kind], schema: outputSchema() });
      const checked = checkWindow(frame, answer.text);
      if (checked.ok) {
        const entries = dedupeAcrossWindows(checked.entries).map((c) => c.entry);
        return { outcome: entries.length === 0 ? { state: "empty" } : { state: "done", entries: entries.length }, entries };
      }
      issues = checked.issues;
      prompt = withRemedy(renderPrompt(pack, this.relationKinds), remedyOf(issues));
    }
    return { outcome: { state: "rejected_output", issues: issues.slice(0, 50) }, entries: [] };
  }
}
