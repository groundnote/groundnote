import { join } from "node:path";
import { ZodError } from "zod";
import { writeAtomically } from "../sealed/atomic-file.js";
import { canonicalJson } from "../sealed/chain.js";
import type { ReleaseTask } from "../sealed/channel.js";
import { sshSign, type SshSignResult } from "../sealed/ssh-signature.js";
import { SealedReleaseOutcome, type JournalHead, type SealedStatementOf } from "../sealed/statements.js";
import type { ChannelAnswer, HolderClient } from "./client.js";
import { HolderError } from "./config.js";
import type { Decided, Denied, HandOver, Released, ReleaseDecisions } from "./release.js";
import { ReportSpool, type DroppedReport, type ReportState } from "./reports.js";
import { readSpool, SerialWriter, SignedLine, SPOOL_DIR, type OpenedState } from "./state.js";

/**
 * The signed outcome of a release on the always-on holder and its spool (docs/architecture.md §16.18 4i-4, 4i-4b). Every
 * decision gets a `SealedReleaseOutcome` signed with the holder's `signing_key`, carrying the journal's head after the
 * decision (S1/R1, R11, d8). The outcome of a release id this decision journaled goes into `spool/outcomes.jsonl` in the
 * decision's turn of the queue, so the spool holds the journal's order, and is kept until the host answers 201, 200 or
 * 409 (d7, d10); the spool is sent strictly in its order, one outcome at a time, so a release id handed again gets the
 * same bytes (condition of 4g-3). A denial without a journal line of its own, which a host can cause at will, never
 * enters the spool: it is sent once (d7). The spool holds signed statements only, never a value: the schema of the
 * outcome has no field for one. The delivery reports of the sink `endpoint` have a spool of their own (`reports.ts`, issue
 * #411), sent in the same queue right after the outcomes, so a report never goes before its outcome.
 */

export const OUTCOME_SPOOL = "outcomes.jsonl";
export const OUTCOMES_PATH = "/keyholder/v1/outcomes";
const OUTCOME_NAMESPACE = "groundnote-sealed-outcome" as const;
const SIGN_TIMEOUT_MS = 15_000;

/** One `ssh-keygen -Y sign` with the holder's `signing_key` under `groundnote-sealed-outcome`; a test passes a double. */
export type OutcomeSignPort = (bytes: Buffer) => Promise<SshSignResult>;

export function outcomeSigner(input: { keygen: string; signingKey: string; signEnv: { HOME: string; SSH_AUTH_SOCK?: string } }): OutcomeSignPort {
  return (bytes) => sshSign({ keygen: input.keygen, keyFile: input.signingKey, namespace: OUTCOME_NAMESPACE, bytes, env: input.signEnv, timeoutMs: SIGN_TIMEOUT_MS });
}

/** An outcome the host answered 409, so it is dropped: its release id, what it said, and the host's code. */
export interface RefusedOutcome {
  release_id: string;
  outcome: "released" | "denied";
  code: string | null;
}

export interface OutcomeDeps {
  instance: string;
  holder: string;
  state: Pick<OpenedState, "dir" | "current" | "journal" | "appendSpool" | "writer">;
  sign: OutcomeSignPort;
  client: Pick<HolderClient, "request">;
  now: () => Date;
  /**
   * Hears every outcome the host answered 409 (16.18 4i-6a, w13): a `released` one dropped after the grace while the host
   * keeps `expired` (S3), or `sealed-outcome-journal-behind` (d4). Its event is 4i-6b's.
   */
  refused: (refused: RefusedOutcome) => void;
  /**
   * Hears every outcome the host answered with a client error other than 409 (16.18 4i-6b, w14): it stays in the spool
   * and holds up every outcome behind it, a `caller` outcome without its part until the grace, any other for good.
   */
  held: (held: HeldOutcome) => void;
  /** Hears the delivery reports a pass of the report spool dropped for good, once per pass (issue #411). */
  unreported: (dropped: readonly DroppedReport[]) => void;
}

