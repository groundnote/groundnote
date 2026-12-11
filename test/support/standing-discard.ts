import { ApprovalConfig } from "../../src/config/approval.js";
import { EXTRACTION_GRANT } from "../../src/contracts/extraction.js";
import { parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import { intake, type IntakeContext } from "../../src/decision/policy/intake.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { NOW } from "./db.js";
import { validConfig } from "./config.js";

// SQL fixtures of the standing discard policy (scope 0072, D480): the rows its writer and a person's attestation write,
// for the schema test and for what reads them (S5). Mail and statements are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<stehend@example.org>";
export const LINES = ["Die Schrauben kommen aus dem Lager Nord.", "Die Dübel kommen aus dem Lager Süd.", "Die Kabel kommen aus dem Lager Ost.", "Die Lampen kommen aus dem Lager West."];
export const ANNA = ["person:1", "anna@example.org"] as const;
export const MANUAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });

/** One proposal by intake; `extra` adds to the intake context (e.g. the standing writer, S6). */
export function file(db: Db, line: string, kind = "rule", quote = line, extra: Partial<IntakeContext> = {}): string {
  const result = intake(
    db,
    ProposalRequest.parse({
      scope: "acme",
      kind,
      statement: line,
      source: { kind: "mail", id: MAIL, quote, link: null },
      said_at: "2026-03-12T09:00:00Z",
      speaker: null,
      relations: [],
      keywords: [],
      valid_from: "2026-03-12",
      supersedes: null,
    }),
    {
      channel: "mcp",
      grantId: "service:1",
      rights: ["read", "propose"],
      now: NOW,
      publicUrl: "https://groundnote.example.org",
      search: SETTINGS,
      approval: MANUAL,
      feeders: [],
      release: undefined,
      agentEmails: new Set<string>(),
      log: jsonLogger(() => undefined, () => NOW),
      ...extra,
    },
  );
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  // A proposal the standing policy discarded at intake answers with its rejected version (S4).
  const id = /^[a-z]+\/(.+)@\d+$/.exec(result.created.ref)?.[1];
  if (id === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return id;
}

export function attest(db: Db, hits = "duplicate+volume", by: readonly [string, string] = ANNA, at = NOW.toISOString()): number {
  return Number(
    db.prepare("INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via) VALUES (?, ?, ?, ?, 'cli')").run(hits, at, by[0], by[1]).lastInsertRowid,
  );
}

export function revoke(db: Db, policy: number): void {
  db.prepare("INSERT INTO standing_discard_revocation (policy_id, revoked_at, revoked_by, revoked_by_identity, via) VALUES (?, ?, 'person:1', 'anna@example.org', 'approval')").run(policy, NOW.toISOString());
}

/** The rejected version 2 and its decision in one transaction, as `decide()` writes them; the decision triggers check the reason. */
export function reject(db: Db, ruleId: string, reason: string, by: readonly [string, string] = ANNA, at = NOW.toISOString()): number {
  return db.transaction((): number => {
    db.prepare(
      "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, NULL, expires_on, supersedes, NULL, 'rejected', ?, ?, ?, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
    ).run(reason, by[0], at, ruleId);
    const decision = db
      .prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'reject', 'grant', ?, ?, ?, ?, 2)")
      .run(ruleId, by[0], by[1], at, reason);
    return Number(decision.lastInsertRowid);
  })();
}

export function confirm(db: Db, ruleId: string): void {
  db.prepare(
    "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, 'confirmed', 'passt', 'person:1', ?, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
  ).run(NOW.toISOString(), ruleId);
  db.prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'confirm', 'grant', 'person:1', 'anna@example.org', ?, NULL, 2)").run(ruleId, NOW.toISOString());
}

export function journal(db: Db, decision: number, policy: number, hit: "duplicate" | "volume", ruleId: string, original: string | null, at = NOW.toISOString()): number {
  return db.prepare("INSERT INTO standing_discard_rejection (decision_id, policy_id, hit, rule_id, version, original_rule_id, discarded_at, via) VALUES (?, ?, ?, ?, 2, ?, ?, 'rerun')").run(
    decision, policy, hit, ruleId, original, at,
  ).changes;
}

/** `duplicate` rejected behind `original` under a fresh policy: the row every guard below reads. */
export function behind(db: Db, original: string, duplicate: string): number {
  const policy = attest(db);
  journal(db, reject(db, duplicate, `discard-policy:standing-${String(policy)}:duplicate`), policy, "duplicate", duplicate, original);
  return policy;
}

/** The mail of the scope `acme` and one open proposal per line of it, oldest first: their ids. */
export function seed(db: Db): string[] {
  const mail = mailRequest({ scope: "acme", text: LINES.join("\n"), attachments: [] });
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), id: MAIL } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return LINES.map((line) => file(db, line));
}

/** A copy of the filed rule `template` under the next id, written by SQL: filing 2002 rules by intake takes 138 s. */
export function copied(db: Db, template: string, statement: string): string {
  const seq = db.prepare("SELECT max(seq) + 1 FROM rule").pluck().get() as number;
  const id = `acme-${String(seq).padStart(4, "0")}`;
  db.prepare("INSERT INTO rule (seq, id, created_at, created_by) SELECT ?, ?, created_at, created_by FROM rule WHERE id = ?").run(seq, id, template);
  db.prepare(
    "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT ?, 1, kind, ?, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
  ).run(id, statement, template);
  return id;
}

/** `count` open proposals of distinct statements in a scope `seed` filled, copied by SQL: a large scope for the dry run's cap (S6). */
export function openMany(db: Db, count: number): void {
  // The extraction's yield, as from a feeder's source: the copies carry its `changed_by`, which `volume` counts (P-10643).
  const template = file(db, "Die Muttern kommen aus dem Lager Nord, sagt die Vorlage.", "rule", LINES[0], { grantId: EXTRACTION_GRANT });
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) copied(db, template, `Die Muttern Nr. ${String(i)} kommen aus dem Lager Nord.`);
  })();
}

/** `count` fallen originals in a seeded scope, one rule rejected behind each, every original rejected by a person: their ids. */
export function fallenMany(db: Db, count: number): string[] {
  seed(db);
  const policy = attest(db, "duplicate");
  const reason = `discard-policy:standing-${String(policy)}:duplicate`;
  const template = file(db, "Die Schrauben kommen aus dem Lager Nord, sagt die Vorlage.", "rule", LINES[0]);
  return db.transaction(() =>
    Array.from({ length: count }, (_, i) => {
      const original = copied(db, template, `Die Schrauben Nr. ${String(i)} kommen aus dem Lager Nord.`);
      const duplicate = copied(db, template, `Die Schrauben Nr. ${String(i)} kommen wohl aus dem Lager Nord.`);
      journal(db, reject(db, duplicate, reason), policy, "duplicate", duplicate, original);
      reject(db, original, "doch nicht");
      return original;
    }),
  )();
}
