import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { Instant } from "../domain/schemas.js";
import { appendSynced, writeAtomically } from "../sealed/atomic-file.js";
import { parseSignedStatement, type VerifiedEpoch } from "../sealed/chain.js";
import { openPinStore, PinStoreError, type PinStore } from "../sealed/pin-store.js";
import { N, Sha256, Sid, StateId } from "../sealed/statements.js";
import { ScopeName } from "../config/scope-name.js";
import { HolderError } from "./config.js";
import { holderEvent, SPOOL_FILE } from "./event-schema.js";
import { Journal, JOURNAL_FILE, type JournalEntry } from "./journal.js";
import { takeStateLock, type Host, type StateLock } from "./lock.js";

/**
 * The durable state of the always-on holder in `state_dir` (docs/architecture.md §16.14 4d-2, B2, U1, U5, V2). Core
 * files of layout 1: `state.json` (written last at a fresh start, so it names the layout the start wrote),
 * `pins/` (the D424 pin store per scope and tier), `revocations.jsonl`, `lists/`, `hash-pins.json`, `highest-n.json`,
 * `confirm-at.json`, `date-pins.json` (4e-1b, written by the verification of 4e-2), `journal.jsonl` (4i, `journal.ts`).
 * Besides them `manifest.json` (16.16
 * 4f-1e-2), no core file: only a start with `integrity_gate` makes it, so a holder without the switch writes nothing.
 * Besides them `stop.d/` (outside the lock, `stop.ts`), `spool/` (events not yet sent) and `lock`.
 * One `run` holds `lock`; every write passes one serial queue.
 */

export const CORE_FILES = ["state.json", "pins", "revocations.jsonl", "lists", "hash-pins.json", "highest-n.json", "confirm-at.json", "date-pins.json", JOURNAL_FILE] as const;
export type CoreFile = (typeof CORE_FILES)[number];
/**
 * The layout 4e-2 left (16.16 "4i's layout"): the only one a start raises, by an empty journal under the lock, since
 * nothing was journaled before 4i (16.14 4d-2, V2). Every other layout stays corrupt.
 */
const LAYOUT_BEFORE_JOURNAL: readonly CoreFile[] = CORE_FILES.filter((file) => file !== JOURNAL_FILE);
const CORE_DIRS: ReadonlySet<CoreFile> = new Set(["pins", "lists"]);
export const STATE_FILE = "state.json";
export const LOCK_FILE = "lock";
export const STOP_DIR = "stop.d";
export const SPOOL_DIR = "spool";

export const StateFile = z
  .object({ v: z.literal(1), state_id: StateId, created_at: Instant, fresh: z.boolean(), layout: z.array(z.enum(CORE_FILES)).min(1) })
  .strict();
export type StateFile = z.infer<typeof StateFile>;

/** A `SealedDates` that passed every check, as (scope, sid, `n`) → SHA-256 of its signed bytes (16.14 4e-1b, S4). */
export const DatePin = z.object({ scope: ScopeName, sid: Sid, n: N, sha256: Sha256 }).strict();
export type DatePin = z.infer<typeof DatePin>;
const DatePins = z.object({ v: z.literal(1), pins: z.array(DatePin) }).strict();
const DATE_PINS_FILE = "date-pins.json";

/** The last accepted integrity manifest (16.16 4f-1e): written only at `ok`, before the acceptance counts. */
export const AcceptedManifest = z.object({ seq: z.number().int().min(1), sha256: Sha256, at: Instant }).strict();
export type AcceptedManifest = z.infer<typeof AcceptedManifest>;
const MANIFEST_FILE = "manifest.json";
/**
 * `since`: where the 2 hours of b8 count from, the last `ok` or the start that turned the gate on; `seen_at`: the last
 * time a process with the gate on wrote it, so a gap tells that the gate was off in between; `after_fresh`: no manifest
 * was accepted since the file was made, a fresh state or `reset-state`, so the next acceptance has no lower bound (b2,
 * S15) (16.16 4f-1e-2); `overdue_alarm_at`: the last alarm `overdue` for this `since`, null when none, so a restart loop
 * raises it at most once an hour (4f-1e-2b-1).
 */
const IntegrityTimes = { since: Instant, seen_at: Instant, after_fresh: z.boolean(), overdue_alarm_at: Instant.nullable() };
const ManifestFile = z.union([
  z.object({ v: z.literal(1), seq: z.null(), sha256: z.null(), at: z.null(), ...IntegrityTimes }).strict(),
  AcceptedManifest.extend({ v: z.literal(1), ...IntegrityTimes }).strict(),
]);

