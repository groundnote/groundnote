import type { Migration } from "../../migrate.js";

/**
 * The standing discard policy (docs/approval-modes.md §17.8, D480, E-046): unlike the set-bound policy of 0068 it rejects
 * future matches too, while it is attested and not revoked, and only two kinds of match: `duplicate` (a proposal whose
 * only contradiction is `contra-duplicate` of an original that still stands) and `volume` (first exception `volume`).
 *
 * `standing_discard_policy` is the person's attestation itself (no draft: there is no closed set to
 * bind it to), at most one active per scope file. `standing_discard_revocation` the
 * person's revocation. `standing_discard_rejection` one row per rejection: the `reject` decision `decide()` wrote as the
 * attesting person with the reserved reason `discard-policy:standing-<id>:<hit>`, and for a duplicate the original it
 * stood behind. Its trigger re-reads the original in the same transaction: a confirmed rule, or an older open proposal,
 * neither erased; so of two duplicates of each other never both are rejected, and a
 * proposal others were rejected behind goes itself only behind a confirmed rule. Ids, enums, times and the person's grant
 * and e-mail, as in `decision`; append-only. No file writes these tables yet: until a person can attest (S6 of
 * docs/proposals/standing-discard-step2.md) `standing_discard_policy` stays empty and every guard below is inert.
 */
