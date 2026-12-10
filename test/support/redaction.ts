import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { insert, jamieSource, NOW, ruleRow, version } from "./db.js";
import { seedDates, seedOperations, seedReleases, seedReseal, seedSealed } from "./sealed.js";

// A scope file with every content column filled and every nullable one empty somewhere, for the
// trigger and schema tests of docs/redaction.md 3.5. All data is invented.

export type Row = Record<string, string | number | null>;

const AT = "2026-03-12T10:00:00Z";
const DAY = "2026-03-12";
const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
export const MAIL = "mail:<a.b@example.org>";
export const MAIL_NO_AUTH = "mail:<no-auth@example.org>";
export const MANUAL = "manual:service:1";

/** Every target with a row in the fixture. */
export const TARGETS: readonly string[] = [
  "rule/acme-0001", "rule/acme-0002", "rule/acme-0003", "rule/acme-0004",
  "source/jamie:m1", "source/jamie:m2", `source/${MAIL}`, `source/${MAIL_NO_AUTH}`,
  "entity/acme-e0001", "entity/acme-e0002", "entity/acme-e0003", "entity/acme-e0004",
  "link/acme-l0001", "link/acme-l0002", "link/acme-l0003", "link/acme-l0004",
];

function mailSource(id: string, overrides: Row = {}): Row {
  return {
    id, kind: "mail", title: "Lieferzeit", occurred_at: AT, sender: "anna@example.org", thread: id,
    link: "https://mail.example.org/1", excerpt: "Bitte die Lieferzeit erst abfragen.", fulltext_sha256: "b".repeat(64),
    fetched_at: AT, feeder: "service:1", ...overrides,
  };
}

function seedSources(db: Db): void {
  insert(db, "source", jamieSource({ sender: "Anna", link: "https://jamie.example.org/m1" }));
  insert(db, "source", jamieSource({ id: "jamie:m2" }));
  insert(db, "source", mailSource(MAIL));
  insert(db, "source", mailSource(MAIL_NO_AUTH, { sender: null, link: null }));
  insert(db, "source", { id: MANUAL, kind: "manual", title: null, occurred_at: null, sender: null, thread: null, link: null, excerpt: null, fulltext_sha256: null, fetched_at: AT, feeder: "service:1" });
  insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 0, speaker: "Anna", text: QUOTE });
  insert(db, "source_segment", { source_id: "jamie:m1", n: 2, start_s: 9, speaker: null, text: "Und danach bestellen." });
  insert(db, "source_attachment", { source_id: "jamie:m1", n: 1, filename: "folien.pdf", media_type: "application/pdf", size: 10, external: "paperless:1", text: "Folientext", text_origin: "ocr" });
  insert(db, "source_attachment", { source_id: "jamie:m1", n: 2, filename: "bild.png", media_type: "image/png", size: null, external: null, text: null, text_origin: "none" });
  insert(db, "source_attachment", { source_id: MAIL, n: 1, filename: "anhang.pdf", media_type: "application/pdf", size: 3, external: null, text: "Anhangtext", text_origin: "ocr" });
  insert(db, "source_auth", { source_id: MAIL, from_address: "anna@example.org", authentication_results: '["dkim=pass"]' });
}