/** What `manifest.json` holds; null while no start with `integrity_gate` made it. */
export interface IntegrityRecord {
  manifest: AcceptedManifest | null;
  since: string;
  seen_at: string;
  after_fresh: boolean;
  overdue_alarm_at: string | null;
}

function readIntegrity(dir: string): IntegrityRecord | null {
  const path = join(dir, MANIFEST_FILE);
  const stat = statOrNull(path, lstatSync);
  if (stat === null) return null;
  if (!stat.isFile()) throw corrupt(path, "is no file");
  const parsed = ManifestFile.safeParse(readJson(path));
  if (!parsed.success) throw corrupt(path, "does not parse");
  const { seq, sha256, at, since, seen_at, after_fresh, overdue_alarm_at } = parsed.data;
  return { manifest: seq === null ? null : { seq, sha256, at }, since, seen_at, after_fresh, overdue_alarm_at };
}

/** `manifest.json` from a record; the parse keeps every write in the form a start reads. */
function writeIntegrityFile(dir: string, record: IntegrityRecord): void {
  const { manifest, since, seen_at, after_fresh, overdue_alarm_at } = record;
  const file = ManifestFile.parse({ v: 1, ...(manifest ?? { seq: null, sha256: null, at: null }), since, seen_at, after_fresh, overdue_alarm_at });
  writeAtomically(dir, MANIFEST_FILE, `${JSON.stringify(file)}\n`);
}

/**
 * A fresh state or `reset-state` empties a `manifest.json` that is there (R2 of the review of 4f-1e-2a, decided by the
 * orchestrator, 2026-11-15): no lower bound and `after_fresh`, the times of b8 kept; without one nothing is written.
 */
function emptyIntegrity(dir: string): IntegrityRecord | null {
  const record = readIntegrity(dir);
  if (record === null) return null;
  const empty = { ...record, manifest: null, after_fresh: true };
  writeIntegrityFile(dir, empty);
  return empty;
}

/** 16.6: the first blob hash a valid signer's `SealedConfirm` named for (scope, sid, `n`). */
export const HashPin = z.object({ scope: ScopeName, sid: Sid, n: N, sha256: Sha256 }).strict();
export type HashPin = z.infer<typeof HashPin>;
const HashPins = z.object({ v: z.literal(1), pins: z.array(HashPin) }).strict();
/** 16.6 rollback: the highest confirmed `n` seen per (scope, sid). */
export const HighestN = z.object({ scope: ScopeName, sid: Sid, n: N }).strict();
export type HighestN = z.infer<typeof HighestN>;
const HighestNs = z.object({ v: z.literal(1), highest: z.array(HighestN) }).strict();
/** 16.6: the greatest confirmation `at` seen per (scope, sid, `n`). */
export const ConfirmAt = z.object({ scope: ScopeName, sid: Sid, n: N, at: Instant }).strict();
export type ConfirmAt = z.infer<typeof ConfirmAt>;
const ConfirmAts = z.object({ v: z.literal(1), confirm_at: z.array(ConfirmAt) }).strict();
const HASH_PINS_FILE = "hash-pins.json";
const HIGHEST_N_FILE = "highest-n.json";
const CONFIRM_AT_FILE = "confirm-at.json";

/** The empty form of every JSON core file; the start only checks that they parse. Writers: `date-pins.json` 4e-2, the rest 4i. */
const JSON_CORE = {
  [HASH_PINS_FILE]: { schema: HashPins, empty: { v: 1, pins: [] } },
  [HIGHEST_N_FILE]: { schema: HighestNs, empty: { v: 1, highest: [] } },
  [CONFIRM_AT_FILE]: { schema: ConfirmAts, empty: { v: 1, confirm_at: [] } },
  [DATE_PINS_FILE]: { schema: DatePins, empty: { v: 1, pins: [] } },
} as const;
/** A signed statement as the holder keeps it: its exact text and the armored signature (16.8: "as signed"). */
export const SignedLine = z.object({ statement: z.string().min(2), signature: z.string().min(1) }).strict();
export type SignedLine = z.infer<typeof SignedLine>;

function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function statOrNull(path: string, statOf: (path: string) => Stats): Stats | null {
  try {
    return statOf(path);
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return null;
    throw error;
  }
}

