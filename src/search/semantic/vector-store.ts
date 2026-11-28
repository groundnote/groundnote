import type { Db } from "../../db/connection.js";
import type { ModelSpec } from "./models.js";
import { embeddingText, textSha256 } from "./text.js";

/**
 * The only module with SQL on `vec_rule` (docs/search/stages-b-c.md §3, §5.3, §5.4). Vectors are
 * stored as float32 little-endian and L2-normalized, so cosine is the dot product.
 */

export interface VectorRow {
  seq: number;
  version: number;
  model: string;
  dims: number;
  textSha256: string;
  vector: Float32Array;
}

export interface IndexStats {
  total: number;
  embedded: number;
  otherModel: number;
}

export interface Neighbour {
  seq: number;
  version: number;
  ruleId: string;
  cosine: number;
}

interface CurrentRow {
  seq: number;
  rule_id: string;
  version: number;
  status: string;
  statement: string;
  keywords: string;
  relations: string;
  reading: string | null;
  source_id: string;
  said_at: string;
}

/** Tables of the scope file this module owns; `DERIVED_PURGES` names them (docs/redaction.md 4.2). */
export const VECTOR_TABLES = ["vec_rule"] as const;

/**
 * A redacted rule keeps its status, and its deleted vector would count as missing: without this the
 * next pass would embed the marker and `nearest` would serve it (docs/redaction.md 4.3).
 */
const NOT_REDACTED = "NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || r.id)";

const CURRENT = `SELECT r.seq, r.id AS rule_id, c.version, c.status, c.statement, c.keywords, c.relations,
  c.reading, c.source_id, c.said_at FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE ${NOT_REDACTED}`;

export function encodeVector(vector: Float32Array): Buffer {
  const buffer = Buffer.alloc(vector.length * 4);
  vector.forEach((x, i) => buffer.writeFloatLE(x, i * 4));
  return buffer;
}

/**
 * Reads a stored vector through an aligned copy of the BLOB (a Buffer may start at any byte offset
 * of its pool). Float32Array uses the host byte order, so this assumes a little-endian host; stage
 * b checks that at start and does not run otherwise.
 */
export function decodeVector(blob: Buffer): Float32Array {
  if (blob.length % 4 !== 0) throw new Error(`vector blob of ${String(blob.length)} bytes is not float32`);
  return new Float32Array(Uint8Array.from(blob).buffer);
}

interface Matrix {
  key: string;
  data: Float32Array;
  seqs: number[];
  versions: number[];
  ruleIds: string[];
  proposed: boolean[];
}

/** One matrix per scope connection, like the lexical index; any write to `vec_rule` or a rule drops it. */
const matrices = new WeakMap<Db, Matrix>();

export function invalidateVectors(db: Db): void {
  matrices.delete(db);
}

/**
 * Writes embeddings in one transaction. A row is discarded when, at write time, its version is no
 * longer current, the rule is rejected, or the text hash differs from the current text: an
 * embedding that was in flight during a change never brings back an old text. Rows of older
 * versions of the same rule are deleted.
 */
export function writeVectors(db: Db, rows: readonly VectorRow[], now: Date): { written: number; discarded: number } {
  const current = db.prepare(`${CURRENT} AND r.seq = ?`);
  const upsert = db.prepare(
    `INSERT INTO vec_rule (seq, version, model, dims, text_sha256, vector, embedded_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (seq, version) DO UPDATE SET model = excluded.model, dims = excluded.dims,
       text_sha256 = excluded.text_sha256, vector = excluded.vector, embedded_at = excluded.embedded_at`,
  );
  const older = db.prepare("DELETE FROM vec_rule WHERE seq = ? AND version < ?");
  const at = now.toISOString();
  const result = db.transaction(() => {
    let written = 0;
    for (const row of rows) {
      if (row.vector.length !== row.dims) throw new Error(`vector of ${String(row.vector.length)} values for dims ${String(row.dims)}`);
      const live = current.get(row.seq) as CurrentRow | undefined;
      if (live?.version !== row.version || live.status === "rejected" || textSha256(embeddingText(live)) !== row.textSha256) continue;
      upsert.run(row.seq, row.version, row.model, row.dims, row.textSha256, encodeVector(row.vector), at);
      older.run(row.seq, row.version);
      written++;
    }
    return { written, discarded: rows.length - written };
  })();
  if (result.written > 0) invalidateVectors(db);
  return result;
}

/**
 * The embedding of version `from` for the proposed copy `to` of the same text (D489): the held copy of the approval
 * rerun keeps every field `embeddingText` reads, so its vector is the same and stage b finds it without a new
 * embedding. Older rows of the rule go, as in `writeVectors`.
 */
export function carryVectors(db: Db, seq: number, from: number, to: number): void {
  db.prepare(
    `INSERT INTO vec_rule (seq, version, model, dims, text_sha256, vector, embedded_at)
     SELECT seq, ?, model, dims, text_sha256, vector, embedded_at FROM vec_rule WHERE seq = ? AND version = ?`,
  ).run(to, seq, from);
  db.prepare("DELETE FROM vec_rule WHERE seq = ? AND version < ?").run(seq, to);
  invalidateVectors(db);
}

interface StoredKey {
  model: string | null;
  dims: number | null;
  text_sha256: string | null;
}

function currentWithStored(db: Db): (CurrentRow & StoredKey)[] {
  return db
    .prepare(
      `SELECT r.seq, r.id AS rule_id, c.version, c.status, c.statement, c.keywords, c.relations,
              c.reading, c.source_id, c.said_at, v.model, v.dims, v.text_sha256
         FROM rule r JOIN current_version c ON c.rule_id = r.id
         LEFT JOIN vec_rule v ON v.seq = r.seq AND v.version = c.version
        WHERE c.status <> 'rejected' AND ${NOT_REDACTED} ORDER BY r.seq`,
    )
    .all() as (CurrentRow & StoredKey)[];
}

