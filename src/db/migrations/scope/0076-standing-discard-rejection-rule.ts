import type { Migration } from "../../migrate.js";

/**
 * The rejected rule of `standing_discard_rejection` as an index (D480, S5, P-10771). Whether a fallen original was itself
 * rejected behind another one that stands walks from rejection to original by `rule_id` (`behindStanding` in
 * `src/trust/standing-discard.ts`); 0072 indexes only `discarded_at` and `original_rule_id`, so each step read the whole
 * journal, and `/approval/discard-policies` cost originals times rejections: 1.2 s at 2,000 originals and 30,000
 * rejections, 6.7 s at 10,000, on the event loop of one read.
 */
export const migration: Migration = {
  version: 76,
  sql: `
CREATE INDEX standing_discard_rejection_rule ON standing_discard_rejection (rule_id);
`,
};