export interface RightsCheck {
  /** The holder user; the start refuses anything another user owns (T5, U7). */
  uid: number;
  /** `lstatSync`; a test passes one that reports another owner, since a test cannot chown to root. */
  statOf?: (path: string) => Stats;
  /** `lstatSync` for the levels above `state_dir`; a test passes another owner, since a test cannot chown. */
  parentStatOf?: (path: string) => Stats;
}

function ancestors(path: string): string[] {
  const out: string[] = [];
  for (let level = path; ; level = dirname(level)) {
    out.push(level);
    if (dirname(level) === level) return out;
  }
}

/**
 * Every level above `state_dir` up to the root (S8 of the 4d-2 review), as written and as resolved: a symlink on the
 * way belongs to the holder user or root; every directory belongs to one of them and is not writable by group or
 * others unless the sticky bit keeps them from renaming what is not theirs (as `/tmp`). Otherwise another user could
 * swap a directory on the way between two starts. `openPinStore` checks only its own levels, so this goes further.
 */
export function checkParent(dir: string, rights: RightsCheck): void {
  const statOf = rights.parentStatOf ?? lstatSync;
  const trusted = (uid: number): boolean => uid === rights.uid || uid === 0;
  for (const level of ancestors(dirname(dir))) {
    const stat = statOf(level);
    if (stat.isSymbolicLink() && !trusted(stat.uid)) throw new HolderError("sealed-holder-state-permissions", `${level} is a symlink of another user (uid ${String(stat.uid)})`);
  }
  for (const level of ancestors(realpathSync(dirname(dir)))) {
    const stat = statOf(level);
    if (!stat.isDirectory()) throw new HolderError("sealed-holder-state-permissions", `${level} is no directory`);
    if (!trusted(stat.uid)) throw new HolderError("sealed-holder-state-permissions", `${level} is owned by another user (uid ${String(stat.uid)})`);
    if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) throw new HolderError("sealed-holder-state-permissions", `${level} is writable by group or others without the sticky bit (chmod go-w)`);
  }
}

/**
 * `state_dir` and everything in it: no symlink, owned by the holder user, directories 0700 and files 0600 at most, as
 * for the data directory (T5). A stop file written as root fails here (U7): fail-closed until root removes it.
 */
export function checkStateRights(dir: string, rights: RightsCheck): void {
  const statOf = rights.statOf ?? lstatSync;
  const visit = (path: string): void => {
    const stat = statOf(path);
    const isDir = stat.isDirectory();
    if (!isDir && !stat.isFile()) throw new HolderError("sealed-holder-state-permissions", `${path} is neither a directory nor a regular file`);
    if (stat.uid !== rights.uid) throw new HolderError("sealed-holder-state-permissions", `${path} is owned by another user (uid ${String(stat.uid)})`);
    if ((stat.mode & 0o077) !== 0) throw new HolderError("sealed-holder-state-permissions", `${path} is open to group or others (chmod ${isDir ? "700" : "600"})`);
    if (isDir) for (const name of readdirSync(path)) visit(join(path, name));
  };
  visit(dir);
}

/** One queue for every write of the state (R13): a task starts when the one before it ended, whatever its outcome. */
export class SerialWriter {
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  /**
   * Every task queued, also one queued before `close`, runs only while the writer is open: after `release` nothing
   * writes into `state_dir` without the lock (S9/R7 of the 4d-2 review), a late task fails with
   * `sealed-holder-state-released`.
   */
  run<T>(task: () => T | Promise<T>): Promise<T> {
    const next = this.tail.then(() => {
      if (this.closed) throw new HolderError("sealed-holder-state-released", "the state was released; nothing is written without its lock");
      return task();
    });
    // The queue goes on after a failed task; the failure itself reaches the caller through `next`.
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  close(): void {
    this.closed = true;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new HolderError("sealed-holder-state-corrupt", `${path} is not JSON`);
    throw error;
  }
}

function corrupt(path: string, why: string): HolderError {
  return new HolderError("sealed-holder-state-corrupt", `${path} ${why}; the holder does not start and never starts fresh over it`);
}

function readStateFile(dir: string): StateFile {
  const path = join(dir, STATE_FILE);
  if (statOrNull(path, lstatSync) === null) throw corrupt(path, "is missing while other core files are there");
  const parsed = StateFile.safeParse(readJson(path));
  if (!parsed.success) throw corrupt(path, "is no state file");
  if (!sameLayout(parsed.data.layout, CORE_FILES) && !sameLayout(parsed.data.layout, LAYOUT_BEFORE_JOURNAL)) throw corrupt(path, "names a layout this version does not know");
  return parsed.data;
}

function sameLayout(layout: readonly CoreFile[], known: readonly CoreFile[]): boolean {
  const named = new Set(layout);
  return named.size === layout.length && named.size === known.length && known.every((file) => named.has(file));
}

function checkLines(path: string): void {
  const text = readFileSync(path, "utf8");
  if (text === "") return;
  if (!text.endsWith("\n")) throw corrupt(path, "does not end with a newline");
  for (const line of text.slice(0, -1).split("\n")) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) throw corrupt(path, "holds a line that is not JSON");
      throw error;
    }
    const signed = SignedLine.safeParse(value);
    if (!signed.success) throw corrupt(path, "holds a line that is no signed statement");
    // Checked here, under the open, so `run` never meets such a line after its heartbeat and lock are in place (4h, R7).
    if (!parseSignedStatement("groundnote-sealed-revoke", Buffer.from(signed.data.statement, "utf8")).ok) throw corrupt(path, "holds a line that is no SealedRevoke");
  }
}

