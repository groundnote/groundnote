import type { Migration } from "../../migrate.js";

/** A stored rebase of the same chain voids the epoch: it builds on an earlier epoch and comes later (D423). */
const VOIDED = (tier: string, epoch: string): string =>
  `EXISTS (SELECT 1 FROM sealed_recipient_set s WHERE s.tier = ${tier} AND s.epoch > ${epoch} AND json_extract(s.statement, '$.supersedes.base') < ${epoch})`;

/** A standard epoch whose `strict_epoch` a stored strict rebase voids (D423). */
const STRICT_VOIDED = (tier: string, epoch: string): string =>
  `(${tier} = 'standard' AND ${VOIDED("'strict'", `(SELECT json_extract(d.statement, '$.strict_epoch') FROM sealed_recipient_set d WHERE d.tier = 'standard' AND d.epoch = ${epoch})`)})`;

/**
 * Rebase of a recipient chain (architecture.md §16.4, §16.5, D423). Strict epoch 1 takes a confirmation too: its own
 * interactive holder signs it after the first-use comparison, as the host's evidence that it is pinned, so the trigger
 * `sealed_pin_confirm_first_use` of 0041 goes. A voided epoch takes no confirmation and no blob (`sealed-epoch-voided`),
 * nor does a standard epoch whose `strict_epoch` is voided. Nothing else of 0040 and 0041 changes.
 */
export const migration: Migration = {
  version: 42,
  sql: `
DROP TRIGGER sealed_pin_confirm_first_use;
CREATE TRIGGER sealed_pin_confirm_voided BEFORE INSERT ON sealed_pin_confirm
WHEN ${VOIDED("NEW.tier", "NEW.epoch")} OR ${STRICT_VOIDED("NEW.tier", "NEW.epoch")}
BEGIN SELECT RAISE(ABORT, 'sealed-epoch-voided'); END;
CREATE TRIGGER sealed_blob_voided BEFORE INSERT ON sealed_blob
WHEN ${VOIDED("NEW.tier", "NEW.epoch")} OR ${STRICT_VOIDED("NEW.tier", "NEW.epoch")}
BEGIN SELECT RAISE(ABORT, 'sealed-epoch-voided'); END;
`,
};
