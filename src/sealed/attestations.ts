import type { Db } from "../db/connection.js";
import { parseSignedStatement, type Failure, type SignedBytes, type StatementCode, type Tier } from "./chain.js";
import type { AttestationAnswer, VerifyTask } from "./channel.js";
import { subjectOf } from "./meta.js";
import { notInFuture } from "./operation.js";
import { sealedRef } from "./ref.js";
import type { SshSignatureCode, verifySshSignature } from "./ssh-signature.js";
import { RecipientSet, type SshPublicKey } from "./statements.js";
import { sealedSubject } from "./subjects.js";

/**
 * Verification on the host (docs/architecture.md §16.6, §16.14 4e-1): which blob a holder verifies next, the only writer
 * of `sealed_blob_check`, and what doctor reads of it. A row is stored only from a `SealedAttest` the holder the channel
 * authenticated signed with the `signing_key` of its entry in the signed set the blob was sealed to, never the
 * `auth_key`, for the current blob of a version of that holder's chains. An attestation proves the verification and is
 * never a reason to release; a `full` `ok` proves only what the host served.
 */

const ATTEST = "groundnote-sealed-attest";

export type AttestCode =
  | StatementCode
  | SshSignatureCode
  | "sealed-statement-future"
  | "sealed-attest-holder"
  | "sealed-attest-unknown"
  | "sealed-blob-mismatch"
  | "sealed-attest-exists";

export interface AttestContext {
  instance: string;
  keygen: string;
  /** `verifySshSignature` in production; a counted double in tests. */
  verify: typeof verifySshSignature;
  /** The scope file of a scope under `sealed.scopes`; undefined for any other scope or one without a file; `scope-locked` for one that cannot be served until restart. */
  scopeDb(scope: string): Db | "scope-locked" | undefined;
}

/** `tier:epoch` of every stored set that names the holder with a `signing_key`, with that key. */
function holderKeys(db: Db, holder: string): Map<string, SshPublicKey> {
  const keys = new Map<string, SshPublicKey>();
  const rows = db.prepare("SELECT tier, epoch, statement FROM sealed_recipient_set").all() as { tier: Tier; epoch: number; statement: string }[];
  for (const row of rows) {
    // Checked at its insert; a set that no longer parses names nobody here, and `sealed-recipients` reports the damage.
    const set = RecipientSet.safeParse(JSON.parse(row.statement));
    if (!set.success) continue;
    const entry = set.data.recipients.find((recipient) => recipient.holder === holder);
    if (entry !== undefined && "signing_key" in entry) keys.set(`${row.tier}:${String(row.epoch)}`, entry.signing_key);
  }
  return keys;
}

interface TaskRow {
  entry_id: string;
  gen: number;
  kind: string;
  form: "value" | "document";
  n: number;
  valid_until: string | null;
  document_date: string | null;
  media_type: string | null;
  size_bucket: number;
  created_at: string;
  tier: Tier;
  epoch: number;
  blob: Buffer;
  blob_sha256: string;
}

const CURRENT_GEN = "b.gen = (SELECT max(gen) FROM sealed_blob WHERE entry_id = b.entry_id AND n = b.n)";
/** Only rows of the current generation count for doctor: a blob sealed again replaces what was reported of the old one. */
const CHECK_CURRENT_GEN = "c.gen = (SELECT max(gen) FROM sealed_blob WHERE entry_id = c.entry_id AND n = c.n)";

/**
 * The oldest current `standard` blob of the holder's chains in this scope without a `full` attestation of that holder, ok
 * or not, with the fields of P6; undefined when there is none. `created_at` orders it against the other scopes. `strict`
 * blobs wait for the interactive holder (PR 6). The blob is read only for the row chosen by the keys. `skip` are the
 * versions of this scope the holder deferred (16.14 4e-2), also one whose answer it cannot read (5g); they are passed
 * over by the query itself, before `LIMIT 1`, so a skipped oldest blob never hides the next one, and nothing else changes.
 */