export const migration: Migration = {
  version: 72,
  sql: `
CREATE TABLE standing_discard_policy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hits TEXT NOT NULL CHECK (hits IN ('duplicate', 'volume', 'duplicate+volume')),
  attested_at TEXT NOT NULL CHECK (attested_at GLOB '????-??-??T??:??:??*Z'),
  attested_by TEXT NOT NULL CHECK (attested_by GLOB 'person:*'),
  attested_by_identity TEXT NOT NULL CHECK (length(attested_by_identity) BETWEEN 3 AND 320),
  via TEXT NOT NULL CHECK (via IN ('cli', 'approval', 'voice')));
CREATE TRIGGER standing_discard_policy_one BEFORE INSERT ON standing_discard_policy BEGIN
  SELECT RAISE(ABORT, 'already-active') WHERE EXISTS (SELECT 1 FROM standing_discard_policy p
    WHERE NOT EXISTS (SELECT 1 FROM standing_discard_revocation v WHERE v.policy_id = p.id));
END;
CREATE TRIGGER standing_discard_policy_no_update BEFORE UPDATE ON standing_discard_policy BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER standing_discard_policy_no_delete BEFORE DELETE ON standing_discard_policy BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE standing_discard_revocation (
  policy_id INTEGER PRIMARY KEY REFERENCES standing_discard_policy(id),
  revoked_at TEXT NOT NULL CHECK (revoked_at GLOB '????-??-??T??:??:??*Z'),
  revoked_by TEXT NOT NULL CHECK (revoked_by GLOB 'person:*'),
  revoked_by_identity TEXT NOT NULL CHECK (length(revoked_by_identity) BETWEEN 3 AND 320),
  via TEXT NOT NULL CHECK (via IN ('cli', 'approval', 'voice')));
CREATE TRIGGER standing_discard_revocation_no_update BEFORE UPDATE ON standing_discard_revocation BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER standing_discard_revocation_no_delete BEFORE DELETE ON standing_discard_revocation BEGIN SELECT RAISE(ABORT, 'append-only'); END;

-- 0068's reservation now leaves the standing form to its own trigger below.
DROP TRIGGER decision_discard_policy;
CREATE TRIGGER decision_discard_policy BEFORE INSERT ON decision WHEN NEW.reason GLOB 'discard-policy:*' AND NEW.reason NOT GLOB 'discard-policy:standing-*' BEGIN
  SELECT RAISE(ABORT, 'reason-reserved') WHERE NOT EXISTS (SELECT 1 FROM discard_policy_attestation a
    JOIN discard_policy_member m ON m.policy_id = a.policy_id AND m.rule_id = NEW.rule_id
    WHERE NEW.reason = 'discard-policy:' || a.policy_id AND NEW.kind = 'reject' AND NEW.origin = 'grant'
      AND NEW.decided_by = a.attested_by AND NEW.decided_by_identity = a.attested_by_identity AND NEW.decided_at >= a.attested_at
      AND NOT EXISTS (SELECT 1 FROM discard_policy_revocation v WHERE v.policy_id = a.policy_id));
END;

-- The reason discard-policy:standing-<id>:<hit> is reserved: only a reject by the attesting person of an active standing
-- policy, after its attestation, with a hit the policy names; the journal row below names that decision.
CREATE TRIGGER decision_standing_discard BEFORE INSERT ON decision WHEN NEW.reason GLOB 'discard-policy:standing-*' BEGIN
  SELECT RAISE(ABORT, 'reason-reserved') WHERE NOT EXISTS (SELECT 1 FROM standing_discard_policy p
    WHERE NEW.reason IN ('discard-policy:standing-' || p.id || ':duplicate', 'discard-policy:standing-' || p.id || ':volume')
      AND instr(p.hits, substr(NEW.reason, length('discard-policy:standing-' || p.id || ':') + 1)) > 0
      AND NEW.kind = 'reject' AND NEW.origin = 'grant'
      AND NEW.decided_by = p.attested_by AND NEW.decided_by_identity = p.attested_by_identity AND NEW.decided_at >= p.attested_at
      AND NOT EXISTS (SELECT 1 FROM standing_discard_revocation v WHERE v.policy_id = p.id));
END;

CREATE TABLE standing_discard_rejection (
  decision_id INTEGER PRIMARY KEY REFERENCES decision(id),
  policy_id INTEGER NOT NULL REFERENCES standing_discard_policy(id),
  hit TEXT NOT NULL CHECK (hit IN ('duplicate', 'volume')),
  rule_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  original_rule_id TEXT CHECK ((hit = 'duplicate') = (original_rule_id IS NOT NULL)),
  discarded_at TEXT NOT NULL CHECK (discarded_at GLOB '????-??-??T??:??:??*Z'),
  via TEXT NOT NULL CHECK (via IN ('intake', 'rerun', 'refresh')),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version));
-- The daily limit counts the rejections of one zone day; doctor counts them per day and policy.
CREATE INDEX standing_discard_rejection_at ON standing_discard_rejection (discarded_at);
CREATE INDEX standing_discard_rejection_original ON standing_discard_rejection (original_rule_id);
-- What others were rejected behind, and the proposals that took its place (proposal_replaced): they hold the statement.
CREATE VIEW discard_original AS WITH RECURSIVE held(rule_id) AS (
  SELECT original_rule_id FROM standing_discard_rejection WHERE original_rule_id IS NOT NULL
  UNION SELECT x.by_rule_id FROM proposal_replaced x JOIN held h ON x.rule_id = h.rule_id WHERE x.by_rule_id IS NOT NULL)
  SELECT rule_id FROM held;
CREATE TRIGGER standing_discard_rejection_decision BEFORE INSERT ON standing_discard_rejection BEGIN
  SELECT RAISE(ABORT, 'not-a-policy-rejection') WHERE NOT EXISTS (SELECT 1 FROM decision d
    JOIN rule_version n ON n.rule_id = d.rule_id AND n.version = d.new_version
    WHERE d.id = NEW.decision_id AND d.rule_id = NEW.rule_id AND d.new_version = NEW.version AND d.kind = 'reject'
      AND d.reason = 'discard-policy:standing-' || NEW.policy_id || ':' || NEW.hit AND n.status = 'rejected');
  SELECT RAISE(ABORT, 'policy-revoked') WHERE EXISTS (SELECT 1 FROM standing_discard_revocation v WHERE v.policy_id = NEW.policy_id);
  -- The original stands now: a confirmed rule, or an open proposal older than the duplicate; neither erased.
  SELECT RAISE(ABORT, 'original-gone') WHERE NEW.hit = 'duplicate' AND NOT EXISTS (SELECT 1 FROM current_version o JOIN rule ro ON ro.id = o.rule_id
    WHERE o.rule_id = NEW.original_rule_id AND o.rule_id <> NEW.rule_id
      AND o.kind = (SELECT n.kind FROM rule_version n WHERE n.rule_id = NEW.rule_id AND n.version = NEW.version)
      AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'rule/' || o.rule_id)
      AND (o.status = 'confirmed'
        OR (EXISTS (SELECT 1 FROM open_proposal q WHERE q.rule_id = o.rule_id) AND ro.seq < (SELECT seq FROM rule WHERE id = NEW.rule_id))));
  -- A proposal others were rejected behind carries their statement: it goes only behind a confirmed rule.
  SELECT RAISE(ABORT, 'is-original') WHERE NEW.rule_id IN (SELECT rule_id FROM discard_original)
    AND (NEW.hit <> 'duplicate' OR NOT EXISTS (SELECT 1 FROM current_version o WHERE o.rule_id = NEW.original_rule_id AND o.status = 'confirmed'));
END;
-- The same for the set-bound policy of 0068 (D480).
CREATE TRIGGER discard_policy_rejection_original BEFORE INSERT ON discard_policy_rejection BEGIN
  SELECT RAISE(ABORT, 'is-original') WHERE NEW.rule_id IN (SELECT rule_id FROM discard_original);
END;
-- No automatic way takes it: it does not expire, and a newer source version does not retire it without a successor.
CREATE TRIGGER proposal_expiry_original BEFORE INSERT ON proposal_expiry BEGIN
  SELECT RAISE(ABORT, 'is-original') WHERE NEW.rule_id IN (SELECT rule_id FROM discard_original);
END;
CREATE TRIGGER proposal_replaced_original BEFORE INSERT ON proposal_replaced WHEN NEW.by_rule_id IS NULL BEGIN
  SELECT RAISE(ABORT, 'is-original') WHERE NEW.rule_id IN (SELECT rule_id FROM discard_original);
END;
CREATE TRIGGER standing_discard_rejection_no_update BEFORE UPDATE ON standing_discard_rejection BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER standing_discard_rejection_no_delete BEFORE DELETE ON standing_discard_rejection BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