function seedRules(db: Db): void {
  for (const seq of [1, 2, 3, 4]) insert(db, "rule", ruleRow(seq));
  const cited = { speaker: "Anna", source_link: "https://jamie.example.org/m1#t=120" };
  insert(db, "rule_version", version(cited));
  insert(db, "rule_version", version({ ...cited, version: 2, status: "confirmed", reason: "confirmed", changed_by: "person:1" }));
  insert(db, "decision", { rule_id: "acme-0001", version: 1, kind: "confirm", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: null, new_version: 2 });
  insert(db, "rule_version", version({ rule_id: "acme-0002", source_id: MAIL, timestamp_s: null, source_link: "https://mail.example.org/1" }));
  insert(db, "rule_version", version({ rule_id: "acme-0003", source_id: MANUAL, timestamp_s: null, quote: "kurz" }));
  insert(db, "rule_version", version({ rule_id: "acme-0004", source_id: "jamie:m2" }));
  insert(db, "rule_version", version({ rule_id: "acme-0004", source_id: "jamie:m2", version: 2, status: "rejected", reason: "wrong", changed_by: "person:1" }));
  insert(db, "decision", { rule_id: "acme-0004", version: 1, kind: "reject", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: "wrong", new_version: 2 });
  insert(db, "classification", { rule_id: "acme-0002", version: 1, ruleset: "r1", mode: "manual", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]", sender: "none", sender_basis: "none", model: null, outcome: "review", reasons: '["manual"]', basis: "manual", classified_at: AT });
  insert(db, "proposal_expiry", { seq: 1, rule_id: "acme-0002", version: 1, expired_at: AT, ttl_days: 14 });
  insert(db, "proposal_restore", { expiry_seq: 1, restored_by: "person:1", restored_by_identity: "anna@example.org", restored_at: AT });
  insert(db, "proposal_expiry", { seq: 2, rule_id: "acme-0003", version: 1, expired_at: AT, ttl_days: 14 });
  insert(db, "proposal_replaced", { rule_id: "acme-0003", version: 1, by_rule_id: "acme-0002", cause: "expired", source_version: null, replaced_at: AT });
  insert(db, "secret_finding", { source_id: MAIL, ruleset: "r1", patterns: "[]", grant_id: "service:1", channel: "api", found_at: AT });
}

export function entityVersion(id: string, overrides: Row = {}): Row {
  return {
    id, version: 1, type: "department", name: `Name ${id}`, aliases: '["Kurzname"]', parent_id: null, status: "unconfirmed",
    valid_from: DAY, valid_to: null, evidence: "aus der Mail", change: "create", channel: "mcp", changed_by: "service:1",
    changed_at: AT, reason: "angelegt", ...overrides,
  };
}

export function addEntity(db: Db, seq: number, parent: string | null, overrides: Row = {}): string {
  const id = `acme-e${String(seq).padStart(4, "0")}`;
  insert(db, "entity", { seq, id, scope: "acme", created_at: AT, created_by: "agent" });
  insert(db, "entity_version", entityVersion(id, { parent_id: parent, ...overrides }));
  insert(db, "entity_closure", { ancestor_id: id, descendant_id: id, depth: 0 });
  if (parent !== null) insert(db, "entity_closure", { ancestor_id: parent, descendant_id: id, depth: 1 });
  return id;
}

/** A file before migration 0038 has no `follows_proposal`; `seed` fills both, so the migration test starts from the same rows. */
function insertLink(db: Db, row: Row): void {
  const marked = db.prepare("SELECT 1 FROM pragma_table_info('link') WHERE name = 'follows_proposal'").get() !== undefined;
  insert(db, "link", marked ? { follows_proposal: 0, ...row } : row);
}

/** A file before migration 0043 has no `review.via`; from it on, every row names its path. */
function insertReview(db: Db, row: Row): void {
  const marked = db.prepare("SELECT 1 FROM pragma_table_info('review') WHERE name = 'via'").get() !== undefined;
  insert(db, "review", marked ? { via: "single", ...row } : row);
}

function seedGraph(db: Db): void {
  const root = addEntity(db, 1, null);
  const child = addEntity(db, 2, root, { evidence: null });
  const parent = addEntity(db, 3, null);
  addEntity(db, 4, parent);
  const confirm = { version: 2, status: "active", change: "confirm", channel: "approval", changed_by: "person:1", reason: "bestätigt" };
  insert(db, "entity_version", entityVersion(root, confirm));
  insert(db, "entity_version", entityVersion(child, { ...confirm, parent_id: root, evidence: null }));
  insertLink(db, { seq: 1, id: "acme-l0001", from_ref: "rule/acme-0001", to_ref: `entity/${root}`, type: "concerns", origin: "proposed", confidence: 0.7, reason: "nennt die Abteilung", evidence: "aus der Mail", valid_from: AT, valid_to: null, created_at: AT, created_by: "service:1" });
  insertLink(db, { seq: 2, id: "acme-l0002", from_ref: "source/jamie:m1", to_ref: `entity/${root}`, type: "belongs_to", origin: "deterministic", confidence: null, reason: null, evidence: null, valid_from: AT, valid_to: null, created_at: AT, created_by: "code" });
  insertLink(db, { seq: 3, id: "acme-l0003", from_ref: `attachment/${MAIL}#1`, to_ref: `entity/${child}`, type: "mentions", origin: "human", confidence: null, reason: "steht im Anhang", evidence: null, valid_from: AT, valid_to: "2026-04-01T00:00:00Z", created_at: AT, created_by: "person:1" });
  const review = { verdict: "confirm", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT };
  insertReview(db, { ...review, seq: 1, id: "acme-r0001", target: `entity/${child}@1`, reason: "passt", new_version: 2 });
  insertReview(db, { ...review, seq: 2, id: "acme-r0002", target: `entity/${root}@1`, reason: null, new_version: 2 });
  insertReview(db, { ...review, seq: 3, id: "acme-r0003", target: "link/acme-l0001", verdict: "reject", reason: "falsch", new_version: null });
}

function seedStructure(db: Db): void {
  const classified = { ruleset: "s2", mode: "autonomous", exceptions: "[]", detector: "[]", outcome: "auto", reasons: "[]", basis: "mode-autonomous", classified_at: AT };
  insertLink(db, { seq: 4, id: "acme-l0004", from_ref: "rule/acme-0002", to_ref: "entity/acme-e0003", type: "concerns", origin: "proposed", confidence: 0.9, reason: "nennt die Abteilung", evidence: null, valid_from: AT, valid_to: null, created_at: AT, created_by: "service:1" });
  insert(db, "structure_classification", { ...classified, id: 1, target: "link/acme-l0004" });
  insert(db, "structure_adoption", { id: 1, target: "link/acme-l0004", classification_id: 1, mode: "autonomous", decided_by: "policy@s2", decided_at: AT });
  const request = { base_version: 1, from_parent: "acme-e0003", subtree_size: 1, holds_below: 1, channel: "mcp", requested_by: "service:1", requested_at: AT, status: "open", decided_by: null, decided_by_identity: null, decided_at: null, decision_reason: null, new_version: null };
  insert(db, "move_request", { ...request, seq: 1, id: "acme-q0001", entity_id: "acme-e0004", to_parent: "acme-e0001", reason: "gehört jetzt zur Abteilung" });
  insert(db, "move_request", { ...request, seq: 2, id: "acme-q0002", entity_id: "acme-e0002", from_parent: "acme-e0001", to_parent: null, reason: "eigener Bereich" });
  db.prepare("UPDATE move_request SET status = 'declined', decided_by = 'person:1', decided_by_identity = 'anna@example.org', decided_at = ?, decision_reason = 'bleibt' WHERE id = 'acme-q0002'").run(AT);
  insert(db, "move_request_member", { request_id: "acme-q0001", entity_id: "acme-e0004" });
  insert(db, "structure_release", { seq: 1, parent_id: "acme-e0001" });
}

/** Scope migration 0014 (package identity): one open and one ended identifier, a merge with its split, an ensure, an open and a settled hold; 0029: a dismissal. */
function seedIdentity(db: Db): void {
  const identifier = { kind: "email", system: null, role_address: 0, origin: "deterministic", evidence: "source/jamie:m1", display_as_of: AT, valid_from: AT, created_by: "code" };
  insert(db, "entity_identifier", { ...identifier, seq: 1, id: "acme-i0001", entity_id: "acme-e0001", value: "anna@example.org", display_name: "Anna", valid_until: null, ended_by: null });
  insert(db, "entity_identifier", { ...identifier, seq: 2, id: "acme-i0002", entity_id: "acme-e0001", value: "alt@example.org", display_name: null, display_as_of: null, valid_until: null, ended_by: null });
  db.prepare("UPDATE entity_identifier SET valid_until = ?, ended_by = 'person:1' WHERE id = 'acme-i0002'").run(AT);
  const given = addEntity(db, 5, null);
  insert(db, "entity_version", entityVersion(given, { version: 2, status: "archived", valid_to: DAY, change: "archive", channel: "approval", changed_by: "person:1", reason: "merged into acme-e0001 (acme-m0001)" }));
  const decided = { decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT };
  const none = JSON.stringify({ identifiers: [], links: [] });
  insert(db, "entity_merge", { ...decided, seq: 1, id: "acme-m0001", from_id: given, into_id: "acme-e0001", from_version: 2, reason: "dieselbe Abteilung", moved: none });
  insert(db, "entity_split", { ...decided, seq: 1, id: "acme-s0001", merge_id: "acme-m0001", revived_version: 3, reason: "doch zwei", moved_back: none, undecided: none });
  insert(db, "identity_ensure", { source_id: "jamie:m1", type: "person", name_key: "anna", entity_id: "acme-e0001", created_at: AT });
  insert(db, "relation_hold", { link_id: "acme-l0002", held_at: AT, clock_from: AT, settled_at: null, outcome: null });
  insert(db, "relation_hold", { link_id: "acme-l0001", held_at: AT, clock_from: AT, settled_at: AT, outcome: "person" });
  // scope migration 0029 (entity-merge, D381): a person's "not one"
  insert(db, "entity_merge_dismissal", { ...decided, seq: 1, id: "acme-d0001", members: JSON.stringify(["acme-e0001", given]) });
}

function seedFeeders(db: Db): void {
  const later = { fetched_at: AT, occurred_at: AT, changes: '["text"]', feeder: "service:1", sender: null, link: null };
  insert(db, "source_version", { ...later, source_id: "jamie:m1", version: 2, title: "Neu", sender: "Anna", link: "https://jamie.example.org/m1", excerpt: null, fulltext_sha256: "c".repeat(64) });
  insert(db, "source_version", { ...later, source_id: MAIL, version: 2, title: "Neu", excerpt: "Neuer Text.", fulltext_sha256: "d".repeat(64) });
  insert(db, "source_version_segment", { source_id: "jamie:m1", version: 2, n: 1, start_s: 0, speaker: "Anna", text: "Neuer Satz." });
  insert(db, "source_version_segment", { source_id: "jamie:m1", version: 2, n: 2, start_s: 5, speaker: null, text: "Noch einer." });
  insert(db, "source_version_attachment", { source_id: "jamie:m1", version: 2, n: 1, filename: "neu.pdf", media_type: "application/pdf", size: 3, external: "graph:1", text: "Neu", text_origin: "ocr" });
  insert(db, "source_version_attachment", { source_id: "jamie:m1", version: 2, n: 2, filename: "ohne.png", media_type: "image/png", size: null, external: null, text: null, text_origin: "none" });
  insert(db, "source_participant", { source_id: "jamie:m1", version: 1, n: 1, name: "Anna", address: "anna@example.org" });
  insert(db, "source_participant", { source_id: "jamie:m1", version: 2, n: 1, name: "Gast", address: null });
  insert(db, "source_lane", { feeder: "service:2", source_id: MAIL, version: 1, request_json: '{"text":"fremde Kopie"}', fulltext_sha256: "e".repeat(64), stored_at: AT });
  insert(db, "source_event", { source_id: "jamie:m1", kind: "foreign-copy", actor: "service:2", ref: null, at: AT });
  insert(db, "rule_source_check", { rule_id: "acme-0001", rule_version: 1, source_id: "jamie:m1", source_version: 1, outcome: "proposed", at: AT });
}

function seedLogs(db: Db): void {
  insert(db, "search_log", { id: "search-1", at: AT, grant_id: "service:1", channel: "api", operation: "search", outcome: 200, cross_scope: 0, refs: '["rule/acme-0001@2"]', terms: '["haken"]', variants: '["haken"]', stages: '["a"]', input_sha256: "c".repeat(64) });
  insert(db, "feedback", { search_id: "search-1", ref: "rule/acme-0001@2", verdict: "relevant", given_by: "service:1", given_at: AT });
}

export function seed(db: Db): void {
  seedSources(db);
  seedRules(db);
  seedGraph(db);
  seedStructure(db);
  seedIdentity(db);
  seedFeeders(db);
  seedLogs(db);
}

/** The real migrations and connection pragmas, in memory. */
export function emptyScope(): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, scopeMigrations, (v) => {
    insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: NOW.toISOString() });
  });
  return db;
}