function checkPins(dir: string, instance: string): void {
  const root = join(dir, "pins");
  const instanceDir = join(root, instance);
  if (statOrNull(instanceDir, lstatSync) === null) return;
  for (const scope of readdirSync(instanceDir)) {
    try {
      const store = openPinStore({ root, instance, scope, create: false });
      store.history("strict");
      store.history("standard");
    } catch (error) {
      if (error instanceof PinStoreError) throw corrupt(join(instanceDir, scope), `holds no readable pin store (${error.code})`);
      throw error;
    }
  }
}

/** Every core file of the layout is there and parses (U5); a missing one is corrupt, never a reason to start fresh. */
function checkLayout(dir: string, instance: string): StateFile {
  const state = readStateFile(dir);
  for (const file of state.layout) {
    const path = join(dir, file);
    const stat = statOrNull(path, lstatSync);
    if (stat === null) throw corrupt(path, "is missing");
    if (CORE_DIRS.has(file) !== stat.isDirectory()) throw corrupt(path, CORE_DIRS.has(file) ? "is no directory" : "is no file");
  }
  for (const [file, { schema }] of Object.entries(JSON_CORE)) if (!schema.safeParse(readJson(join(dir, file))).success) throw corrupt(join(dir, file), "does not parse");
  checkLines(join(dir, "revocations.jsonl"));
  for (const name of readdirSync(join(dir, "lists"))) {
    if (name.startsWith(".")) continue;
    if (!SignedLine.safeParse(readJson(join(dir, "lists", name))).success) throw corrupt(join(dir, "lists", name), "is no signed list");
  }
  checkPins(dir, instance);
  return state;
}

/**
 * The layout of 4e-2 gets an empty `journal.jsonl`, then `state.json` names the raised layout, each synced, under the
 * lock (16.14 4d-2). A journal already there beside the old layout is taken only empty: a start cut between the two
 * writes; one that holds a line was never written by a holder of that layout, so it is corrupt.
 */
function raiseLayout(dir: string, state: StateFile): StateFile {
  if (sameLayout(state.layout, CORE_FILES)) return state;
  const path = join(dir, JOURNAL_FILE);
  const stat = statOrNull(path, lstatSync);
  if (stat !== null && (!stat.isFile() || readFileSync(path, "utf8") !== "")) throw corrupt(path, "is there beside a layout without a journal");
  if (stat === null) writeAtomically(dir, JOURNAL_FILE, "");
  const raised = StateFile.parse({ ...state, layout: [...CORE_FILES] });
  writeAtomically(dir, STATE_FILE, `${JSON.stringify(raised)}\n`);
  return raised;
}

function readJournal(dir: string): Journal {
  const path = join(dir, JOURNAL_FILE);
  return Journal.read(path, readFileSync(path, "utf8"));
}

export function newStateFile(now: Date): StateFile {
  return { v: 1, state_id: randomBytes(16).toString("hex"), created_at: now.toISOString(), fresh: true, layout: [...CORE_FILES] };
}

/**
 * Spools the event `sealed-holder-fresh` in the step that makes a fresh state (a fresh start, `reset-state`), so it is
 * as durable as the state and `run` sends it, whichever command made the state (S3 of the 4d-2 review).
 */
