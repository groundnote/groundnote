import {
  DELIVER_FAILED,
  TOKEN_LIMIT,
  TOKEN_ESTIMATE_EXHAUSTED,
  INVALID_OUTPUT_RETRIES,
  MAX_ENTRIES_HARD,
  MAX_ENTRIES_PER_SOURCE,
  type ClaimedJob,
  type ClaimRequest,
  type ExtractionError,
  type ExtractionOutcome,
  type RejectCode,
  type ResultRequest,
  type ResultResponse,
  type Usage,
} from "../contracts/extraction.js";
import type { NewEntity } from "../contracts/identity.js";
import type { IdentityPort, ProposalPort } from "../contracts/ports.js";
import { BATCH_PRICE_FACTOR, extractionBatchOn, extractionBudgetUsd, listCostUsd, priceOf, reservationsUsd, traitKeysOf } from "../config/memory/index.js";
import type { Db } from "../db/connection.js";
import { redactedIds, targetsSendable } from "../domain/redacted.js";
import { hasNewerOwnVersion, hasTombstone, readSourceVersion, type SourceVersion } from "../domain/source-read.js";
import type { Logger } from "../log.js";
import { chargeOf } from "./usage.js";
import { checkWindow, dedupeAcrossWindows, handlesOf, remedyOf, type CheckedEntry, type WindowFrame } from "./check.js";
import {
  applyBudget,
  backfill,
  beginDelivery,
  claimDue,
  errorClass,
  extendLease,
  finish,
  holdForJobLimit,
  holdOverJobLimit,
  holdForRetry,
  jobById,
  leaseHash,
  releaseClaim,
  releaseDelivery,
  leaseSecondsFor,
  leaseMatches,
  mayExtract,
  fitsCap,
  grantedTokens,
  holdForCap,
  inputFactorIn,
  measureOpen,
  needTokens,
  recordJobUsage,
  recordNeed,
  releaseJobLimit,
  sweep,
  tokensUsed,
  transientFailure,
  type ClaimCap,
  type JobRow,
  type LaneFilter,
  type Rejection,
} from "./jobs.js";
import { estimateMark, MAX_WINDOWS, neededWithRetry, claimNeed, promptNeed } from "./estimate.js";
import { buildPacks, participantSightings, type PackEntrySource, type SightingReader } from "./pack.js";
import { currentProfileHash, profileOf, providerAllowed, supersededHashes, type ExtractionSettings } from "./profile.js";
import { outputSchema, renderPrompt, withRemedy } from "./prompt.js";
import { prepareProposal, resolveHandles, type HandleMap } from "./proposals.js";
import { segmentsOf, type NumberedSegment } from "./segments.js";

/**
 * One job interface for both runners (docs/memory.md §2): `claim` hands out windows with a
 * server-rendered prompt and a lease, `deliver` checks one output per window alike for every runner
 * and hands what passes to `ProposalPort`.
 */

export interface ExtractionServiceDeps {
  settings: ExtractionSettings;
  scopes: { open(scope: string): Db };
  identity: IdentityPort;
  proposals: ProposalPort;
  entries: PackEntrySource;
  /** Defaults to `participantSightings`; package 2 may bring a reader that knows more channels. */
  sightings?: SightingReader;
  log: Logger;
  now: () => Date;
}

/**
 * `withdrawn` stays in the server: set when the delivery released the claim for an erased rule (D473), so the batch can
 * tell it from a lost lease; the route answers only `error`, the runner contract is unchanged.
 */
export type DeliverAnswer = { ok: true; response: ResultResponse } | { ok: false; error: ExtractionError; withdrawn?: "rule-redacted" };

/** Why a job was taken back before a window or the batch upload (D473); `lease-lost`: it is no longer this claim's, nothing changed. */
export type Withdrawal = "source-redacted" | "rule-redacted" | "lease-lost";