/** The seed, the sealed rows of migration 0040, whose subject is `acme-e0001` of the seed, an operation of 0046, signed days of 0048, a release with its events of 0051 and a re-seal of 0054. */
export function redactionScope(): Db {
  const db = emptyScope();
  seed(db);
  seedSealed(db);
  seedOperations(db);
  seedDates(db);
  seedReleases(db);
  seedReseal(db);
  // An open ask of scope 0052 (architecture.md §17.6) on the confirmed rule; `seed` alone runs on older schemas too.
  insert(db, "trust_ask", { rule_id: "acme-0001", version: 2, asked_by: "agent:1", reason: "Ich brauche die Lieferzeit für das Angebot", asked_at: AT });
  // A sighting of scope 0055 (architecture.md §17.3).
  insert(db, "source_sighting", { source_id: MAIL, source_version: 1, feeder: "feeder:mail", mailbox: "anna@example.org", folder: "sent", first_seen_at: AT, proof: "graph-delta", text_form: "graph-text" });
  // The judge's kept `supported` of scope 0062 (architecture.md §17.5) for the first version of the confirmed rule.
  insert(db, "quote_supported", { rule_id: "acme-0001", rule_version: 1, source_version: 1, judged_at: AT });
  // An answer of the approval rejudge of scope 0069 (D470) for the same versions, and its run.
  insert(db, "quote_rejudge", { rule_id: "acme-0001", rule_version: 1, source_version: 1, window_from: "excerpt", verdict: "partial", judged_at: AT });
  insert(db, "quote_rejudge_run", { finished_at: AT, after_seq: 0, examined: 1, judged: 1, supported: 0, halted: "daily-limit" });
  // The independence verdict of scope 0065 (architecture.md §17.4) that carried the confirmed rule, from the mail.
  insert(db, "corroboration_check", { rule_id: "acme-0001", version: 1, source_id: MAIL, verdict: "independent", basis: "indep-ok", checked_at: AT });
  seedApprovalRerun(db);
  return db;
}

