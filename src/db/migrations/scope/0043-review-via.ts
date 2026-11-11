import type { Migration } from "../../migrate.js";

/**
 * The path that wrote a review (architecture.md §16.4, §16.13 3a, #87): `single` from `src/structure/review.ts`,
 * `bulk` from `bulk.ts`, `move` from the apply in `move-requests.ts`, `copy` for the link reviews a merge or a split
 * copies. Rows from before keep `via` null, which is no `single` confirmation. A unique index treats nulls as distinct,
 * so `review_via_set` refuses a new row without a path, and `review_via_admit` admits a second row on a target only as
 * a `single` `confirm` after a `confirm` with `via` `bulk`, `move` or null; `copy` stands only on a link.
 * `review_redaction_only` comes back as the generator's literal with `via` among the columns a redaction keeps
 * (docs/redaction.md §3.6).
 */
export const migration: Migration = {
  version: 43,
  sql: `
ALTER TABLE review ADD COLUMN via TEXT CHECK (via IS NULL OR via IN ('single','bulk','move','copy'));
DROP INDEX review_once;
CREATE UNIQUE INDEX review_once ON review(target, via);
DROP TRIGGER review_redaction_only;
CREATE TRIGGER review_redaction_only BEFORE UPDATE ON review WHEN NOT (NEW.seq IS OLD.seq AND NEW.id IS OLD.id AND NEW.target IS OLD.target AND NEW.verdict IS OLD.verdict AND NEW.decided_by IS OLD.decided_by AND NEW.decided_by_identity IS OLD.decided_by_identity AND NEW.decided_at IS OLD.decided_at AND NEW.new_version IS OLD.new_version AND NEW.via IS OLD.via AND EXISTS (SELECT 1 FROM redaction_open WHERE (OLD.target = target OR substr(OLD.target, 1, length(target) + 1) = target || '@')) AND NEW.reason IS '[redacted, see tombstone]') BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER review_via_set BEFORE INSERT ON review
WHEN NEW.via IS NULL
BEGIN SELECT RAISE(ABORT, 'review-via-missing'); END;
CREATE TRIGGER review_via_admit BEFORE INSERT ON review
BEGIN
  SELECT RAISE(ABORT, 'review-copy-not-link') WHERE NEW.via = 'copy' AND NEW.target NOT GLOB 'link/*';
  SELECT RAISE(ABORT, 'already-decided') WHERE EXISTS (SELECT 1 FROM review r WHERE r.target = NEW.target
    AND NOT (NEW.via = 'single' AND NEW.verdict = 'confirm' AND r.verdict = 'confirm' AND (r.via IS NULL OR r.via IN ('bulk','move'))));
END;
`,
};