export function nextVerifyTask(db: Db, scope: string, holder: string, skip: readonly { sid: string; n: number }[] = []): { task: VerifyTask; createdAt: string } | undefined {
  const chains = [...holderKeys(db, holder).keys()];
  if (chains.length === 0) return undefined;
  const chosen = db
    .prepare(
      `SELECT b.entry_id, b.n, b.gen
         FROM sealed_blob b JOIN sealed_version v ON v.entry_id = b.entry_id AND v.n = b.n JOIN sealed_entry e ON e.id = b.entry_id
        WHERE b.tier = 'standard' AND ${CURRENT_GEN}
          AND b.tier || ':' || b.epoch IN (SELECT value FROM json_each(?))
          AND b.entry_id || '@' || b.n NOT IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM sealed_blob_check c WHERE c.entry_id = b.entry_id AND c.n = b.n AND c.gen = b.gen
                            AND c.holder_id = ? AND c.verify_kind = 'full')
        ORDER BY v.created_at, e.seq, v.n LIMIT 1`,
    )
    .get(JSON.stringify(chains), JSON.stringify(skip.map((ref) => `${scope}-${ref.sid}@${String(ref.n)}`)), holder) as { entry_id: string; n: number; gen: number } | undefined;
  if (chosen === undefined) return undefined;
  const row = db
    .prepare(
      `SELECT e.id AS entry_id, e.kind, e.form, v.n, v.valid_until, v.document_date, v.media_type, v.size_bucket, v.created_at,
              b.gen, b.tier, b.epoch, b.blob, b.blob_sha256
         FROM sealed_blob b JOIN sealed_version v ON v.entry_id = b.entry_id AND v.n = b.n JOIN sealed_entry e ON e.id = b.entry_id
        WHERE b.entry_id = ? AND b.n = ? AND b.gen = ?`,
    )
    .get(chosen.entry_id, chosen.n, chosen.gen) as TaskRow;
  const subject = sealedSubject(db, row.entry_id, row.n);
  if (subject === undefined) throw new Error("sealed: a version without its subject row seq 1");
  const sid = row.entry_id.slice(scope.length + 1);
  const dates = db.prepare("SELECT statement, signature FROM sealed_version_dates WHERE entry_id = ? AND n = ?").get(row.entry_id, row.n) as { statement: string; signature: string } | undefined;
  return {
    createdAt: row.created_at,
    task: {
      scope,
      sid,
      n: row.n,
      tier: row.tier,
      epoch: row.epoch,
      blob_sha256: row.blob_sha256,
      blob: row.blob.toString("base64"),
      fields: {
        v: 1,
        scope,
        sid,
        version: row.n,
        kind: row.kind,
        form: row.form,
        subject: subjectOf(subject.type, subject.ref),
        media_type: row.media_type,
        valid_until: row.valid_until,
        document_date: row.document_date,
        size_bucket: row.size_bucket,
      },
      dates: dates === undefined ? null : { statement: dates.statement, signature: dates.signature },
    },
  };
}

interface BlobRow {
  gen: number;
  tier: Tier;
  epoch: number;
}

interface Existing {
  statement: string;
  signature: string;
}

function existing(db: Db, entryId: string, n: number, gen: number, holder: string, kind: string): Existing | undefined {
  return db
    .prepare("SELECT statement, signature FROM sealed_blob_check WHERE entry_id = ? AND n = ? AND gen = ? AND holder_id = ? AND verify_kind = ?")
    .get(entryId, n, gen, holder, kind) as Existing | undefined;
}

/**
 * Checks a holder's `SealedAttest` and stores it as a `sealed_blob_check` row. `holder` is the one the channel
 * authenticated. Every check that needs no process comes before `ssh-keygen` is spawned: canonical bytes, instance, the
 * holder named, the current blob of that version among the holder's own chains (a scope outside `sealed.scopes`, an
 * unknown version and a blob of another chain are one answer, `sealed-attest-unknown`), only then the stored hash, the
 * clock. The same bytes again store nothing and answer `stored: false`, so a holder whose answer was lost may send them
 * again; another attestation of the same holder, kind and blob is `sealed-attest-exists`.
 */
