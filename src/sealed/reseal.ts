import type { Db } from "../db/connection.js";
import { checkBlobStructure, type BlobStructureCode } from "./blob-structure.js";
import { parseSignedStatement, type Failure, type PinnedEpoch, type SignedBytes, type StatementCode } from "./chain.js";
import { sealingHead } from "./chain-store.js";
import { sha256Hex, type ResealAnswer, type ResealItem, type ResealSkip } from "./channel.js";
import { storedDates } from "./meta.js";
import { notInFuture } from "./operation.js";
import type { SshSignatureCode, verifySshSignature } from "./ssh-signature.js";
import { RecipientSet, type SshPublicKey, type StandardRecipientSet } from "./statements.js";

/**
 * Re-seal on the host (docs/architecture.md §16.4, §16.14 4j, §16.19 4j-1): the only writer of `sealed_reseal_run`,
 * `sealed_reseal_run_end`, `sealed_reseal_map` and of `sealed_blob` above generation 1. A run is started by the always-on
 * holder of the standard sealing head; each blob it uploads comes with its `SealedResealMap` from the version's current
 * blob, checked with that holder's `signing_key` of the signed set, never the `auth_key` (Q13), and is stored with the map
 * in one transaction. Every check that needs no process comes before `ssh-keygen` is spawned. No holder sends a re-seal
 * before 4j-3; nothing here decrypts or reads a value.
 */

export const RESEAL_START = "groundnote-sealed-reseal-start";
export const RESEAL_MAP = "groundnote-sealed-reseal-map";
export const RESEAL_END = "groundnote-sealed-reseal-end";

export type ResealCode =
  | StatementCode
  | SshSignatureCode
  | BlobStructureCode
  | "sealed-statement-future"
  | "sealed-reseal-holder"
  | "sealed-reseal-not-pinned"
  | "sealed-reseal-map-invalid"
  | "sealed-reseal-run-unknown"
  | "sealed-reseal-run-ended"
  | "sealed-reseal-skip-invalid"
  | "sealed-reseal-exists";

export interface ResealContext {
  instance: string;
  keygen: string;
  /** `verifySshSignature` in production; a counted double in tests. */
  verify: typeof verifySshSignature;
}

export type ResealResult = { ok: true; stored: boolean; run: string } | Failure<ResealCode>;

interface RunRow {
  id: string;
  tier: "standard" | "strict";
  epoch: number;
  holder_id: string;
  set_sha256: string;
}

interface Stored {
  statement: string;
  signature: string;
}

function runOf(db: Db, id: string): RunRow | undefined {
  return db.prepare("SELECT id, tier, epoch, holder_id, set_sha256 FROM sealed_reseal_run WHERE id = ?").get(id) as RunRow | undefined;
}

function endOf(db: Db, run: string): Stored | undefined {
  return db.prepare("SELECT statement, signature FROM sealed_reseal_run_end WHERE run_id = ?").get(run) as Stored | undefined;
}

const sameAs = (row: Stored | undefined, text: string, signed: SignedBytes): boolean => row?.statement === text && row.signature === signed.signature;

/** The `signing_key` of `holder` where `set` names it as the always-on holder; the only key a re-seal statement counts with. */
function alwaysOnKey(set: RecipientSet, holder: string): SshPublicKey | undefined {
  const entry = set.recipients.find((recipient) => recipient.holder === holder);
  return entry?.kind === "always-on" ? entry.signing_key : undefined;
}

/** The standard sealing head (pin evidence, D423), only while it is the epoch and set a run names. */
function headFor(db: Db, epoch: number, setSha256: string): PinnedEpoch<StandardRecipientSet> | undefined {
  const head = sealingHead(db).standard;
  return head?.set.epoch === epoch && head.sha256 === setSha256 ? head : undefined;
}

