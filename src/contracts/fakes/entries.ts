import type { Redacted } from "../../domain/schemas.js";
import type { EntityRef, EntryRef } from "../kinds.js";
import type { EntryFilter, EntryReadPort, EntryStatePort, RenderableEntry, StateCause, StateResult } from "../ports.js";

const unversioned = (ref: EntryRef): string => ref.replace(/@\d+$/, "");

/** Records every change and refuses a state without a proven cause, the rule of docs/memory.md §3. */
export class FakeEntryStatePort implements EntryStatePort {
  readonly changes: { scope: string; ref: EntryRef; state: string; cause: StateCause | null }[] = [];
  private readonly handedOff = new Set<string>();

  private isProven(scope: string, ref: EntryRef, cause: StateCause): boolean {
    if (cause.by === "source") return cause.quote.trim().length > 0;
    return cause.by !== "event" || this.handedOff.has(`${scope} ${unversioned(ref)}`);
  }

  private record(scope: string, ref: EntryRef, state: string, cause: StateCause | null): Promise<StateResult> {
    if (cause !== null && !this.isProven(scope, ref, cause)) return Promise.resolve({ outcome: "refused", code: "cause-unproven" });
    const last = this.changes.findLast((change) => change.scope === scope && change.ref === ref);
    if (last?.state === state) return Promise.resolve({ outcome: "unchanged", ref });
    this.changes.push({ scope, ref, state, cause });
    return Promise.resolve({ outcome: "changed", ref });
  }

  setCommitmentState(scope: string, commitment: EntryRef, state: "open" | "done" | "dropped", cause: StateCause): Promise<StateResult> {
    return this.record(scope, commitment, state, cause);
  }

  setQuestionState(scope: string, question: EntryRef, state: "open" | "dropped", cause: StateCause): Promise<StateResult> {
    return this.record(scope, question, state, cause);
  }

  answerQuestion(scope: string, question: EntryRef, answeredBy: EntryRef, cause: StateCause): Promise<StateResult> {
    return this.record(scope, question, `answered:${answeredBy}`, cause);
  }

  markHandedOff(scope: string, commitment: EntryRef, mark: { system: string; ref: string }): Promise<StateResult> {
    this.handedOff.add(`${scope} ${unversioned(commitment)}`);
    return this.record(scope, commitment, `handed-off:${mark.system}:${mark.ref}`, null);
  }
}

/** What the fake needs beside an entry to answer a filter. */
export interface FakeEntryFacts {
  entities?: readonly EntityRef[];
  state?: string;
  handedOff?: boolean;
  /** A proposal the default view holds for a person (architecture.md §17.2). */
  held?: boolean;
}

/** Entries in memory, with every filter of `EntryFilter`; a scope sees only its own. */
export class FakeEntryReadPort implements EntryReadPort {
  private readonly entries: FakeEntryRow[] = [];
  private readonly redacted = new Map<string, Redacted>();

  add(scope: string, entry: RenderableEntry, facts: FakeEntryFacts = {}): void {
    this.entries.push({ scope, entry, facts });
  }

  /** The entry leaves every list and `get` answers the tombstone. */
  redact(scope: string, ref: EntryRef, shape: Redacted): void {
    this.redacted.set(`${scope} ${unversioned(ref)}`, shape);
  }

  private matches(filter: EntryFilter, item: FakeEntryRow): boolean {
    const { line } = item.entry;
    if (item.scope !== filter.scope || this.redacted.has(`${item.scope} ${unversioned(line.ref)}`)) return false;
    if (!filter.includeProposed && line.origin === "proposed") return false;
    if (filter.defaultView === true && item.facts.held === true) return false;
    if (filter.kinds !== undefined && !filter.kinds.includes(line.kind)) return false;
    if (filter.entity !== undefined && item.facts.entities?.includes(filter.entity) !== true) return false;
    if (filter.states !== undefined && (item.facts.state === undefined || !filter.states.includes(item.facts.state))) return false;
    if (filter.handoffPending === true && !(line.kind === "commitment" && item.facts.state === "open" && item.facts.handedOff !== true && line.origin !== "proposed")) return false;
    const day = line.said_at.slice(0, 10);
    if (filter.from !== undefined && day < filter.from) return false;
    return filter.to === undefined || day <= filter.to;
  }

  list(filter: EntryFilter): Promise<readonly RenderableEntry[]> {
    return Promise.resolve(this.entries.filter((item) => this.matches(filter, item)).map((item) => item.entry).slice(0, filter.limit));
  }

  get(scope: string, ref: EntryRef): Promise<RenderableEntry | Redacted | null> {
    const tombstone = this.redacted.get(`${scope} ${unversioned(ref)}`);
    if (tombstone !== undefined) return Promise.resolve(tombstone);
    const hit = this.entries.find((item) => item.scope === scope && item.entry.line.ref === ref);
    return Promise.resolve(hit?.entry ?? null);
  }
}

interface FakeEntryRow {
  scope: string;
  entry: RenderableEntry;
  facts: FakeEntryFacts;
}