/** An outcome the host answered 4xx but 409, so it stays in the spool: its release id, the status and the host's code. */
export interface HeldOutcome {
  release_id: string;
  status: number;
  code: string | null;
}

/**
 * The answers that end an outcome's stay in the spool (16.18 4i-4): stored (201), the same bytes stored before (200),
 * and every 409: another answer stored, the request expired, or a journal that stepped back under this `state_id`
 * (`sealed-outcome-journal-behind`, d4), which the host keeps refusing until a new `state_id` (d5), so sending it again
 * could never be taken and would hold up every outcome behind it. Any other answer, or no answer, keeps it.
 */
export const SETTLED: ReadonlySet<number> = new Set([200, 201, 409]);

/**
 * What one pass of `passWith` came to: the own outcome was sent, with what it answered; or not, `held` telling whether
 * the spool still holds it (an outcome before it was not settled) or no longer does.
 */
export type OwnPass<T> = { reached: true; result: T } | { reached: false; held: boolean };

/** The outcome's fields but the journal's head, which is read when it is signed. */
type Unsigned = Omit<SealedStatementOf<typeof OUTCOME_NAMESPACE>, keyof JournalHead>;

function unsigned(deps: OutcomeDeps, decided: Decided): Unsigned {
  const { task, verdict } = decided;
  return {
    v: 1,
    instance: deps.instance,
    scope: task.scope,
    holder: deps.holder,
    release_id: task.release_id,
    op: task.op,
    ref: task.ref,
    blob_sha256: task.blob_sha256,
    outcome: verdict.verdict === "released" ? "released" : "denied",
    reason: verdict.verdict === "released" ? null : verdict.reason,
    sink: task.sink,
    decided_at: deps.now().toISOString(),
  };
}

type Outcome = SealedStatementOf<typeof OUTCOME_NAMESPACE>;

/** A line of the spool as a signed outcome. */
interface Spooled {
  signed: SignedLine;
  outcome: Outcome;
}

/** An outcome as signed, read from its signed bytes. */
function outcomeOf(signed: SignedLine): Outcome {
  return SealedReleaseOutcome.parse(JSON.parse(signed.statement));
}

/**
 * Every line of the spool as a signed outcome. A line that is none, a last line cut by a crash say (S2), throws
 * `sealed-holder-outcome-spool-broken` before anything is sent (16.18 4i-6a, w12); the spool is not repaired.
 */
function readOutcomes(dir: string): Spooled[] {
  return readSpool(dir, OUTCOME_SPOOL).map((line, index) => {
    try {
      const signed = SignedLine.parse(JSON.parse(line));
      return { signed, outcome: outcomeOf(signed) };
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ZodError) throw new HolderError("sealed-holder-outcome-spool-broken", `line ${String(index + 1)} of the outcome spool is no signed outcome`);
      throw error;
    }
  });
}

/** The host's code of an answer, the `error` of its body; null without one. */
function codeOf(answer: ChannelAnswer): string | null {
  const body = answer.body;
  return typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" ? body.error : null;
}

/** The host's reason of a 400 (`sealed-outcome-invalid` with the check that failed), else its code. */
function reasonOf(answer: ChannelAnswer): string | null {
  const body = answer.body;
  return typeof body === "object" && body !== null && "reason" in body && typeof body.reason === "string" ? body.reason : codeOf(answer);
}

/** The states a `ReleaseOutcomes` was made for in this process. */
const spooling = new WeakSet<object>();

/**
 * One instance per `OpenedState` (16.18 4i-6a, w4): two would each `drop` the same settled lines. One process holds the
 * lock of one `state_dir`, so this is one per process.
 */
export class ReleaseOutcomes {
  /** One send at a time: the spool's outcomes and a denial sent once never overtake each other. */
  private readonly sending = new SerialWriter();
  private readonly reports: ReportSpool;