/** The stored set of an epoch; one that no longer parses names nobody, as in `attestations.ts`. */
function storedSet(db: Db, tier: string, epoch: number): RecipientSet | undefined {
  const row = db.prepare("SELECT statement FROM sealed_recipient_set WHERE tier = ? AND epoch = ?").get(tier, epoch) as { statement: string } | undefined;
  if (row === undefined) return undefined;
  const set = RecipientSet.safeParse(JSON.parse(row.statement));
  return set.success ? set.data : undefined;
}

/**
 * A holder's `SealedResealStart`: the authenticated holder, tier `standard`, `epoch` and `set_sha256` those of the
 * scope's sealing head, which names the holder as its always-on holder; otherwise `sealed-reseal-not-pinned`. The same
 * bytes again store nothing; another start under the same run id is `sealed-reseal-exists`.
 */
export async function submitStart(db: Db, ctx: ResealContext, holder: string, signed: SignedBytes, now: Date): Promise<ResealResult> {
  const parsed = parseSignedStatement(RESEAL_START, signed.bytes);
  if (!parsed.ok) return parsed;
  const start = parsed.statement;
  if (start.instance !== ctx.instance) return { ok: false, code: "sealed-wrong-instance" };
  if (start.holder !== holder) return { ok: false, code: "sealed-reseal-holder" };
  const head = start.tier === "standard" ? headFor(db, start.epoch, start.set_sha256) : undefined;
  const key = head === undefined ? undefined : alwaysOnKey(head.set, holder);
  if (key === undefined) return { ok: false, code: "sealed-reseal-not-pinned" };
  const future = notInFuture(start.started_at, now);
  if (!future.ok) return future;
  const existing = (): Stored | undefined => db.prepare("SELECT statement, signature FROM sealed_reseal_run WHERE id = ?").get(start.run) as Stored | undefined;
  const before = existing();
  if (before !== undefined) return sameAs(before, parsed.text, signed) ? { ok: true, stored: false, run: start.run } : { ok: false, code: "sealed-reseal-exists" };
  const verified = await ctx.verify({ keygen: ctx.keygen, namespace: RESEAL_START, message: signed.bytes, signature: signed.signature, signers: [key] });
  if (!verified.ok) return verified;
  // The check awaited `ssh-keygen`; an equal request may have stored meanwhile, so the insert looks again.
  return db.transaction((): ResealResult => {
    const meanwhile = existing();
    if (meanwhile !== undefined) return sameAs(meanwhile, parsed.text, signed) ? { ok: true, stored: false, run: start.run } : { ok: false, code: "sealed-reseal-exists" };
    db.prepare(
      `INSERT INTO sealed_reseal_run (id, tier, epoch, holder_id, set_sha256, started_at, statement, signature, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(start.run, start.tier, start.epoch, holder, start.set_sha256, start.started_at, parsed.text, signed.signature, now.toISOString());
    return { ok: true, stored: true, run: start.run };
  })();
}

interface CurrentBlob {
  gen: number;
  tier: string;
  epoch: number;
  blob_sha256: string;
}

function currentBlob(db: Db, entryId: string, n: number): CurrentBlob | undefined {
  return db.prepare("SELECT gen, tier, epoch, blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = ? ORDER BY gen DESC LIMIT 1").get(entryId, n) as CurrentBlob | undefined;
}

function mapOf(db: Db, newSha256: string): Stored | undefined {
  return db.prepare("SELECT statement, signature FROM sealed_reseal_map WHERE new_sha256 = ?").get(newSha256) as Stored | undefined;
}

/**
 * A holder's `SealedResealMap` with the new blob: a map of the authenticated holder and of a run it started
 * (`sealed-reseal-map-invalid`), the run without an end (`sealed-reseal-run-ended`) and its epoch still the sealing head
 * (`sealed-reseal-not-pinned`), `old_sha256` the version's current `standard` blob of an earlier epoch, `new_sha256` the
 * upload's hash, the upload through `checkBlobStructure` against the head's set; then the signature with the holder's
 * `signing_key`, and map and blob of the next generation in one transaction. The same map again stores nothing; another
 * map for the same new hash is `sealed-reseal-exists`.
 */
export async function submitMap(db: Db, ctx: ResealContext, holder: string, signed: SignedBytes, blob: Uint8Array, now: Date): Promise<ResealResult> {
  const parsed = parseSignedStatement(RESEAL_MAP, signed.bytes);
  if (!parsed.ok) return parsed;
  const map = parsed.statement;
  if (map.instance !== ctx.instance) return { ok: false, code: "sealed-wrong-instance" };
  const run = runOf(db, map.run);
  if (map.holder !== holder || run?.holder_id !== holder) return { ok: false, code: "sealed-reseal-map-invalid" };
  if (endOf(db, run.id) !== undefined) return { ok: false, code: "sealed-reseal-run-ended" };
  const head = headFor(db, run.epoch, run.set_sha256);
  const key = head === undefined ? undefined : alwaysOnKey(head.set, holder);
  if (head === undefined || key === undefined) return { ok: false, code: "sealed-reseal-not-pinned" };
  const before = mapOf(db, map.new_sha256);
  if (before !== undefined) return sameAs(before, parsed.text, signed) ? { ok: true, stored: false, run: run.id } : { ok: false, code: "sealed-reseal-exists" };
  const entryId = `${map.scope}-${map.sid}`;
  const current = currentBlob(db, entryId, map.n);
  if (current?.tier !== "standard" || current.epoch >= run.epoch || current.blob_sha256 !== map.old_sha256) return { ok: false, code: "sealed-reseal-map-invalid" };
  if (sha256Hex(blob) !== map.new_sha256) return { ok: false, code: "sealed-reseal-map-invalid" };
  const structure = checkBlobStructure(blob, head.set);
  if (!structure.ok) return { ok: false, code: structure.code };
  const future = notInFuture(map.at, now);
  if (!future.ok) return future;
  const verified = await ctx.verify({ keygen: ctx.keygen, namespace: RESEAL_MAP, message: signed.bytes, signature: signed.signature, signers: [key] });
  if (!verified.ok) return verified;
  // `ssh-keygen` was awaited: the run may have ended, the map been stored or the version re-sealed meanwhile.
  return db.transaction((): ResealResult => {
    if (endOf(db, run.id) !== undefined) return { ok: false, code: "sealed-reseal-run-ended" };
    const meanwhile = mapOf(db, map.new_sha256);
    if (meanwhile !== undefined) return sameAs(meanwhile, parsed.text, signed) ? { ok: true, stored: false, run: run.id } : { ok: false, code: "sealed-reseal-exists" };
    const still = currentBlob(db, entryId, map.n);
    if (still?.gen !== current.gen) return { ok: false, code: "sealed-reseal-map-invalid" };
    db.prepare(
      `INSERT INTO sealed_reseal_map (run_id, entry_id, n, old_sha256, new_sha256, holder_id, statement, signature, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(run.id, entryId, map.n, map.old_sha256, map.new_sha256, holder, parsed.text, signed.signature, now.toISOString());
    db.prepare("INSERT INTO sealed_blob (entry_id, n, gen, tier, epoch, blob, blob_sha256) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      entryId, map.n, current.gen + 1, run.tier, run.epoch, Buffer.from(blob), map.new_sha256,
    );
    return { ok: true, stored: true, run: run.id };
  })();
}

/** A skip names a run the holder started and that has not ended; it stores nothing (j4). */
function checkSkip(db: Db, holder: string, skip: ResealSkip): { ok: true } | Failure<"sealed-reseal-run-unknown" | "sealed-reseal-run-ended"> {
  const run = runOf(db, skip.run);
  if (run?.holder_id !== holder) return { ok: false, code: "sealed-reseal-run-unknown" };
  if (endOf(db, run.id) !== undefined) return { ok: false, code: "sealed-reseal-run-ended" };
  return { ok: true };
}

/**
 * A holder's `SealedResealEnd` for a run it started (`sealed-reseal-run-unknown`), checked with its `signing_key` in the
 * run's epoch. One end per run: the same bytes again store nothing, another end is `sealed-reseal-run-ended`.
 */
export async function submitEnd(db: Db, ctx: ResealContext, holder: string, signed: SignedBytes, now: Date): Promise<ResealResult> {
  const parsed = parseSignedStatement(RESEAL_END, signed.bytes);
  if (!parsed.ok) return parsed;
  const end = parsed.statement;
  if (end.instance !== ctx.instance) return { ok: false, code: "sealed-wrong-instance" };
  if (end.holder !== holder) return { ok: false, code: "sealed-reseal-holder" };
  const run = runOf(db, end.run);
  if (run?.holder_id !== holder) return { ok: false, code: "sealed-reseal-run-unknown" };
  const before = endOf(db, run.id);
  if (before !== undefined) return sameAs(before, parsed.text, signed) ? { ok: true, stored: false, run: run.id } : { ok: false, code: "sealed-reseal-run-ended" };
  const set = storedSet(db, run.tier, run.epoch);
  const key = set === undefined ? undefined : alwaysOnKey(set, holder);
  if (key === undefined) return { ok: false, code: "sealed-reseal-not-pinned" };
  const future = notInFuture(end.ended_at, now);
  if (!future.ok) return future;
  const verified = await ctx.verify({ keygen: ctx.keygen, namespace: RESEAL_END, message: signed.bytes, signature: signed.signature, signers: [key] });
  if (!verified.ok) return verified;
  return db.transaction((): ResealResult => {
    const meanwhile = endOf(db, run.id);
    if (meanwhile !== undefined) return sameAs(meanwhile, parsed.text, signed) ? { ok: true, stored: false, run: run.id } : { ok: false, code: "sealed-reseal-run-ended" };
    db.prepare("INSERT INTO sealed_reseal_run_end (run_id, count, ended_at, statement, signature, received_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      run.id, end.count, end.ended_at, parsed.text, signed.signature, now.toISOString(),
    );
    return { ok: true, stored: true, run: run.id };
  })();
}

/** The stored maps of a version verbatim, from generation 1 to its current blob, in generation order (4e-1b). */
export function storedMaps(db: Db, entryId: string, n: number): Stored[] {
  return db
    .prepare(
      `SELECT m.statement, m.signature FROM sealed_blob b
         JOIN sealed_reseal_map m ON m.new_sha256 = b.blob_sha256 AND m.entry_id = b.entry_id AND m.n = b.n
        WHERE b.entry_id = ? AND b.n = ? AND b.gen > 1 ORDER BY b.gen`,
    )
    .all(entryId, n) as Stored[];
}

/** The standard epochs whose stored set names `holder` as its always-on holder: the blobs it can take in a run. */
function holderEpochs(db: Db, holder: string): number[] {
  const rows = db.prepare("SELECT epoch FROM sealed_recipient_set WHERE tier = 'standard' ORDER BY epoch").all() as { epoch: number }[];
  return rows.filter((row) => {
    const set = storedSet(db, "standard", row.epoch);
    return set !== undefined && alwaysOnKey(set, holder) !== undefined;
  }).map((row) => row.epoch);
}

interface ItemRow {
  entry_id: string;
  n: number;
  gen: number;
  epoch: number;
  blob: Buffer;
  blob_sha256: string;
  valid_until: string | null;
  document_date: string | null;
}

/**
 * The next item of an open run (j4), or null once the run ended or none is left: the oldest current `standard` blob of
 * an epoch below the run's that names the run's holder, passing over the versions the holder skipped in this run.
 */
export function nextResealItem(db: Db, scope: string, runId: string, skipped: readonly string[]): ResealItem | null {
  const run = runOf(db, runId);
  if (run === undefined || endOf(db, run.id) !== undefined) return null;
  const epochs = holderEpochs(db, run.holder_id).filter((epoch) => epoch < run.epoch);
  const chosen = db
    .prepare(
      `SELECT b.entry_id, b.n, b.gen FROM sealed_blob b JOIN sealed_version v ON v.entry_id = b.entry_id AND v.n = b.n JOIN sealed_entry e ON e.id = b.entry_id
        WHERE b.tier = 'standard' AND b.gen = (SELECT max(gen) FROM sealed_blob WHERE entry_id = b.entry_id AND n = b.n)
          AND b.epoch IN (SELECT value FROM json_each(?))
          AND b.entry_id || '@' || b.n NOT IN (SELECT value FROM json_each(?))
        ORDER BY v.created_at, e.seq, v.n LIMIT 1`,
    )
    .get(JSON.stringify(epochs), JSON.stringify(skipped.map((key) => `${scope}-${key}`))) as { entry_id: string; n: number; gen: number } | undefined;
  if (chosen === undefined) return null;
  const row = db
    .prepare(
      `SELECT b.entry_id, b.n, b.gen, b.epoch, b.blob, b.blob_sha256, v.valid_until, v.document_date
         FROM sealed_blob b JOIN sealed_version v ON v.entry_id = b.entry_id AND v.n = b.n WHERE b.entry_id = ? AND b.n = ? AND b.gen = ?`,
    )
    .get(chosen.entry_id, chosen.n, chosen.gen) as ItemRow;
  return {
    scope,
    sid: row.entry_id.slice(scope.length + 1),
    n: row.n,
    epoch: row.epoch,
    blob_sha256: row.blob_sha256,
    blob: row.blob.toString("base64"),
    valid_until: row.valid_until,
    document_date: row.document_date,
    dates: storedDates(db, row.entry_id, row.n),
    maps: storedMaps(db, row.entry_id, row.n),
  };
}

/**
 * The versions a holder skipped per scope and run, in memory only, as `<sid>@<n>`; dropped at the run's end. Only the
 * run's next item is taken (`takeSkip`), so a run holds at most one skip per blob it could be served.
 */
export class ResealSkips {
  private readonly runs = new Map<string, Set<string>>();

  add(scope: string, run: string, version: string): void {
    const key = `${scope}/${run}`;
    const kept = this.runs.get(key) ?? new Set<string>();
    kept.add(version);
    this.runs.set(key, kept);
  }

  of(scope: string, run: string): readonly string[] {
    return [...(this.runs.get(`${scope}/${run}`) ?? [])];
  }

  drop(scope: string, run: string): void {
    this.runs.delete(`${scope}/${run}`);
  }
}

/** A skip of the run's next item (j4); any other version is `sealed-reseal-skip-invalid`. */
export function takeSkip(db: Db, holder: string, skip: ResealSkip, skips: ResealSkips): { ok: true } | Failure<"sealed-reseal-run-unknown" | "sealed-reseal-run-ended" | "sealed-reseal-skip-invalid"> {
  const checked = checkSkip(db, holder, skip);
  if (!checked.ok) return checked;
  const next = nextResealItem(db, skip.scope, skip.run, skips.of(skip.scope, skip.run));
  if (next?.sid !== skip.sid || next.n !== skip.n) return { ok: false, code: "sealed-reseal-skip-invalid" };
  skips.add(skip.scope, skip.run, `${skip.sid}@${String(skip.n)}`);
  return { ok: true };
}

/** The answer of `start` and `blob` (j4). */
export function resealAnswer(db: Db, scope: string, run: string, stored: boolean, skips: ResealSkips): ResealAnswer {
  return { run, stored, next: nextResealItem(db, scope, run, skips.of(scope, run)) };
}
