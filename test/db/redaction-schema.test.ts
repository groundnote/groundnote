import { migration as ops0005 } from "../../src/db/migrations/ops/0005-redaction-keys.js";
import { DERIVED_PURGES } from "../../src/redaction/derived.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { compact, openConnection } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { migration as m0006 } from "../../src/db/migrations/scope/0006-redaction.js";
import {
  REDACTED_ADDRESS,
  REDACTED_RESULTS,
  REDACTED_TEXT,
  REDACTION_COLUMNS,
  redactionSql,
} from "../../src/db/redaction-columns.js";
import { closeStores, insert, NOW, openStores, tempDir } from "../support/db.js";
import { emptyScope, seed } from "../support/redaction.js";

// P6 of docs/redaction.md 3.5: every table of a scope file and of ops.sqlite is classified, and the
// end state of all migrations equals the generator of the registry.

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  pk: number;
  hidden: number;
}

const FTS_COLUMNS = ["keywords", "statement", "relations", "quote"];
const READING_FTS_COLUMNS = [...FTS_COLUMNS, "reading"];
const VOCAB_COLUMNS = ["term", "doc", "cnt"];

/** Group 2 to 4 of section 3.2: the text-holding columns of every table outside the registry. */
const CLASSIFIED: Readonly<Record<string, readonly string[]>> = {
  meta: ["scope", "created_at"],
  rule: ["id", "created_at", "created_by"],
  entity: ["id", "scope", "created_at", "created_by"],
  entity_closure: ["ancestor_id", "descendant_id"],
  classification: ["rule_id", "ruleset", "mode", "classes", "exceptions", "patterns", "detector", "sender", "sender_basis", "model", "outcome", "reasons", "basis", "classified_at", "trust", "trust_bases"],
  // §17.3 (E-008 V6): where a feeder found a mail; ids, the operator's own mailbox address, an enum and a time, no text
  // of the source, so a source's tombstone leaves it.
  source_sighting: ["source_id", "feeder", "mailbox", "folder", "first_seen_at", "proof", "text_form"],
  // §17.5 (E-008 V7c): the judge's kept `supported`; a rule id and a time, no text, so a rule's tombstone leaves it.
  quote_supported: ["rule_id", "judged_at"],
  // §17.4 (E-008 V9): the independence verdict that carried an adoption; ids, an enum and a time, no text.
  corroboration_check: ["rule_id", "source_id", "verdict", "basis", "checked_at"],
  // approval-modes.md §2, D455: the approval reruns and their adoptions; ids, enums, a ruleset id and a time, no text.
  approval_rerun: ["started_at", "started_by", "mode", "ruleset"],
  approval_rerun_adoption: ["rule_id"],
  // D458: the weekly samples, their items and the releases of the brake; ids, counts, times and the operator's own reason.
  auto_sample: ["week", "drawn_at"],
  auto_sample_item: ["rule_id"],
  sample_brake_release: ["released_at", "released_by", "released_by_identity", "reason"],
  // D465: the discard policies, their withdrawal, the person's attestation with its set and revocation, the runs and
  // their rejections; ids, enums, hashes, counts, times and the person's grant and e-mail as in `decision`, no text of a
  // rule or a source.
  discard_policy: ["drafted_at", "exception", "source_ids", "source_kind", "proposal_kind", "extracted_before", "action", "policy_sha256"],
  discard_policy_withdrawal: ["withdrawn_at", "withdrawn_by"],
  discard_policy_attestation: ["attested_at", "attested_by", "attested_by_identity", "via", "policy_sha256", "match_sha256"],
  discard_policy_member: ["rule_id"],
  discard_policy_revocation: ["revoked_at", "revoked_by", "revoked_by_identity", "via"],
  discard_policy_run: ["started_at", "started_by"],
  discard_policy_rejection: ["rule_id"],
  // D480: the standing discard policy, its revocation and its rejections; ids, enums and times, the person as in decision.
  standing_discard_policy: ["hits", "attested_at", "attested_by", "attested_by_identity", "via"],
  standing_discard_revocation: ["revoked_at", "revoked_by", "revoked_by_identity", "via"],
  standing_discard_rejection: ["hit", "rule_id", "original_rule_id", "discarded_at", "via"],
  // D470: the rejudge's answers per source version and its runs; a rule id, enums, counts and times, no text.
  quote_rejudge: ["rule_id", "window_from", "verdict", "judged_at"],
  quote_rejudge_run: ["finished_at", "halted"],
  // D479: the sample judge's judgements and runs; a rule id, enums, positions, counts and times, never the model's text.
  auto_sample_judgement: ["run", "rule_id", "verdict", "reason", "evidence_field", "judged_at"],
  auto_sample_judge_run: ["finished_at", "halted"],
  secret_finding: ["source_id", "ruleset", "patterns", "grant_id", "channel", "found_at"],
  redaction: ["id", "target", "category", "decided_by", "decided_by_identity", "redacted_at"],
  redaction_seal: [],
  structure_classification: ["target", "ruleset", "mode", "exceptions", "detector", "outcome", "reasons", "basis", "classified_at"],
  structure_adoption: ["target", "mode", "decided_by", "decided_at"],
  structure_release: ["parent_id"],
  move_request_member: ["request_id", "entity_id"],
  source_event: ["source_id", "kind", "actor", "ref", "at"],
  rule_source_check: ["rule_id", "source_id", "outcome", "at"],
  schema_applied: ["applied_at"],
  feedback: ["search_id", "ref", "verdict", "given_by", "given_at"],
  search_log: ["id", "at", "grant_id", "channel", "operation", "refs", "terms", "variants", "stages", "input_sha256"],
  vec_rule: ["model", "text_sha256", "embedded_at", "vector"],
  rule_fts: READING_FTS_COLUMNS,
  rejected_fts: FTS_COLUMNS,
  lex_word: READING_FTS_COLUMNS,
  lex_stem: READING_FTS_COLUMNS,
  lex_tri: ["body"],
  lex_doc: ["status", "valid_from", "valid_until"],
  lex_meta: ["key", "value"],
  lex_word_vocab: VOCAB_COLUMNS,
  lex_stem_vocab: VOCAB_COLUMNS,
  entity_fts: ["name", "aliases"],
  source_reading: ["source_id", "form", "value"],
  passage: ["source_id", "title", "heading_path", "text", "text_sha256", "edited_at"],
  lex_passage_word: READING_FTS_COLUMNS,
  lex_passage_stem: READING_FTS_COLUMNS,
  lex_passage_tri: ["body"],
  lex_passage_doc: ["status", "valid_from", "valid_until"],
  lex_passage_meta: ["key", "value"],
  lex_passage_word_vocab: VOCAB_COLUMNS,
  lex_passage_stem_vocab: VOCAB_COLUMNS,
  vec_passage: ["model", "text_sha256", "embedded_at", "vector"],
  proposal_wait: ["rule_id", "since"],
  proposal_key: ["source_id", "quote_sha256", "kind", "rule_id"],
  identity_ensure: ["source_id", "type", "name_key", "entity_id", "created_at"],
  relation_hold: ["link_id", "held_at", "clock_from", "settled_at", "outcome"],
  entity_merge_dismissal: ["id", "members", "decided_by", "decided_by_identity", "decided_at"],
  proposal_expiry: ["rule_id", "expired_at"],
  proposal_restore: ["restored_by", "restored_by_identity", "restored_at"],
  proposal_replaced: ["rule_id", "by_rule_id", "cause", "replaced_at"],
  knowledge_page: ["entity", "input_hash", "built_at", "body"],
  knowledge_page_ref: ["entity", "rule"],
  outbound_log: ["key", "connector", "system", "entry", "state", "external_ref", "updated_at"],
  // Package extraction (D312): ids, enums, counts and code-written remedies; no source or model text.
  extraction_job: ["id", "source_id", "profile_hash", "state", "next_attempt_at", "runner", "lease_sha256", "lease_until", "remedy", "outcome", "created_at", "updated_at", "rejected_code", "rejected_ruleset", "lane", "batch_id"],
  // D411: the one-row marker that the start still has to rewrite the profile hashes; no text.
  extraction_rehash: [],
  // Scope 0075 (P-10703): ids, a version and a hash of the pair key; the mark a rowid.
  statement_key: ["rule_id", "key_hash"],
  statement_key_mark: [],
  // D415: one Message Batches submission of the scope; ids, states and times, no source or model text.
  extraction_batch: ["id", "provider_id", "state", "submitted_at", "expires_at", "ended_at", "last_error"],
  extraction_claim: ["job_id", "source_id", "refs", "participants"],
  extraction_usage: ["job_id", "month", "at"],
  extraction_entry: ["job_id", "kind", "outcome", "ref", "code", "at"],
  // D419, architecture.md §16.4: sealed entries until PR 8; ids, enums, times, signed statements about ciphertext and the
  // age file itself, never a value or a hash over one (S2).
  sealed_recipient_set: ["tier", "statement", "signature", "signer_fingerprint", "received_at"],
  sealed_entry: ["id", "kind", "form", "origin", "created_at", "created_by"],
  sealed_version: ["entry_id", "valid_until", "document_date", "media_type", "created_at", "created_by"],
  sealed_blob: ["entry_id", "tier", "blob", "blob_sha256"],
  sealed_blob_check: ["entry_id", "blob_sha256", "verify_kind", "holder_id", "statement", "signature", "checked_at"],
  // D421: the interactive holder's signed pin confirmation; ids, hashes of signed sets, times.
  sealed_pin_confirm: ["tier", "holder_id", "set_sha256", "statement", "signature", "received_at"],
  // D434 (4b): operations, their signature and `revoke-op`. `sealed_operation.statement` holds subject labels, so it is
  // personal data; no tombstone reaches it until PR 8 decides how (§16.4, Q16). Ids, fingerprints, times otherwise.
  sealed_operation: ["op", "statement", "drafted_by", "drafted_at"],
  sealed_operation_signature: ["op", "signature", "signer_fingerprint", "signed_at"],
  sealed_operation_revoke: ["op", "statement", "signature", "signer_fingerprint", "received_at"],
  // 16.14 4e-1b: a signer's `SealedDates`; ids, the two days, a blob hash, fingerprints, times, no label and no value.
  sealed_version_dates: ["entry_id", "statement", "signature", "signer_fingerprint", "received_at"],
  // §16.17 4g-1 (D442): requests, outcomes and reports of releases, ids, refs, sinks, grants, hashes, codes and times, the
  // holder's signed statements beside their signatures, never a value. `sealed_event.statement` of a `confirm` holds a
  // subject label: no tombstone reaches it until PR 8 (Q16).
  sealed_release: ["id", "op", "ref", "entry_id", "sink", "requester_grant", "requested_at", "expires_at", "blob_sha256"],
  sealed_release_outcome: ["release_id", "outcome", "reason_code", "holder_id", "statement", "holder_sig", "decided_at"],
  sealed_release_delivery: ["release_id", "holder_id", "statement", "signature", "delivered_at"],
  sealed_event: ["entry_id", "blob_sha256", "kind", "at", "by", "statement", "signature", "reason_code"],
  // §16.19 4j-1: re-seal runs, their ends and maps; ids, hashes, a count and times, the holder's signed statements beside
  // their signatures, never a label or a value.
  sealed_reseal_run: ["id", "tier", "holder_id", "set_sha256", "started_at", "statement", "signature", "received_at"],
  sealed_reseal_run_end: ["run_id", "ended_at", "statement", "signature", "received_at"],
  sealed_reseal_map: ["run_id", "entry_id", "old_sha256", "new_sha256", "holder_id", "statement", "signature", "received_at"],
};

