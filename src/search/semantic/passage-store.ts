import type { Db } from "../../db/connection.js";
import { passageEmbeddingText } from "../passages/build.js";
import type { ModelSpec } from "./models.js";
import { decodeVector, encodeVector } from "./vector-store.js";

/**
 * The only module with SQL on `vec_passage` besides the carry-over of `reindexPassages` and the purge
 * (D403). Same form as the rule vectors: float32 little-endian, L2-normalized, one row per passage of the
 * current version. A passage row is replaced on every re-index, so a vector in flight for a replaced row
 * finds no row at write time and is dropped.
 */

export interface PassageVectorRow {
  seq: number;
  model: string;
  dims: number;
  textSha256: string;
  vector: Float32Array;
}

export interface PassageNeighbour {
  seq: number;
  sourceId: string;
  version: number;
  passageNo: number;
  cosine: number;
}

interface Matrix {
  key: string;
  data: Float32Array;
  seqs: number[];
}

const matrices = new WeakMap<Db, Matrix>();

export function invalidatePassageVectors(db: Db): void {
  matrices.delete(db);
}

const NOT_REDACTED = "NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'source/' || p.source_id)";

/** Passages without a vector of this model and of their current text; with `force` all of them. */
export function missingPassageVectors(db: Db, spec: ModelSpec, opts?: { force: boolean }): { seq: number; text: string; textSha256: string }[] {
  const rows = db
    .prepare(
      `SELECT p.seq, p.title, p.heading_path, p.text, p.text_sha256, v.model, v.dims, v.text_sha256 AS stored
         FROM passage p LEFT JOIN vec_passage v ON v.seq = p.seq WHERE ${NOT_REDACTED} ORDER BY p.seq`,
    )
    .all() as { seq: number; title: string; heading_path: string | null; text: string; text_sha256: string; model: string | null; dims: number | null; stored: string | null }[];
  return rows
    .filter((r) => opts?.force === true || r.model !== spec.id || r.dims !== spec.dims || r.stored !== r.text_sha256)
    .map((r) => ({ seq: r.seq, text: passageEmbeddingText(r.title, r.heading_path === null ? [] : (JSON.parse(r.heading_path) as string[]), r.text), textSha256: r.text_sha256 }));
}

/** Writes in one transaction; a row whose passage is gone, redacted or of another text is dropped. */
export function writePassageVectors(db: Db, rows: readonly PassageVectorRow[], now: Date): { written: number; discarded: number } {
  const live = db.prepare(`SELECT p.text_sha256 FROM passage p WHERE p.seq = ? AND ${NOT_REDACTED}`).pluck();
  const upsert = db.prepare(
    `INSERT INTO vec_passage (seq, model, dims, text_sha256, vector, embedded_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (seq) DO UPDATE SET model = excluded.model, dims = excluded.dims, text_sha256 = excluded.text_sha256,
       vector = excluded.vector, embedded_at = excluded.embedded_at`,
  );
  const at = now.toISOString();
  const result = db.transaction(() => {
    let written = 0;
    for (const row of rows) {
      if (row.vector.length !== row.dims) throw new Error(`vector of ${String(row.vector.length)} values for dims ${String(row.dims)}`);
      if (live.get(row.seq) !== row.textSha256) continue;
      upsert.run(row.seq, row.model, row.dims, row.textSha256, encodeVector(row.vector), at);
      written++;
    }
    return { written, discarded: rows.length - written };
  })();
  if (result.written > 0) invalidatePassageVectors(db);
  return result;
}

function matrixOf(db: Db, spec: ModelSpec): Matrix {
  const key = `${spec.id}:${String(spec.dims)}`;
  const cached = matrices.get(db);
  if (cached?.key === key) return cached;
  const rows = db
    .prepare(
      `SELECT v.seq, v.vector FROM vec_passage v JOIN passage p ON p.seq = v.seq
        WHERE v.model = ? AND v.dims = ? AND v.text_sha256 = p.text_sha256 AND ${NOT_REDACTED} ORDER BY v.seq`,
    )
    .all(spec.id, spec.dims) as { seq: number; vector: Buffer }[];
  const data = new Float32Array(rows.length * spec.dims);
  rows.forEach((row, i) => {
    data.set(decodeVector(row.vector), i * spec.dims);
  });
  const matrix: Matrix = { key, data, seqs: rows.map((r) => r.seq) };
  matrices.set(db, matrix);
  return matrix;
}

/** Brute-force top `k` passages by cosine, ties by `seq`; the passage of every neighbour is read once. */
export function nearestPassages(db: Db, spec: ModelSpec, query: Float32Array, k: number): PassageNeighbour[] {
  if (query.length !== spec.dims) throw new Error(`query vector of ${String(query.length)} values for dims ${String(spec.dims)}`);
  if (k <= 0) return [];
  const matrix = matrixOf(db, spec);
  const scored: { seq: number; cosine: number }[] = [];
  for (let i = 0; i < matrix.seqs.length; i++) {
    let dot = 0;
    const offset = i * spec.dims;
    for (let d = 0; d < spec.dims; d++) dot += (matrix.data[offset + d] ?? 0) * (query[d] ?? 0);
    scored.push({ seq: matrix.seqs[i] ?? 0, cosine: dot });
  }
  scored.sort((a, b) => b.cosine - a.cosine || a.seq - b.seq);
  const read = db.prepare("SELECT source_id, version, passage_no FROM passage WHERE seq = ?");
  return scored.slice(0, k).flatMap(({ seq, cosine }) => {
    const row = read.get(seq) as { source_id: string; version: number; passage_no: number } | undefined;
    return row === undefined ? [] : [{ seq, sourceId: row.source_id, version: row.version, passageNo: row.passage_no, cosine }];
  });
}

/** Passages of the scope and how many have a fresh vector of this model. */
export function passageStats(db: Db, spec: ModelSpec): { total: number; embedded: number } {
  const total = db.prepare(`SELECT count(*) FROM passage p WHERE ${NOT_REDACTED}`).pluck().get() as number;
  return { total, embedded: matrixOf(db, spec).seqs.length };
}
