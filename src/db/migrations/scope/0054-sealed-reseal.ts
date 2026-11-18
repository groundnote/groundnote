import type { Migration } from "../../migrate.js";
import { HOLDER_ID, INSTANT, SCOPE, SHA256, SSH_SIGNATURE, TYPED } from "./0040-sealed.js";
import { ID, OBJECT_OF } from "./0051-sealed-releases.js";

/**
 * Re-seal on the host (architecture.md §16.4, §16.14 4j, §16.19 4j-1, D444): a run a holder started (`sealed_reseal_run`),
 * its end (`sealed_reseal_run_end`) and one map per re-sealed blob (`sealed_reseal_map`), each with the holder's
 * statement beside its signature (j7, as 0051), each append-only. A `sealed_blob` row of a generation above 1 needs the
 * map of a run in its epoch from the hash of the generation before it to its own: the table's guard of the single writer
 * `src/sealed/reseal.ts`, as 0044 guards the epoch. That guard runs after the insert, so the CHECKs and the epoch guard
 * of 0040 and 0044 answer first, and its abort takes the row back.
 */
export const migration: Migration = {
  version: 54,
  sql: `
CREATE TABLE sealed_reseal_run (
  id TEXT PRIMARY KEY NOT NULL CHECK (${ID("id", "rs")}),
  tier TEXT NOT NULL CHECK (tier IN ('standard','strict')),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  holder_id TEXT NOT NULL CHECK (${HOLDER_ID("holder_id")}),
  set_sha256 TEXT NOT NULL CHECK (${SHA256("set_sha256")}),
  started_at TEXT NOT NULL CHECK (${INSTANT("started_at")}),
  statement TEXT NOT NULL,
  signature TEXT NOT NULL CHECK (${SSH_SIGNATURE("signature")}),
  received_at TEXT NOT NULL CHECK (${INSTANT("received_at")}),
  CHECK (${OBJECT_OF(`json_extract(statement, '$.run') IS id AND json_extract(statement, '$.tier') IS tier AND json_extract(statement, '$.epoch') IS epoch
    AND json_extract(statement, '$.holder') IS holder_id AND json_extract(statement, '$.set_sha256') IS set_sha256
    AND json_extract(statement, '$.started_at') IS started_at`)}),
  ${TYPED(["id", "tier", "holder_id", "set_sha256", "started_at", "statement", "signature", "received_at"], ["epoch"])},
  FOREIGN KEY (tier, epoch) REFERENCES sealed_recipient_set(tier, epoch)) WITHOUT ROWID;
CREATE TRIGGER sealed_reseal_run_in_scope BEFORE INSERT ON sealed_reseal_run
WHEN json_extract(NEW.statement, '$.scope') IS NOT ${SCOPE}
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
CREATE TRIGGER sealed_reseal_run_epoch_known BEFORE INSERT ON sealed_reseal_run
WHEN NOT EXISTS (SELECT 1 FROM sealed_recipient_set WHERE tier = NEW.tier AND epoch = NEW.epoch)
BEGIN SELECT RAISE(ABORT, 'sealed-epoch-unknown'); END;

CREATE TABLE sealed_reseal_run_end (
  run_id TEXT PRIMARY KEY NOT NULL,   -- at most one end per run
  count INTEGER NOT NULL CHECK (count >= 0),
  ended_at TEXT NOT NULL CHECK (${INSTANT("ended_at")}),
  statement TEXT NOT NULL,
  signature TEXT NOT NULL CHECK (${SSH_SIGNATURE("signature")}),
  received_at TEXT NOT NULL CHECK (${INSTANT("received_at")}),
  CHECK (${OBJECT_OF(`json_extract(statement, '$.run') IS run_id AND json_extract(statement, '$.count') IS count AND json_extract(statement, '$.ended_at') IS ended_at`)}),
  ${TYPED(["run_id", "ended_at", "statement", "signature", "received_at"], ["count"])},
  FOREIGN KEY (run_id) REFERENCES sealed_reseal_run(id)) WITHOUT ROWID;
-- the end names its run, and the holder that started it
CREATE TRIGGER sealed_reseal_run_end_run BEFORE INSERT ON sealed_reseal_run_end
WHEN json_extract(NEW.statement, '$.scope') IS NOT ${SCOPE}
  OR NOT EXISTS (SELECT 1 FROM sealed_reseal_run WHERE id = NEW.run_id AND holder_id IS json_extract(NEW.statement, '$.holder'))
BEGIN SELECT RAISE(ABORT, 'sealed-reseal-run-unknown'); END;

CREATE TABLE sealed_reseal_map (
  run_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  n INTEGER NOT NULL CHECK (n >= 1),
  old_sha256 TEXT NOT NULL CHECK (${SHA256("old_sha256")}),
  new_sha256 TEXT PRIMARY KEY NOT NULL CHECK (${SHA256("new_sha256")}),   -- at most one map per new hash
  holder_id TEXT NOT NULL CHECK (${HOLDER_ID("holder_id")}),
  statement TEXT NOT NULL,
  signature TEXT NOT NULL CHECK (${SSH_SIGNATURE("signature")}),
  received_at TEXT NOT NULL CHECK (${INSTANT("received_at")}),
  CHECK (old_sha256 <> new_sha256),
  CHECK (${OBJECT_OF(`json_extract(statement, '$.run') IS run_id AND json_extract(statement, '$.n') IS n AND json_extract(statement, '$.holder') IS holder_id
    AND json_extract(statement, '$.old_sha256') IS old_sha256 AND json_extract(statement, '$.new_sha256') IS new_sha256`)}),
  ${TYPED(["run_id", "entry_id", "old_sha256", "new_sha256", "holder_id", "statement", "signature", "received_at"], ["n"])},
  FOREIGN KEY (run_id) REFERENCES sealed_reseal_run(id),
  FOREIGN KEY (entry_id, n) REFERENCES sealed_version(entry_id, n)) WITHOUT ROWID;
CREATE INDEX sealed_reseal_map_version ON sealed_reseal_map(entry_id, n);
CREATE TRIGGER sealed_reseal_map_in_scope BEFORE INSERT ON sealed_reseal_map
WHEN json_extract(NEW.statement, '$.scope') IS NOT ${SCOPE}
  OR NEW.entry_id IS NOT ${SCOPE} || '-' || json_extract(NEW.statement, '$.sid')
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
-- a map of the holder that started the run, while the run has no end
CREATE TRIGGER sealed_reseal_map_run BEFORE INSERT ON sealed_reseal_map
WHEN NOT EXISTS (SELECT 1 FROM sealed_reseal_run WHERE id = NEW.run_id AND holder_id = NEW.holder_id)
BEGIN SELECT RAISE(ABORT, 'sealed-reseal-map-invalid'); END;
CREATE TRIGGER sealed_reseal_map_open BEFORE INSERT ON sealed_reseal_map
WHEN EXISTS (SELECT 1 FROM sealed_reseal_run_end WHERE run_id = NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'sealed-reseal-run-ended'); END;
-- from the version's current blob
CREATE TRIGGER sealed_reseal_map_current BEFORE INSERT ON sealed_reseal_map
WHEN NEW.old_sha256 IS NOT (SELECT blob_sha256 FROM sealed_blob WHERE entry_id = NEW.entry_id AND n = NEW.n ORDER BY gen DESC LIMIT 1)
BEGIN SELECT RAISE(ABORT, 'sealed-blob-mismatch'); END;

-- a later generation only through the map of a run in its chain and epoch, from the hash of the generation before it
CREATE TRIGGER sealed_blob_resealed AFTER INSERT ON sealed_blob
WHEN NEW.gen > 1 AND NOT EXISTS (SELECT 1 FROM sealed_reseal_map m JOIN sealed_reseal_run r ON r.id = m.run_id
  WHERE m.new_sha256 = NEW.blob_sha256 AND m.entry_id = NEW.entry_id AND m.n = NEW.n AND r.tier = NEW.tier AND r.epoch = NEW.epoch
    AND m.old_sha256 IS (SELECT blob_sha256 FROM sealed_blob WHERE entry_id = NEW.entry_id AND n = NEW.n AND gen = NEW.gen - 1))
BEGIN SELECT RAISE(ABORT, 'sealed-reseal-map-missing'); END;

CREATE TRIGGER sealed_reseal_run_no_update BEFORE UPDATE ON sealed_reseal_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_reseal_run_no_delete BEFORE DELETE ON sealed_reseal_run BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_reseal_run_end_no_update BEFORE UPDATE ON sealed_reseal_run_end BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_reseal_run_end_no_delete BEFORE DELETE ON sealed_reseal_run_end BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_reseal_map_no_update BEFORE UPDATE ON sealed_reseal_map BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_reseal_map_no_delete BEFORE DELETE ON sealed_reseal_map BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