/** Group 4 of section 3.2: `DERIVED_PURGES` must keep exactly these clean. */
const DERIVED_GROUP = ["vec_rule", "rule_fts", "rejected_fts", "lex_word", "lex_stem", "lex_tri", "lex_doc", "lex_meta", "lex_word_vocab", "lex_stem_vocab", "entity_fts", "source_reading", "passage", "lex_passage_word", "lex_passage_stem", "lex_passage_tri", "lex_passage_doc", "lex_passage_meta", "lex_passage_word_vocab", "lex_passage_stem_vocab", "vec_passage", "proposal_wait", "proposal_key", "identity_ensure", "knowledge_page", "knowledge_page_ref", "statement_key", "statement_key_mark"];

/** Section 3.2: operator data, check names, ids and enums, and the three tables of ops migration 0005. */
const OPS_TABLES: Readonly<Record<string, readonly string[]>> = {
  meta: ["created_at"],
  grant: ["id", "kind", "auth", "identity", "scopes", "rights", "label", "created_at", "disabled_at", "expires_at"],
  backup_state: ["scope", "created_at", "counted_at", "verified_at", "verify_result", "verified_counts", "last_backup_at", "probed_at", "probe_result", "exported_at", "export_sha256", "last_copy_key_id", "last_copy_sha256", "proven_key_id", "proven_at"],
  backup_run: ["kind", "backup_kind", "started_at", "finished_at", "result"],
  ai_usage: ["month", "provider", "model", "scope", "grant_id", "updated_at"],
  redaction_log: ["id", "scope", "target", "category", "decided_by", "decided_by_identity", "redacted_at"],
  redaction_purge: ["id", "state", "updated_at"],
  redaction_foreign_scrub: ["scope", "log_id", "created_at"],
  scope_key: ["scope", "key_id", "recipient", "created_at", "rotated_at", "discarded_at"],
  feeder_job: ["feeder", "kind", "dedupe", "locator", "scope", "source_id", "state", "code", "next_try", "created_at", "updated_at"],
  feeder_subscription: ["feeder", "mailbox", "folder", "subscription_id", "expires_at", "renew_at", "state", "code"],
  feeder_watch: ["feeder", "scope", "source_id", "external_id", "stored_at", "next_check", "last_sha", "deleted_at"],
  feeder_cursor: ["feeder", "stream", "at"],
  memory_cursor: ["owner", "stream", "value", "updated_at"],
  memory_item: ["owner", "external_id", "scope", "source_id", "state", "content_sha", "edited_at", "seen_at"],
  memory_pending: ["owner", "ref", "requested_at"],
  quality_run: ["scope", "fingerprint", "outcome", "started_at", "finished_at"],
  quality_metric: ["metric", "kind", "status"],
  quality_gate: ["scope", "metric", "kind", "effect", "since"],
  key_holder: ["id", "kind", "recipient", "auth_key", "enrolled_at", "revoked_at"],
  sealed_enroll_challenge: ["id", "holder_id", "kind", "recipient", "auth_key", "statement", "nonce_sha256", "issued_at", "expires_at", "consumed_at"],
  // The host's integrity manifest (16.16, 4f-1c): host facts and scope names, never content of a target.
  sealed_manifest: ["statement", "statement_sha256", "submitted_at"],
  sealed_manifest_signature: ["scope", "signature"],
  // The journal heads of the holders (16.18 4i-4a): ids and hashes of the holder's journal, never content of a target.
  sealed_holder_journal: ["holder_id", "state_id", "outcome_sha256", "channel_sha256", "behind_at", "updated_at"],
  schema_applied: ["applied_at"],
};

