import type { RedactionTable } from "../../db/redaction-columns.js";
import { REDACTION_COLUMNS } from "../../db/redaction-columns.js";
import type { DerivedTarget, RedactionTargets } from "../../contracts/ports.js";

/**
 * What package kinds adds to the redaction (docs/memory.md §11): the columns `details` and `reading` of
 * `rule_version`, which stand in the registry itself, and two derived tables without text.
 */
export class KindRedactionTargets implements RedactionTargets {
  tables(): readonly RedactionTable[] {
    return REDACTION_COLUMNS.filter((t) => t.table === "rule_version");
  }

  derived(): readonly DerivedTarget[] {
    return [
      { table: "proposal_wait", keys: { rule: "rule_id" } },
      { table: "proposal_key", keys: { rule: "rule_id", source: "source_id" } },
    ];
  }
}
