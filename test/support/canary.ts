import { readdirSync, readFileSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Db } from "../../src/db/connection.js";
import { reindexRule, ftsRow } from "../../src/db/fts.js";
import { writeEntityFts } from "../../src/graph/fts.js";
import { DEFAULT_OPTIONS, type LexicalOptions } from "../../src/search/lexical/options.js";
import { MODELS } from "../../src/search/semantic/models.js";
import { embeddingText, textSha256, type EmbeddingSource } from "../../src/search/semantic/text.js";
import { writeVectors } from "../../src/search/semantic/vector-store.js";
import { reindexPassages } from "../../src/db/passages.js";
import { writePassageVectors } from "../../src/search/semantic/passage-store.js";
import { insert, jamieSource, ruleRow, version } from "./db.js";
import { entry as sealedEntry, sealedInsert, sealedVersion, subject } from "./sealed.js";

// The canary of docs/redaction.md §13: in every content column of section 2, all data invented.

const SAFE = "qzxjkvwy";

/** Letters no fixture text uses, so its trigrams occur nowhere else, and no digit a tokenizer could split at. */
export function canaryWord(): string {
  const hex = randomUUID().replaceAll("-", "");
  return `qzxv${Array.from(hex, (c) => SAFE[Number.parseInt(c, 16) % SAFE.length] ?? "q").join("")}`;
}

export const SPEC = { ...MODELS["granite-embedding-311m-multilingual-r2"], dims: 4 };
export const AT = "2026-03-12T10:00:00Z";
export const MAIL = "mail:<canary-source@example.org>";
export const MEETING = "jamie:canary";
export const PAGE = "notion:0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c";
export const RULE = "acme-0001";
export const CITING = "acme-0002";
export const REJECTED = "acme-0003";
export const ENTITY = "acme-e0001";
export const LINK = "acme-l0001";

/** Every target that holds the canary. */
export const CANARY_TARGETS = [`rule/${RULE}`, `rule/${REJECTED}`, `source/${MEETING}`, `source/${MAIL}`, `source/${PAGE}`, `entity/${ENTITY}`, `link/${LINK}`];

/** A Notion page whose passages (D403) hold the word in title, heading path and text. */
function seedPassages(db: Db, word: string, lexical: LexicalOptions): void {
  insert(db, "source", jamieSource({ id: PAGE, kind: "notion", title: `Wiki ${word}`, sender: null, link: null, feeder: "connector:acme-notion" }));
  insert(db, "source_segment", { source_id: PAGE, n: 1, start_s: 0, speaker: null, text: `Im Wiki steht ${word} als Regel`, heading_path: JSON.stringify([`Kapitel ${word}`]) });
  reindexPassages(db, PAGE, lexical);
  const row = db.prepare("SELECT seq, text_sha256 FROM passage WHERE source_id = ?").get(PAGE) as { seq: number; text_sha256: string };
  writePassageVectors(db, [{ seq: row.seq, model: SPEC.id, dims: SPEC.dims, textSha256: row.text_sha256, vector: new Float32Array([0.5, 0.5, 0.5, 0.5]) }], new Date(AT));
}

function seedSources(db: Db, word: string): void {
  insert(db, "source", jamieSource({ id: MEETING, title: `Weekly ${word}`, sender: word, link: `https://jamie.example.org/${word}` }));
  insert(db, "source_segment", { source_id: MEETING, n: 1, start_s: 0, speaker: word, text: `Gesagt wurde ${word} in der Runde` });
  insert(db, "source_attachment", { source_id: MEETING, n: 1, filename: `${word}.pdf`, media_type: "application/pdf", size: 10, external: `paperless:${word}`, text: `Anhang ${word}`, text_origin: "ocr" });
  insert(db, "source", {
    id: MAIL, kind: "mail", title: `Betreff ${word}`, occurred_at: AT, sender: `${word}@example.org`, thread: MAIL, link: `https://mail.example.org/${word}`,
    excerpt: `Mail ${word}`, fulltext_sha256: "b".repeat(64), fetched_at: AT, feeder: "service:1",
  });
  insert(db, "source_auth", { source_id: MAIL, from_address: `${word}@example.org`, authentication_results: JSON.stringify([`dkim=pass ${word}`]) });
}