function normalized(sql: string): string {
  return sql.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
}

function tablesOf(db: Db): string[] {
  const rows = db.prepare("PRAGMA table_list").all() as { schema: string; name: string; type: string }[];
  return rows
    .filter((t) => t.schema === "main" && (t.type === "table" || t.type === "virtual") && !t.name.startsWith("sqlite_"))
    .map((t) => t.name)
    .sort();
}

function columnsOf(db: Db, table: string): ColumnInfo[] {
  return (db.prepare(`PRAGMA table_xinfo("${table}")`).all() as ColumnInfo[]).filter((c) => c.hidden === 0);
}

/** Text columns and blobs; virtual tables declare no types, so every visible column counts there. */
function textColumns(db: Db, table: string): string[] {
  return columnsOf(db, table).filter((c) => ["TEXT", "BLOB", ""].includes(c.type)).map((c) => c.name).sort();
}

function triggerSql(db: Db, name: string): string | undefined {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as { sql: string } | undefined;
  return row === undefined ? undefined : normalized(row.sql);
}

describe("P6 classification of the scope file", () => {
  const db = emptyScope();
  const registered = REDACTION_COLUMNS.map((t) => t.table);

  it("no table is outside the four groups", () => {
    expect(tablesOf(db)).toEqual([...registered, ...Object.keys(CLASSIFIED)].sort());
  });

  it("group 4 is exactly what DERIVED_PURGES keeps clean, with vectors as its first entry", () => {
    const named = DERIVED_PURGES.flatMap((entry) => entry.tables);
    expect([...named].sort()).toEqual([...DERIVED_GROUP].sort());
    expect(DERIVED_PURGES[0]?.name).toBe("vectors");
    expect(DERIVED_PURGES[0]?.tables).toEqual(["vec_rule"]);
    for (const entry of DERIVED_PURGES) {
      expect(entry.purgeRule ?? entry.purgeSource ?? entry.purgeEntity, entry.name).toBeTypeOf("function");
    }
  });

  it("a new table in no group fails: classification and DERIVED_PURGES both miss it", () => {
    const grown = emptyScope();
    grown.exec("CREATE TABLE stage_d (seq INTEGER PRIMARY KEY, body TEXT)");
    const classified = [...registered, ...Object.keys(CLASSIFIED)];
    expect(tablesOf(grown).filter((table) => !classified.includes(table))).toEqual(["stage_d"]);
    expect(DERIVED_PURGES.flatMap((entry) => entry.tables)).not.toContain("stage_d");
    grown.close();
  });

  it("every group 2 to 4 table has exactly its classified text columns", () => {
    for (const [table, columns] of Object.entries(CLASSIFIED)) {
      expect(textColumns(db, table), table).toEqual([...columns].sort());
    }
  });

  it("every column of a group 1 table is in the registry, in table_xinfo order", () => {
    for (const entry of REDACTION_COLUMNS) {
      expect(entry.columns.map((c) => c.name), entry.table).toEqual(columnsOf(db, entry.table).map((c) => c.name));
    }
  });

  it("the registry states the nullability of every column whose rule depends on it", () => {
    for (const entry of REDACTION_COLUMNS) {
      const info = columnsOf(db, entry.table);
      for (const column of entry.columns) {
        const rules = Object.values(column.removedBy ?? {});
        if (!rules.some((r) => r === "MARK" || r === "EMPTY")) continue;
        const notnull = info.find((c) => c.name === column.name)?.notnull;
        expect(column.nullable === true, `${entry.table}.${column.name}`).toBe(notnull === 0);
      }
    }
  });

  it("every column a tombstone removes has a token class, and exactly the ones with tokens say how the preview names them (3.6)", () => {
    for (const entry of REDACTION_COLUMNS) {
      for (const column of entry.columns) {
        const where = `${entry.table}.${column.name}`;
        if (column.removedBy === undefined) {
          expect(column.token, where).toBeUndefined();
          continue;
        }
        expect(["name", "text", "none"], where).toContain(column.token);
        expect(column.show === undefined, where).toBe(column.token === "none");
      }
    }
  });

  it("every content column of section 3.2 has the rule of the contract", () => {
    const rules = new Map<string, string>();
    for (const entry of REDACTION_COLUMNS) {
      for (const column of entry.columns) {
        for (const rule of Object.values(column.removedBy ?? {})) rules.set(`${entry.table}.${column.name}`, rule);
      }
    }
    expect(Object.fromEntries(rules)).toEqual({
      "source.sender": "NULLIFY", "source.link": "NULLIFY", "source_segment.speaker": "NULLIFY", "source_segment.heading_path": "NULLIFY", "source_attachment.external": "NULLIFY",
      "rule_version.speaker": "NULLIFY", "rule_version.source_link": "NULLIFY", "rule_version.details": "NULLIFY", "rule_version.reading": "NULLIFY", "entity_version.evidence": "NULLIFY", "link.evidence": "NULLIFY",
      "source.title": "MARK", "source.excerpt": "MARK", "source_segment.text": "MARK", "source_attachment.filename": "MARK", "source_attachment.text": "MARK",
      "rule_version.statement": "MARK", "rule_version.quote": "MARK", "rule_version.reason": "MARK", "decision.reason": "MARK",
      "entity_identifier.value": "NULLIFY", "entity_identifier.evidence": "NULLIFY", "entity_identifier.display_name": "NULLIFY",
      "entity_merge.reason": "MARK", "entity_split.reason": "MARK",
      "entity_version.name": "MARK", "entity_version.reason": "MARK", "link.reason": "MARK", "review.reason": "MARK", "move_request.reason": "MARK", "move_request.decision_reason": "MARK",
      "source_version.sender": "NULLIFY", "source_version.link": "NULLIFY", "source_version_segment.speaker": "NULLIFY", "source_version_segment.heading_path": "NULLIFY", "source_version_attachment.external": "NULLIFY", "source_participant.address": "NULLIFY",
      "source_version.title": "MARK", "source_version.excerpt": "MARK", "source_version_segment.text": "MARK", "source_version_attachment.filename": "MARK", "source_version_attachment.text": "MARK", "source_participant.name": "MARK", "source_lane.request_json": "MARK",
      "source_version.fulltext_sha256": "EMPTY", "source_lane.fulltext_sha256": "EMPTY",
      "rule_version.relations": "EMPTY_ARRAY", "rule_version.keywords": "EMPTY_ARRAY", "entity_version.aliases": "EMPTY_ARRAY", "sealed_version_subject.subject_label": "MARK", "trust_ask.reason": "MARK",
      "source.fulltext_sha256": "EMPTY", "source_auth.from_address": "ADDRESS", "source_auth.authentication_results": "RESULTS",
    });
  });

  it("the marker constants are the contract's", () => {
    expect([REDACTED_TEXT, REDACTED_ADDRESS, REDACTED_RESULTS]).toEqual(["[redacted, see tombstone]", "redacted@redacted.invalid", '["[redacted, see tombstone]"]']);
    expect(REDACTED_TEXT).toHaveLength(25);
  });
});

