import type { Migration } from "../../migrate.js";
import { HOLDER_ID, INSTANT, SCOPE, SHA256, SSH_SIGNATURE, TYPED } from "./0040-sealed.js";

/** The stored epoch a confirmation names; null when there is none, which the foreign key then refuses. */
const SET_OF_NEW = "(SELECT statement FROM sealed_recipient_set WHERE tier = NEW.tier AND epoch = NEW.epoch)";

/**
 * `sealed_pin_confirm` (architecture.md §16.4, §16.5, D420, D421): the interactive holder's signed `SealedPinConfirm` that a
 * person compared old and new fingerprints of an epoch in its window, stored as signed. Append-only like the tables of
 * 0040, one row per epoch and holder; the row repeats `tier`, `epoch`, `holder` and `set_sha256` of its statement, checked.
 * The holder signs after the epoch was drafted and before the row arrives, so `at` lies between the epoch's
 * `created_at` and five minutes past `received_at`. Strict epoch 1 is pinned by trust on first use and has no
 * confirmation. Nothing writes the table before PR 2c, whose holder window signs the statement.
 */
export const migration: Migration = {
  version: 41,
  sql: `
CREATE TABLE sealed_pin_confirm (
  tier TEXT NOT NULL CHECK (tier IN ('standard','strict')),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  holder_id TEXT NOT NULL CHECK (${HOLDER_ID("holder_id")}),
  set_sha256 TEXT NOT NULL CHECK (${SHA256("set_sha256")}),
  statement TEXT NOT NULL CHECK (json_valid(statement) AND json_type(statement) = 'object'),
  signature TEXT NOT NULL CHECK (${SSH_SIGNATURE("signature")}),
  received_at TEXT NOT NULL CHECK (${INSTANT("received_at")}),
  CHECK (json_extract(statement, '$.tier') IS tier AND json_extract(statement, '$.epoch') IS epoch
    AND json_extract(statement, '$.holder') IS holder_id AND json_extract(statement, '$.set_sha256') IS set_sha256
    AND json_type(statement, '$.at') = 'text' AND ${INSTANT("json_extract(statement, '$.at')")}),
  ${TYPED(["tier", "holder_id", "set_sha256", "statement", "signature", "received_at"], ["epoch"])},
  FOREIGN KEY (tier, epoch) REFERENCES sealed_recipient_set(tier, epoch),
  PRIMARY KEY (tier, epoch, holder_id)) WITHOUT ROWID;
CREATE TRIGGER sealed_pin_confirm_in_scope BEFORE INSERT ON sealed_pin_confirm
WHEN json_extract(NEW.statement, '$.scope') IS NOT ${SCOPE}
  OR json_extract(NEW.statement, '$.instance') IS NOT coalesce(json_extract(${SET_OF_NEW}, '$.instance'), json_extract(NEW.statement, '$.instance'))
BEGIN SELECT RAISE(ABORT, 'sealed-not-in-scope'); END;
CREATE TRIGGER sealed_pin_confirm_first_use BEFORE INSERT ON sealed_pin_confirm
WHEN NEW.tier = 'strict' AND NEW.epoch = 1
BEGIN SELECT RAISE(ABORT, 'sealed-pin-confirm-first-use'); END;
CREATE TRIGGER sealed_pin_confirm_time BEFORE INSERT ON sealed_pin_confirm
WHEN julianday(json_extract(NEW.statement, '$.at')) > julianday(NEW.received_at) + 5.0 / 1440
  OR julianday(json_extract(NEW.statement, '$.at')) < coalesce(julianday(json_extract(${SET_OF_NEW}, '$.created_at')), julianday(json_extract(NEW.statement, '$.at')))
BEGIN SELECT RAISE(ABORT, 'sealed-pin-confirm-time'); END;
CREATE TRIGGER sealed_pin_confirm_no_update BEFORE UPDATE ON sealed_pin_confirm BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER sealed_pin_confirm_no_delete BEFORE DELETE ON sealed_pin_confirm BEGIN SELECT RAISE(ABORT, 'append-only'); END;
`,
};
