import type { Db } from "../../connection.js";
import type { Migration } from "../../migrate.js";
import { replaceOnce } from "./0008-feeders.js";

/** The update of `trust_ask` in `redaction_apply`, as `redactionSql(REDACTION_COLUMNS)` prints it. */
const ASK_UPDATE = "UPDATE trust_ask SET reason = '[redacted, see tombstone]' WHERE NEW.target = 'rule/' || rule_id;";

/**
 * `redaction_apply` with the ask update last, before the seal, where the generator puts the table that comes last in the
 * registry. It patches the stored trigger, as 0040 does, so what earlier migrations added stays.
 */
function redactionApply(db: Db): string {
  const stored = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'redaction_apply'").get() as { sql: string } | undefined)?.sql;
  if (stored === undefined) throw new Error("0052: trigger redaction_apply is not in sqlite_master");
  const patched = replaceOnce(stored, "INSERT INTO redaction_seal (redaction_seq)", `${ASK_UPDATE} INSERT INTO redaction_seal (redaction_seq)`, "seal of redaction_apply");
  return `DROP TRIGGER redaction_apply;\n${patched};`;
}

/**
 * An agent's or a person's request to confirm one statement (architecture.md §17.6, D445, E-008 V3a). Single writer
 * `src/trust/asks.ts`. A row is inserted open and closed once: by `decide()` (`confirmed`, `rejected`, with the decision),
 * by `adopt()` (`adopted`) or by the operator's dismissal (`dismissed`); nothing deletes it. `reason` is foreign text and
 * goes with the rule's tombstone, so the update guard is the generated `trust_ask_update_guard`: the close, or the
 * redaction of `reason` and nothing else. The close binds a `decision_id` to a person's decision of the same rule whose
 * kind matches the outcome (`review` confirms an adopted rule, `revoke` ends it) and whose `decided_by` closed the ask, so
 * every refusal of an update is `append-only`. An insert carries no field of the close (`ask-opens`).
 */
export const migration: Migration = {
  version: 52,
  build: redactionApply,
  sql: `
CREATE TABLE trust_ask (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL REFERENCES rule(id), version INTEGER NOT NULL,
  asked_by TEXT NOT NULL CHECK (asked_by GLOB 'person:*' OR asked_by GLOB 'agent:*'),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 10 AND 300),
  asked_at TEXT NOT NULL CHECK (asked_at GLOB '????-??-??T??:??:??*Z'),
  closed_at TEXT CHECK (closed_at IS NULL OR closed_at GLOB '????-??-??T??:??:??*Z'),
  closed_by TEXT CHECK (closed_by IS NULL OR closed_by GLOB 'person:*'),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('confirmed','rejected','dismissed','adopted')),
  decision_id INTEGER REFERENCES decision(id),
  FOREIGN KEY (rule_id, version) REFERENCES rule_version(rule_id, version),
  CHECK ((closed_at IS NULL) = (outcome IS NULL)),
  CHECK ((outcome IN ('confirmed','rejected')) = (decision_id IS NOT NULL)),
  CHECK ((outcome IN ('confirmed','rejected','dismissed')) = (closed_by IS NOT NULL)));
CREATE UNIQUE INDEX trust_ask_one_open ON trust_ask(rule_id) WHERE closed_at IS NULL;
CREATE INDEX trust_ask_decision ON trust_ask(decision_id) WHERE decision_id IS NOT NULL;
CREATE TRIGGER trust_ask_opens BEFORE INSERT ON trust_ask
WHEN NEW.closed_at IS NOT NULL OR NEW.closed_by IS NOT NULL OR NEW.outcome IS NOT NULL OR NEW.decision_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'ask-opens'); END;
CREATE TRIGGER trust_ask_no_delete BEFORE DELETE ON trust_ask BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER trust_ask_update_guard BEFORE UPDATE ON trust_ask WHEN NOT (NEW.id IS OLD.id AND NEW.rule_id IS OLD.rule_id AND NEW.version IS OLD.version AND NEW.asked_by IS OLD.asked_by AND NEW.asked_at IS OLD.asked_at AND ((OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL AND NEW.reason IS OLD.reason AND (NEW.decision_id IS NULL OR EXISTS (SELECT 1 FROM decision d WHERE d.id = NEW.decision_id AND d.rule_id = NEW.rule_id AND d.decided_by IS NEW.closed_by AND ((NEW.outcome IS 'confirmed' AND d.kind IN ('confirm','review')) OR (NEW.outcome IS 'rejected' AND d.kind IN ('reject','revoke')))))) OR (NEW.closed_at IS OLD.closed_at AND NEW.closed_by IS OLD.closed_by AND NEW.outcome IS OLD.outcome AND NEW.decision_id IS OLD.decision_id AND EXISTS (SELECT 1 FROM redaction_open WHERE target = 'rule/' || OLD.rule_id) AND NEW.reason IS '[redacted, see tombstone]'))) BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER trust_ask_not_redacted BEFORE INSERT ON trust_ask WHEN EXISTS (SELECT 1 FROM redaction WHERE target = 'rule/' || NEW.rule_id) BEGIN SELECT RAISE(ABORT, 'redacted'); END;
-- the asks' day limit and the use count read search_log by operation and time (src/trust/asks.ts, src/trust/uses.ts)
CREATE INDEX search_log_operation_at ON search_log(operation, at);
`,
};
