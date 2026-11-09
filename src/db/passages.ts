import { LexicalIndex, type LexicalDoc } from "../search/lexical/index.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import { PASSAGE_TABLES } from "../search/lexical/schema.js";
import { buildPassages, PASSAGE_BUILDER_VERSION, type PassageSegment, passageSha256 } from "../search/passages/build.js";
import { invalidatePassageVectors } from "../search/semantic/passage-store.js";
import type { Db } from "./connection.js";

/**
 * The one writer of `passage` and `lex_passage_*` (D403), apart from the purge. Called in the transaction
 * that stored a source version, so a new version's passages exist together with it, and an old version's
 * are gone with it. Vectors of an unchanged passage text are carried over to the new rows, so only what
 * changed is embedded again.
 */

const BUILD_KEY = "passages";

export interface PassageRow {
  seq: number;
  source_id: string;
  version: number;
  passage_no: number;
  title: string;
  heading_path: string | null;
  seg_from: number;
  seg_to: number;
  text: string;
  text_sha256: string;
  edited_at: string;
}

const PASSAGE_COLUMNS = "seq, source_id, version, passage_no, title, heading_path, seg_from, seg_to, text, text_sha256, edited_at";

function lexicalDoc(row: PassageRow): LexicalDoc {
  const path = row.heading_path === null ? [] : (JSON.parse(row.heading_path) as string[]);
  return {
    seq: row.seq,
    status: "confirmed",
    validFrom: row.edited_at.slice(0, 10),
    validUntil: null,
    keywords: [row.title, ...path].join(" "),
    statement: row.text,
    relations: "",
    quote: "",
    reading: "",
  };
}

function allPassages(db: Db): PassageRow[] {
  return db.prepare(`SELECT ${PASSAGE_COLUMNS} FROM passage ORDER BY seq`).all() as PassageRow[];
}

const indexes = new WeakMap<Db, { key: string; index: LexicalIndex }>();

function redacted(db: Db, sourceId: string): boolean {
  return db.prepare("SELECT 1 FROM redaction WHERE target = ?").get(`source/${sourceId}`) !== undefined;
}

/** Only pages a Notion connector fetched have passages (D403); a copy in a foreign file or a manual note has none. */
const CUT_SOURCE = "kind = 'notion' AND feeder LIKE 'connector:%'";

/** Cuts the current version of one source into `passage` rows; no lexical rows. Returns the rows written. */
function cut(db: Db, sourceId: string): PassageRow[] {
  const head = db
    .prepare(`SELECT version, title, occurred_at, fetched_at FROM current_source WHERE id = ? AND ${CUT_SOURCE}`)
    .get(sourceId) as { version: number; title: string | null; occurred_at: string | null; fetched_at: string } | undefined;
  if (head === undefined || redacted(db, sourceId)) return [];
  const segments = (
    db.prepare("SELECT n, text, heading_path FROM current_source_segment WHERE source_id = ? ORDER BY n").all(sourceId) as { n: number; text: string; heading_path: string | null }[]
  ).map((row): PassageSegment => ({ n: row.n, text: row.text, heading_path: row.heading_path === null ? undefined : (JSON.parse(row.heading_path) as string[]) }));
  const title = head.title ?? "";
  const editedAt = head.occurred_at ?? head.fetched_at;
  const insert = db.prepare(
    `INSERT INTO passage (source_id, version, passage_no, title, heading_path, seg_from, seg_to, text, text_sha256, edited_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${PASSAGE_COLUMNS}`,
  );
  return buildPassages(segments).map(
    (draft) =>
      insert.get(
        sourceId,
        head.version,
        draft.passage_no,
        title,
        draft.heading_path.length === 0 ? null : JSON.stringify(draft.heading_path),
        draft.seg_from,
        draft.seg_to,
        draft.text,
        passageSha256(title, draft.heading_path, draft.text),
        editedAt,
      ) as PassageRow,
  );
}

