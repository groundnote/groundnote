import { describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { normalize } from "../../../src/search/semantic/embedder.js";
import { MODELS, type ModelSpec } from "../../../src/search/semantic/models.js";
import { embeddingText, textSha256, type EmbeddingSource } from "../../../src/search/semantic/text.js";
import {
  decodeVector,
  deleteRuleVectors,
  deleteVersionVectors,
  encodeVector,
  indexStats,
  invalidateVectors,
  missingVectors,
  nearest,
  writeVectors,
  type VectorRow,
} from "../../../src/search/semantic/vector-store.js";
import { reindexRule } from "../../../src/db/fts.js";
import { closeStores, insert, NOW, ruleRow, seededScope, version, type Stores } from "../../support/db.js";
import { SETTINGS } from "../support.js";

const GRANITE: ModelSpec = { ...MODELS["granite-embedding-311m-multilingual-r2"], dims: 3 };
const SMALL: ModelSpec = { ...MODELS["granite-embedding-97m-multilingual-r2"], dims: 3 };

const id = (seq: number): string => `acme-${String(seq).padStart(4, "0")}`;
const statementOf = (seq: number, v = 1): string => `Rule number ${String(seq)} in version ${String(v)} applies.`;

function addRule(db: Db, seq: number): void {
  insert(db, "rule", ruleRow(seq));
  insert(db, "rule_version", version({ rule_id: id(seq), statement: statementOf(seq) }));
}

function addVersion(db: Db, seq: number, v: number, status: string, statement = statementOf(seq, v)): void {
  const validUntil = status === "superseded" ? "2026-03-20" : null;
  insert(db, "rule_version", version({ rule_id: id(seq), version: v, status, statement, valid_until: validUntil, changed_at: "2026-03-13T10:00:00Z" }));
}

/** Rules 1..n, each at version 1 (proposed). */
function scope(n: number): { stores: Stores; db: Db } {
  const seeded = seededScope();
  for (let seq = 2; seq <= n; seq++) addRule(seeded.db, seq);
  return seeded;
}

function textOf(db: Db, seq: number): string {
  const row = db.prepare("SELECT c.statement, c.keywords, c.relations, c.reading, c.source_id, c.said_at FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.seq = ?").get(seq) as EmbeddingSource;
  return embeddingText(row);
}

function row(db: Db, seq: number, values: number[], spec: ModelSpec = GRANITE, v = 1): VectorRow {
  return { seq, version: v, model: spec.id, dims: spec.dims, textSha256: textSha256(textOf(db, seq)), vector: normalize(Float32Array.from(values)) };
}

const seqs = (rows: readonly { seq: number }[]): number[] => rows.map((r) => r.seq);

describe("vector BLOB", () => {
  it("round-trips float32 little-endian", () => {
    const vector = Float32Array.from([1, -0.5, 0.25, 3.4028234663852886e38]);
    const blob = encodeVector(vector);
    expect(blob.length).toBe(16);
    expect(blob.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x00, 0x80, 0x3f]));
    expect(decodeVector(blob)).toEqual(vector);
  });

  it("decodes a BLOB at an unaligned offset through an aligned copy and refuses a partial float", () => {
    const vector = Float32Array.from([1, -0.5, 0.25]);
    const pool = Buffer.alloc(13);
    encodeVector(vector).copy(pool, 1);
    const unaligned = pool.subarray(1);
    expect(unaligned.byteOffset % 4).not.toBe(0);
    expect(decodeVector(unaligned)).toEqual(vector);
    expect(() => decodeVector(Buffer.alloc(5))).toThrow(/not float32/);
  });
});

