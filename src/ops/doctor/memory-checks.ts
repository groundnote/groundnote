import { z } from "zod";
import { DELIVER_FAILED, TOKEN_LIMIT } from "../../contracts/extraction.js";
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

export const MEMORY_CHECKS = ["memory-runners", "extraction-overdue", "extraction-failed", "extraction-token-limit", "extraction-cap", "quality", "notion-verification"] as const;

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

/** The limit in a `token-limit:<limit>` code; undefined for any other code. */
function tokenLimitOf(code: string): number | undefined {
  const match = new RegExp(`^${TOKEN_LIMIT}:(\\d{1,9})$`, "u").exec(code);
  return match === null ? undefined : Number(match[1]);
}

/**
 * Jobs that ran into `max_tokens_per_job` (practice test 3, Q14), counted only while the limit in force is
 * no higher than the one they ran into: such a source would end there again. Once the operator raises the
 * limit the line turns ok, although those jobs stay failed.
 */
function checkTokenLimit(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-token-limit", NOT_ANSWERED);
  const ended = statuses.flatMap((s) => {
    const n = Object.entries(s.failed)
      .filter(([code]) => (tokenLimitOf(code) ?? 0) >= s.max_tokens_per_job)
      .reduce((sum, [, count]) => sum + count, 0);
    return n > 0 ? [`${s.scope}: ${String(n)} job(s) ended at max_tokens_per_job ${String(s.max_tokens_per_job)}`] : [];
  });
  if (ended.length > 0) {
    return warn("extraction-token-limit", ended.join("; "), "raise memory.extraction.max_tokens_per_job above the largest source's need; the jobs ended so far stay failed, the line turns ok");
  }
  return ok("extraction-token-limit", "no job ended at the token limit");
}

/**
 * A claim reserves the most one job can cost and is refused while that passes the cap, so a scope whose cap is
 * below one reservation never starts a job. A cap of 0 is the operator's pause and stays ok.
 */
function checkCap(statuses: readonly ExtractionStatus[] | null): Finding {
  if (statuses === null) return skip("extraction-cap", NOT_ANSWERED);
  const blocked = statuses.flatMap((s) =>
    s.enabled && s.reserve_usd_job !== null && s.cap_usd_month > 0 && s.reserve_usd_job > s.cap_usd_month
      ? [`${s.scope}: one job reserves ${s.reserve_usd_job.toFixed(2)} USD, the cap is ${s.cap_usd_month.toFixed(2)} USD`]
      : [],
  );
  if (blocked.length > 0) {
    return fail("extraction-cap", blocked.join("; "), "raise the scope's budgets.extraction_usd_month or lower memory.extraction.max_tokens_per_job until one job fits");
  }
  return ok("extraction-cap", "one job's reservation fits under every cap");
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
  return [checkRunners(facts.runners), checkExtraction(facts.extraction), checkFailed(facts.extraction), checkTokenLimit(facts.extraction), checkCap(facts.extraction), checkQuality(facts.quality, facts.now), checkVerification(facts.verification)];
}