export function spoolFresh(dir: string, from: { instance: string; holder: string; now: Date }): void {
  spoolEvent(dir, "sealed-holder-fresh", from);
}

/** Spools one event under the lock, for `run` to send; used where no notifier runs (a fresh state, a cleared lock). */
function spoolEvent(dir: string, code: string, from: { instance: string; holder: string; now: Date }): void {
  const spool = join(dir, SPOOL_DIR);
  if (statOrNull(spool, lstatSync) === null) mkdirSync(spool, { mode: 0o700 });
  appendSpoolLine(spool, SPOOL_FILE, JSON.stringify(holderEvent({ code }, { instance: from.instance, holder: from.holder, at: from.now })));
}

/**
 * A fresh start (V2): every core file empty, then the event, `state.json` last, each written to a temporary file and
 * renamed (`writeAtomically`), so a second start finds the whole layout and every fresh state has its event. A start
 * cut before `state.json` is in place leaves only empty core files, which the next start completes as fresh.
 */
function writeFresh(input: OpenStateInput): StateFile {
  const dir = input.dir;
  for (const file of CORE_DIRS) if (statOrNull(join(dir, file), lstatSync) === null) mkdirSync(join(dir, file), { mode: 0o700 });
  for (const [file, { empty }] of Object.entries(JSON_CORE)) writeAtomically(dir, file, `${JSON.stringify(empty)}\n`);
  writeAtomically(dir, "revocations.jsonl", "");
  writeAtomically(dir, JOURNAL_FILE, "");
  emptyIntegrity(dir);
  spoolFresh(dir, input);
  const state = newStateFile(input.now);
  writeAtomically(dir, STATE_FILE, `${JSON.stringify(state)}\n`);
  return state;
}

function isEmptyCore(dir: string, file: CoreFile): boolean {
  const path = join(dir, file);
  if (CORE_DIRS.has(file)) return lstatSync(path).isDirectory() && readdirSync(path).every((name) => name.startsWith("."));
  if (!lstatSync(path).isFile()) return false;
  const text = readFileSync(path, "utf8");
  if (file === "revocations.jsonl" || file === JOURNAL_FILE) return text === "";
  const empty = Object.entries(JSON_CORE).find(([name]) => name === file)?.[1].empty;
  return empty !== undefined && text === `${JSON.stringify(empty)}\n`;
}

/**
 * Fresh: none of the core files, or a fresh start cut before `state.json` was in place, whose core files are all in
 * their empty form, so nothing is lost by starting fresh. Anything else without `state.json` is corrupt (U5).
 */
function startsFresh(dir: string): boolean {
  const present = CORE_FILES.filter((file) => statOrNull(join(dir, file), lstatSync) !== null);
  if (present.length === 0) return true;
  return !present.includes(STATE_FILE) && present.every((file) => isEmptyCore(dir, file));
}

/** What one release writes before its decryption (16.18 4i-3); `datePin` only for a statement not pinned before. */
export interface ReleaseCommit {
  hashPin: HashPin;
  /** The pinned hash the served chain of maps leads from to `hashPin.sha256`, so the pin follows it (16.19 4j-2); else null. */
  hashPinFrom: string | null;
  highestN: HighestN;
  confirmAt: ConfirmAt;
  datePin: DatePin | null;
  line: Extract<JournalEntry, { kind: "release" }>;
}

