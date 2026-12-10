import type { Migration } from "../../migrate.js";

/**
 * `volume` at any place (docs/approval-modes.md §17.8 (2), D480, E-083 of the hq concept groundnote-eltern, Ruben's
 * answer A to F-157): a person may attest that the standing policy rejects a proposal held by `volume` not only where it
 * is the first exception but wherever it stands, behind `payment` or `external-sensitive` too. The attestation states it
 * itself, as the hit `volume-any`, which the writer stores as `hits` naming `volume` and this flag set; never set by
 * itself and revoked with the policy. A row with the flag must name `volume` (`volume-anywhere-without-volume`). The
 * rejection keeps the reserved reason `…:volume` and the journal hit `volume`, so the triggers of 0072 and 0073 hold as
 * they are; only the writer reads where `volume` stands, as it did for the first exception.
 */
export const migration: Migration = {
  version: 77,
  sql: `
ALTER TABLE standing_discard_policy ADD COLUMN volume_anywhere INTEGER NOT NULL DEFAULT 0 CHECK (volume_anywhere IN (0, 1));
CREATE TRIGGER standing_discard_policy_volume_anywhere BEFORE INSERT ON standing_discard_policy WHEN NEW.volume_anywhere = 1 AND instr(NEW.hits, 'volume') = 0 BEGIN
  SELECT RAISE(ABORT, 'volume-anywhere-without-volume');
END;
`,
};