/**
 * An approval rerun of scope 0066 (D455) that adopted `acme-0005` of the mail by mode: the proposed copy
 * `policy-rerun:reclassify`, its `auto` classification, the confirmed version and decision `adopt()` writes, the run and
 * its adoption row; the weekly sample that drew it and a release of the brake.
 */
function seedApprovalRerun(db: Db): void {
  insert(db, "rule", ruleRow(5));
  const mail = { rule_id: "acme-0005", source_id: MAIL, timestamp_s: null, source_link: "https://mail.example.org/1" };
  insert(db, "rule_version", version(mail));
  insert(db, "rule_version", version({ ...mail, version: 2, reason: "policy-rerun:reclassify", changed_by: "policy@r15" }));
  const classification = insert(db, "classification", {
    rule_id: "acme-0005", version: 2, ruleset: "r15", mode: "autonomous", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]", sender: "internal",
    sender_basis: "domain", model: null, outcome: "auto", reasons: "[]", basis: "mode-autonomous", classified_at: AT, trust: null, trust_bases: "[]",
  });
  insert(db, "rule_version", version({ ...mail, version: 3, status: "confirmed", reason: "auto-adopted by policy@r15 (autonomous)", changed_by: "policy@r15" }));
  const decision = insert(db, "decision", {
    rule_id: "acme-0005", version: 2, kind: "confirm", origin: "auto", decided_by: "policy@r15", decided_by_identity: null, decided_at: AT, reason: null, new_version: 3,
    mode: "autonomous", classification_id: Number(classification.lastInsertRowid),
  });
  const run = insert(db, "approval_rerun", { started_at: AT, started_by: "ops", after_seq: 0, mode: "autonomous", ruleset: "r15" });
  insert(db, "approval_rerun_adoption", { run_id: Number(run.lastInsertRowid), rule_id: "acme-0005", version: 3, decision_id: Number(decision.lastInsertRowid) });
  // The weekly sample of scope 0067 (D458) drew that adoption; a person released a brake.
  const sample = insert(db, "auto_sample", { week: "2026-W45", drawn_at: AT, population: 1, size: 10 });
  insert(db, "auto_sample_item", { sample_id: Number(sample.lastInsertRowid), rule_id: "acme-0005", version: 3, decision_id: Number(decision.lastInsertRowid) });
  // The sample judge of scope 0070 (D479) found it an advert, with the evidence as a position in the mail, and its run.
  insert(db, "auto_sample_judgement", {
    sample_id: Number(sample.lastInsertRowid), rule_id: "acme-0005", source_version: 1, verdict: "advert", reason: "circular", evidence_field: "text", evidence_segment: null, evidence_start: 0, evidence_end: 24, judged_at: AT,
  });
  insert(db, "auto_sample_judge_run", { finished_at: AT, examined: 1, judged: 1, failed: 0, halted: null });
  insert(db, "sample_brake_release", { released_at: AT, released_by: "person:1", released_by_identity: "anna@example.org", reason: "settings checked" });
  seedDiscardPolicy(db);
}