  constructor(private readonly deps: OutcomeDeps) {
    if (spooling.has(deps.state)) throw new HolderError("sealed-holder-release-twice", "a second ReleaseOutcomes for the same state");
    spooling.add(deps.state);
    this.reports = new ReportSpool({ state: deps.state, client: deps.client, now: deps.now, unreported: deps.unreported });
  }

  /**
   * Releases `task` through `decisions` and records its outcome in the decision's turn: spooled when the decision
   * journaled the release id; nothing new for a `replay` whose outcome the spool still holds (the spool sends the same
   * bytes, condition of 4g-3); otherwise sent once, without the spool (d7, and a2 for a release id journaled without a
   * stored outcome). After `handOver`, the spool is sent; the denial sent once follows only an empty spool.
   */
  async release<T>(decisions: Pick<ReleaseDecisions, "release">, task: ReleaseTask, handOver: HandOver<T>): Promise<Denied | Released<T>> {
    const once: { outcome: Unsigned | null } = { outcome: null };
    const result = await decisions.release(task, handOver, async (decided) => {
      const outcome = unsigned(this.deps, decided);
      if (decided.journaled) {
        await this.deps.state.appendSpool(OUTCOME_SPOOL, JSON.stringify(await this.signed(outcome)));
        return;
      }
      if (decided.verdict.verdict === "denied" && decided.verdict.reason === "replay" && this.spooled(task.release_id)) return;
      once.outcome = outcome;
    });
    await this.sending.run(async () => {
      const empty = await this.send();
      // Read with the spool's emptiness in one turn of the state's writer, through which outcomes are spooled: every
      // outcome spooled later is sent after it and carries this head or a later one. Its head runs ahead of every
      // outcome still spooled, which the host would then refuse as behind (S1/R1 of the 4i-4b review), so behind a
      // spool that holds one it is not sent, and the request expires.
      if (empty !== null && once.outcome !== null) await this.post(await this.signed(once.outcome, empty));
    });
    return result;
  }

  /**
   * Sends the spool in its order, one outcome at a time, and keeps what is left from the first unsettled answer on; then
   * the report spool, each report only once its outcome left the outcome spool.
   */
  flush(): Promise<void> {
    return this.sending.run(async () => {
      await this.send();
      await this.sendReports();
    });
  }

  /**
   * Spools the signed delivery report of a release and sends both spools in the sending queue: what became of this
   * report. Not spooled (the state's writer refused it) is `lost`; a pass cut after the report was spooled leaves it
   * `spooled`, for the next pass.
   */
  async report(line: SignedLine, releaseId: string): Promise<ReportState> {
    try {
      await this.reports.append(line);
    } catch (error) {
      if (error instanceof HolderError) return "lost";
      throw error;
    }
    try {
      return await this.sending.run(async () => {
        await this.send();
        return (await this.sendReports()).get(releaseId) ?? "spooled";
      });
    } catch (error) {
      if (error instanceof HolderError) return "spooled";
      throw error;
    }
  }

  /** One pass of the report spool, holding every report whose outcome the outcome spool still holds. */
  private sendReports(): Promise<Map<string, "stored" | "dropped">> {
    return this.reports.send(new Set(readOutcomes(this.deps.state.dir).map((line) => line.outcome.release_id)));
  }

  /** The outcome signed over its canonical bytes with `head`, or the journal's head as it is now and the `state_id`. */
  private async signed(outcome: Unsigned, head: JournalHead = this.head()): Promise<SignedLine> {
    const statement = canonicalJson(SealedReleaseOutcome.parse({ ...outcome, ...head }));
    const signed = await this.deps.sign(Buffer.from(statement, "utf8"));
    if (!signed.ok) throw new HolderError("sealed-holder-outcome-unsigned", signed.started ? `ssh-keygen -Y sign exited with ${String(signed.exit)}` : "ssh-keygen could not be started");
    return { statement, signature: signed.signature };
  }