/**
 * Current, not rejected versions without a row of this model, dimension and text hash; with
 * `force` every current version (rebuild in place).
 */
export function missingVectors(db: Db, spec: ModelSpec, opts?: { force: boolean }): { seq: number; version: number; text: string }[] {
  const missing: { seq: number; version: number; text: string }[] = [];
  for (const row of currentWithStored(db)) {
    const text = embeddingText(row);
    const fresh = row.model === spec.id && row.dims === spec.dims && row.text_sha256 === textSha256(text);
    if (opts?.force === true || !fresh) missing.push({ seq: row.seq, version: row.version, text });
  }
  return missing;
}

/** `embedded` counts only fresh rows of this model; rows of another model or dimension are `otherModel`. */
export function indexStats(db: Db, spec: ModelSpec): IndexStats {
  const rows = currentWithStored(db);
  let embedded = 0;
  let otherModel = 0;
  for (const row of rows) {
    if (row.model === null) continue;
    if (row.model !== spec.id || row.dims !== spec.dims) otherModel++;
    else if (row.text_sha256 === textSha256(embeddingText(row))) embedded++;
  }
  return { total: rows.length, embedded, otherModel };
}

function matrixOf(db: Db, spec: ModelSpec): Matrix {
  const key = `${spec.id}:${String(spec.dims)}`;
  const cached = matrices.get(db);
  if (cached?.key === key) return cached;
  const rows = db
    .prepare(
      `SELECT v.seq, v.version, r.id AS rule_id, c.status, v.vector
         FROM vec_rule v JOIN rule r ON r.seq = v.seq
         JOIN current_version c ON c.rule_id = r.id AND c.version = v.version
        WHERE v.model = ? AND v.dims = ? AND c.status <> 'rejected' AND ${NOT_REDACTED} ORDER BY v.seq`,
    )
    .all(spec.id, spec.dims) as { seq: number; version: number; rule_id: string; status: string; vector: Buffer }[];
  const data = new Float32Array(rows.length * spec.dims);
  rows.forEach((row, i) => {
    data.set(decodeVector(row.vector), i * spec.dims);
  });
  const matrix: Matrix = {
    key,
    data,
    seqs: rows.map((r) => r.seq),
    versions: rows.map((r) => r.version),
    ruleIds: rows.map((r) => r.rule_id),
    proposed: rows.map((r) => r.status === "proposed"),
  };
  matrices.set(db, matrix);
  return matrix;
}

/**
 * What stage b can search right now: current, not rejected versions and how many of them have a
 * vector of this model in the matrix (cheap, no text hashing; `indexStats` is the exact count).
 */
export function searchable(db: Db, spec: ModelSpec): { total: number; embedded: number } {
  const { n } = db
    .prepare(`SELECT count(*) AS n FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE c.status <> 'rejected' AND ${NOT_REDACTED}`)
    .get() as { n: number };
  return { total: n, embedded: matrixOf(db, spec).seqs.length };
}

/** Brute-force top `k` by cosine over current versions of this model; ties by `seq`. */
export function nearest(db: Db, spec: ModelSpec, query: Float32Array, k: number, includeProposals: boolean): Neighbour[] {
  if (query.length !== spec.dims) throw new Error(`query vector of ${String(query.length)} values for dims ${String(spec.dims)}`);
  if (k <= 0) return [];
  const matrix = matrixOf(db, spec);
  const scored: Neighbour[] = [];
  for (let i = 0; i < matrix.seqs.length; i++) {
    if (matrix.proposed[i] === true && !includeProposals) continue;
    let dot = 0;
    const offset = i * spec.dims;
    for (let d = 0; d < spec.dims; d++) dot += (matrix.data[offset + d] ?? 0) * (query[d] ?? 0);
    scored.push({ seq: matrix.seqs[i] ?? 0, version: matrix.versions[i] ?? 0, ruleId: matrix.ruleIds[i] ?? "", cosine: dot });
  }
  scored.sort((a, b) => b.cosine - a.cosine || a.seq - b.seq);
  return scored.slice(0, k);
}

/** Rows removed. */
export function deleteVersionVectors(db: Db, ruleId: string, version: number): number {
  const removed = db.prepare("DELETE FROM vec_rule WHERE seq = (SELECT seq FROM rule WHERE id = ?) AND version = ?").run(ruleId, version).changes;
  invalidateVectors(db);
  return removed;
}

/** Rows removed: every vector of a rule whose current version is rejected (rows from before the reject path deleted them). */
export function deleteRejectedVectors(db: Db): number {
  const removed = db
    .prepare(
      `DELETE FROM vec_rule WHERE seq IN (
         SELECT r.seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE c.status = 'rejected')`,
    )
    .run().changes;
  if (removed > 0) invalidateVectors(db);
  return removed;
}

/** Rows removed, all versions of the rule. */
export function deleteRuleVectors(db: Db, ruleId: string): number {
  const removed = db.prepare("DELETE FROM vec_rule WHERE seq = (SELECT seq FROM rule WHERE id = ?)").run(ruleId).changes;
  invalidateVectors(db);
  return removed;
}

/** Rows of a rule, all versions; `residue` reads this, because only this module names the table (AT6). */
export function countRuleVectors(db: Db, ruleId: string): number {
  const { n } = db.prepare("SELECT count(*) AS n FROM vec_rule WHERE seq = (SELECT seq FROM rule WHERE id = ?)").get(ruleId) as { n: number };
  return n;
}
