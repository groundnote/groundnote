import { z } from "zod";
import { DELIVER_FAILED } from "../../contracts/extraction.js";
import { ExtractionStatus, LEASE_EXPIRED } from "../../extraction/ops-schemas.js";
import { qualityFinding } from "../../quality/status.js";
import type { EvalStatusAnswer } from "../cli-eval.js";
import type { FeedersStatus, Finding, NotionVerification } from "../schemas.js";
import { fail, ok, skip, warn } from "./checks.js";

/**
 * The checks of `groundnote doctor` for the memory phase, from the ops socket: the memory runners, overdue
 * extraction jobs, jobs ended by a fault, by lost leases or at the token limit, a cap below one reservation, the quality gate and a waiting Notion verification. Ids, counts and codes only; a
 * verification token is never printed here (`groundnote notion verification` shows it).
 */

const NOT_ANSWERED = "the service did not answer over the ops socket";
/** The run is nightly: one missed night warns. */
export const QUALITY_MAX_HOURS = 26;

export const MEMORY_CHECKS = [
  "memory-runners",
  "extraction-overdue",
  "extraction-failed",
  "extraction-token-limit",
  "extraction-estimate-exhausted",
  "extraction-job-limit",
  "extraction-cap",
  "extraction-batch",
  "quality",
  "notion-verification",
] as const;
/** The provider ends a batch within 24 hours; an open batch older than this has stalled. */
export const BATCH_WARN_HOURS = 25;
/**
 * Failed steps of one batch in a row from which the line is red: some ten minutes of the minute tick, well before the
 * runner gives the batch up after one more failed step past `BATCH_STEP_FAILURES_GIVE_UP` (60).
 */
export const BATCH_STEP_FAILURES_FAIL = 10;

export interface MemoryFacts {
  /** False without a host or without an answer of the ops status route. */
  asked: boolean;
  runners: FeedersStatus["runners"] | null;
  extraction: readonly ExtractionStatus[] | null;
  quality: EvalStatusAnswer | null;
  verification: NotionVerification | null;
  now: Date;
}

export const ExtractionStatuses = z.array(ExtractionStatus);

function checkRunners(runners: FeedersStatus["runners"] | null): Finding {
  if (runners === null) return skip("memory-runners", NOT_ANSWERED);
  if (runners.length === 0) return skip("memory-runners", "no gmail, imap or notion runner configured");
  const failing = runners.filter((r) => r.failing !== null);
  if (failing.length > 0) {
    return fail("memory-runners", failing.map((r) => `${r.owner}: ${r.failing ?? ""}`).join("; "), "see groundnote feeders status --json; the next pass retries and clears the code on success");
  }
  return ok("memory-runners", `${String(runners.length)} runner(s) without failure`);
}

function checkExtraction(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-overdue", NOT_ANSWERED);
  const enabled = statuses.filter((s) => s.enabled);
  if (enabled.length === 0) return skip("extraction-overdue", "memory.extraction is off");
  const overdue = enabled.filter((s) => s.overdue > 0);
  if (overdue.length > 0) {
    return fail("extraction-overdue", overdue.map((s) => `${s.scope}: ${String(s.overdue)} overdue`).join("; "), "check the extraction runner (groundnote extraction status <scope>)");
  }
  // After a profile change every stored version is due again at once: progress to show, red only once it stands still.
  const rerunning = enabled.filter((s) => s.reextraction.open > 0);
  if (rerunning.length > 0) {
    return warn(
      "extraction-overdue",
      rerunning.map((s) => `${s.scope}: re-extraction after a profile change, ${String(s.reextraction.open)} open, ${String(s.reextraction.done)} done`).join("; "),
      "nothing to do while the numbers move; the line turns red once no job has ended for two days",
    );
  }
  return ok("extraction-overdue", `no overdue job in ${String(enabled.length)} scope(s)`);
}

const FAULT_REMEDY = "see the service log (extraction-deliver-failed) and fix the cause; then groundnote extraction backfill <scope>";
const EXPIRED_REMEDY = "check the extraction runner (usage limit, claim_seconds); once it works, groundnote extraction backfill <scope> --expired";

/**
 * A job that a fault of the service ended (the model ran, the result is lost), or whose lease ran out after
 * the last retry, e.g. a subscription runner at its limit: no claim or plain backfill brings it back. Codes only.
 */
function checkFailed(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-failed", NOT_ANSWERED);
  const lost = (match: (code: string) => boolean): string[] =>
    statuses.flatMap((s) =>
      Object.entries(s.failed)
        .filter(([code]) => match(code))
        .map(([code, n]) => `${s.scope}: ${String(n)} ${code}`),
    );
  const faults = lost((code) => code.startsWith(`${DELIVER_FAILED}:`));
  const expired = lost((code) => code === LEASE_EXPIRED);
  if (faults.length + expired.length === 0) return ok("extraction-failed", "no job ended by a fault of the service or a lost lease");
  const remedy = [faults.length > 0 ? FAULT_REMEDY : null, expired.length > 0 ? EXPIRED_REMEDY : null].filter((r) => r !== null).join("; ");
  return warn("extraction-failed", [...faults, ...expired].join("; "), remedy);
}