export async function submitAttestation(ctx: AttestContext, holder: string, signed: SignedBytes, now: Date): Promise<{ ok: true; answer: AttestationAnswer } | Failure<AttestCode>> {
  const parsed = parseSignedStatement(ATTEST, signed.bytes);
  if (!parsed.ok) return parsed;
  const attest = parsed.statement;
  if (attest.instance !== ctx.instance) return { ok: false, code: "sealed-wrong-instance" };
  if (attest.holder !== holder) return { ok: false, code: "sealed-attest-holder" };
  // A locked or uncreated scope answers as one outside `sealed.scopes`: either way nothing of it is known here.
  const db = ctx.scopeDb(attest.scope);
  if (db === undefined || db === "scope-locked") return { ok: false, code: "sealed-attest-unknown" };
  const entryId = `${attest.scope}-${attest.sid}`;
  // Scope before existence: only the current `standard` blobs of the holder's own chains are looked up (`strict` from PR 6),
  // so a blob of another chain or scope answers exactly as one that does not exist.
  const keys = holderKeys(db, holder);
  const blob = db
    .prepare(`SELECT b.gen, b.tier, b.epoch FROM sealed_blob b WHERE b.tier = 'standard' AND b.entry_id = ? AND b.n = ? AND ${CURRENT_GEN}
                AND b.tier || ':' || b.epoch IN (SELECT value FROM json_each(?))`)
    .get(entryId, attest.n, JSON.stringify([...keys.keys()])) as BlobRow | undefined;
  const signingKey = blob === undefined ? undefined : keys.get(`${blob.tier}:${String(blob.epoch)}`);
  if (blob === undefined || signingKey === undefined) return { ok: false, code: "sealed-attest-unknown" };
  const current = db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = ? AND n = ? AND gen = ?").get(entryId, attest.n, blob.gen) as { blob_sha256: string };
  if (current.blob_sha256 !== attest.blob_sha256) return { ok: false, code: "sealed-blob-mismatch" };
  const future = notInFuture(attest.at, now);
  if (!future.ok) return future;
  const answer = (stored: boolean): AttestationAnswer => ({ scope: attest.scope, sid: attest.sid, n: attest.n, verify_kind: attest.verify_kind, ok: attest.ok, stored });
  const same = (row: Existing | undefined): boolean => row?.statement === parsed.text && row.signature === signed.signature;
  const before = existing(db, entryId, attest.n, blob.gen, holder, attest.verify_kind);
  if (before !== undefined) return same(before) ? { ok: true, answer: answer(false) } : { ok: false, code: "sealed-attest-exists" };
  const verified = await ctx.verify({ keygen: ctx.keygen, namespace: ATTEST, message: signed.bytes, signature: signed.signature, signers: [signingKey] });
  if (!verified.ok) return verified;
  // The check awaited `ssh-keygen`; an equal request may have stored meanwhile, so the insert looks again in one transaction.
  return db.transaction((): { ok: true; answer: AttestationAnswer } | Failure<AttestCode> => {
    const meanwhile = existing(db, entryId, attest.n, blob.gen, holder, attest.verify_kind);
    if (meanwhile !== undefined) return same(meanwhile) ? { ok: true, answer: answer(false) } : { ok: false, code: "sealed-attest-exists" };
    db.prepare(
      `INSERT INTO sealed_blob_check (entry_id, n, gen, blob_sha256, verify_kind, ok, holder_id, statement, signature, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(entryId, attest.n, blob.gen, attest.blob_sha256, attest.verify_kind, attest.ok ? 1 : 0, holder, parsed.text, signed.signature, now.toISOString());
    return { ok: true, answer: answer(true) };
  })();
}

/** What doctor reads of one scope (16.14 4e-1); refs only, never a value or a blob. */
export interface VerificationReport {
  /** Current `standard` blobs without a `full` attestation with `ok`, the oldest first, with the instant their version was stored. */
  unverified: { ref: string; since: string }[];
  /** Every row of a current blob without `ok` (16.6: the alarm). */
  failed: { ref: string; holder: string; verify_kind: "structural" | "full"; checked_at: string }[];
  /** Current blobs with a `full` `ok` of one holder and a `full` not `ok` of another (P7). */
  partly_readable: { ref: string; readable: string[]; unreadable: string[] }[];
  /** Current versions of origin `client` with a day and no `sealed_version_dates` row (16.14 4e-1b), the oldest first. */
  dates_unbound: { ref: string }[];
  /** Current versions of every other origin with a day: stated by the host until PR 6, no finding. */
  dates_stated: number;
}

/** The newest version of its entry, with a day. */
const DATED_CURRENT = `(v.valid_until IS NOT NULL OR v.document_date IS NOT NULL) AND v.n = (SELECT max(n) FROM sealed_version WHERE entry_id = v.entry_id)`;

const refOf = (scope: string, entryId: string, n: number): string => sealedRef(scope, entryId.slice(scope.length + 1), n);

export function verificationReport(db: Db, scope: string): VerificationReport {
  const unverified = db
    .prepare(
      `SELECT b.entry_id, b.n, v.created_at FROM sealed_blob b JOIN sealed_version v ON v.entry_id = b.entry_id AND v.n = b.n
        WHERE b.tier = 'standard' AND ${CURRENT_GEN}
          AND NOT EXISTS (SELECT 1 FROM sealed_blob_check c WHERE c.entry_id = b.entry_id AND c.n = b.n AND c.gen = b.gen
                            AND c.verify_kind = 'full' AND c.ok = 1)
        ORDER BY v.created_at, b.entry_id, b.n`,
    )
    .all() as { entry_id: string; n: number; created_at: string }[];
  const failed = db
    .prepare(`SELECT entry_id, n, holder_id, verify_kind, checked_at FROM sealed_blob_check c WHERE ok = 0 AND ${CHECK_CURRENT_GEN}
        ORDER BY checked_at, entry_id, n, holder_id`)
    .all() as { entry_id: string; n: number; holder_id: string; verify_kind: "structural" | "full"; checked_at: string }[];
  const full = db
    .prepare(`SELECT entry_id, n, gen, holder_id, ok FROM sealed_blob_check c WHERE verify_kind = 'full' AND ${CHECK_CURRENT_GEN}
        ORDER BY entry_id, n, gen, holder_id`)
    .all() as { entry_id: string; n: number; gen: number; holder_id: string; ok: number }[];
  const unbound = db
    .prepare(
      `SELECT v.entry_id, v.n FROM sealed_version v JOIN sealed_entry e ON e.id = v.entry_id
        WHERE e.origin = 'client' AND ${DATED_CURRENT}
          AND NOT EXISTS (SELECT 1 FROM sealed_version_dates d WHERE d.entry_id = v.entry_id AND d.n = v.n)
        ORDER BY v.created_at, e.seq`,
    )
    .all() as { entry_id: string; n: number }[];
  const stated = db
    .prepare(`SELECT count(*) AS n FROM sealed_version v JOIN sealed_entry e ON e.id = v.entry_id WHERE e.origin <> 'client' AND ${DATED_CURRENT}`)
    .get() as { n: number };
  const byBlob = new Map<string, { entryId: string; n: number; readable: string[]; unreadable: string[] }>();
  for (const row of full) {
    const key = `${row.entry_id}\u0000${String(row.n)}\u0000${String(row.gen)}`;
    const blob = byBlob.get(key) ?? { entryId: row.entry_id, n: row.n, readable: [], unreadable: [] };
    (row.ok === 1 ? blob.readable : blob.unreadable).push(row.holder_id);
    byBlob.set(key, blob);
  }
  return {
    unverified: unverified.map((row) => ({ ref: refOf(scope, row.entry_id, row.n), since: row.created_at })),
    failed: failed.map((row) => ({ ref: refOf(scope, row.entry_id, row.n), holder: row.holder_id, verify_kind: row.verify_kind, checked_at: row.checked_at })),
    partly_readable: [...byBlob.values()]
      .filter((blob) => blob.readable.length > 0 && blob.unreadable.length > 0)
      .map((blob) => ({ ref: refOf(scope, blob.entryId, blob.n), readable: blob.readable, unreadable: blob.unreadable })),
    dates_unbound: unbound.map((row) => ({ ref: refOf(scope, row.entry_id, row.n) })),
    dates_stated: stated.n,
  };
}
