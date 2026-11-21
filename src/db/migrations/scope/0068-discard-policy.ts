import type { Migration } from "../../migrate.js";

/**
 * The discard policy the person attests once (docs/approval-modes.md §17, D465, #412): a narrow, declarative filter over
 * held proposals whose current first exception is `volume`, with the one action `reject`. It never adopts (invariant 12).
 *
 * `discard_policy` keeps a draft: the filter and its hash, no free text. `discard_policy_attestation` the person's
 * attestation of exactly that hash with the dry-run count they saw and the highest `rule.seq` at that moment (expiry
 * 0 days: only proposals that existed then match). `discard_policy_revocation` the person's revocation.
 * `discard_policy_run` one row per applying page that stores something (a dry run stores none),
 * `discard_policy_rejection` each rejection of a run: the `reject` decision `decide()` wrote as the attesting person
 * with the reason `discard-policy:<id>`. Ids, enums, counts, times and the person's grant and e-mail, as in `decision`;
 * append-only. Writers: `src/decision/discard-attest.ts` (policy, attestation, revocation) and
 * `src/decision/discard-apply.ts` (run, rejection).
 */
export const migration: Migration = {
  version: 68,
  sql: `
CREATE TABLE discard_policy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drafted_at TEXT NOT NULL CHECK (drafted_at GLOB '????-??-??T??:??:??*Z'),
  exception TEXT NOT NULL CHECK (exception = 'volume'),
  source_ids TEXT CHECK (source_ids IS NULL OR (json_valid(source_ids) AND json_type(source_ids) = 'array' AND json_array_length(source_ids) BETWEEN 1 AND 200)),
  source_kind TEXT CHECK (source_kind IS NULL OR source_kind IN ('jamie', 'mail', 'chat', 'manual', 'notion', 'clickup')),
  proposal_kind TEXT CHECK (proposal_kind IS NULL OR proposal_kind IN ('rule', 'note', 'fact', 'resolution', 'commitment', 'question', 'trait', 'event')),
  extracted_before TEXT CHECK (extracted_before IS NULL OR extracted_before GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  action TEXT NOT NULL CHECK (action = 'reject'),
  policy_sha256 TEXT NOT NULL CHECK (length(policy_sha256) = 64 AND policy_sha256 NOT GLOB '*[^0-9a-f]*'));
CREATE TRIGGER discard_policy_no_update BEFORE UPDATE ON discard_policy BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER discard_policy_no_delete BEFORE DELETE ON discard_policy BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE discard_policy_attestation (
  policy_id INTEGER PRIMARY KEY REFERENCES discard_policy(id),
  attested_at TEXT NOT NULL CHECK (attested_at GLOB '????-??-??T??:??:??*Z'),
  attested_by TEXT NOT NULL CHECK (attested_by GLOB 'person:*'),
  attested_by_identity TEXT NOT NULL CHECK (length(attested_by_identity) BETWEEN 3 AND 320),
  via TEXT NOT NULL CHECK (via IN ('cli', 'approval', 'voice')),
  policy_sha256 TEXT NOT NULL,
  dry_run_count INTEGER NOT NULL CHECK (dry_run_count >= 0),
  cutoff_seq INTEGER NOT NULL CHECK (cutoff_seq >= 0));
CREATE TRIGGER discard_policy_attestation_hash BEFORE INSERT ON discard_policy_attestation BEGIN
  SELECT RAISE(ABORT, 'policy-changed') WHERE NOT EXISTS (SELECT 1 FROM discard_policy p WHERE p.id = NEW.policy_id AND p.policy_sha256 = NEW.policy_sha256);
END;
CREATE TRIGGER discard_policy_attestation_no_update BEFORE UPDATE ON discard_policy_attestation BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER discard_policy_attestation_no_delete BEFORE DELETE ON discard_policy_attestation BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE discard_policy_revocation (
  policy_id INTEGER PRIMARY KEY REFERENCES discard_policy_attestation(policy_id),
  revoked_at TEXT NOT NULL CHECK (revoked_at GLOB '????-??-??T??:??:??*Z'),
  revoked_by TEXT NOT NULL CHECK (revoked_by GLOB 'person:*'),
  revoked_by_identity TEXT NOT NULL CHECK (length(revoked_by_identity) BETWEEN 3 AND 320),
  via TEXT NOT NULL CHECK (via IN ('cli', 'approval', 'voice')));
CREATE TRIGGER discard_policy_revocation_no_update BEFORE UPDATE ON discard_policy_revocation BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER discard_policy_revocation_no_delete BEFORE DELETE ON discard_policy_revocation BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE discard_policy_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id INTEGER NOT NULL REFERENCES discard_policy_attestation(policy_id),
  started_at TEXT NOT NULL CHECK (started_at GLOB '????-??-??T??:??:??*Z'),
  started_by TEXT NOT NULL CHECK (started_by IN ('ops', 'tick')),
  after_seq INTEGER NOT NULL CHECK (after_seq >= 0));
CREATE INDEX discard_policy_run_policy ON discard_policy_run (policy_id);
CREATE TRIGGER discard_policy_run_active BEFORE INSERT ON discard_policy_run BEGIN
  SELECT RAISE(ABORT, 'policy-revoked') WHERE EXISTS (SELECT 1 FROM discard_policy_revocation v WHERE v.policy_id = NEW.policy_id);
END;
CREATE TRIGGER discard_policy_run_no_update BEFORE UPDATE ON discard_policy_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER discard_policy_run_no_delete BEFORE DELETE ON discard_policy_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE discard_policy_rejection (
  decision_id INTEGER PRIMARY KEY REFERENCES decision(id),
  run_id INTEGER NOT NULL REFERENCES discard_policy_run(id),
  rule_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version));
CREATE INDEX discard_policy_rejection_run ON discard_policy_rejection (run_id);
CREATE TRIGGER discard_policy_rejection_decision BEFORE INSERT ON discard_policy_rejection BEGIN
  SELECT RAISE(ABORT, 'not-a-policy-rejection') WHERE NOT EXISTS (SELECT 1 FROM decision d
    JOIN discard_policy_run r ON r.id = NEW.run_id
    JOIN discard_policy_attestation a ON a.policy_id = r.policy_id
    JOIN rule_version n ON n.rule_id = d.rule_id AND n.version = d.new_version
    WHERE d.id = NEW.decision_id AND d.rule_id = NEW.rule_id AND d.new_version = NEW.version AND d.kind = 'reject' AND d.origin = 'grant'
      AND d.decided_by = a.attested_by AND d.decided_by_identity = a.attested_by_identity AND d.reason = 'discard-policy:' || r.policy_id
      AND n.status = 'rejected');
  SELECT RAISE(ABORT, 'policy-revoked') WHERE EXISTS (SELECT 1 FROM discard_policy_run r JOIN discard_policy_revocation v ON v.policy_id = r.policy_id WHERE r.id = NEW.run_id);
  SELECT RAISE(ABORT, 'rule-after-attestation') WHERE (SELECT seq FROM rule WHERE id = NEW.rule_id)
    > (SELECT a.cutoff_seq FROM discard_policy_run r JOIN discard_policy_attestation a ON a.policy_id = r.policy_id WHERE r.id = NEW.run_id);
END;
CREATE TRIGGER discard_policy_rejection_no_update BEFORE UPDATE ON discard_policy_rejection BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER discard_policy_rejection_no_delete BEFORE DELETE ON discard_policy_rejection BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