describe("P6 classification of ops.sqlite", () => {
  it("lists every table; none holds content of a target", () => {
    const stores = openStores(tempDir());
    const path = join(stores.dataDir, "ops.sqlite");
    closeStores(stores);
    const db = openConnection(path, { mustExist: true });
    expect(tablesOf(db)).toEqual(Object.keys(OPS_TABLES).sort());
    for (const [table, columns] of Object.entries(OPS_TABLES)) {
      expect(textColumns(db, table), table).toEqual([...columns].sort());
    }
    db.close();
  });
});

describe("P6 end state equals the generator", () => {
  const db = emptyScope();
  const sql = redactionSql(REDACTION_COLUMNS);

  it("redaction_apply", () => {
    expect(triggerSql(db, "redaction_apply")).toBe(normalized(sql.apply));
  });

  it("every update guard and insert guard, and no other guard on a registry table", () => {
    const generated = { ...sql.updateGuards, ...sql.insertGuards };
    for (const [name, text] of Object.entries(generated)) expect(triggerSql(db, name), name).toBe(normalized(text));
    const present = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name LIKE '%\\_redaction\\_only' ESCAPE '\\' OR name LIKE '%\\_update\\_guard' ESCAPE '\\' OR name LIKE '%\\_not\\_redacted' ESCAPE '\\')").all() as { name: string }[]).map((r) => r.name);
    expect(present.sort()).toEqual(Object.keys(generated).sort());
  });

  it("no <table>_no_update and no link_end_once is left on a registry table", () => {
    const left = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%\\_no\\_update' ESCAPE '\\'").all() as { name: string }[]).map((r) => r.name);
    for (const entry of REDACTION_COLUMNS) expect(left).not.toContain(`${entry.table}_no_update`);
    expect(triggerSql(db, "link_end_once")).toBeUndefined();
  });

  it("the migration is the literal of the contract", () => {
    const contract = readFileSync(join(import.meta.dirname, "..", "..", "docs", "redaction.md"), "utf8");
    const fence = /<!-- sql:0006 -->\n```sql\n([\s\S]*?)```/.exec(contract);
    expect(normalized(m0006.sql)).toBe(normalized(fence?.[1] ?? ""));
  });

  it("ops migration 0005 is the literal of the contract", () => {
    const contract = readFileSync(join(import.meta.dirname, "..", "..", "docs", "redaction.md"), "utf8");
    const fence = /<!-- sql:ops0005 -->\n```sql\n([\s\S]*?)```/.exec(contract);
    expect(normalized(ops0005.sql).replaceAll("\\`", "`")).toBe(normalized(fence?.[1] ?? ""));
  });

  it("a registry without a migration fails: a changed column changes the generator's text", () => {
    const changed = REDACTION_COLUMNS.map((t) => (t.table === "source" ? { ...t, columns: [...t.columns, { name: "extra" }] } : t));
    expect(normalized(redactionSql(changed).updateGuards.source_redaction_only ?? "")).not.toBe(triggerSql(db, "source_redaction_only"));
  });
});

