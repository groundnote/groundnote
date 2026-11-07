import type { Migration } from "../../migrate.js";

/** Result of the last `groundnote backup verify` per scope (architecture section 4.2). */
export const migration: Migration = {
  version: 2,
  sql: `
ALTER TABLE backup_state ADD COLUMN verified_at TEXT CHECK (verified_at IS NULL OR verified_at GLOB '????-??-??T??:??:??*Z');
ALTER TABLE backup_state ADD COLUMN verify_ok INTEGER CHECK (verify_ok IS NULL OR verify_ok IN (0,1));
ALTER TABLE backup_state ADD COLUMN verify_result TEXT CHECK (verify_result IS NULL OR json_valid(verify_result));
ALTER TABLE backup_state ADD COLUMN verified_counts TEXT CHECK (verified_counts IS NULL OR json_valid(verified_counts));
`,
};