export interface OpenedState {
  readonly dir: string;
  readonly started: "fresh" | "existing";
  /** The lock of an earlier boot this open cleared (event `sealed-holder-lock-cleared`), or null. */
  readonly lockCleared: StateLock | null;
  /** The state as last written; `setState` replaces it. */
  current(): StateFile;
  readonly writer: SerialWriter;
  /** Scopes with pins in `state_dir`: the scopes the holder serves (16.14 4d-2). */
  servedScopes(): string[];
  pinStore(scope: string): PinStore;
  /** Pins `epoch` in `scope` through the serial writer. */
  pin(scope: string, epoch: VerifiedEpoch): Promise<ReturnType<PinStore["pin"]>>;
  setState(next: StateFile): Promise<void>;
  /** The date pins as last written (4e-1b). */
  datePins(): readonly DatePin[];
  /** Adds a date pin through the serial writer, durable when the promise resolves; a version pinned already is kept as it is. */
  pinDates(pin: DatePin): Promise<void>;
  /** The hash pins as last written (16.6). */
  hashPins(): readonly HashPin[];
  /**
   * Writes a hash pin through the serial writer, durable when the promise resolves. A version not pinned is pinned to
   * `pin.sha256`, whatever `from` says; one pinned to `pin.sha256` already is kept; one pinned to another hash follows
   * to `pin.sha256` only when `from` is exactly that pinned hash (a re-seal whose caller checked the chain from it,
   * 16.19 4j-3), and otherwise throws `sealed-hash-pin-conflict` and writes nothing.
   */
  pinHash(pin: HashPin, from?: string): Promise<void>;
  /** The highest confirmed `n` per (scope, sid) as last written (16.6 rollback). */
  highestN(): readonly HighestN[];
  /** Raises the highest `n` of (scope, sid) through the serial writer; a lower or equal one changes nothing. */
  raiseHighestN(highest: HighestN): Promise<void>;
  /** The greatest confirmation `at` per (scope, sid, `n`) as last written (16.6). */
  confirmAt(): readonly ConfirmAt[];
  /** Raises the confirmation `at` of (scope, sid, `n`) through the serial writer; an earlier or equal one changes nothing. */
  raiseConfirmAt(confirm: ConfirmAt): Promise<void>;
  /** The release journal as last written (4i). */
  journal(): Pick<Journal, "has" | "releaseCount" | "deniedCount" | "head">;
  /**
   * Appends `entry` to the journal through the serial writer, synced when the promise resolves; false, and nothing
   * written, when its release id is journaled already, so one id is never decided twice (16.17 4g-3).
   */
  appendJournal(entry: JournalEntry): Promise<boolean>;
  /**
   * A release's state changes and its `release` line in one turn of the writer (16.18 4i-3): a release id journaled
   * already writes nothing (`journaled` false); then `guard`, whose answer other than null writes nothing and is
   * returned; then hash pin, highest `n`, confirmation `at` and a new date pin, each synced, and the line last, synced.
   */
  commitRelease<G>(commit: ReleaseCommit, guard: () => G | null): Promise<{ guarded: G } | { journaled: boolean }>;
  /** `manifest.json` as last written, or null while no start with `integrity_gate` made it. */
  integrity(): IntegrityRecord | null;
  /** Writes `manifest.json` through the serial writer, durable when the promise resolves, before an acceptance counts. */
  writeIntegrity(record: IntegrityRecord): Promise<void>;
  /** Empties `manifest.json` where it is there, for `reset-state`; without one it writes nothing. True where it was there. */
  emptyIntegrity(): Promise<boolean>;
  /** Appends a line to `spool/<name>` through the serial writer. */
  appendSpool(name: string, line: string): Promise<void>;
  /** Replaces `spool/<name>` through the serial writer. */
  rewriteSpool(name: string, lines: readonly string[]): Promise<void>;
  /** Closes the serial writer, then frees the lock; a write queued later fails with `sealed-holder-state-released`. */
  release(): void;
}

export interface OpenStateInput extends RightsCheck {
  dir: string;
  instance: string;
  /** The holder id, for the event of a fresh state. */
  holder: string;
  now: Date;
  /** This machine as the lock names it, `holderHost` of `lock.ts`; a test names an invented one. */
  host: Host;
}

type ReleaseRecords = Pick<OpenedState, "hashPins" | "pinHash" | "highestN" | "raiseHighestN" | "confirmAt" | "raiseConfirmAt" | "journal" | "appendJournal">;

/** The writes of `ReleaseRecords` without the writer, for a caller already inside one of its turns. */
interface InTurn {
  pinHash(pin: HashPin, from: string | null): void;
  raiseHighestN(highest: HighestN): void;
  raiseConfirmAt(confirm: ConfirmAt): void;
  appendJournal(entry: JournalEntry): boolean;
}

const sameVersion = (a: HashPin | ConfirmAt, b: HashPin | ConfirmAt): boolean => a.scope === b.scope && a.sid === b.sid && a.n === b.n;

/**
 * The state of the releases of 4i: hash pins, highest `n`, confirmation `at` and the journal, read at the open (parsed by
 * `checkLayout` or written empty just before) and written through `writer`, each file atomically and synced.
 */
