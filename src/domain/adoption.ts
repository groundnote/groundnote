import type { Db } from "../db/connection.js";
import { dayInZone } from "./time.js";

/** Who adopted a rule version (docs/approval-modes.md §9): a person or the policy. */
export interface Adoption {
  kind: "person" | "auto";
  at: string;
  source: string;
  /** "auto-adopted on <YYYY-MM-DD>, source <source id>" iff `auto`. */
  marking: string | null;
}

/** The marking of an auto-adopted rule; the day is in the instance zone. */
export function adoptionMarking(day: string, sourceId: string): string {
  return `auto-adopted on ${day}, source ${sourceId}`;
}

interface AdoptedVersion {
  rule_id: string;
  version: number;
  status: string;
  source_id: string;
}

/**
 * From the newest `confirm`/`review` decision up to `version` (`auto` iff its origin is `auto`);
 * `null` for a proposal and for a version no decision led to.
 */
export function adoptionOf(db: Db, row: AdoptedVersion, zone: string): Adoption | null {
  if (row.status === "proposed" || row.status === "rejected") return null;
  const decision = db
    .prepare(
      `SELECT origin, decided_at FROM decision WHERE rule_id = ? AND kind IN ('confirm', 'review')
         AND coalesce(new_version, version) <= ? ORDER BY id DESC LIMIT 1`,
    )
    .get(row.rule_id, row.version) as { origin: "grant" | "auto"; decided_at: string } | undefined;
  if (decision === undefined) return null;
  const auto = decision.origin === "auto";
  return {
    kind: auto ? "auto" : "person",
    at: decision.decided_at,
    source: row.source_id,
    marking: auto ? adoptionMarking(dayInZone(new Date(decision.decided_at), zone), row.source_id) : null,
  };
}