describe("rejected rules (stages-b-c.md §5.3)", () => {
  it("reindexRule deletes every vector of a rule that is rejected", () => {
    const { stores, db } = scope(2);
    writeVectors(db, [row(db, 1, [1, 0, 0]), row(db, 2, [0, 1, 0])], NOW);
    const current = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(id(2)) as Record<string, string | number | null>;
    insert(db, "rule_version", { ...current, version: 2, status: "rejected", reason: "wrong", changed_at: "2026-10-03T08:00:00Z" });
    reindexRule(db, id(2), SETTINGS.lexical);
    const left = db.prepare("SELECT seq FROM vec_rule ORDER BY seq").all() as { seq: number }[];
    expect(seqs(left)).toEqual([1]);
    expect(seqs(nearest(db, GRANITE, normalize(Float32Array.from([0, 1, 0])), 5, true))).toEqual([1]);
    closeStores(stores);
  });
});

describe("vector store", () => {
  it("writes rows that match the current text and lists what is missing", () => {
    const { stores, db } = scope(3);
    expect(seqs(missingVectors(db, GRANITE))).toEqual([1, 2, 3]);
    expect(missingVectors(db, GRANITE)[0]?.text).toBe(textOf(db, 1));
    expect(writeVectors(db, [row(db, 1, [1, 0, 0]), row(db, 2, [0, 1, 0])], NOW)).toEqual({ written: 2, discarded: 0 });
    expect(seqs(missingVectors(db, GRANITE))).toEqual([3]);
    expect(seqs(missingVectors(db, GRANITE, { force: true }))).toEqual([1, 2, 3]);
    expect(indexStats(db, GRANITE)).toEqual({ total: 3, embedded: 2, otherModel: 0 });
    const stored = db.prepare("SELECT model, dims, embedded_at, length(vector) AS bytes FROM vec_rule WHERE seq = 1").get();
    expect(stored).toEqual({ model: "granite-embedding-311m-multilingual-r2", dims: 3, embedded_at: NOW.toISOString(), bytes: 12 });
    closeStores(stores);
  });

  it("counts rows of another model or dimension as missing", () => {
    const { stores, db } = scope(2);
    writeVectors(db, [row(db, 1, [1, 0, 0], SMALL), row(db, 2, [0, 1, 0])], NOW);
    expect(seqs(missingVectors(db, GRANITE))).toEqual([1]);
    expect(indexStats(db, GRANITE)).toEqual({ total: 2, embedded: 1, otherModel: 1 });
    const wider: ModelSpec = { ...GRANITE, dims: 4 };
    expect(seqs(missingVectors(db, wider))).toEqual([1, 2]);
    expect(indexStats(db, wider)).toEqual({ total: 2, embedded: 0, otherModel: 2 });
    closeStores(stores);
  });

  it("a new version, a changed text and a rejection make a rule missing or drop it", () => {
    const { stores, db } = scope(3);
    writeVectors(db, [row(db, 1, [1, 0, 0]), row(db, 2, [0, 1, 0]), row(db, 3, [0, 0, 1])], NOW);
    addVersion(db, 1, 2, "confirmed", statementOf(1, 1));
    addVersion(db, 2, 2, "confirmed");
    addVersion(db, 3, 2, "rejected");
    // Rule 1: new version, same text → missing (the row belongs to version 1). Rule 2: new text. Rule 3: rejected.
    expect(missingVectors(db, GRANITE).map((m) => [m.seq, m.version])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(indexStats(db, GRANITE)).toEqual({ total: 2, embedded: 0, otherModel: 0 });
    expect(nearest(db, GRANITE, normalize(Float32Array.from([0, 0, 1])), 10, true)).toEqual([]);
    closeStores(stores);
  });

  it("discards stale in-flight rows and deletes rows of older versions", () => {
    const { stores, db } = scope(3);
    writeVectors(db, [row(db, 1, [1, 0, 0])], NOW);
    const staleText = row(db, 2, [0, 1, 0]);
    const inFlight = row(db, 3, [0, 0, 1]);
    addVersion(db, 1, 2, "confirmed");
    addVersion(db, 2, 2, "confirmed");
    addVersion(db, 3, 2, "rejected");
    const wrongHash = { ...row(db, 1, [1, 0, 0], GRANITE, 2), textSha256: "0".repeat(64) };
    expect(writeVectors(db, [staleText, inFlight, { ...staleText, version: 2 }, wrongHash, { ...row(db, 1, [1, 1, 0], GRANITE, 2) }], NOW)).toEqual({ written: 1, discarded: 4 });
    expect(db.prepare("SELECT seq, version FROM vec_rule ORDER BY seq").all()).toEqual([{ seq: 1, version: 2 }]);
    closeStores(stores);
  });

  it("refuses a vector whose length differs from dims", () => {
    const { stores, db } = scope(1);
    expect(() => writeVectors(db, [{ ...row(db, 1, [1, 0, 0]), dims: 4 }], NOW)).toThrow(/dims/);
    closeStores(stores);
  });

  it("delete functions return counts and clear the cache", () => {
    const { stores, db } = scope(2);
    writeVectors(db, [row(db, 1, [1, 0, 0]), row(db, 2, [0, 1, 0])], NOW);
    const query = normalize(Float32Array.from([1, 0, 0]));
    expect(seqs(nearest(db, GRANITE, query, 5, true))).toEqual([1, 2]);
    expect(deleteVersionVectors(db, id(1), 2)).toBe(0);
    expect(deleteVersionVectors(db, id(1), 1)).toBe(1);
    expect(seqs(nearest(db, GRANITE, query, 5, true))).toEqual([2]);
    expect(deleteRuleVectors(db, id(2))).toBe(1);
    expect(nearest(db, GRANITE, query, 5, true)).toEqual([]);
    expect(deleteRuleVectors(db, "acme-9999")).toBe(0);
    closeStores(stores);
  });
});

describe("nearest", () => {
  it("orders by cosine, breaks ties by seq and bounds k", () => {
    const { stores, db } = scope(4);
    writeVectors(db, [row(db, 4, [1, 0, 0]), row(db, 2, [1, 0, 0]), row(db, 3, [1, 1, 0]), row(db, 1, [0, 0, 1])], NOW);
    const query = normalize(Float32Array.from([1, 0, 0]));
    const hits = nearest(db, GRANITE, query, 10, true);
    expect(seqs(hits)).toEqual([2, 4, 3, 1]);
    expect(hits[0]).toEqual({ seq: 2, version: 1, ruleId: id(2), cosine: expect.closeTo(1, 6) as unknown });
    expect(hits[2]?.cosine).toBeCloseTo(Math.SQRT1_2, 6);
    expect(seqs(nearest(db, GRANITE, query, 2, true))).toEqual([2, 4]);
    expect(nearest(db, GRANITE, query, 0, true)).toEqual([]);
    closeStores(stores);
  });

  it("returns proposals only on request and only current versions", () => {
    const { stores, db } = scope(3);
    addVersion(db, 1, 2, "confirmed");
    addVersion(db, 3, 2, "confirmed");
    addVersion(db, 3, 3, "superseded");
    writeVectors(db, [row(db, 1, [1, 0, 0], GRANITE, 2), row(db, 2, [1, 0, 0])], NOW);
    const query = normalize(Float32Array.from([1, 0, 0]));
    expect(seqs(nearest(db, GRANITE, query, 10, false))).toEqual([1]);
    expect(seqs(nearest(db, GRANITE, query, 10, true))).toEqual([1, 2]);
    addVersion(db, 1, 3, "superseded");
    invalidateVectors(db);
    expect(seqs(nearest(db, GRANITE, query, 10, true))).toEqual([2]);
    closeStores(stores);
  });

  it("uses only rows of the requested model and refuses a query of another length", () => {
    const { stores, db } = scope(2);
    writeVectors(db, [row(db, 1, [1, 0, 0], SMALL), row(db, 2, [1, 0, 0])], NOW);
    const query = normalize(Float32Array.from([1, 0, 0]));
    expect(seqs(nearest(db, GRANITE, query, 10, true))).toEqual([2]);
    expect(seqs(nearest(db, SMALL, query, 10, true))).toEqual([1]);
    expect(() => nearest(db, GRANITE, Float32Array.from([1, 0]), 10, true)).toThrow(/dims/);
    closeStores(stores);
  });
});