describe("migration 0006 on a filled file", () => {
  it("keeps search_log and feedback with their ids and the feedback sequence, and adds the three operations", () => {
    const db = openConnection(":memory:", { mustExist: false });
    migrate(db, scopeMigrations.filter((m) => m.version <= 5), (v) => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
    });
    seedBeforeSix(db);
    const log = db.prepare("SELECT * FROM search_log").all();
    const feedback = db.prepare("SELECT * FROM feedback").all();
    db.prepare("DELETE FROM feedback WHERE id = 2").run();
    const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'feedback'").get();
    expect(sequence).toEqual({ seq: 2 });

    migrate(db, scopeMigrations, () => {
      throw new Error("an existing scope file has no meta row");
    });

    expect(db.prepare("SELECT * FROM search_log").all()).toEqual(log);
    expect(db.prepare("SELECT * FROM feedback").all()).toEqual([feedback[0]]);
    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'feedback'").get()).toEqual(sequence);
    expect(db.prepare("SELECT name FROM sqlite_sequence WHERE name LIKE '%\\_new' ESCAPE '\\'").all()).toEqual([]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'feedback'").get()).toMatchObject({ sql: expect.stringContaining('REFERENCES "search_log"(id)') as string });

    for (const operation of ["read_source", "preview_redaction", "redact"]) {
      insert(db, "search_log", { id: operation, at: "2026-11-06T12:00:00Z", grant_id: "service:1", channel: "api", operation, outcome: 200, cross_scope: 0, refs: "[]", terms: null, variants: null, stages: null, input_sha256: null });
    }
    expect(() => insert(db, "search_log", { id: "x", at: "2026-11-06T12:00:00Z", grant_id: "service:1", channel: "api", operation: "Not An Operation", outcome: 200, cross_scope: 0, refs: "[]", terms: null, variants: null, stages: null, input_sha256: null })).toThrow(/CHECK/);
    db.close();
  });

  it("the rows of a seeded file survive compaction with every trigger intact", () => {
    const db = emptyScope();
    seed(db);
    const before = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get();
    expect(compact(db).busy).toBe(false);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get()).toEqual(before);
    expect(db.pragma("quick_check", { simple: true })).toBe("ok");
    db.close();
  });
});

function seedBeforeSix(db: Db): void {
  insert(db, "search_log", { id: "search-1", at: "2026-03-12T10:00:00Z", grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 0, refs: "[]", terms: "[]", variants: "[]", stages: "[]", input_sha256: "c".repeat(64) });
  insert(db, "search_log", { id: "list-1", at: "2026-03-12T10:00:00Z", grant_id: "service:1", channel: "mcp", operation: "export", outcome: 200, cross_scope: 1, refs: "[]", terms: null, variants: null, stages: null, input_sha256: null });
  for (const verdict of ["relevant", "missing"]) insert(db, "feedback", { search_id: "search-1", ref: "rule/acme-0001", verdict, given_by: "service:1", given_at: "2026-03-12T10:00:00Z" });
}
