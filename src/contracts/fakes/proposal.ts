import { quoteSupportEffect } from "../extraction.js";
import type { EntryRef } from "../kinds.js";
import type { EntryProposal, ProposalPort, ProposalResult, QuoteSupportPort, SupportWindow } from "../ports.js";
import { FakeQuoteSupportPort } from "./extraction.js";

/** A collapsed, lowercased quote, as the duplicate check of the extractor compares it. */
function normalizedQuote(quote: string): string {
  return quote.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Keeps what was proposed; the same source, quote and kind twice answers `duplicate`. */
export class FakeProposalPort implements ProposalPort {
  readonly proposals: EntryProposal[] = [];
  private readonly seen = new Map<string, string>();
  private readonly waiting = new Map<string, EntryProposal>();
  private readonly segments = new Map<string, string>();
  private readonly attachments = new Set<string>();
  private refusal: { code: string; remedy: string } | null = null;
  /** Goes to a person from now on, as a mandatory exception would send it. */
  exception: string | null = null;

  /** `hasSecret` comes from the test: only the proposal surfaces may import the policy's scanner (AT2c). */
  constructor(
    private readonly judge: QuoteSupportPort = new FakeQuoteSupportPort(),
    private readonly hasSecret: (texts: readonly string[]) => boolean = () => false,
    private readonly supportOn: (scope: string) => boolean = () => false,
  ) {}

  /** The stored form of a source, which only the server knows. */
  storeSegments(sourceId: string, window: string): void {
    this.segments.set(sourceId, window);
  }

  storeAttachment(sourceId: string): void {
    this.attachments.add(sourceId);
  }

  /** Refuses every later proposal, as a failed quote check would. */
  refuseWith(code: string, remedy: string): void {
    this.refusal = { code, remedy };
  }

  propose(proposal: EntryProposal): Promise<ProposalResult> {
    return Promise.resolve(this.take(proposal));
  }

  private take(proposal: EntryProposal): ProposalResult {
    if (this.refusal !== null) return { outcome: "refused", ...this.refusal };
    if (this.hasSecret([proposal.body.statement, proposal.source.quote])) {
      return { outcome: "refused", code: "secret-detected", remedy: "Remove the secret and propose again." };
    }
    // A manual source is the proposer's own, whatever id it names: another's never answers `duplicate`.
    const proposer = proposal.origin.by === "agent" ? proposal.origin.grant : `extraction:${proposal.origin.job}`;
    const source = proposal.source.id.startsWith("manual:") ? `manual:${proposer}` : proposal.source.id;
    const key = JSON.stringify([proposal.scope, source, normalizedQuote(proposal.source.quote), proposal.body.kind]);
    const known = this.seen.get(key);
    if (known !== undefined) return { outcome: "duplicate", ref: known };
    this.proposals.push(proposal);
    const ref = `rule/${proposal.scope}-${String(this.proposals.length).padStart(4, "0")}@1`;
    this.seen.set(key, ref);
    if (this.supportOn(proposal.scope)) {
      this.waiting.set(ref, proposal);
      return { outcome: "waiting", ref };
    }
    return { outcome: "created", ref, status: "proposed", exception: this.exception };
  }

  async settle(ref: EntryRef, waited_hours: number): Promise<ProposalResult> {
    const proposal = this.waiting.get(ref);
    if (proposal === undefined) return { outcome: "refused", code: "not-waiting", remedy: "Only a waiting proposal can be settled." };
    return this.apply(ref, proposal, waited_hours);
  }

  isWaiting(ref: EntryRef): boolean {
    return this.waiting.has(ref);
  }

  /** The retirements asked for (D410); the fake keeps no versions, so it retires nothing. */
  readonly retirements: { scope: string; source: string; version: number; job: string }[] = [];

  retireOutdated(scope: string, source: string, version: number, job: string): number {
    this.retirements.push({ scope, source, version, job });
    return 0;
  }

  private windowOf(proposal: EntryProposal): SupportWindow {
    const { id, quote } = proposal.source;
    if (this.attachments.has(id)) return { from: "attachment" };
    const window = this.segments.get(id);
    const blind = proposal.origin.by === "agent" && !proposal.origin.can_read;
    if (window === undefined || blind || this.hasSecret([window])) return { from: "quote", window: quote };
    return { from: "segments", window };
  }

  private async apply(ref: EntryRef, proposal: EntryProposal, waitedHours: number): Promise<ProposalResult> {
    // The fake keeps no tombstones: nothing it holds can be erased while the judge waits.
    const verdict = await this.judge.judge({ ...this.windowOf(proposal), scope: proposal.scope, statement: proposal.body.statement, stillSendable: () => true });
    const effect = quoteSupportEffect(verdict, waitedHours);
    if (effect === "wait") {
      this.waiting.set(ref, proposal);
      return { outcome: "waiting", ref };
    }
    this.waiting.delete(ref);
    return { outcome: "created", ref, status: "proposed", exception: effect === "person" ? "quote-support" : this.exception };
  }
}