/** The scope is the prefix of a job id (`<scope>-j0001`), so a result names its scope without asking. */
export function scopeOfJob(id: string): string {
  return id.slice(0, id.lastIndexOf("-j"));
}

interface ClaimFrame {
  window_index: number;
  window_count: number;
  first_segment: number;
  last_segment: number;
  refs: string;
  participants: string;
}

/** A job as `claimDue` handed it out, with the cap its reservation was taken from and the price factor of its lane. */
interface Claim {
  row: JobRow;
  token: string;
  cap: ClaimCap;
  factor: number;
}

/** One delivery holding its mark (`beginDelivery`). */
interface Delivery {
  db: Db;
  row: JobRow;
  mark: string;
  token: string;
  now: Date;
}

type Proposed = { outcome: "created" | "waiting" | "duplicate" | "corroborated"; ref: string; linksDropped: number } | { outcome: "refused" | "held"; code: string };

/** The output delivered for a window; `deliver` has ended a job with a window `not_called` before it reads one. */
function outputOf(request: ResultRequest, index: number): unknown {
  const window = request.windows.find((w) => w.index === index);
  return window !== undefined && "output" in window ? window.output : undefined;
}

export class ExtractionService {
  private readonly sightings: SightingReader;
  /** Scope and profile already backfilled by this process: a new profile reaches every stored version (§2). */
  private readonly backfilled = new Set<string>();

  constructor(private readonly deps: ExtractionServiceDeps) {
    this.sightings = deps.sightings ?? participantSightings(deps.settings.memory.identity);
  }

  private get leaseSeconds(): number {
    return this.deps.settings.memory.extraction.claim_seconds;
  }

  /** The single claim of both runners; while batch is on for a scope it leaves that scope's `batch` lane to the batch runner (D415). */
  async claim(request: ClaimRequest): Promise<ClaimedJob[]> {
    const claimed: ClaimedJob[] = [];
    for (const scope of request.scopes) {
      if (claimed.length >= request.limit) break;
      const lane = extractionBatchOn(this.deps.settings.memory, scope) ? "live" : null;
      claimed.push(...(await this.claimIn(scope, request.runner, request.limit - claimed.length, lane)));
    }
    return claimed;
  }

  /** The claim of the batch runner: jobs of the scope's `batch` lane, reserved at the batch price, with every check of the single claim. */
  claimBatch(scope: string, runner: string, limit: number): Promise<ClaimedJob[]> {
    return this.claimIn(scope, runner, limit, "batch");
  }

  private async claimIn(scope: string, runner: string, limit: number, lane: LaneFilter): Promise<ClaimedJob[]> {
    const hash = currentProfileHash(this.deps.settings);
    const profile = profileOf(this.deps.settings);
    // The config refuses an enabled extraction without a price (`extraction-needs-price`); without one no reservation could hold the cap.
    const reserveUsd = reservationsUsd(this.deps.settings.memory.extraction);
    if (hash === null || profile === null || reserveUsd === undefined) return [];
    const db = this.deps.scopes.open(scope);
    const now = this.deps.now();
    sweep(db, hash, now, supersededHashes(this.deps.settings));
    if (!this.backfilled.has(`${scope} ${hash}`)) {
      const { created } = backfill(db, scope, this.deps.settings, now);
      if (created > 0) this.deps.log.info("extraction-backfill", { scope, jobs: created });
      this.backfilled.add(`${scope} ${hash}`);
    }
    const cap = { usd: extractionBudgetUsd(this.deps.settings.memory, scope), reserveUsd, limits: this.deps.settings.memory.extraction.max_tokens_per_job, zone: this.deps.settings.zone };
    measureOpen(db, scope, this.deps.settings);
    holdOverJobLimit(db, this.deps.settings.memory.extraction.max_tokens_per_job, now);
    releaseJobLimit(db, this.deps.settings.memory.extraction.max_tokens_per_job, now);
    if (applyBudget(db, cap, now, extractionBatchOn(this.deps.settings.memory, scope))) return [];
    const claimed: ClaimedJob[] = [];
    for (const { row, token } of claimDue(db, hash, runner, limit, cap, this.leaseSeconds, now, lane)) {
      const job = await this.prepare(db, scope, { row, token, cap, factor: lane === "batch" ? BATCH_PRICE_FACTOR : 1 }, profile.model, profile.kinds);
      if (job !== null) claimed.push(job);
    }
    return claimed;
  }

