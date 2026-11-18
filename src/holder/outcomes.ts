import { join } from "node:path";
import { writeAtomically } from "../sealed/atomic-file.js";
import { canonicalJson } from "../sealed/chain.js";
import type { ReleaseTask } from "../sealed/channel.js";
import { sshSign, type SshSignResult } from "../sealed/ssh-signature.js";
import { SealedReleaseOutcome, type JournalHead, type SealedStatementOf } from "../sealed/statements.js";
import type { ChannelAnswer, HolderClient } from "./client.js";
import { HolderError } from "./config.js";
import type { Decided, Denied, HandOver, Released, ReleaseDecisions } from "./release.js";
import { readSpool, SerialWriter, SignedLine, SPOOL_DIR, type OpenedState } from "./state.js";

/**
 * The signed outcome of a release on the always-on holder and its spool (docs/architecture.md §16.18 4i-4, 4i-4b). Every
 * decision gets a `SealedReleaseOutcome` signed with the holder's `signing_key`, carrying the journal's head after the
 * decision (S1/R1, R11, d8). The outcome of a release id this decision journaled goes into `spool/outcomes.jsonl` in the
 * decision's turn of the queue, so the spool holds the journal's order, and is kept until the host answers 201, 200 or
 * 409 (d7, d10); the spool is sent strictly in its order, one outcome at a time, so a release id handed again gets the
 * same bytes (condition of 4g-3). A denial without a journal line of its own, which a host can cause at will, never
 * enters the spool: it is sent once (d7). The spool holds signed statements only, never a value: the schema of the
 * outcome has no field for one. No caller outside the tests before 4i-6.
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

export interface OutcomeDeps {
  instance: string;
  holder: string;
  state: Pick<OpenedState, "dir" | "current" | "journal" | "appendSpool" | "writer">;
  sign: OutcomeSignPort;
  client: Pick<HolderClient, "request">;
  now: () => Date;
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

/** The release id an outcome of the spool names. */
function releaseIdOf(line: string): string {
  const signed = SignedLine.parse(JSON.parse(line));
  return SealedReleaseOutcome.parse(JSON.parse(signed.statement)).release_id;
}

export class ReleaseOutcomes {
  /** One send at a time: the spool's outcomes and a denial sent once never overtake each other. */
  private readonly sending = new SerialWriter();

  constructor(private readonly deps: OutcomeDeps) {}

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

  /** Sends the spool in its order, one outcome at a time, and keeps what is left from the first unsettled answer on. */
  flush(): Promise<void> {
    return this.sending.run(async () => {
      await this.send();
    });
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
    return readSpool(this.deps.state.dir, OUTCOME_SPOOL).some((line) => releaseIdOf(line) === releaseId);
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
    return SETTLED.has(answer.status);
  }

  /**
   * One pass over the spool in the sending queue, in which the outcome of `releaseId` goes out through `own` instead of
   * a plain POST: the sink `caller` sends it as a frame with the value as its part (16.18 4i-5), so the value travels
   * beside the spooled outcome and never enters the spool. `own` answers whether the host settled it and what to report.
   * The outcomes before it go first, in the spool's order; when one of them is not settled the pass stops before it.
   * Nothing is sent when the spool no longer holds that outcome; only this queue drops lines, so it cannot go meanwhile.
   */
  passWith<T>(releaseId: string, own: (line: SignedLine) => Promise<{ settled: boolean; result: T }>): Promise<OwnPass<T>> {
    return this.sending.run(async () => {
      if (!this.spooled(releaseId)) return { reached: false, held: false };
      let pass: OwnPass<T> = { reached: false, held: true };
      await this.send(async (line, signed) => {
        if (releaseIdOf(line) !== releaseId) return this.post(signed);
        const sent = await own(signed);
        pass = { reached: true, result: sent.result };
        return sent.settled;
      });
      return pass;
    });
  }

  /**
   * One pass over the spool, each outcome through `post` unless `each` sends it; the journal's head when the spool is
   * empty after it (read as `drop` reads), else null.
   */
  private async send(each: (line: string, signed: SignedLine) => Promise<boolean> = (_line, signed) => this.post(signed)): Promise<JournalHead | null> {
    const lines = readSpool(this.deps.state.dir, OUTCOME_SPOOL);
    let settled = 0;
    for (const line of lines) {
      if (!(await each(line, SignedLine.parse(JSON.parse(line))))) break;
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
