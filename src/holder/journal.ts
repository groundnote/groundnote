import { createHash } from "node:crypto";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { GrantId, N, OpId, ReleaseId, ReleaseReason, Sha256, Sid, Sink } from "../sealed/statements.js";
import { HolderError } from "./config.js";
import { EventCode } from "./event-schema.js";

/**
 * The release journal of the always-on holder (docs/architecture.md §16.14 4i, §16.18 4i-1): one JSON line per decided
 * release id, each naming the SHA-256 of the line before it (`prev`, 64 zeros for the first), so a line taken out,
 * changed or moved before the last one breaks the chain and the holder does not start. The end has no anchor here
 * (S1/R1 of the 4i-1 review): a cut end, a changed last line or an emptied journal stay unseen on the holder; they need
 * the holder user's write right, and after such a loss U2/V3 hold through `reset-state`; the signed outcome of 4i-4
 * carries length and last hash, so the host sees a step back. `release` is written before the decryption and counts
 * for `max_releases` and the caps; `denied` carries the reason and the code and counts for nothing (a1 of 16.18).
 */

export const JOURNAL_FILE = "journal.jsonl";
export const JOURNAL_GENESIS = "0".repeat(64);

const Fields = {
  v: z.literal(1),
  prev: Sha256,
  release_id: ReleaseId,
  op: OpId,
  scope: ScopeName,
  sid: Sid,
  n: N,
  sink: Sink,
  /** The grant the host named; the host's word only (16.8). */
  requester: GrantId,
  blob_sha256: Sha256,
  at: Instant,
};

export const JournalLine = z.discriminatedUnion("kind", [
  z.object({ ...Fields, kind: z.literal("release") }).strict(),
  z.object({ ...Fields, kind: z.literal("denied"), reason: ReleaseReason, code: EventCode }).strict(),
]);
export type JournalLine = z.infer<typeof JournalLine>;

/** A line as its writer gives it: the chain fields come from the journal. */
export type JournalEntry = { [K in JournalLine["kind"]]: Omit<Extract<JournalLine, { kind: K }>, "v" | "prev"> }[JournalLine["kind"]];

/** Which lines to count; every given field must match, `since` counts lines at or after it. */
export interface ReleaseFilter {
  op?: string;
  scope?: string;
  sid?: string;
  since?: Date;
  /** Only `denied` lines with one of these codes. */
  codes?: ReadonlySet<string>;
}

function matching(lines: readonly JournalLine[], filter: ReleaseFilter): number {
  const since = filter.since?.getTime();
  const { codes } = filter;
  return lines.filter(
    (line) =>
      (codes === undefined || (line.kind === "denied" && codes.has(line.code))) &&
      (filter.op === undefined || line.op === filter.op) &&
      (filter.scope === undefined || line.scope === filter.scope) &&
      (filter.sid === undefined || line.sid === filter.sid) &&
      (since === undefined || Date.parse(line.at) >= since),
  ).length;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function corrupt(path: string, why: string): HolderError {
  return new HolderError("sealed-holder-state-corrupt", `${path} ${why}; the holder does not start and never starts fresh over it`);
}

/** The journal as read and appended in this process; `state.ts` is its only writer, through the serial writer. */
export class Journal {
  private readonly ids = new Set<string>();
  private readonly releases: JournalLine[] = [];
  private readonly denials: JournalLine[] = [];
  private last = JOURNAL_GENESIS;
  private lastPrev = JOURNAL_GENESIS;
  private lines = 0;

  private constructor(private readonly path: string) {}

  /** Reads the file's text; a line that does not parse, breaks the chain or repeats a release id, or a missing final newline, is corrupt. */
  static read(path: string, text: string): Journal {
    const journal = new Journal(path);
    if (text === "") return journal;
    if (!text.endsWith("\n")) throw corrupt(path, "does not end with a newline");
    for (const line of text.slice(0, -1).split("\n")) journal.take(line);
    return journal;
  }

  has(releaseId: string): boolean {
    return this.ids.has(releaseId);
  }

  /** The number of `release` lines matching `filter`. */
  releaseCount(filter: ReleaseFilter): number {
    return matching(this.releases, filter);
  }

  /** The number of `denied` lines matching `filter`: the bound of journaled denials per operation (S1 of the 4i-2 review). */
  deniedCount(filter: ReleaseFilter): number {
    return matching(this.denials, filter);
  }

  /**
   * The text of the next line for `entry`, chained to the last one and checked as `take` checks it, so a line the next
   * open would refuse is never written; nothing is taken until `take`. The chain fields come last: a `v` or `prev`
   * passed in `entry` at run time cannot replace them (S2 of the 4i-1 review).
   */
  lineFor(entry: JournalEntry): string {
    const text = JSON.stringify(JournalLine.parse({ ...entry, v: 1, prev: this.last }));
    this.checked(text);
    return text;
  }

  /** Takes one line (without its newline) as the next of the chain. */
  take(text: string): void {
    const line = this.checked(text);
    this.ids.add(line.release_id);
    if (line.kind === "release") this.releases.push(line);
    else this.denials.push(line);
    this.lastPrev = line.prev;
    this.last = sha256(text);
    this.lines += 1;
  }

  /**
   * The journal's head as the host checks it (16.18 4i-4, d8): the length in lines, the SHA-256 of the last line and that
   * line's `prev`, 64 zeros each for an empty journal.
   */
  head(): { journal_lines: number; journal_sha256: string; journal_prev: string } {
    return { journal_lines: this.lines, journal_sha256: this.last, journal_prev: this.lastPrev };
  }

  /** The line `text` holds, if it is the next of the chain; changes nothing. */
  private checked(text: string): JournalLine {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) throw corrupt(this.path, "holds a line that is not JSON");
      throw error;
    }
    const parsed = JournalLine.safeParse(value);
    if (!parsed.success) throw corrupt(this.path, "holds a line that is no journal line");
    const line = parsed.data;
    if (line.prev !== this.last) throw corrupt(this.path, "breaks its hash chain");
    if (this.ids.has(line.release_id)) throw corrupt(this.path, "names a release id twice");
    return line;
  }
}