function seedRules(db: Db, word: string, lexical: LexicalOptions): void {
  for (const seq of [1, 2, 3]) insert(db, "rule", ruleRow(seq));
  const content = {
    statement: `Regel über ${word} und die Lieferzeit.`,
    quote: `bei ${word} müssen wir immer erst die Lieferzeit abfragen`,
    speaker: word,
    source_link: `https://jamie.example.org/${word}#t=120`,
    relations: JSON.stringify([{ kind: "product", name: word, ref: null }]),
    keywords: JSON.stringify([word]),
    reason: `Grund ${word}`,
  };
  insert(db, "rule_version", version({ ...content, source_id: MEETING }));
  insert(db, "rule_version", version({ ...content, source_id: MEETING, version: 2, status: "confirmed", changed_by: "person:1" }));
  insert(db, "decision", { rule_id: RULE, version: 1, kind: "confirm", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: `Bestätigt ${word}`, new_version: 2 });

  const citing = {
    rule_id: CITING, source_id: MAIL, timestamp_s: null, statement: "Die Aussage bleibt nach der Löschung der Quelle stehen.",
    quote: `aus der Mail ${word} stammt dieses wörtliche Zitat`, speaker: word, source_link: `https://mail.example.org/${word}`,
  };
  insert(db, "rule_version", version(citing));
  insert(db, "rule_version", version({ ...citing, version: 2, status: "confirmed", changed_by: "person:1" }));

  insert(db, "rule_version", version({ ...content, rule_id: REJECTED, source_id: MAIL, timestamp_s: null }));
  insert(db, "rule_version", version({ ...content, rule_id: REJECTED, source_id: MAIL, timestamp_s: null, version: 2, status: "rejected", changed_by: "person:1" }));
  const rejected = db.prepare("SELECT keywords, statement, relations, quote FROM rule_version WHERE rule_id = ? AND version = 2").get(REJECTED) as Parameters<typeof ftsRow>[0];
  const row = ftsRow(rejected);
  db.prepare("INSERT INTO rejected_fts (rowid, keywords, statement, relations, quote) VALUES (3, ?, ?, ?, ?)").run(row.keywords, row.statement, row.relations, row.quote);

  for (const id of [RULE, CITING, REJECTED]) reindexRule(db, id, lexical);
}

function seedVectors(db: Db): void {
  const rows = db.prepare("SELECT r.seq, c.version, c.statement, c.keywords, c.relations, c.reading, c.source_id, c.said_at FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE c.status <> 'rejected'").all() as (EmbeddingSource & { seq: number; version: number })[];
  writeVectors(db, rows.map((r) => ({ seq: r.seq, version: r.version, model: SPEC.id, dims: SPEC.dims, textSha256: textSha256(embeddingText(r)), vector: Float32Array.of(1, 0, 0, 0) })), new Date(AT));
}

function seedGraph(db: Db, word: string): void {
  insert(db, "entity", { seq: 1, id: ENTITY, scope: "acme", created_at: AT, created_by: "agent" });
  insert(db, "entity_version", {
    id: ENTITY, version: 1, type: "department", name: `Abteilung ${word}`, aliases: JSON.stringify([`Kurz ${word}`]), parent_id: null, status: "unconfirmed",
    valid_from: "2026-03-12", valid_to: null, evidence: `Beleg ${word}`, change: "create", channel: "mcp", changed_by: "service:1", changed_at: AT, reason: `Angelegt ${word}`,
  });
  insert(db, "entity_closure", { ancestor_id: ENTITY, descendant_id: ENTITY, depth: 0 });
  writeEntityFts(db, 1, `Abteilung ${word}`, [`Kurz ${word}`]);
  insert(db, "link", { follows_proposal: 0, seq: 1, id: LINK, from_ref: `rule/${CITING}`, to_ref: `entity/${ENTITY}`, type: "concerns", origin: "proposed", confidence: 0.7, reason: `Bezug ${word}`, evidence: `Beleg ${word}`, valid_from: AT, valid_to: null, created_at: AT, created_by: "service:1" });
  const review = { decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT };
  insert(db, "review", { via: "single", ...review, seq: 1, id: "acme-r0001", target: `entity/${ENTITY}@1`, verdict: "confirm", reason: `Passt ${word}`, new_version: 2 });
  insert(db, "review", { via: "single", ...review, seq: 2, id: "acme-r0002", target: `link/${LINK}`, verdict: "reject", reason: `Falsch ${word}`, new_version: null });
}