/** Builds every passage again from the current source versions; the vectors go, the indexer embeds anew. */
function rebuildAll(db: Db, index: LexicalIndex): void {
  db.transaction(() => {
    db.exec("DELETE FROM vec_passage; DELETE FROM passage;");
    const ids = db.prepare(`SELECT id FROM source WHERE ${CUT_SOURCE} ORDER BY rowid`).pluck().all() as string[];
    for (const id of ids) cut(db, id);
    index.rebuild(allPassages(db).map(lexicalDoc));
    db.prepare("INSERT INTO lex_passage_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(BUILD_KEY, String(PASSAGE_BUILDER_VERSION));
  })();
  invalidatePassageVectors(db);
}

/**
 * The passage index of a scope connection: built from the sources when the file was never indexed, or with
 * another cut ({@link PASSAGE_BUILDER_VERSION}) or other content-relevant lexical options.
 */
export function passageIndex(db: Db, options: LexicalOptions): LexicalIndex {
  const key = JSON.stringify(options);
  const cached = indexes.get(db);
  const index = cached?.key === key ? cached.index : LexicalIndex.open(db, options, () => allPassages(db).map(lexicalDoc), PASSAGE_TABLES);
  const built = db.prepare("SELECT value FROM lex_passage_meta WHERE key = ?").pluck().get(BUILD_KEY) as string | undefined;
  if (built !== String(PASSAGE_BUILDER_VERSION)) rebuildAll(db, index);
  indexes.set(db, { key, index });
  return index;
}

/** Forgets the index of a connection, so its vocabulary cache holds no purged term. */
export function dropPassageIndex(db: Db): void {
  indexes.delete(db);
}

/**
 * Replaces the passages of one source with those of its current version. Call inside the transaction
 * that stored the version. A source of another kind, or a redacted one, ends up without passages.
 * True when anything changed, so the caller wakes the vector indexer.
 */
export function reindexPassages(db: Db, sourceId: string, options: LexicalOptions): boolean {
  const index = passageIndex(db, options);
  const old = db.prepare(`SELECT ${PASSAGE_COLUMNS} FROM passage WHERE source_id = ?`).all(sourceId) as PassageRow[];
  const vectors = new Map(
    (
      db
        .prepare("SELECT v.text_sha256, v.model, v.dims, v.vector, v.embedded_at FROM vec_passage v JOIN passage p ON p.seq = v.seq WHERE p.source_id = ?")
        .all(sourceId) as { text_sha256: string; model: string; dims: number; vector: Buffer; embedded_at: string }[]
    ).map((v) => [v.text_sha256, v]),
  );
  const dropVector = db.prepare("DELETE FROM vec_passage WHERE seq = ?");
  for (const row of old) {
    index.remove(row.seq);
    dropVector.run(row.seq);
  }
  db.prepare("DELETE FROM passage WHERE source_id = ?").run(sourceId);
  const fresh = cut(db, sourceId);
  const carry = db.prepare("INSERT INTO vec_passage (seq, model, dims, text_sha256, vector, embedded_at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const row of fresh) {
    index.upsert(lexicalDoc(row));
    const v = vectors.get(row.text_sha256);
    if (v !== undefined) carry.run(row.seq, v.model, v.dims, v.text_sha256, v.vector, v.embedded_at);
  }
  if (old.length > 0 || fresh.length > 0) invalidatePassageVectors(db);
  return old.length > 0 || fresh.length > 0;
}

/** The tables of the passage index; `DERIVED_PURGES` names them (docs/redaction.md 4.2). */
export const PASSAGE_INDEX_TABLES = [
  "passage",
  "lex_passage_word",
  "lex_passage_stem",
  "lex_passage_tri",
  "lex_passage_doc",
  "lex_passage_meta",
  "lex_passage_word_vocab",
  "lex_passage_stem_vocab",
  "vec_passage",
] as const;

/**
 * A source was redacted: its passages, their lexical rows and vectors go. FTS5 rows are deleted by rowid, so
 * no text of them is left; the cached index of the connection is dropped with its vocabulary.
 */
export function purgeSourcePassages(db: Db, sourceId: string): number {
  const seqs = db.prepare("SELECT seq FROM passage WHERE source_id = ?").pluck().all(sourceId) as number[];
  const byRowid = [
    ...["lex_passage_word", "lex_passage_stem", "lex_passage_tri"].map((table) => db.prepare(`DELETE FROM ${table} WHERE rowid = ?`)),
    db.prepare("DELETE FROM lex_passage_doc WHERE seq = ?"),
  ];
  const dropVector = db.prepare("DELETE FROM vec_passage WHERE seq = ?");
  let removed = 0;
  for (const seq of seqs) {
    for (const remove of byRowid) remove.run(seq);
    removed += dropVector.run(seq).changes;
  }
  removed += db.prepare("DELETE FROM passage WHERE source_id = ?").run(sourceId).changes;
  dropPassageIndex(db);
  invalidatePassageVectors(db);
  return removed;
}

/** Passages of a source and their vectors; the preview of a redaction counts them as index rows. */
export function countSourcePassages(db: Db, sourceId: string): number {
  return db
    .prepare("SELECT count(*) + count(v.seq) FROM passage p LEFT JOIN vec_passage v ON v.seq = p.seq WHERE p.source_id = ?")
    .pluck()
    .get(sourceId) as number;
}

/**
 * What of a source is still in the passage index; the residue check of a redaction reads it. Rows of
 * `lex_passage_doc` and `vec_passage` without a passage count too: they could only be left by a purge
 * that stopped halfway.
 */
export function passageResidue(db: Db, sourceId: string): number {
  const own = db.prepare("SELECT count(*) FROM passage WHERE source_id = ?").pluck().get(sourceId) as number;
  const orphans = db
    .prepare(
      `SELECT (SELECT count(*) FROM lex_passage_doc d WHERE NOT EXISTS (SELECT 1 FROM passage p WHERE p.seq = d.seq))
            + (SELECT count(*) FROM vec_passage v WHERE NOT EXISTS (SELECT 1 FROM passage p WHERE p.seq = v.seq))`,
    )
    .pluck()
    .get() as number;
  return own + orphans;
}
