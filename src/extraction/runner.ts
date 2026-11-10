import { EXTRACTION_SOURCE_KINDS, type TokensPerKind } from "../config/memory/index.js";
import {
  INVALID_OUTPUT_RETRIES,
  type ClaimedJob,
  type ContextPack,
  type ExtractionModel,
  type ExtractionOutcome,
  type ExtractionRunner,
  type RenderedPrompt,
  type Usage,
} from "../contracts/extraction.js";
import type { ExtractedEntry } from "../contracts/kinds.js";
import type { ExtractionProbe } from "../contracts/ports.js";
import type { Logger } from "../log.js";
import { checkWindow, dedupeAcrossWindows, remedyOf } from "./check.js";
import { outputSchema, renderPrompt, withRemedy } from "./prompt.js";
import type { DeliverAnswer } from "./service.js";

/**
 * The runner and the probe. One runner class serves both ways: internal with the service as job source
 * and an API model, external with `HttpJobSource` and the subscription CLI. Either claims, makes one
 * model call per window, delivers, and tries once more with the remedy. The probe runs one pack
 * without proposing, for the capture cases of package 6.
 */

export interface JobSource {
  claim(request: { runner: string; scopes: string[]; limit: number }): Promise<ClaimedJob[]>;
  deliver(job: string, request: { lease: string; windows: { index: number; output: unknown }[]; usage: Usage }): Promise<DeliverAnswer>;
}

/** Absent on both sides stays absent: a model that reports no cache split delivers none. */
function addSplit(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function addUsage(a: Usage, b: Usage): Usage {
  const read = addSplit(a.cache_read_input_tokens, b.cache_read_input_tokens);
  const creation = addSplit(a.cache_creation_input_tokens, b.cache_creation_input_tokens);
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    ...(read === undefined ? {} : { cache_read_input_tokens: read }),
    ...(creation === undefined ? {} : { cache_creation_input_tokens: creation }),
    cost_usd: a.cost_usd === null && b.cost_usd === null ? null : (a.cost_usd ?? 0) + (b.cost_usd ?? 0),
  };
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
  maxTokens: number,
  schema: Record<string, unknown>,
): Promise<{ outputs: string[]; usage: Usage }> {
  let usage = NO_USAGE;
  const outputs: string[] = [];
  for (const prompt of prompts) {
    const left = maxTokens - usage.input_tokens - usage.output_tokens;
    // The rest goes out empty: the server books what ran and ends the job as failed(token-limit:<limit>).
    if (left <= 0) {
      outputs.push("");
      continue;
    }
    const answer = await model.complete(prompt, { maxTokens: left, schema });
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
    let prompts = job.windows.map((w) => w.prompt);
    let budget = job.max_tokens;
    for (let attempt = 0; attempt <= INVALID_OUTPUT_RETRIES; attempt += 1) {
      const { outputs, usage } = await runWindows(this.deps.model, prompts, budget, job.output_schema);
      const windows = job.windows.map((w, i) => ({ index: w.pack.window.index, output: outputs[i] ?? "" }));
      const answer = await this.deps.jobs.deliver(job.job, { lease: job.lease, windows, usage });
      if (!answer.ok) return false;
      const retry = answer.response.retry;
      if (retry === null) return true;
      // The server drops the remedy once the retry succeeds; this line is what stays of why it was needed.
      const { outcome } = answer.response;
      this.deps.log.warn("extraction-output-retry", { job: job.job, attempt, issues: issueCodes(outcome.state === "rejected_output" ? outcome.issues : []) });
      budget -= usage.input_tokens + usage.output_tokens;
      prompts = prompts.map((p) => withRemedy(p, retry.remedy));
    }
    return true;
  }
}

/** One pack, checked like a delivered window, nothing proposed. */
export class ModelExtractionProbe implements ExtractionProbe {
  constructor(
    private readonly model: ExtractionModel,
    private readonly maxTokens: TokensPerKind,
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
      kinds: pack.kinds,
    };
    let prompt = renderPrompt(pack);
    let issues: string[] = [];
    for (let attempt = 0; attempt <= INVALID_OUTPUT_RETRIES; attempt += 1) {
      const answer = await this.model.complete(prompt, { maxTokens: this.maxTokens[kind], schema: outputSchema() });
      const checked = checkWindow(frame, answer.text);
      if (checked.ok) {
        const entries = dedupeAcrossWindows(checked.entries).map((c) => c.entry);
        return { outcome: entries.length === 0 ? { state: "empty" } : { state: "done", entries: entries.length }, entries };
      }
      issues = checked.issues;
      prompt = withRemedy(renderPrompt(pack), remedyOf(issues));
    }
    return { outcome: { state: "rejected_output", issues: issues.slice(0, 50) }, entries: [] };
  }
}