/**
 * A discard policy of scope 0068 (D465) that rejected `acme-0006` of the mail: the draft, the person's attestation with
 * its one member, a run, the rejected version and the person's `reject` with the policy's reason, its journal row; a
 * revoked second policy and a withdrawn third draft.
 */
function seedDiscardPolicy(db: Db): void {
  insert(db, "rule", ruleRow(6));
  const mail = { rule_id: "acme-0006", source_id: MAIL, timestamp_s: null, source_link: "https://mail.example.org/1" };
  insert(db, "rule_version", version(mail));
  insert(db, "rule_version", version({ ...mail, version: 2, status: "rejected", reason: "discard-policy:1", changed_by: "person:1" }));
  const policy = { drafted_at: AT, exception: "volume", source_ids: JSON.stringify([MAIL]), source_kind: "mail", proposal_kind: "rule", extracted_before: "2026-11-01", action: "reject", policy_sha256: "a".repeat(64) };
  insert(db, "discard_policy", policy);
  insert(db, "discard_policy_attestation", { policy_id: 1, attested_at: AT, attested_by: "person:1", attested_by_identity: "anna@example.org", via: "cli", policy_sha256: "a".repeat(64), dry_run_count: 1, match_sha256: "c".repeat(64), cutoff_seq: 6 });
  insert(db, "discard_policy_member", { policy_id: 1, rule_id: "acme-0006", version: 1 });
  const run = insert(db, "discard_policy_run", { policy_id: 1, started_at: AT, started_by: "tick", after_seq: 0 });
  const decision = insert(db, "decision", {
    rule_id: "acme-0006", version: 1, kind: "reject", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: "discard-policy:1", new_version: 2,
  });
  insert(db, "discard_policy_rejection", { decision_id: Number(decision.lastInsertRowid), run_id: Number(run.lastInsertRowid), rule_id: "acme-0006", version: 2 });
  insert(db, "discard_policy", { ...policy, source_ids: null, policy_sha256: "b".repeat(64) });
  insert(db, "discard_policy_attestation", { policy_id: 2, attested_at: AT, attested_by: "person:1", attested_by_identity: "anna@example.org", via: "approval", policy_sha256: "b".repeat(64), dry_run_count: 0, match_sha256: "d".repeat(64), cutoff_seq: 6 });
  insert(db, "discard_policy_revocation", { policy_id: 2, revoked_at: AT, revoked_by: "person:1", revoked_by_identity: "anna@example.org", via: "voice" });
  insert(db, "discard_policy", { ...policy, source_kind: null, policy_sha256: "e".repeat(64) });
  insert(db, "discard_policy_withdrawal", { policy_id: 3, withdrawn_at: AT, withdrawn_by: "ops" });
  seedStandingDiscard(db);
}

