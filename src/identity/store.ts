import type { Identifier, IdentifierKind } from "../contracts/identity.js";
import type { Db } from "../db/connection.js";

/**
 * Rows of `entity_identifier` (scope migration 0014). Every write runs inside the caller's transaction.
 * `src/identity/**` writes deterministic rows, `src/structure/**` confirmed and human ones (docs/memory.md §4).
 */

export interface IdentifierKey {
  kind: IdentifierKind;
  system: string | null;
  value: string;
}

export interface IdentifierRow {
  seq: number;
  id: string;
  entity_id: string;
  kind: IdentifierKind;
  system: string | null;
  /** Null once a tombstone took it. */
  value: string | null;
  role_address: number;
  origin: Identifier["origin"];
  evidence: string | null;
  display_name: string | null;
  display_as_of: string | null;
  valid_from: string;
  valid_until: string | null;
  created_by: string;
  ended_by: string | null;
}

export function identifierId(scope: string, seq: number): string {
  return `${scope}-i${String(seq).padStart(4, "0")}`;
}

/** The active row of a key, of any origin; a redacted row holds no value and is never found. */
export function activeHolder(db: Db, key: IdentifierKey): IdentifierRow | undefined {
  return db
    .prepare("SELECT * FROM entity_identifier WHERE valid_until IS NULL AND kind = ? AND system IS ? AND value = ?")
    .get(key.kind, key.system, key.value) as IdentifierRow | undefined;
}

export function activeOf(db: Db, entityId: string): IdentifierRow[] {
  return db.prepare("SELECT * FROM entity_identifier WHERE entity_id = ? AND valid_until IS NULL ORDER BY seq").all(entityId) as IdentifierRow[];
}

export interface NewIdentifier extends IdentifierKey {
  entityId: string;
  roleAddress: boolean;
  origin: Identifier["origin"];
  evidence: string;
  displayName: string | null;
  /** `code` for a deterministic row, otherwise the person's grant. */
  createdBy: string;
}

export function insertIdentifier(db: Db, scope: string, now: Date, row: NewIdentifier): string {
  const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM entity_identifier").get() as { seq: number };
  const id = identifierId(scope, seq);
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO entity_identifier (seq, id, entity_id, kind, system, value, role_address, origin, evidence, display_name,
       display_as_of, valid_from, valid_until, created_by, ended_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
  ).run(
    seq,
    id,
    row.entityId,
    row.kind,
    row.system,
    row.value,
    row.roleAddress ? 1 : 0,
    row.origin,
    row.evidence,
    row.displayName,
    row.displayName === null ? null : at,
    at,
    row.createdBy,
  );
  return id;
}

/** Ends one row; `cause` says why (`merge:<id>`, `split:<id>`, `person:<n>`). */
export function endIdentifier(db: Db, id: string, now: Date, cause: string): void {
  db.prepare("UPDATE entity_identifier SET valid_until = ?, ended_by = ? WHERE id = ? AND valid_until IS NULL").run(now.toISOString(), cause, id);
}

export function rowById(db: Db, id: string): IdentifierRow | undefined {
  return db.prepare("SELECT * FROM entity_identifier WHERE id = ?").get(id) as IdentifierRow | undefined;
}

/** The contract shape of a row; a redacted row has none and is left out by the caller. */
export function toIdentifier(row: IdentifierRow & { value: string }): Identifier {
  return {
    entity: `entity/${row.entity_id}`,
    kind: row.kind,
    system: row.system,
    value: row.value,
    role_address: row.role_address === 1,
    origin: row.origin,
    evidence: row.evidence ?? "redacted",
    display_name: row.display_name,
    display_as_of: row.display_as_of,
    valid_from: row.valid_from,
    valid_until: row.valid_until,
  };
}

export function hasValue(row: IdentifierRow): row is IdentifierRow & { value: string } {
  return row.value !== null;
}