  private head(): JournalHead {
    return { state_id: this.deps.state.current().state_id, ...this.deps.state.journal().head() };
  }

  private spooled(releaseId: string): boolean {
    return readOutcomes(this.deps.state.dir).some((line) => line.outcome.release_id === releaseId);
  }

  /** Whether the host settled the outcome; a request that failed on the channel keeps it, as an unsettled answer does. */
  private async post(line: SignedLine): Promise<boolean> {
    let answer: ChannelAnswer;
    try {
      answer = await this.deps.client.request("POST", OUTCOMES_PATH, line);
    } catch (error) {
      if (error instanceof HolderError) return false;
      throw error;
    }
    return this.settled(line, answer);
  }

  /**
   * Whether `answer` settles the outcome of `line`; a 409 drops it, and the port `refused` hears it (w13); another client
   * error keeps it, and the port `held` hears it (w14). No answer keeps it.
   */
  private settled(line: SignedLine, answer: ChannelAnswer | null): boolean {
    if (answer === null) return false;
    if (answer.status === 409) {
      const { release_id, outcome } = outcomeOf(line);
      this.deps.refused({ release_id, outcome, code: codeOf(answer) });
    } else if (answer.status >= 400 && answer.status < 500) {
      this.deps.held({ release_id: outcomeOf(line).release_id, status: answer.status, code: reasonOf(answer) });
    }
    return SETTLED.has(answer.status);
  }

  /**
   * One pass over the spool in the sending queue, in which the outcome of `releaseId` goes out through `own` instead of
   * a plain POST: the sink `caller` sends it as a frame with the value as its part (16.18 4i-5), so the value travels
   * beside the spooled outcome and never enters the spool. `own` answers what the host answered (null when nothing was
   * sent or no answer came) and what to report; the answer settles the outcome as a plain POST's does. The outcomes
   * before it go first, in the spool's order; when one of them is not settled the pass stops before it. Nothing is sent
   * when the spool no longer holds that outcome; only this queue drops lines, so it cannot go meanwhile.
   */
  passWith<T>(releaseId: string, own: (line: SignedLine) => Promise<{ answer: ChannelAnswer | null; result: T }>): Promise<OwnPass<T>> {
    return this.sending.run(async () => {
      if (!this.spooled(releaseId)) return { reached: false, held: false };
      let pass: OwnPass<T> = { reached: false, held: true };
      await this.send(async (line) => {
        if (line.outcome.release_id !== releaseId) return this.post(line.signed);
        const sent = await own(line.signed);
        pass = { reached: true, result: sent.result };
        return this.settled(line.signed, sent.answer);
      });
      return pass;
    });
  }

  /**
   * One pass over the spool, each outcome through `post` unless `each` sends it; the journal's head when the spool is
   * empty after it (read as `drop` reads), else null.
   */
  private async send(each: (line: Spooled) => Promise<boolean> = (line) => this.post(line.signed)): Promise<JournalHead | null> {
    const lines = readOutcomes(this.deps.state.dir);
    let settled = 0;
    for (const line of lines) {
      if (!(await each(line))) break;
      settled += 1;
    }
    return this.drop(settled);
  }

  /**
   * Drops the first `count` lines in one turn of the state's writer, read again there: a decision may have appended
   * outcomes meanwhile through the same writer, and they stay. In the same turn: the journal's head when nothing is
   * left, else null, so no outcome is spooled between the look at the spool and the head.
   */
  private drop(count: number): Promise<JournalHead | null> {
    const { dir, writer } = this.deps.state;
    return writer.run(() => {
      const rest = readSpool(dir, OUTCOME_SPOOL).slice(count);
      if (count > 0) writeAtomically(join(dir, SPOOL_DIR), OUTCOME_SPOOL, rest.map((line) => `${line}\n`).join(""));
      return rest.length === 0 ? this.head() : null;
    });
  }
}
