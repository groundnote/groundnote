import { describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { insert } from "../support/db.js";

// Ops migration 0044 (sealed_manifest, sealed_manifest_signature), architecture.md §16.16 4f-1c. Invented data only.

const AT = "2026-11-15T10:00:00.000Z";
type Row = Record<string, string | number | null>;

function ops(): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, opsMigrations, (v) => {
    db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(v, AT);
  });
  return db;
}

function failure(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const manifest = (overrides: Row = {}): Row => ({ seq: 1, statement: "{\"v\":1}", statement_sha256: "a".repeat(64), submitted_at: AT, ...overrides });
const signature = (overrides: Row = {}): Row => ({ seq: 1, scope: "acme", signature: "-----BEGIN SSH SIGNATURE-----", ...overrides });

describe("ops migration 0044: the integrity manifest", () => {
  it("is append-only: no update, no delete, in either table", () => {
    const db = ops();
    insert(db, "sealed_manifest", manifest());
    insert(db, "sealed_manifest_signature", signature());
    expect(failure(() => db.prepare("UPDATE sealed_manifest SET statement = '{}'").run())).toBe("append-only");
    expect(failure(() => db.prepare("DELETE FROM sealed_manifest").run())).toBe("append-only");
    expect(failure(() => db.prepare("UPDATE sealed_manifest_signature SET signature = 'x'").run())).toBe("append-only");
    expect(failure(() => db.prepare("DELETE FROM sealed_manifest_signature").run())).toBe("append-only");
  });

  it("refuses a signature without its manifest, and one for an older manifest", () => {
    const db = ops();
    expect(failure(() => insert(db, "sealed_manifest_signature", signature()))).toBe("sealed-manifest-signature-newest");
    insert(db, "sealed_manifest", manifest());
    insert(db, "sealed_manifest", manifest({ seq: 2 }));
    expect(failure(() => insert(db, "sealed_manifest_signature", signature({ seq: 1 })))).toBe("sealed-manifest-signature-newest");
    expect(failure(() => insert(db, "sealed_manifest_signature", signature({ seq: 2 })))).toBeNull();
    expect(failure(() => insert(db, "sealed_manifest_signature", signature({ seq: 2 })))).toMatch(/UNIQUE/);
  });

  it("takes exactly the seq one above the newest stored one, 1 for the first", () => {
    const db = ops();
    expect(failure(() => insert(db, "sealed_manifest", manifest({ seq: 3 })))).toBe("sealed-manifest-seq");
    expect(failure(() => insert(db, "sealed_manifest", manifest({ seq: 2 ** 31 - 1 })))).toBe("sealed-manifest-seq");
    insert(db, "sealed_manifest", manifest({ seq: 1 }));
    expect(failure(() => insert(db, "sealed_manifest", manifest({ seq: 1 })))).toBe("sealed-manifest-seq");
    expect(failure(() => insert(db, "sealed_manifest", manifest({ seq: 3 })))).toBe("sealed-manifest-seq");
    expect(failure(() => insert(db, "sealed_manifest", manifest({ seq: 2 })))).toBeNull();
  });

  it("the CHECKs of every column", () => {
    const db = ops();
    const bad = (row: Row): string | null => failure(() => insert(db, "sealed_manifest", manifest(row)));
    expect(bad({ seq: 0 })).toBe("sealed-manifest-seq");
    expect(bad({ statement: "" })).toMatch(/CHECK/);
    expect(bad({ statement_sha256: "A".repeat(64) })).toMatch(/CHECK/);
    expect(bad({ statement_sha256: "a".repeat(63) })).toMatch(/CHECK/);
    expect(bad({ submitted_at: "2026-11-15" })).toMatch(/CHECK/);
    expect(failure(() => db.prepare("INSERT INTO sealed_manifest (seq, statement, statement_sha256, submitted_at) VALUES (1, ?, ?, ?)").run(Buffer.from("{}"), "a".repeat(64), AT))).toMatch(/CHECK/);
    insert(db, "sealed_manifest", manifest());
    expect(failure(() => insert(db, "sealed_manifest_signature", signature({ scope: "" })))).toMatch(/CHECK/);
    expect(failure(() => insert(db, "sealed_manifest_signature", signature({ signature: "" })))).toMatch(/CHECK/);
  });
});