function releaseRecords(dir: string, writer: SerialWriter): { records: ReleaseRecords; inTurn: InTurn } {
  let hashPins = HashPins.parse(readJson(join(dir, HASH_PINS_FILE))).pins;
  let highest = HighestNs.parse(readJson(join(dir, HIGHEST_N_FILE))).highest;
  let confirmAt = ConfirmAts.parse(readJson(join(dir, CONFIRM_AT_FILE))).confirm_at;
  const journal = readJournal(dir);
  // Set by an append that failed after its check: the file may hold part of a line the memory lacks (S3 of the 4i-1 review).
  let journalBroken = false;
  const inTurn: InTurn = {
    pinHash: (pin, from) => {
      const known = hashPins.find((other) => sameVersion(other, pin));
      // Another hash for a pinned version is never stored or passed over, unless the caller checked a chain of maps from
      // exactly the pinned hash (`from`, 16.19 4j-2): the caller of 4i-3 compared first, so reaching here with another
      // one is a fault that ends the release before its journal line (S4 of the 4i-1 review).
      if (known !== undefined && known.sha256 !== pin.sha256 && known.sha256 !== from) throw new HolderError("sealed-hash-pin-conflict", `${pin.scope}/${pin.sid}@${String(pin.n)} is pinned to another blob hash`);
      if (known?.sha256 === pin.sha256) return;
      const next = [...hashPins.filter((other) => other !== known), HashPin.parse(pin)];
      writeAtomically(dir, HASH_PINS_FILE, `${JSON.stringify({ v: 1, pins: next })}\n`);
      hashPins = next;
    },
    raiseHighestN: (entry) => {
      const known = highest.find((other) => other.scope === entry.scope && other.sid === entry.sid);
      if (known !== undefined && known.n >= entry.n) return;
      const next = [...highest.filter((other) => other !== known), HighestN.parse(entry)];
      writeAtomically(dir, HIGHEST_N_FILE, `${JSON.stringify({ v: 1, highest: next })}\n`);
      highest = next;
    },
    raiseConfirmAt: (entry) => {
      const known = confirmAt.find((other) => sameVersion(other, entry));
      if (known !== undefined && Date.parse(known.at) >= Date.parse(entry.at)) return;
      const next = [...confirmAt.filter((other) => other !== known), ConfirmAt.parse(entry)];
      writeAtomically(dir, CONFIRM_AT_FILE, `${JSON.stringify({ v: 1, confirm_at: next })}\n`);
      confirmAt = next;
    },
    appendJournal: (entry) => {
      if (journalBroken) throw new HolderError("sealed-holder-journal-broken", "an earlier append to the journal failed; nothing is journaled until the holder starts again");
      if (journal.has(entry.release_id)) return false;
      const line = journal.lineFor(entry);
      try {
        appendSynced(dir, JOURNAL_FILE, line);
      } catch (error) {
        journalBroken = true;
        throw error;
      }
      journal.take(line);
      return true;
    },
  };
  const records: ReleaseRecords = {
    hashPins: () => hashPins,
    pinHash: (pin, from) =>
      writer.run(() => {
        inTurn.pinHash(pin, from ?? null);
      }),
    highestN: () => highest,
    raiseHighestN: (entry) =>
      writer.run(() => {
        inTurn.raiseHighestN(entry);
      }),
    confirmAt: () => confirmAt,
    raiseConfirmAt: (entry) =>
      writer.run(() => {
        inTurn.raiseConfirmAt(entry);
      }),
    journal: () => journal,
    appendJournal: (entry) => writer.run(() => inTurn.appendJournal(entry)),
  };
  return { records, inTurn };
}

/**
 * Opens `state_dir` for one process: the rights, the lock (`sealed-holder-state-busy` while another holds it), then a
 * fresh start for a directory with none of the core files, or the check of the layout; a missing `state_dir` is made
 * (0700), its parent must exist.
 */
