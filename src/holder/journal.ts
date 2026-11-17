import { createHash } from "node:crypto";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { GrantId, N, OpId, ReleaseId, ReleaseReason, Sha256, Sid, Sink } from "../sealed/statements.js";
import { HolderError } from "./config.js";
import { EventCode } from "./event-schema.js";

/**
 * The release journal of the always-on holder (docs/architecture.md §16.14 4i, §16.18 4i-1): one JSON line per decided
 * release id, each naming the SHA-256 of the line before it (`prev`, 64 zeros for the first), so a line taken out or
 * changed breaks the chain and the holder does not start. `release` is written before the decryption and counts for
 * `max_releases` and the caps; `denied` carries the reason and the code and counts for nothing (a1 of 16.18).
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

type ReleaseLine = Extract<JournalLine, { kind: "release" }>;

/** Which `release` lines to count; every given field must match, `since` counts lines at or after it. */
export interface ReleaseFilter {
  op?: string;
  scope?: string;
  sid?: string;
  since?: Date;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function corrupt(path: string, why: string): HolderError {
  return new HolderError("sealed-holder-state-corrupt", `${path} ${why}; the holder does not start and never starts fresh over it`);
}

/** The journal as read and appended in this process; `state.ts` is its only writer, through the serial writer. */
export class Journal {
  private readonly ids = new Set<string>();
  private readonly releases: ReleaseLine[] = [];
  private last = JOURNAL_GENESIS;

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
    const since = filter.since?.getTime();
    return this.releases.filter(
      (line) =>
        (filter.op === undefined || line.op === filter.op) &&
        (filter.scope === undefined || line.scope === filter.scope) &&
        (filter.sid === undefined || line.sid === filter.sid) &&
        (since === undefined || Date.parse(line.at) >= since),
    ).length;
  }

  /** The text of the next line for `entry`, chained to the last one; nothing is taken until `take`. */
  lineFor(entry: JournalEntry): string {
    return JSON.stringify(JournalLine.parse({ v: 1, prev: this.last, ...entry }));
  }

  /** Takes one line (without its newline) as the next of the chain. */
  take(text: string): void {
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
    this.ids.add(line.release_id);
    if (line.kind === "release") this.releases.push(line);
    this.last = sha256(text);
  }
}
