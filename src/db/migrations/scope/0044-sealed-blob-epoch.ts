import type { Migration } from "../../migrate.js";

/**
 * A blob names a stored epoch of its chain (architecture.md §16.13, 3b). The foreign key of 0040 holds only while
 * `foreign_keys` is on; this trigger holds always and backs up the store, whose own check is the pin evidence of
 * `sealingHead`, never this row.
 */
export const migration: Migration = {
  version: 44,
  sql: `
CREATE TRIGGER sealed_blob_epoch_known BEFORE INSERT ON sealed_blob
WHEN NOT EXISTS (SELECT 1 FROM sealed_recipient_set WHERE tier = NEW.tier AND epoch = NEW.epoch)
BEGIN SELECT RAISE(ABORT, 'sealed-epoch-unknown'); END;
`,
};