/**
 * A standing discard policy of scope 0072 (D480) that rejected `acme-0007` of the mail for `volume`, then was revoked;
 * a second one active.
 */
function seedStandingDiscard(db: Db): void {
  insert(db, "rule", ruleRow(7));
  const mail = { rule_id: "acme-0007", source_id: MAIL, timestamp_s: null, source_link: "https://mail.example.org/1" };
  insert(db, "rule_version", version(mail));
  insert(db, "rule_version", version({ ...mail, version: 2, status: "rejected", reason: "discard-policy:standing-1:volume", changed_by: "person:1" }));
  const person = { attested_at: AT, attested_by: "person:1", attested_by_identity: "anna@example.org", via: "cli" };
  insert(db, "standing_discard_policy", { hits: "duplicate+volume", ...person });
  const decision = insert(db, "decision", {
    rule_id: "acme-0007", version: 1, kind: "reject", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: AT, reason: "discard-policy:standing-1:volume", new_version: 2,
  });
  insert(db, "standing_discard_rejection", { decision_id: Number(decision.lastInsertRowid), policy_id: 1, hit: "volume", rule_id: "acme-0007", version: 2, original_rule_id: null, discarded_at: AT, via: "rerun" });
  insert(db, "standing_discard_revocation", { policy_id: 1, revoked_at: AT, revoked_by: "person:1", revoked_by_identity: "anna@example.org", via: "approval" });
  insert(db, "standing_discard_policy", { hits: "duplicate", ...person, via: "approval" });
}

