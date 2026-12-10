import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { NOW, tempDir } from "../support/db.js";

// Migration 0077 (E-083): the standing policy may be attested for `volume` at any place. The flag is stored with the
// attestation, append-only as the row, and only beside `volume`. Invented names only.

const INSERT = "INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via, volume_anywhere) VALUES (?, ?, 'person:1', 'anna@example.org', 'cli', ?)";

describe("migration 0077", () => {
  const db = openConnection(join(tempDir(), "scope.sqlite"), { mustExist: false });
  migrate(db, scopeMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, scope, schema_version, created_at) VALUES (1, 'acme', ?, ?)").run(v, NOW.toISOString());
  });
  const revoke = (id: number | bigint): void => {
    db.prepare("INSERT INTO standing_discard_revocation (policy_id, revoked_at, revoked_by, revoked_by_identity, via) VALUES (?, ?, 'person:1', 'anna@example.org', 'cli')").run(id, NOW.toISOString());
  };

  it("adds the flag, off unless set, and refuses it without volume", () => {
    expect(db.prepare("SELECT schema_version FROM meta").pluck().get()).toBe(77);
    const plain = db.prepare("INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via) VALUES ('volume', ?, 'person:1', 'anna@example.org', 'cli')").run(NOW.toISOString()).lastInsertRowid;
    expect(db.prepare("SELECT volume_anywhere FROM standing_discard_policy WHERE id = ?").pluck().get(plain)).toBe(0);
    revoke(plain);
    expect(() => db.prepare(INSERT).run("duplicate", NOW.toISOString(), 1)).toThrow(/volume-anywhere-without-volume/);
    expect(() => db.prepare(INSERT).run("volume", NOW.toISOString(), 2)).toThrow(/CHECK constraint failed/);
    const anywhere = db.prepare(INSERT).run("duplicate+volume", NOW.toISOString(), 1).lastInsertRowid;
    expect(() => db.prepare("UPDATE standing_discard_policy SET volume_anywhere = 0 WHERE id = ?").run(anywhere)).toThrow(/append-only/);
  });
});