  /** The windows of a claimed job, or null when it ended at once (skipped, empty) or failed transiently. */
  private async prepare(db: Db, scope: string, claim: Claim, model: string, kinds: ClaimedJob["windows"][number]["pack"]["kinds"]): Promise<ClaimedJob | null> {
    const { row, token } = claim;
    // Every write after `buildPacks` names this lease: while the packs are awaited it may run out and another runner may
    // hold the job, which this claim must then leave alone.
    const lease = row.lease_sha256;
    if (lease === null) throw new TypeError(`claimed job ${row.id} holds no lease`);
    const now = this.deps.now();
    const version = this.readable(db, row);
    if (version === undefined) {
      finish(db, row.id, { state: "skipped", reason: "source-redacted" }, now);
      return null;
    }
    // A newer own version overtook this one (D410): extracting it would only file what the newer one replaces.
    if (hasNewerOwnVersion(db, row.source_id, row.source_version)) {
      finish(db, row.id, { state: "skipped", reason: "version-replaced" }, now);
      return null;
    }
    if (!providerAllowed(this.deps.settings, scope)) {
      finish(db, row.id, { state: "skipped", reason: "provider-not-allowed" }, now);
      return null;
    }
    // Checked again at the claim: the switch may have changed since the job was written or revived.
    if (!mayExtract(db, scope, row.source_id, this.deps.settings)) {
      finish(db, row.id, { state: "skipped", reason: "connector-extract-off" }, now);
      return null;
    }
    const limit = this.deps.settings.memory.extraction.max_tokens_per_job[row.source_kind];
    // Size first (D436): a mail may carry hundreds of millions of characters, so candidates are searched and packs
    // built only for a job its limit can carry; its text is never cut.
    // The runner that calls the job charges its input by its own factor (D450): the batch runner calls the API (R3).
    const factor = inputFactorIn(this.deps.settings, scope, row.lane);
    const early = claimNeed(segmentsOf(version), factor);
    if (early.windows > MAX_WINDOWS || neededWithRetry(early) > limit) {
      recordNeed(db, row.id, early, lease);
      holdForJobLimit(db, row.id, lease, neededWithRetry(early), now);
      return null;
    }
    let built;
    try {
      const before = row.source_version > 1 ? readSourceVersion(db, row.source_id, row.source_version - 1) : undefined;
      built = await buildPacks({ settings: this.deps.settings, identity: this.deps.identity, entries: this.deps.entries, sightings: this.sightings }, scope, version, before, kinds);
    } catch (error) {
      this.deps.log.warn("extraction-pack-failed", { scope, job: row.id, error: error instanceof Error ? error.name : "unknown" });
      transientFailure(db, row, "pack-failed", this.deps.now(), lease);
      return null;
    }
    if (built.windows.length === 0) {
      if (finish(db, row.id, { state: "empty" }, this.deps.now(), false, lease)) this.retire(scope, row);
      return null;
    }
    // The read port leaves erased rules out; one erased while the packs were awaited is left out here, so no claim carries
    // it and a job `withdrawnBeforeSend` released for it is never built with it again (D473).
    const erased = redactedIds(db, "rule");
    const kept = (entry: { ref: string }): boolean => !erased.has(entry.ref.replace(/^rule\//u, "").replace(/@\d+$/u, ""));
    const windows = built.windows.map((w) => ({
      ...w,
      pack: { ...w.pack, candidates: w.pack.candidates.filter(kept), previous: w.pack.previous === null ? null : { ...w.pack.previous, entries: w.pack.previous.entries.filter(kept) } },
    }));
    const rendered = windows.map(({ pack }) => ({ pack, prompt: renderPrompt(pack, this.deps.settings.graph.relation_kinds) }));
    const schema = outputSchema();
    const need = promptNeed(
      rendered.map((w) => w.prompt),
      schema,
      factor,
    );
    const exact = neededWithRetry(need);
    recordNeed(db, row.id, need, lease);
    if (exact > limit) {
      holdForJobLimit(db, row.id, lease, exact, now);
      return null;
    }
    // The claim reserved the estimate from the text (D436): a larger exact need must still fit the cap, else the job
    // waits in budget instead of running on a reservation too small for what it may spend.
    if (exact > (row.need_tokens ?? limit) && !fitsCap(db, claim.cap, row, exact, claim.factor, now)) {
      holdForCap(db, row.id, lease, now);
      this.deps.log.info("extraction-cap-held", { scope, job: row.id, need: exact });
      return null;
    }
    const insert = db.prepare(
      "INSERT OR REPLACE INTO extraction_claim (job_id, source_id, window_index, window_count, first_segment, last_segment, refs, participants) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Exactly what the claim reserves (`grantedTokens`), less what earlier attempts of the job booked. Kept with the job,
    // so the delivery can tell a grant the rest of the limit cut from the estimate (D451, review R2).
    const maxTokens = Math.max(1, grantedTokens(exact, limit - tokensUsed(db, row.id)));
    // The frames go in only while this claim still holds the job; the lease, lengthened by the windows, checks it.
    const leaseUntil = db.transaction(() => {
      const until = extendLease(db, row.id, lease, leaseSecondsFor(this.leaseSeconds, rendered.length), this.deps.now());
      if (until === null) return null;
      db.prepare("UPDATE extraction_job SET granted_tokens = ? WHERE id = ?").run(maxTokens, row.id);
      db.prepare("DELETE FROM extraction_claim WHERE job_id = ?").run(row.id);
      for (const { pack, bounds } of windows) {
        const refs = [...pack.candidates.map((c) => c.ref), ...(pack.previous?.entries.map((e) => e.ref) ?? [])];
        insert.run(row.id, row.source_id, bounds.index, bounds.count, bounds.first, bounds.last, JSON.stringify(refs), JSON.stringify(pack.participants.map((p) => ({ n: p.n, entity: p.entity }))));
      }
      return until;
    })();
    if (leaseUntil === null) {
      this.deps.log.info("extraction-lease-lost", { scope, job: row.id });
      return null;
    }
    return {
      job: row.id,
      lease: token,
      lease_until: leaseUntil,
      max_tokens: maxTokens,
      charge: { ...chargeOf(this.deps.settings.memory.extraction), input_factor: factor },
      model,
      windows: rendered.map(({ pack, prompt }) => ({ pack, prompt: row.remedy === null ? prompt : withRemedy(prompt, row.remedy) })),
      output_schema: schema,
    };
  }

  /** The version of the job, or undefined when it is gone or a tombstone covers the source. */
  private readable(db: Db, row: Pick<JobRow, "source_id" | "source_version">): SourceVersion | undefined {
    if (hasTombstone(db, `source/${row.source_id}`)) return undefined;
    return readSourceVersion(db, row.source_id, row.source_version);
  }

  /**
   * Takes a claimed job back before a window or the batch upload once anything its prompts carry was erased since the
   * claim (D473); null while all of it may still go. The prompts carry the text of the job's source (segments, an
   * attachment's mail context, the participants' names) and the statements of the rules its packs name as candidates and
   * previous entries (`rule/<id>@<v>`, read from the packs the prompts were rendered from). `usage` is what this attempt sent so far:
   * it is booked once here, as a delivery books it, and the attempt's outputs are dropped. An erased source ends the job
   * `skipped(source-redacted)`, as claim and delivery end it; an erased rule alone releases the claim without counting an
   * attempt, so a later claim builds the packs anew, without that rule. Only the holder of the lease does either. The
   * internal runner asks this before every window and the batch before its POST; the external runner's prompts left with
   * the claim, so for it `deliver` checks, as it does for every runner.
   */
  withdrawnBeforeSend(job: ClaimedJob, usage: Usage): Withdrawal | null {
    const db = this.deps.scopes.open(scopeOfJob(job.job));
    const row = jobById(db, job.job);
    if (row?.state !== "claimed" || !leaseMatches(row, job.lease)) return "lease-lost";
    const rules = job.windows.flatMap(({ pack }) => [...pack.candidates, ...(pack.previous?.entries ?? [])]).map((entry) => entry.ref.replace(/@\d+$/u, ""));
    const sourceGone = this.readable(db, row) === undefined;
    if (!sourceGone && targetsSendable(db, rules)) return null;
    const now = this.deps.now();
    return db.transaction((): Withdrawal => {
      if (usage.input_tokens + usage.output_tokens > 0) recordJobUsage(db, job.job, this.costed(usage), this.deps.settings, now);
      if (sourceGone) return finish(db, job.job, { state: "skipped", reason: "source-redacted" }, now, false, leaseHash(job.lease)) ? "source-redacted" : "lease-lost";
      return releaseClaim(db, job.job, job.lease, now) ? "rule-redacted" : "lease-lost";
    })();
  }

  async deliver(jobId: string, request: ResultRequest): Promise<DeliverAnswer> {
    const scope = scopeOfJob(jobId);
    const db = this.deps.scopes.open(scope);
    const now = this.deps.now();
    const row = jobById(db, jobId);
    if (row === undefined) return { ok: false, error: "job-not-found" };
    if (row.state !== "claimed") return { ok: false, error: "lease-expired" };
    if (!leaseMatches(row, request.lease)) return { ok: false, error: "lease-mismatch" };
    if (row.lease_until === null || row.lease_until <= now.toISOString()) return { ok: false, error: "lease-expired" };
    const frames = db
      .prepare("SELECT window_index, window_count, first_segment, last_segment, refs, participants FROM extraction_claim WHERE job_id = ? ORDER BY window_index")
      .all(jobId) as ClaimFrame[];
    const delivered = new Set(request.windows.map((w) => w.index));
    if (frames.length > 0 && (delivered.size !== frames.length || frames.some((f) => !delivered.has(f.window_index)))) return { ok: false, error: "windows-incomplete" };
    const mark = beginDelivery(db, jobId, request.lease, this.leaseSeconds, now);
    if (mark === null) return { ok: false, error: "lease-mismatch" };
    const d: Delivery = { db, row, mark, token: request.lease, now };
    try {
      return await this.delivered(d, scope, frames, request);
    } catch (error) {
      // An unexpected failure counts as an attempt now: waiting for the lease would rerun the model for nothing.
      const name = errorClass(error);
      this.deps.log.error("extraction-deliver-failed", { scope, job: jobId, error: name });
      try {
        transientFailure(db, row, `${DELIVER_FAILED}:${name}`, this.deps.now(), mark);
      } catch (counting) {
        // The delivery's own error is what the caller must see; the lease then counts the attempt.
        this.deps.log.error("extraction-deliver-count-failed", { scope, job: jobId, error: errorClass(counting) });
      }
      throw error;
    }
  }

  private async delivered(d: Delivery, scope: string, frames: readonly ClaimFrame[], request: ResultRequest): Promise<DeliverAnswer> {
    const { db, row, now } = d;
    const jobId = row.id;
    recordJobUsage(db, jobId, this.costed(request.usage), this.deps.settings, now);
    this.deps.log.info("extraction-estimate", { scope, job: jobId, need: needTokens(db, jobId), booked: tokensUsed(db, jobId) });
    const version = this.readable(db, row);
    if (frames.length === 0 || version === undefined) return this.ended(d, { state: "skipped", reason: "source-redacted" });
    // Checked again at delivery: a newer own version may have arrived while the runner worked (D410).
    if (hasNewerOwnVersion(db, row.source_id, row.source_version)) return this.ended(d, { state: "skipped", reason: "version-replaced" });
    const limit = this.deps.settings.memory.extraction.max_tokens_per_job[row.source_kind];
    // The limit in the code, so doctor can tell a job the current limit would end again from one it would not.
    if (tokensUsed(db, jobId) >= limit) return this.ended(d, { state: "failed", error: `${TOKEN_LIMIT}:${String(limit)}` });
    // A window the runner did not call because the rest of its grant could not carry it says so (`not_called`). A grant
    // the rest of the limit cut below the need with retry ran into the limit (review R2); else the grant was the
    // estimate, so the code names the estimate's mark, not the limit (D451). A job claimed before scope 0058 holds no
    // grant and is taken as granted its need. An empty output is an invalid output like any other and takes the retry path.
    if (request.windows.some((w) => "not_called" in w)) {
      if (row.granted_tokens !== null && row.need_tokens !== null && row.granted_tokens < row.need_tokens) {
        return this.ended(d, { state: "failed", error: `${TOKEN_LIMIT}:${String(limit)}` });
      }
      const mark = estimateMark(inputFactorIn(this.deps.settings, scope, row.lane));
      return this.ended(d, { state: "failed", error: `${TOKEN_ESTIMATE_EXHAUSTED}:${String(mark)}` });
    }
    const profile = profileOf(this.deps.settings);
    const segments = segmentsOf(version);
    const checks = frames.map((frame) => checkWindow(this.frameOf(scope, frame, segments, profile?.kinds ?? []), outputOf(request, frame.window_index)));
    const issues = checks.flatMap((c) => (c.ok ? [] : c.issues));
    if (issues.length > 0) return this.refuse(d, issues, "invalid-output", frames.filter((_, i) => checks[i]?.ok === false).map((f) => f.window_index));
    const entries = dedupeAcrossWindows(checks.flatMap((c) => (c.ok ? c.entries : [])));
    if (entries.length === 0) return this.ended(d, { state: "empty" });
    if (entries.length > MAX_ENTRIES_HARD) return this.refuse(d, [`entries: ${String(entries.length)} over the hard limit of ${String(MAX_ENTRIES_HARD)}`], "over-hard-limit");
    const overVolume = entries.length > MAX_ENTRIES_PER_SOURCE;
    if (overVolume) this.deps.log.warn("extraction-volume", { scope, job: jobId, entries: entries.length });
    const declared = new Map<number, readonly NewEntity[]>();
    checks.forEach((c, i) => {
      const window = frames[i]?.window_index ?? i + 1;
      const used = new Set(entries.filter((e) => e.window === window).flatMap((e) => handlesOf(e.entry)));
      const needed = c.ok ? c.newEntities.filter((entity) => used.has(entity.handle)) : [];
      if (needed.length > 0) declared.set(window, needed);
    });
    const participants = this.sightings(version);
    const proposed = await this.propose(scope, row, version, segments, entries, await resolveHandles(this.deps.identity, scope, row.source_id, declared, participants));
    this.recordEntries(db, jobId, entries, proposed, now);
    const held = proposed.filter((p) => p.outcome === "held").length;
    if (held > 0) this.deps.log.warn("extraction-identity-held", { scope, job: jobId, entries: held });
    const accepted = proposed.filter((p) => p.outcome === "created" || p.outcome === "waiting" || p.outcome === "duplicate" || p.outcome === "corroborated").length;
    // The links of its proposals that fell away (D416); the log line `proposal-links` names their causes.
    const linksDropped = proposed.reduce((sum, p) => sum + ("linksDropped" in p ? p.linksDropped : 0), 0);
    // Relations of the statements it filed now whose kind is not in `graph.relation_kinds` (D501). The log names the
    // count alone: the kind is the model's word and may carry text of the source.
    const relationsDropped = proposed.reduce((sum, p, i) => sum + (p.outcome === "created" || p.outcome === "waiting" ? (entries[i]?.relationsDropped ?? 0) : 0), 0);
    if (relationsDropped > 0) this.deps.log.warn("extraction-relations-dropped", { scope, job: jobId, relations: relationsDropped });
    const dropped = { ...(linksDropped > 0 ? { links_dropped: linksDropped } : {}), ...(relationsDropped > 0 ? { relations_dropped: relationsDropped } : {}) };
    if (accepted > 0) return this.ended(d, { state: "done", entries: accepted, ...dropped }, overVolume);
    const codes = [...new Set(proposed.map((p) => ("code" in p ? p.code : p.outcome)))];
    const refusals = codes.map((code) => `entries: refused by intake (${code})`);
    // Who someone is cannot be fixed by the model: a second attempt would change nothing.
    if (proposed.every((p) => p.outcome === "held")) return this.ended(d, { state: "rejected_output", issues: refusals }, false, this.rejection("identity-held"));
    // Only the secret scan depends on the ruleset: its code wins, so a new ruleset queues the job again (D411).
    return this.refuse(d, refusals, codes.includes("secret-detected") ? "secret-detected" : "intake-refused");
  }

  /**
   * A cost of null (the subscription runner) is booked at the configured or the list price, so the monthly
   * cap holds for every runner (Q15). The config refuses an enabled extraction without a price; a lease
   * delivered after an operator switched extraction off may still find none, and then books null.
   */
  private costed(usage: Usage): Usage {
    if (usage.cost_usd !== null) return usage;
    const price = priceOf(this.deps.settings.memory.extraction);
    return price === undefined ? usage : { ...usage, cost_usd: listCostUsd(usage, price) };
  }

  private frameOf(scope: string, frame: ClaimFrame, segments: readonly NumberedSegment[], kinds: WindowFrame["kinds"]): WindowFrame {
    const bounds = { index: frame.window_index, count: frame.window_count, first: frame.first_segment, last: frame.last_segment };
    return {
      bounds,
      segments: segments.filter((s) => s.n >= bounds.first && s.n <= bounds.last),
      refs: JSON.parse(frame.refs) as string[],
      participants: JSON.parse(frame.participants) as { n: number; entity: string | null }[],
      traitKeys: traitKeysOf(this.deps.settings.memory, scope),
      entityTypes: this.deps.settings.graph.entity_types,
      relationKinds: this.deps.settings.graph.relation_kinds,
      kinds,
    };
  }

  private async propose(
    scope: string,
    row: JobRow,
    version: SourceVersion,
    segments: readonly NumberedSegment[],
    entries: readonly CheckedEntry[],
    handles: HandleMap,
  ): Promise<Proposed[]> {
    const ctx = { scope, version, segments, zone: this.deps.settings.zone, job: row.id, profileHash: row.profile_hash };
    const out: Proposed[] = [];
    for (const checked of entries) {
      const prepared = prepareProposal(ctx, checked, handles);
      if (!prepared.ok) {
        out.push({ outcome: prepared.code === "identity-conflict" ? "held" : "refused", code: prepared.code });
        continue;
      }
      const result = await this.deps.proposals.propose(prepared.proposal);
      if (result.outcome === "refused") out.push({ outcome: "refused", code: result.code });
      else out.push({ outcome: result.outcome, ref: result.ref, linksDropped: "links_dropped" in result ? (result.links_dropped ?? 0) : 0 });
    }
    return out;
  }

  private recordEntries(db: Db, jobId: string, entries: readonly CheckedEntry[], proposed: readonly Proposed[], now: Date): void {
    const insert = db.prepare("INSERT OR REPLACE INTO extraction_entry (job_id, n, kind, outcome, ref, code, at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    db.transaction(() => {
      proposed.forEach((p, i) => {
        insert.run(jobId, i + 1, entries[i]?.entry.kind ?? "rule", p.outcome, "ref" in p ? p.ref : null, "code" in p ? p.code.slice(0, 100) : null, now.toISOString());
      });
    })();
  }

  /**
   * One more attempt with the remedy (P5), then `rejected_output` with `code`. `windows` names what the runner calls
   * again (D436): the invalid windows, or every window for a refusal of the whole job; the lease covers those.
   */
  private refuse(d: Delivery, issues: readonly string[], code: RejectCode, windows?: readonly number[]): DeliverAnswer {
    const list = issues.slice(0, 50).map((i) => i.slice(0, 500));
    const outcome: ExtractionOutcome = { state: "rejected_output", issues: list };
    if (d.row.invalid_attempts < INVALID_OUTPUT_RETRIES) {
      // A retry sends the source and the packs again, also from the external runner (D473): a source erased since the
      // delivery read it ends the job as at the claim; a rule the packs name erased since the claim releases it instead,
      // no attempt counted, and the next claim builds the packs without it.
      if (!targetsSendable(d.db, [`source/${d.row.source_id}`])) return this.ended(d, { state: "skipped", reason: "source-redacted" });
      if (!targetsSendable(d.db, this.claimedRules(d.db, d.row.id))) {
        if (!releaseDelivery(d.db, d.row.id, d.mark, d.now)) return { ok: false, error: "lease-expired" };
        this.deps.log.info("extraction-deliver-withdrawn", { scope: scopeOfJob(d.row.id), job: d.row.id, reason: "rule-redacted" });
        return { ok: false, error: "lease-expired", withdrawn: "rule-redacted" };
      }
      const remedy = remedyOf(list);
      const again = windows ?? this.windowsOf(d.db, d.row.id);
      const until = holdForRetry(d.db, d.row.id, d.mark, d.token, remedy, leaseSecondsFor(this.leaseSeconds, again.length), d.now);
      return { ok: true, response: { outcome, retry: { remedy, lease_until: until, windows: [...again] } } };
    }
    return this.ended(d, outcome, false, this.rejection(code));
  }

  /** `rule/<id>` of every pack the claim's prompts name, the version cut (`extraction_claim.refs`). */
  private claimedRules(db: Db, job: string): string[] {
    const refs = db.prepare("SELECT refs FROM extraction_claim WHERE job_id = ?").pluck().all(job) as string[];
    return refs.flatMap((r) => JSON.parse(r) as string[]).map((ref) => ref.replace(/@\d+$/u, ""));
  }

  private windowsOf(db: Db, job: string): number[] {
    return db.prepare("SELECT window_index FROM extraction_claim WHERE job_id = ? ORDER BY window_index").pluck().all(job) as number[];
  }

  /** A rejection under the active ruleset, the one a later ruleset compares against (D411). */
  private rejection(code: RejectCode): Rejection {
    return { code, ruleset: this.deps.settings.ruleset };
  }

  private ended(d: Delivery, outcome: ExtractionOutcome, overVolume = false, rejection: Rejection | null = null): DeliverAnswer {
    if (!finish(d.db, d.row.id, outcome, d.now, overVolume, d.mark, rejection)) return { ok: false, error: "lease-expired" };
    if (outcome.state === "done" || outcome.state === "empty") this.retire(scopeOfJob(d.row.id), d.row);
    return { ok: true, response: { outcome, retry: null } };
  }

  /** D410: only a version extracted to the end retires what older versions proposed; never a failed or skipped one. */
  private retire(scope: string, row: Pick<JobRow, "id" | "source_id" | "source_version">): void {
    const retired = this.deps.proposals.retireOutdated(scope, row.source_id, row.source_version, row.id);
    if (retired > 0) this.deps.log.info("proposals-retired", { scope, job: row.id, proposals: retired });
  }
}