/**
 * Jobs that ran into `max_tokens_per_job` of their kind of source (practice test 3, Q14), counted only while the
 * limit of that kind is no higher than the one they ran into: such a source would end there again. Once the
 * operator raises the limit the line turns ok, although those jobs stay failed until `extraction backfill --cut` (D438). Per kind, since meetings ended at
 * 100 000 under the old limit while that is the limit of mails now.
 */
function checkTokenLimit(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-token-limit", NOT_ANSWERED);
  const ended = statuses.flatMap((s) =>
    Object.entries(s.source_kinds).flatMap(([kind, k]) => {
      const n = Object.entries(k.token_limit)
        .filter(([limit]) => Number(limit) >= k.max_tokens_per_job)
        .reduce((sum, [, count]) => sum + count, 0);
      return n > 0 ? [`${s.scope}: ${String(n)} ${kind} job(s) ended at max_tokens_per_job.${kind} ${String(k.max_tokens_per_job)}`] : [];
    }),
  );
  if (ended.length > 0) {
    return warn(
      "extraction-token-limit",
      ended.join("; "),
      "raise memory.extraction.max_tokens_per_job.<kind> above the largest source's need; since jobs are measured before their first call, a job ending here means the estimate fell short (EXTRACTION_CHARS_PER_TOKEN in src/extraction/estimate.ts, log line extraction-estimate); then `groundnote extraction backfill <scope> --cut` queues the jobs ended so far again (D438)",
    );
  }
  return ok("extraction-token-limit", "no job ended at the token limit");
}

/**
 * Jobs whose grant, their whole estimated need and not cut by the rest of the limit (review R2), ran out below the token
 * limit (D451), counted only while the estimate in force gives the very mark they ran out at: such a job would run out
 * again, and a higher limit would not carry it. Any other mark lets `--cut` queue it.
 */
function checkEstimateExhausted(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-estimate-exhausted", NOT_ANSWERED);
  const ended = statuses.flatMap((s) =>
    Object.entries(s.source_kinds).flatMap(([kind, k]) => {
      const n = Object.entries(k.estimate_exhausted)
        .filter(([mark]) => Number(mark) === s.estimate_mark)
        .reduce((sum, [, count]) => sum + count, 0);
      return n > 0 ? [`${s.scope}: ${String(n)} ${kind} job(s) ran out of their estimate below max_tokens_per_job.${kind}`] : [];
    }),
  );
  if (ended.length > 0) {
    return warn(
      "extraction-estimate-exhausted",
      ended.join("; "),
      "the limit is not the cause and a higher one would not carry these jobs: each was granted its whole estimated need, and the estimate fell short of what the runner spends (EXTRACTION_CHARS_PER_TOKEN and EXTERNAL_INPUT_FACTOR in src/extraction/estimate.ts, log line extraction-estimate); once the estimate in force gives another mark (status estimate_mark), after a new calibration or with another runner, `groundnote extraction backfill <scope> --cut` queues them again (D451)",
    );
  }
  return ok("extraction-estimate-exhausted", "no job ran out of its estimate");
}

/**
 * Jobs measured before their first call as larger than `max_tokens_per_job` of their kind, or over 200 windows, wait
 * in `budget` as `job-limit` (D436): nothing is dropped and nothing fails, so the cost cap per source has to be loud.
 * They run on their own once the limit allows their need.
 */
function checkJobLimit(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-job-limit", NOT_ANSWERED);
  const waiting = statuses.flatMap((s) =>
    Object.entries(s.source_kinds).flatMap(([kind, k]) => {
      const needs = Object.entries(k.job_limit);
      const n = needs.reduce((sum, [, count]) => sum + count, 0);
      if (n === 0) return [];
      const most = Math.max(...needs.map(([need]) => Number(need)));
      return [`${s.scope}: ${String(n)} ${kind} job(s) need up to ${String(most)} tokens, over max_tokens_per_job.${kind} ${String(k.max_tokens_per_job)} or 200 windows`];
    }),
  );
  if (waiting.length > 0) {
    return warn(
      "extraction-job-limit",
      waiting.join("; "),
      "raise memory.extraction.max_tokens_per_job.<kind> to the need; the jobs run on their own. A source over 200 windows waits until a claim in parts exists",
    );
  }
  return ok("extraction-job-limit", "no job waits for its token limit");
}

/**
 * A claim reserves the most one job of its kind can cost and is refused while that passes the cap, so an open job of
 * a kind whose reservation is above the cap never starts. Only kinds with open jobs count, so a scope without
 * meetings raises no alarm for them. A cap of 0 is the operator's pause and stays ok.
 */
