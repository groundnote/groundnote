import type { ContextPack, ExtractionModel, ExtractionOutcome, ExtractionRunner, QuoteSupportVerdict, RelationVerdict, RenderedPrompt, Usage } from "../extraction.js";
import { linkRelationEffect } from "../extraction.js";
import { RELATION_EXCEPTION, type ExtractedEntry } from "../kinds.js";
import type { ExtractionProbe, LinkSettlePort, LinkSettleResult, QuoteSupportPort, QuoteSupportRequest, RelationJudgePort, RelationRequest, SourceVersionListener, SourceVersionStored, WriteConnection } from "../ports.js";

const USAGE: Usage = { input_tokens: 10, output_tokens: 10, cost_usd: null };

/** Answers from a list, and keeps every prompt it was given. */
export class FakeExtractionModel implements ExtractionModel {
  readonly prompts: RenderedPrompt[] = [];

  constructor(private readonly outputs: string[]) {}

  complete(prompt: RenderedPrompt): Promise<{ text: string; usage: Usage }> {
    this.prompts.push(prompt);
    const text = this.outputs.shift();
    if (text === undefined) return Promise.reject(new Error("no output left"));
    return Promise.resolve({ text, usage: USAGE });
  }
}

/** Delivers a fixed number of jobs; for code that only drives a runner. */
export class FakeExtractionRunner implements ExtractionRunner {
  readonly ticks: number[] = [];

  constructor(private pending: number) {}

  tick(limit: number): Promise<number> {
    this.ticks.push(limit);
    const delivered = Math.min(limit, this.pending);
    this.pending -= delivered;
    return Promise.resolve(delivered);
  }
}

/** Keeps the packs and answers with the entries it was given; nothing is proposed. */
export class FakeExtractionProbe implements ExtractionProbe {
  readonly packs: ContextPack[] = [];

  constructor(private readonly entries: readonly ExtractedEntry[] = []) {}

  extract(pack: ContextPack): Promise<{ outcome: ExtractionOutcome; entries: readonly ExtractedEntry[] }> {
    this.packs.push(pack);
    const outcome: ExtractionOutcome = this.entries.length === 0 ? { state: "empty" } : { state: "done", entries: this.entries.length };
    return Promise.resolve({ outcome, entries: this.entries });
  }
}

/** One job per version and profile, as the unique key of `extraction_job` will hold it. */
export class FakeSourceVersionListener implements SourceVersionListener {
  readonly jobs: SourceVersionStored[] = [];

  /** Every scope allows the provider here, so a new job of an extracting version is the queued one. */
  stored(_tx: WriteConnection, event: SourceVersionStored): boolean {
    const known = this.jobs.some((job) => job.scope === event.scope && job.source_id === event.source_id && job.version === event.version);
    if (known) return false;
    this.jobs.push(event);
    return event.extract;
  }
}

/** Off until a test names the scope, as the default of `jev_uses` is; then answers `verdict`. */
/** Agrees unless a test says otherwise. */
export class FakeRelationJudge implements RelationJudgePort {
  readonly requests: RelationRequest[] = [];
  constructor(private readonly verdict: RelationVerdict = { relation: "agrees", confidence: 0.9 }) {}

  judge(request: RelationRequest): Promise<RelationVerdict> {
    // As the port promises (D472): asked right before the one request this fake stands for.
    if (!request.stillSendable()) return Promise.resolve({ relation: "not-judged", reason: "failed" });
    this.requests.push(request);
    return Promise.resolve(this.verdict);
  }
}

/** Every link waits for its verdict until it is settled; `exception` is a gate that went red. */
export class FakeLinkSettlePort implements LinkSettlePort {
  private readonly waiting = new Set<string>();
  private readonly unconfirmed = new Set<string>();
  private readonly endsWaiting = new Set<string>();
  exception: string | null = null;

  hold(scope: string, linkId: string): void {
    this.waiting.add(`${scope} ${linkId}`);
  }

  /** An end of the link is still `waiting` in `ProposalPort`. */
  endWaits(scope: string, linkId: string): void {
    this.endsWaiting.add(`${scope} ${linkId}`);
  }

  endSettled(scope: string, linkId: string): void {
    this.endsWaiting.delete(`${scope} ${linkId}`);
  }

  /** An end lost its confirmation, or a deterministic check stopped passing, while the link waited. */
  loseEligibility(scope: string, linkId: string): void {
    this.unconfirmed.add(`${scope} ${linkId}`);
  }

  settle(scope: string, linkId: string, verdict: RelationVerdict, waitedHours: number): Promise<LinkSettleResult> {
    const key = `${scope} ${linkId}`;
    if (!this.waiting.has(key)) return Promise.resolve({ outcome: "refused", code: "not-waiting" });
    if (this.endsWaiting.has(key)) return Promise.resolve({ outcome: "waiting" });
    if (this.unconfirmed.delete(key)) {
      this.waiting.delete(key);
      return Promise.resolve({ outcome: "person", exception: RELATION_EXCEPTION });
    }
    const effect = linkRelationEffect(verdict, waitedHours);
    if (effect === "wait") return Promise.resolve({ outcome: "waiting" });
    this.waiting.delete(key);
    if (this.exception !== null) return Promise.resolve({ outcome: "person", exception: this.exception });
    return Promise.resolve(effect === "adoptable" ? { outcome: "adopted" } : { outcome: "person", exception: RELATION_EXCEPTION });
  }
}

export class FakeQuoteSupportPort implements QuoteSupportPort {
  readonly requests: QuoteSupportRequest[] = [];
  private readonly on = new Set<string>();

  /** Changeable, so a retry can get another answer. */
  constructor(public verdict: QuoteSupportVerdict = { support: "supported", confidence: 0.9 }) {}

  switchOn(scope: string): void {
    this.on.add(scope);
  }

  judge(request: QuoteSupportRequest): Promise<QuoteSupportVerdict> {
    if (request.from === "attachment") return Promise.resolve({ support: "not-judged", reason: "attachment" });
    if (!this.on.has(request.scope)) return Promise.resolve({ support: "not-judged", reason: "off" });
    // As the port promises (D471): asked right before the one request this fake stands for.
    if (!request.stillSendable()) return Promise.resolve({ support: "not-judged", reason: "failed" });
    this.requests.push(request);
    return Promise.resolve(this.verdict);
  }
}