export function openState(input: OpenStateInput): OpenedState {
  checkParent(input.dir, input);
  if (statOrNull(input.dir, lstatSync) === null) mkdirSync(input.dir, { mode: 0o700 });
  checkStateRights(input.dir, input);
  const lock = takeStateLock(join(input.dir, LOCK_FILE), input.host);
  const release = lock.release;
  try {
    if (lock.cleared !== null) spoolEvent(input.dir, "sealed-holder-lock-cleared", input);
    const started = startsFresh(input.dir) ? "fresh" : "existing";
    let state = started === "fresh" ? writeFresh(input) : raiseLayout(input.dir, checkLayout(input.dir, input.instance));
    const writer = new SerialWriter();
    const { records, inTurn } = releaseRecords(input.dir, writer);
    const pinRoot = join(input.dir, "pins");
    const spoolDir = join(input.dir, SPOOL_DIR);
    const ensureSpool = (): void => {
      if (statOrNull(spoolDir, lstatSync) === null) mkdirSync(spoolDir, { mode: 0o700 });
    };
    const pinStore = (scope: string): PinStore => openPinStore({ root: pinRoot, instance: input.instance, scope, create: false });
    // Parsed by `checkLayout` or written empty by `writeFresh` just before.
    let datePins = DatePins.parse(readJson(join(input.dir, DATE_PINS_FILE))).pins;
    const pinDatesInTurn = (pin: DatePin): void => {
      if (datePins.some((known) => known.scope === pin.scope && known.sid === pin.sid && known.n === pin.n)) return;
      const next = [...datePins, DatePin.parse(pin)];
      writeAtomically(input.dir, DATE_PINS_FILE, `${JSON.stringify({ v: 1, pins: next })}\n`);
      datePins = next;
    };
    let integrity = readIntegrity(input.dir);
    return {
      dir: input.dir,
      started,
      lockCleared: lock.cleared,
      writer,
      current: () => state,
      servedScopes: () => {
        const instanceDir = join(pinRoot, input.instance);
        if (statOrNull(instanceDir, lstatSync) === null) return [];
        return readdirSync(instanceDir)
          .filter((scope) => {
            const pinned = pinStore(scope).pinned();
            return pinned.strict !== undefined || pinned.standard !== undefined;
          })
          .sort();
      },
      pinStore,
      ...records,
      pin: (scope, epoch) => writer.run(() => openPinStore({ root: pinRoot, instance: input.instance, scope, create: true }).pin(epoch)),
      setState: (next) =>
        writer.run(() => {
          writeAtomically(input.dir, STATE_FILE, `${JSON.stringify(StateFile.parse(next))}\n`);
          state = next;
        }),
      datePins: () => datePins,
      pinDates: (pin) =>
        writer.run(() => {
          pinDatesInTurn(pin);
        }),
      commitRelease: (commit, guard) =>
        writer.run(() => {
          if (records.journal().has(commit.line.release_id)) return { journaled: false };
          const guarded = guard();
          if (guarded !== null) return { guarded };
          inTurn.pinHash(commit.hashPin, commit.hashPinFrom);
          inTurn.raiseHighestN(commit.highestN);
          inTurn.raiseConfirmAt(commit.confirmAt);
          if (commit.datePin !== null) pinDatesInTurn(commit.datePin);
          return { journaled: inTurn.appendJournal(commit.line) };
        }),
      integrity: () => integrity,
      writeIntegrity: (record) =>
        writer.run(() => {
          writeIntegrityFile(input.dir, record);
          integrity = { ...record, manifest: record.manifest === null ? null : AcceptedManifest.parse(record.manifest) };
        }),
      emptyIntegrity: () =>
        writer.run(() => {
          integrity = emptyIntegrity(input.dir);
          return integrity !== null;
        }),
      appendSpool: (name, line) =>
        writer.run(() => {
          ensureSpool();
          appendSpoolLine(spoolDir, name, line);
        }),
      rewriteSpool: (name, lines) =>
        writer.run(() => {
          ensureSpool();
          writeAtomically(spoolDir, name, lines.map((line) => `${line}\n`).join(""));
        }),
      release: () => {
        writer.close();
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Ends a last line a crash cut before its newline (R1/S2 of the #411 review), so the next line is appended as a line of
 * its own instead of merging with the cut one: the cut line stays as it is and its reader handles it as broken, and the
 * new line stays readable.
 */
function closeOpenLine(dir: string, name: string): void {
  const path = join(dir, name);
  const stat = statOrNull(path, lstatSync);
  if (stat === null || stat.size === 0) return;
  const last = Buffer.alloc(1);
  const fd = openSync(path, "r");
  try {
    readSync(fd, last, 0, 1, stat.size - 1);
  } finally {
    closeSync(fd);
  }
  if (last[0] !== 0x0a) appendSynced(dir, name, "");
}

/** Every append to a spool of the holder goes through here, so none merges with a line a crash cut (R1, R7 of the #413 review). */
function appendSpoolLine(dir: string, name: string, line: string): void {
  closeOpenLine(dir, name);
  appendSynced(dir, name, line);
}

/** Reads `spool/<name>` as lines; none while it does not exist. */
export function readSpool(dir: string, name: string): string[] {
  const path = join(dir, SPOOL_DIR, name);
  if (statOrNull(path, lstatSync) === null) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "");
}