/** The canary in every content column, through the real index writers. */
export function seedCanary(db: Db, word: string, lexical: LexicalOptions = DEFAULT_OPTIONS): void {
  seedSources(db, word);
  seedPassages(db, word, lexical);
  seedRules(db, word, lexical);
  seedVectors(db);
  seedGraph(db, word);
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/** The byte scan of AC-1: UTF-8, UTF-16LE and UTF-16BE, in every file under a directory. */
export function filesHolding(dir: string, word: string): string[] {
  const needles = [Buffer.from(word, "utf8"), Buffer.from(word, "utf16le"), Buffer.from(word, "utf16le").swap16()];
  return filesUnder(dir).filter((file) => {
    const bytes = readFileSync(file);
    return needles.some((needle) => bytes.includes(needle));
  });
}

export function fts5Tables(db: Db): string[] {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%USING fts5(%' ORDER BY name").pluck().all() as string[];
}

function trigrams(word: string): string[] {
  return Array.from({ length: word.length - 2 }, (_, i) => word.slice(i, i + 3));
}

/** AC-2: terms of one FTS5 table that hold the canary or one of its trigrams, through a temporary `fts5vocab` instance table. */
export function vocabularyHits(db: Db, table: string, word: string): string[] {
  const vocab = `temp.vocab_${table}`;
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${vocab} USING fts5vocab(main, ${table}, instance)`);
  const terms = db.prepare(`SELECT DISTINCT term FROM ${vocab}`).pluck().all() as string[];
  db.exec(`DROP TABLE ${vocab}`);
  const grams = trigrams(word);
  return terms.filter((term) => grams.some((gram) => term.includes(gram)));
}

/** One column of the registry and the target whose tombstone removes it. */
export interface ColumnWord {
  word: string;
  target: string;
}

const COLUMN_RULE = "acme-0001";
const COLUMN_CITING = "acme-0002";
const COLUMN_SOURCE = "jamie:columns";
const COLUMN_MAIL = "mail:<columns@example.org>";
const COLUMN_ENTITY = "acme-e0001";
const COLUMN_LINK = "acme-l0001";

/**
 * A word of its own in every content column a tombstone removes, keyed `<table>.<column>/<kind>`, so a scrub test
 * shows which column gave the token. Also `control`: the statement of a rule that only loses its source, which stays.
 */
export function seedColumnWords(db: Db): { words: Map<string, ColumnWord>; control: string; targets: string[] } {
  const words = new Map<string, ColumnWord>();
  const put = (key: string, target: string): string => {
    const word = canaryWord();
    words.set(key, { word, target });
    return word;
  };
  const source = `source/${COLUMN_SOURCE}`;
  const mail = `source/${COLUMN_MAIL}`;
  const rule = `rule/${COLUMN_RULE}`;
  const entity = `entity/${COLUMN_ENTITY}`;
  const link = `link/${COLUMN_LINK}`;

  insert(db, "source", jamieSource({ id: "jamie:other" }));
  insert(db, "source", jamieSource({
    id: COLUMN_SOURCE,
    title: put("source.title/source", source),
    sender: put("source.sender/source", source),
    link: `https://jamie.example.org/${put("source.link/source", source)}`,
  }));
  insert(db, "source_segment", { source_id: COLUMN_SOURCE, n: 1, start_s: 0, speaker: put("source_segment.speaker/source", source), text: put("source_segment.text/source", source), heading_path: JSON.stringify([`Kapitel ${put("source_segment.heading_path/source", source)}`]) });
  insert(db, "source_attachment", {
    source_id: COLUMN_SOURCE, n: 1, filename: `${put("source_attachment.filename/source", source)}.pdf`, media_type: "application/pdf", size: 10,
    external: `paperless:${put("source_attachment.external/source", source)}`, text: put("source_attachment.text/source", source), text_origin: "ocr",
  });
  const later = { occurred_at: AT, changes: '["text"]', fetched_at: AT, feeder: "service:1" };
  insert(db, "source_version", {
    ...later, source_id: COLUMN_SOURCE, version: 2, title: put("source_version.title/source", source), sender: put("source_version.sender/source", source),
    link: `https://jamie.example.org/${put("source_version.link/source", source)}`, excerpt: null, fulltext_sha256: "c".repeat(64),
  });
  insert(db, "source_version_segment", { source_id: COLUMN_SOURCE, version: 2, n: 1, start_s: 0, speaker: put("source_version_segment.speaker/source", source), text: put("source_version_segment.text/source", source), heading_path: JSON.stringify([`Kapitel ${put("source_version_segment.heading_path/source", source)}`]) });
  insert(db, "source_version_attachment", {
    source_id: COLUMN_SOURCE, version: 2, n: 1, filename: `${put("source_version_attachment.filename/source", source)}.pdf`, media_type: "application/pdf", size: 10,
    external: `paperless:${put("source_version_attachment.external/source", source)}`, text: put("source_version_attachment.text/source", source), text_origin: "ocr",
  });
  insert(db, "source_participant", { source_id: COLUMN_SOURCE, version: 2, n: 1, name: put("source_participant.name/source", source), address: `${put("source_participant.address/source", source)}@example.org` });
  insert(db, "source", { id: COLUMN_MAIL, kind: "mail", title: "Betreff", occurred_at: AT, sender: "s@example.org", thread: COLUMN_MAIL, link: null, excerpt: put("source.excerpt/source", mail), fulltext_sha256: "b".repeat(64), fetched_at: AT, feeder: "service:1" });
  insert(db, "source_version", { ...later, source_id: COLUMN_MAIL, version: 2, title: "Betreff", sender: null, link: null, excerpt: put("source_version.excerpt/source", mail), fulltext_sha256: "c".repeat(64) });
  insert(db, "source_auth", { source_id: COLUMN_MAIL, from_address: `${put("source_auth.from_address/source", mail)}@example.org`, authentication_results: JSON.stringify(["dkim=pass"]) });

  for (const seq of [1, 2]) insert(db, "rule", ruleRow(seq));
  insert(db, "rule_version", version({
    rule_id: COLUMN_RULE, source_id: "jamie:other",
    statement: put("rule_version.statement/rule", rule),
    quote: put("rule_version.quote/rule", rule),
    source_link: `https://jamie.example.org/${put("rule_version.source_link/rule", rule)}`,
    speaker: put("rule_version.speaker/rule", rule),
    relations: JSON.stringify([{ kind: "product", name: put("rule_version.relations/rule", rule), ref: null }]),
    keywords: JSON.stringify([put("rule_version.keywords/rule", rule)]),
    reason: put("rule_version.reason/rule", rule),
    // docs/memory.md §3: a kind with details, and reading fields, so both new columns carry a word.
    kind: "fact",
    details: JSON.stringify({ subject: "entity/acme-e0001", key: "headcount", value: put("rule_version.details/rule", rule) }),
    reading: JSON.stringify({ context: { value: `Im Gespräch über ${put("rule_version.reading/rule", rule)} genannt.`, origin: "extractor" }, questions: null, applies_when: null }),
  }));
  insert(db, "decision", { rule_id: COLUMN_RULE, version: 1, kind: "review", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: put("decision.reason/rule", rule), new_version: null });
  insert(db, "trust_ask", { rule_id: COLUMN_RULE, version: 1, asked_by: "agent:1", reason: `Gebraucht für ${put("trust_ask.reason/rule", rule)} im Angebot`, asked_at: AT });
  const control = canaryWord();
  insert(db, "rule_version", version({
    rule_id: COLUMN_CITING, source_id: COLUMN_SOURCE, statement: control,
    quote: put("rule_version.quote/source", source),
    source_link: `https://jamie.example.org/${put("rule_version.source_link/source", source)}`,
    speaker: put("rule_version.speaker/source", source),
    kind: "fact",
    details: JSON.stringify({ subject: "entity/acme-e0001", key: "headcount", value: put("rule_version.details/source", source) }),
  }));

  insert(db, "entity", { seq: 1, id: COLUMN_ENTITY, scope: "acme", created_at: AT, created_by: "agent" });
  insert(db, "entity_version", {
    id: COLUMN_ENTITY, version: 1, type: "department", name: put("entity_version.name/entity", entity), aliases: JSON.stringify([put("entity_version.aliases/entity", entity)]), parent_id: null, status: "unconfirmed",
    valid_from: "2026-03-12", valid_to: null, evidence: put("entity_version.evidence/entity", entity), change: "create", channel: "mcp", changed_by: "service:1", changed_at: AT, reason: put("entity_version.reason/entity", entity),
  });
  insert(db, "entity_closure", { ancestor_id: COLUMN_ENTITY, descendant_id: COLUMN_ENTITY, depth: 0 });
  insert(db, "link", { follows_proposal: 0, seq: 1, id: COLUMN_LINK, from_ref: `rule/${COLUMN_CITING}`, to_ref: entity, type: "concerns", origin: "proposed", confidence: 0.7, reason: put("link.reason/link", link), evidence: put("link.evidence/link", link), valid_from: AT, valid_to: null, created_at: AT, created_by: "service:1" });
  const review = { decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT };
  insert(db, "review", { via: "single", ...review, seq: 1, id: "acme-r0001", target: `${entity}@1`, verdict: "confirm", reason: put("review.reason/entity", entity), new_version: 2 });
  insert(db, "review", { via: "single", ...review, seq: 2, id: "acme-r0002", target: link, verdict: "reject", reason: put("review.reason/link", link), new_version: null });
  insert(db, "entity_identifier", {
    seq: 1, id: "acme-i0001", entity_id: COLUMN_ENTITY, kind: "email", system: null, value: `${put("entity_identifier.value/entity", entity)}@example.org`, role_address: 0, origin: "deterministic",
    evidence: put("entity_identifier.evidence/entity", entity), display_name: put("entity_identifier.display_name/entity", entity), display_as_of: AT, valid_from: AT, valid_until: null, created_by: "code", ended_by: null,
  });
  insert(db, "entity", { seq: 2, id: "acme-e0002", scope: "acme", created_at: AT, created_by: "agent" });
  const merged = { id: "acme-e0002", type: "department", name: "Zweitname", aliases: "[]", parent_id: null, valid_from: "2026-03-12", evidence: null, changed_at: AT, reason: "seeded" };
  insert(db, "entity_version", { ...merged, version: 1, status: "unconfirmed", valid_to: null, change: "create", channel: "mcp", changed_by: "service:1" });
  insert(db, "entity_version", { ...merged, version: 2, status: "archived", valid_to: "2026-03-12", change: "archive", channel: "approval", changed_by: "person:1" });
  insert(db, "entity_merge", {
    seq: 1, id: "acme-m0001", from_id: "acme-e0002", into_id: COLUMN_ENTITY, from_version: 2, ...review,
    reason: put("entity_merge.reason/entity", entity), moved: JSON.stringify({ identifiers: [], links: [] }),
  });
  insert(db, "entity_split", {
    seq: 1, id: "acme-s0001", merge_id: "acme-m0001", revived_version: 3, ...review,
    reason: put("entity_split.reason/entity", entity), moved_back: JSON.stringify({ identifiers: [], links: [] }), undecided: JSON.stringify({ identifiers: [], links: [] }),
  });
  insert(db, "move_request", {
    seq: 1, id: "acme-q0001", entity_id: COLUMN_ENTITY, base_version: 1, from_parent: null, to_parent: null, subtree_size: 1, holds_below: 0,
    reason: put("move_request.reason/entity", entity), channel: "mcp", requested_by: "service:1", requested_at: AT, status: "open",
    decided_by: null, decided_by_identity: null, decided_at: null, decision_reason: null, new_version: null,
  });
  db.prepare("UPDATE move_request SET status = 'declined', decided_by = 'person:1', decided_by_identity = 'anna@example.org', decided_at = ?, decision_reason = ? WHERE id = 'acme-q0001'").run(AT, put("move_request.decision_reason/entity", entity));
  sealedInsert(db, "sealed_entry", sealedEntry(1));
  sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 1));
  sealedInsert(db, "sealed_version_subject", subject("acme-s0001", 1, 1, { subject_type: "entity", subject_ref: entity, subject_label: put("sealed_version_subject.subject_label/entity", entity) }));
  return { words, control, targets: [source, mail, rule, entity, link] };
}