export function tombstone(db: Db, target: string, category = "erasure-request"): void {
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM redaction").get() as { seq: number };
  insert(db, "redaction", { seq, id: `acme-t${String(seq).padStart(4, "0")}`, target, category, decided_by: "person:1", decided_by_identity: "anna@example.org", redacted_at: "2026-11-06T12:00:00Z" });
}

/** Runs `body` and undoes all of it, so one file serves many property runs. */
export function rolledBack<T>(db: Db, body: () => T): T {
  db.exec("SAVEPOINT probe");
  try {
    return body();
  } finally {
    db.exec("ROLLBACK TO probe; RELEASE probe");
  }
}

export function allRows(db: Db, table: string): Row[] {
  return db.prepare(`SELECT * FROM "${table}"`).all() as Row[];
}

export function nextRuleVersion(db: Db, ruleId: string, overrides: Row): Row {
  const base = db.prepare("SELECT * FROM rule_version WHERE rule_id = ? ORDER BY version DESC LIMIT 1").get(ruleId) as Row;
  return { ...base, version: Number(base.version) + 1, ...overrides };
}

export function nextEntityVersion(db: Db, id: string, overrides: Row): Row {
  const base = db.prepare("SELECT * FROM entity_version WHERE id = ? ORDER BY version DESC LIMIT 1").get(id) as Row;
  return { ...base, version: Number(base.version) + 1, ...overrides };
}