function checkCap(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-cap", NOT_ANSWERED);
  const blocked = statuses.flatMap((s) =>
    Object.entries(s.source_kinds).flatMap(([kind, k]) =>
      s.enabled && k.open > 0 && k.reserve_usd_job !== null && s.cap_usd_month > 0 && k.reserve_usd_job > s.cap_usd_month
        ? [{ kind, line: `${s.scope}: one ${kind} job reserves ${k.reserve_usd_job.toFixed(2)} USD, the cap is ${s.cap_usd_month.toFixed(2)} USD` }]
        : [],
    ),
  );
  if (blocked.length > 0) {
    const limits = [...new Set(blocked.map((b) => `memory.extraction.max_tokens_per_job.${b.kind}`))].join(", ");
    return fail("extraction-cap", blocked.map((b) => b.line).join("; "), `raise the scope's budgets.extraction_usd_month or lower ${limits} until one job fits`);
  }
  return ok("extraction-cap", "one job's reservation fits under every cap");
}

/**
 * The Message Batches of the scopes (D415): a batch whose steps keep failing fails the line, since the runner neither
 * moves it on nor deletes it; an open batch past the provider's 24 hours, a batch read whose DELETE still fails (its
 * results stay with the provider, up to 29 days) and a batch the provider lost warn. Ids, counts and error codes only.
 */
function checkBatches(statuses: readonly ExtractionStatus[] | null, now: Date): Finding {
  if (statuses === null) return skip("extraction-batch", NOT_ANSWERED);
  const failing = statuses.flatMap((s) =>
    s.batches.failing
      .filter((b) => b.failures >= BATCH_STEP_FAILURES_FAIL)
      .map((b) => `${s.scope}: batch ${b.id} failed ${String(b.failures)} steps in a row (last ${b.last_error ?? "unknown"})`),
  );
  if (failing.length > 0) {
    return fail(
      "extraction-batch",
      failing.join("; "),
      "see the service log (extraction-batch-call-failed) and fix the cause; every tick tries the step first, and only a step that fails in that tick after 60 in a row makes the service cancel and delete the batch at the provider, book its reservation as spent and queue its jobs again (on the live lane, or on the batch lane when the row ends lost after a failed local give-up); a batch whose submit never answered is never given up and keeps searching",
    );
  }
  const used = statuses.filter((s) => s.batches.open + s.batches.undeleted + s.batches.lost > 0);
  if (used.length === 0) return ok("extraction-batch", "no batch open, undeleted or lost");
  const hours = (at: string | null): number => (at === null ? 0 : Math.floor((now.getTime() - Date.parse(at)) / 3_600_000));
  const line = (s: ExtractionStatus): string =>
    `${s.scope}: ${String(s.batches.open)} open (oldest ${String(hours(s.batches.oldest_submitted_at))} h), ${String(s.batches.undeleted)} not deleted${s.batches.undeleted > 0 ? " (no new batch until deleted)" : ""}, ${String(s.batches.lost)} lost`;
  const troubled = used.filter((s) => hours(s.batches.oldest_submitted_at) > BATCH_WARN_HOURS || s.batches.undeleted > 0 || s.batches.lost > 0);
  if (troubled.length > 0) {
    return warn(
      "extraction-batch",
      troubled.map(line).join("; "),
      "see the service log (extraction-batch-*); the service repeats a failed DELETE every tick while it runs with the batch key, a lost batch's jobs run again; a batch the provider still lists after a lost one is deleted in the Console",
    );
  }
  return ok("extraction-batch", used.map(line).join("; "));
}

function checkQuality(answer: EvalStatusAnswer | null, now: Date): Finding {
  if (answer === null) return skip("quality", NOT_ANSWERED);
  const finding = qualityFinding({
    now,
    maxHours: QUALITY_MAX_HOURS,
    scopes: answer.scopes.map((s) => ({ scope: s.scope, red: s.red, last: s.last === null ? null : { outcome: s.last.outcome, finishedAt: s.last.finished_at } })),
  });
  return { id: "quality", status: finding.status, message: finding.message, remedy: finding.remedy ?? null };
}

function checkVerification(answer: NotionVerification | null): Finding {
  if (answer === null) return skip("notion-verification", NOT_ANSWERED);
  if (answer.connectors.length === 0) return ok("notion-verification", "no Notion verification token waits");
  return warn(
    "notion-verification",
    `a verification token waits for: ${answer.connectors.map((c) => c.connector).join(", ")}`,
    "enter it in Notion (groundnote notion verification shows it), then set the connector's webhook secret",
  );
}

export function checkMemory(facts: MemoryFacts): Finding[] {
  if (!facts.asked) return MEMORY_CHECKS.map((id) => skip(id, NOT_ANSWERED));
  return [checkRunners(facts.runners), checkExtraction(facts.extraction), checkFailed(facts.extraction), checkTokenLimit(facts.extraction), checkEstimateExhausted(facts.extraction), checkJobLimit(facts.extraction), checkCap(facts.extraction), checkBatches(facts.extraction, facts.now), checkQuality(facts.quality, facts.now), checkVerification(facts.verification)];
}
