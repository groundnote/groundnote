import { join } from "node:path";
import { ZodError } from "zod";
import { writeAtomically } from "../sealed/atomic-file.js";
import { REPORTS_PATH } from "../sealed/channel.js";
import { SealedDelivery } from "../sealed/statements.js";
import type { ChannelAnswer, HolderClient } from "./client.js";
import { HolderError } from "./config.js";
import { readSpool, SignedLine, SPOOL_DIR, type OpenedState } from "./state.js";

/**
 * The spool of the always-on holder's delivery reports (docs/architecture.md §16.18, "Report spool", issue #411). The
 * signed `SealedDelivery` of a reached endpoint goes into `spool/reports.jsonl` and is sent from there after the outcome
 * spool, each time the outcomes are sent, with the same signed bytes until the host settles it: the host answers the
 * same bytes again `200 stored:false`. A report whose outcome is still in the outcome spool is not sent, since the host
 * takes a report only after `released`. `503 keyholder-busy`, any 5xx, 401 or no answer keep it; every other 4xx is a
 * final refusal, which drops it. The spool is bounded by `REPORT_SPOOL_LINES` and `REPORT_MAX_AGE_MS`. Every report
 * dropped in a pass is heard by `unreported` once at the pass's end, so a pass that drops many reports gives few events.
 * It holds signed statements only, never a value: `SealedDelivery` has no field for one.
 */

export const REPORT_SPOOL = "reports.jsonl";
/** The most reports the spool keeps; the oldest beyond it are dropped and heard as `sealed-holder-report-spool-full`. */
export const REPORT_SPOOL_LINES = 256;
/** A report delivered longer ago than this is dropped unsent and heard as `sealed-holder-report-expired`. */
export const REPORT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** What became of the report of a release: taken by the host, still in the spool, dropped, lost before the spool, or none made. */
export type ReportState = "stored" | "spooled" | "dropped" | "lost" | "none";

/**
 * A report dropped from the spool for good: where it belonged, when the line was readable, and why, with who said so:
 * `host` for a final refusal (its reason is the host's word), `holder` for a bound of the spool or a broken line (S1 of
 * the #411 security review: a host cannot name a reason that reads as the holder's own).
 */
export interface DroppedReport {
  scope: string | null;
  op: string | null;
  by: "host" | "holder";
  reason: string;
}

export interface ReportDeps {
  state: Pick<OpenedState, "dir" | "appendSpool" | "writer">;
  client: Pick<HolderClient, "request">;
  now: () => Date;
  /** Hears the reports a pass dropped for good, once at its end: refused by the host, too old, beyond the bound, or not readable. */
  unreported: (dropped: readonly DroppedReport[]) => void;
}

type Delivery = ReturnType<typeof SealedDelivery.parse>;

/** One line of the spool: the signed report as sent, its statement as read from the signed bytes; null when it is none. */
interface Spooled {
  signed: SignedLine;
  report: Delivery;
}

function readLine(line: string): Spooled | null {
  try {
    const signed = SignedLine.parse(JSON.parse(line));
    return { signed, report: SealedDelivery.parse(JSON.parse(signed.statement)) };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) return null;
    throw error;
  }
}

/** The host's `reason` of a 400 (`sealed-report-invalid` with the check that failed), else its `error`; null without one. */
function codeOf(answer: ChannelAnswer): string | null {
  const body = answer.body;
  if (typeof body !== "object" || body === null) return null;
  if ("reason" in body && typeof body.reason === "string") return body.reason;
  return "error" in body && typeof body.error === "string" ? body.error : null;
}

/** Whether `answer` refuses the report for good: a 4xx but 401, which is the channel's check and not the report's. */
function refused(answer: ChannelAnswer): boolean {
  return answer.status >= 400 && answer.status < 500 && answer.status !== 401;
}

/** What one line came to in a pass: settled (stored or dropped) and so off the spool, or held with every line after it. */
type Step = { settled: true; state: "stored" | "dropped" } | { settled: false };

const HELD: Step = { settled: false };

function drop(dropped: DroppedReport[], read: Spooled | null, by: DroppedReport["by"], reason: string): Step {
  dropped.push({ scope: read?.report.scope ?? null, op: read?.report.op ?? null, by, reason });
  return { settled: true, state: "dropped" };
}

/**
 * The report spool. Only the sending queue of the one `ReleaseOutcomes` of the state runs `send`, so lines leave the
 * spool from its front only, in one turn of the state's writer (as the outcome spool's `drop`).
 */
export class ReportSpool {
  constructor(private readonly deps: ReportDeps) {}

  /** Appends the signed report through the state's writer, durable when the promise resolves. */
  append(line: SignedLine): Promise<void> {
    return this.deps.state.appendSpool(REPORT_SPOOL, JSON.stringify(line));
  }

  /**
   * One pass in the spool's order: what is beyond the bound goes first, then each report until the first one held,
   * `pending` naming the release ids whose outcome is still in the outcome spool. Answers what became of each report
   * settled in this pass, by release id.
   */
  async send(pending: ReadonlySet<string>): Promise<Map<string, "stored" | "dropped">> {
    const lines = readSpool(this.deps.state.dir, REPORT_SPOOL);
    const over = Math.max(0, lines.length - REPORT_SPOOL_LINES);
    const settled = new Map<string, "stored" | "dropped">();
    const dropped: DroppedReport[] = [];
    let count = 0;
    for (const [index, line] of lines.entries()) {
      const read = readLine(line);
      const step = index < over ? drop(dropped, read, "holder", "sealed-holder-report-spool-full") : await this.step(read, pending, dropped);
      if (!step.settled) break;
      if (read !== null) settled.set(read.report.release_id, step.state);
      count += 1;
    }
    // Heard before the lines go, as the outcome spool's `refused`: a port that failed would keep them, never lose them.
    if (dropped.length > 0) this.deps.unreported(dropped);
    await this.remove(count);
    return settled;
  }

  private async step(read: Spooled | null, pending: ReadonlySet<string>, dropped: DroppedReport[]): Promise<Step> {
    if (read === null) return drop(dropped, null, "holder", "sealed-holder-report-spool-broken");
    if (this.deps.now().getTime() - Date.parse(read.report.delivered_at) > REPORT_MAX_AGE_MS) return drop(dropped, read, "holder", "sealed-holder-report-expired");
    if (pending.has(read.report.release_id)) return HELD;
    let answer: ChannelAnswer;
    try {
      answer = await this.deps.client.request("POST", REPORTS_PATH, read.signed);
    } catch (error) {
      if (error instanceof HolderError) return HELD;
      throw error;
    }
    if (answer.status === 200 || answer.status === 201) return { settled: true, state: "stored" };
    if (refused(answer)) return drop(dropped, read, "host", codeOf(answer) ?? `status-${String(answer.status)}`);
    return HELD;
  }

  /** Drops the first `count` lines in one turn of the state's writer, read again there: a report appended meanwhile stays. */
  private async remove(count: number): Promise<void> {
    if (count === 0) return;
    const { dir, writer } = this.deps.state;
    await writer.run(() => {
      const rest = readSpool(dir, REPORT_SPOOL).slice(count);
      writeAtomically(join(dir, SPOOL_DIR), REPORT_SPOOL, rest.map((line) => `${line}\n`).join(""));
    });
  }
}
