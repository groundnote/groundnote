import { describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { latestVersion, migrate, schemaVersion } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { scopeMigrations } from "../../src/db/migrations/scope/index.js";
import { DERIVED_PURGES } from "../../src/redaction/derived.js";
import { insert } from "../support/db.js";
import { addEntity, emptyScope, seed, tombstone, type Row } from "../support/redaction.js";
import { ageBlob, blob, blobCheck, entry, recipientSet, sealedInsert, sealedVersion, seedSealed, sha256, subject, type SealedRow } from "../support/sealed.js";

// Migrations 0040 (scope) and ops 0040 (architecture.md §16.4, §16.5, D419). Invented data only.

const AT = "2026-11-10T09:00:00Z";
const SEALED = ["sealed_recipient_set", "sealed_entry", "sealed_version", "sealed_version_subject", "sealed_blob", "sealed_blob_check"];

/** The columns of the contract, in table order. No value, no hash over a value; `blob` is the only ciphertext. */
const CONTRACT: Readonly<Record<string, readonly string[]>> = {
  sealed_recipient_set: ["tier", "epoch", "statement", "signature", "signer_fingerprint", "received_at"],
  sealed_entry: ["id", "seq", "kind", "form", "origin", "created_at", "created_by"],
  sealed_version: ["entry_id", "n", "valid_until", "document_date", "media_type", "size_bucket", "created_at", "created_by"],
  sealed_version_subject: ["entry_id", "n", "seq", "subject_type", "subject_ref", "subject_label", "by", "at"],
  sealed_blob: ["entry_id", "n", "gen", "tier", "epoch", "blob", "blob_sha256"],
  sealed_blob_check: ["entry_id", "n", "gen", "blob_sha256", "verify_kind", "ok", "holder_id", "statement", "signature", "checked_at"],
};

interface Column {
  name: string;
  type: string;
  pk: number;
  hidden: number;
}

function sealedScope(): Db {
  const db = emptyScope();
  addEntity(db, 1, null);
  addEntity(db, 2, null);
  seedSealed(db);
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

const refused = (db: Db, table: string, row: SealedRow): string | null => failure(() => { sealedInsert(db, table, row); });

function columns(db: Db, table: string): Column[] {
  return (db.prepare(`PRAGMA table_xinfo("${table}")`).all() as Column[]).filter((c) => c.hidden === 0);
}

const objects = (db: Db): Row[] => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Row[];

function counts(db: Db, tables: readonly string[]): Record<string, number> {
  return Object.fromEntries(tables.map((t) => [t, (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n]));
}

function ordinaryTables(db: Db): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
}

describe("migration 0040 on a fresh file and on a file at version 39", () => {
  it("a fresh file reaches the latest version with the six tables", () => {
    const db = emptyScope();
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(latestVersion(scopeMigrations)).toBeGreaterThanOrEqual(40);
    expect(db.prepare("SELECT version FROM schema_applied WHERE version = 40").get()).toEqual({ version: 40 });
    for (const table of SEALED) expect(ordinaryTables(db), table).toContain(table);
    db.close();
  });

  it("keeps every row of a filled file, and a second run changes nothing", () => {
    const db = openConnection(":memory:", { mustExist: false });
    migrate(db, scopeMigrations.filter((m) => m.version <= 39), (v) => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: AT });
    });
    seed(db);
    // The runner's ledger gains the row of 0040 and is compared on its own.
    const old = ordinaryTables(db).filter((t) => t !== "schema_applied");
    const before = counts(db, old);
    expect(before.entity_version).toBeGreaterThan(0);
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(schemaVersion(db)).toBe(latestVersion(scopeMigrations));
    expect(counts(db, old)).toEqual(before);
    expect(db.prepare("SELECT max(version) AS v FROM schema_applied").get()).toEqual({ v: latestVersion(scopeMigrations) });
    expect(counts(db, SEALED)).toEqual(Object.fromEntries(SEALED.map((t) => [t, 0])));
    const migrated = objects(db);
    migrate(db, scopeMigrations, () => {
      throw new Error("meta exists");
    });
    expect(objects(db)).toEqual(migrated);
    expect(counts(db, old)).toEqual(before);
    const fresh = emptyScope();
    expect(objects(fresh)).toEqual(migrated);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    fresh.close();
    db.close();
  });
});

describe("the sealed tables are append-only", () => {
  const db = sealedScope();

  it("UPDATE, DELETE and INSERT OR REPLACE abort on every table and leave it unchanged", () => {
    for (const table of SEALED) {
      const rows = db.prepare(`SELECT * FROM "${table}"`).all() as SealedRow[];
      expect(rows.length, table).toBeGreaterThan(0);
      const row = rows[0] ?? {};
      const keys = columns(db, table).filter((c) => c.pk > 0).map((c) => c.name);
      const where = keys.map((k) => `"${k}" IS @${k}`).join(" AND ");
      const keyValues = Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));
      const names = Object.keys(row);
      const statements = [
        () => db.prepare(`UPDATE "${table}" SET "${names[names.length - 1] ?? ""}" = "${names[names.length - 1] ?? ""}" WHERE ${where}`).run(keyValues),
        () => db.prepare(`DELETE FROM "${table}" WHERE ${where}`).run(keyValues),
        () => db.prepare(`INSERT OR REPLACE INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map((n) => `@${n}`).join(", ")})`).run(row),
      ];
      // INSERT OR REPLACE meets the insert guards first (a gap, the scope), before its delete would reach `_no_delete`.
      for (const [i, statement] of statements.entries()) {
        expect(failure(statement), table).toMatch(i < 2 ? /^append-only$/ : /^(append-only|sealed-[a-z-]+)$/);
        expect(db.prepare(`SELECT * FROM "${table}"`).all(), table).toEqual(rows);
      }
    }
  });

  it("a subject row changes only by an entity tombstone, which marks its label", () => {
    expect(failure(() => db.prepare("UPDATE sealed_version_subject SET subject_label = '[redacted, see tombstone]' WHERE entry_id = 'acme-s0001'").run())).toBe("append-only");
    db.exec("SAVEPOINT t");
    tombstone(db, "entity/acme-e0001");
    expect(db.prepare("SELECT subject_type, subject_ref, subject_label FROM sealed_version_subject WHERE entry_id = 'acme-s0001'").get()).toEqual({ subject_type: "entity", subject_ref: "entity/acme-e0001", subject_label: "[redacted, see tombstone]" });
    expect(db.prepare("SELECT subject_label FROM sealed_version_subject WHERE entry_id = 'acme-s0002' ORDER BY seq").all()).toEqual([{ subject_label: null }, { subject_label: null }]);
    expect(refused(db, "sealed_version_subject", subject("acme-s0001", 1, 2, { subject_type: "entity", subject_ref: "entity/acme-e0001", subject_label: "Neuer Name" }))).toBe("redacted");
    db.exec("ROLLBACK TO t; RELEASE t");
  });
});

describe("the guards of 0040", () => {
  const db = sealedScope();
  const probe = (table: string, row: SealedRow): string | null => {
    db.exec("SAVEPOINT p");
    try {
      return refused(db, table, row);
    } finally {
      db.exec("ROLLBACK TO p; RELEASE p");
    }
  };

  it("a foreign scope in an id or a signed statement", () => {
    expect(probe("sealed_entry", entry(3, { id: "beta-s0003" }))).toBe("sealed-not-in-scope");
    expect(probe("sealed_entry", entry(3, { id: "acme-s0004" }))).toBe("sealed-not-in-scope");
    expect(probe("sealed_entry", entry(3, { origin: "intake:beta-c0001" }))).toBe("sealed-not-in-scope");
    expect(probe("sealed_entry", entry(3, { origin: "intake:acme-c01" }))).toBe("sealed-not-in-scope");
    expect(probe("sealed_entry", entry(3, { origin: "dms:paperless:4711" }))).toBeNull();
    for (const origin of ["dms:Paperless:4711", "dms:paperless:", "dms:p:4711", "dms:paperless:Rechnung März", `dms:paperless:${"9".repeat(129)}`]) {
      expect(probe("sealed_entry", entry(3, { origin })), origin).toMatch(/CHECK/);
    }
    expect(probe("sealed_entry", entry(3, { origin: "someone" }))).toMatch(/CHECK/);
    expect(probe("sealed_recipient_set", recipientSet("strict", 2, {}, "beta"))).toBe("sealed-not-in-scope");
    const hash = (db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = 'acme-s0001'").get() as { blob_sha256: string }).blob_sha256;
    const foreign = JSON.stringify({ v: 1, instance: "acme", scope: "beta", sid: "s0001", n: 1, blob_sha256: hash, holder: "h-a1b2c3d4", verify_kind: "full", ok: true, at: AT });
    expect(probe("sealed_blob_check", blobCheck("acme-s0001", 1, 1, hash, { verify_kind: "full", statement: foreign }))).toBe("sealed-not-in-scope");
    const otherSid = JSON.stringify({ v: 1, instance: "acme", scope: "acme", sid: "s0002", n: 1, blob_sha256: hash, holder: "h-a1b2c3d4", verify_kind: "full", ok: true, at: AT });
    expect(probe("sealed_blob_check", blobCheck("acme-s0001", 1, 1, hash, { verify_kind: "full", statement: otherSid }))).toBe("sealed-not-in-scope");
  });

  it("a gap in seq, epoch, n, gen and the subject's seq", () => {
    expect(probe("sealed_entry", entry(4))).toBe("sealed-entry-gap");
    expect(probe("sealed_recipient_set", recipientSet("strict", 3))).toBe("sealed-epoch-gap");
    expect(probe("sealed_recipient_set", recipientSet("strict", 2))).toBeNull();
    expect(probe("sealed_version", sealedVersion("acme-s0001", 3))).toBe("sealed-version-gap");
    expect(probe("sealed_blob", blob("acme-s0001", 1, 3, ageBlob("gen 3")))).toBe("sealed-blob-gap");
    // The next generation passes the gap check; since 0054 only a re-seal map lets it in (test/db/migrations-0054.test.ts).
    expect(probe("sealed_blob", blob("acme-s0001", 1, 2, ageBlob("gen 2")))).toBe("sealed-reseal-map-missing");
    expect(probe("sealed_version_subject", subject("acme-s0002", 1, 4, { subject_type: "external", subject_ref: "crm:K-1002" }))).toBe("sealed-subject-gap");
  });

  it("a blob without the age header, as text, or to an unknown epoch", () => {
    expect(probe("sealed_blob", blob("acme-s0001", 1, 2, Buffer.from("not an age file")))).toMatch(/CHECK/);
    expect(probe("sealed_blob", { ...blob("acme-s0001", 1, 2, ageBlob("x")), blob: "age-encryption.org/v1\nx" })).toMatch(/CHECK/);
    expect(probe("sealed_blob", blob("acme-s0001", 1, 2, ageBlob("x"), { epoch: 2 }))).toMatch(/sealed-epoch-unknown/); // 0044 refuses before the foreign key
    expect(probe("sealed_blob", blob("acme-s0001", 1, 2, ageBlob("x"), { blob_sha256: "A".repeat(64) }))).toMatch(/CHECK/);
    expect(probe("sealed_blob", blob("acme-s0009", 1, 1, ageBlob("x")))).toMatch(/FOREIGN KEY/);
  });

  it("the form decides media type and size bucket", () => {
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { media_type: "text/plain" }))).toBe("sealed-version-form");
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { size_bucket: 300 }))).toBe("sealed-version-form");
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { size_bucket: 512 }))).toBeNull();
    expect(probe("sealed_version", sealedVersion("acme-s0002", 2, { media_type: null, size_bucket: 65536 }))).toBe("sealed-version-form");
    expect(probe("sealed_version", sealedVersion("acme-s0002", 2, { media_type: "application/pdf", size_bucket: 256 }))).toBe("sealed-version-form");
    expect(probe("sealed_version", sealedVersion("acme-s0002", 2, { media_type: "image/jpeg", size_bucket: 131072 }))).toBeNull();
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { valid_until: "31.12.2030" }))).toMatch(/CHECK/);
  });

  it("the subject rules", () => {
    const entity = { subject_type: "entity", subject_ref: "entity/acme-e0001", subject_label: "Name acme-e0001" };
    // Row seq 1 of a new version n = 2, so the transition guard of a later row does not answer first.
    const first = (row: SealedRow): string | null => {
      db.exec("SAVEPOINT v");
      try {
        sealedInsert(db, "sealed_version", sealedVersion("acme-s0001", 2));
        return refused(db, "sealed_version_subject", subject("acme-s0001", 2, 1, row));
      } finally {
        db.exec("ROLLBACK TO v; RELEASE v");
      }
    };
    expect(first({ ...entity, subject_ref: "entity/acme-e0099" })).toBe("sealed-subject-unknown");
    expect(first({ ...entity, subject_label: null })).toMatch(/CHECK/);
    expect(first({ ...entity, subject_label: "x".repeat(201) })).toMatch(/CHECK/);
    expect(first({ ...entity, subject_ref: "acme-e0001" })).toBe("sealed-subject-unknown");
    expect(first({ subject_ref: "crm:K-1" })).toMatch(/CHECK/);
    expect(first({ subject_type: "external", subject_ref: "crm:K-1", subject_label: "Kunde" })).toMatch(/CHECK/);
    expect(first({ subject_type: "external", subject_ref: "crm:K-1:a.b_c" })).toBeNull();
    expect(first({ subject_type: "unresolved" })).toBeNull();
    for (const ref of ["CRM:K-1", "crm:", "c:K-1", "crm:K 1", `crm:${"k".repeat(129)}`]) {
      expect(first({ subject_type: "external", subject_ref: ref }), ref).toMatch(/CHECK/);
    }
    expect(probe("sealed_version_subject", subject("acme-s0001", 1, 2, { ...entity, subject_label: "Neuer Name" }))).toBeNull();
    expect(probe("sealed_version_subject", subject("acme-s0001", 1, 2, entity))).toBe("sealed-subject-transition");
    expect(probe("sealed_version_subject", subject("acme-s0001", 1, 2, { ...entity, subject_ref: "entity/acme-e0002", subject_label: "Name acme-e0002" }))).toBe("sealed-subject-transition");
    expect(probe("sealed_version_subject", subject("acme-s0001", 1, 2))).toBe("sealed-subject-transition");
    expect(probe("sealed_version_subject", subject("acme-s0002", 1, 3, { subject_type: "external", subject_ref: "crm:K-1002" }))).toBe("sealed-subject-transition");
  });

  it("a check names the hash of its blob and agrees with its statement", () => {
    const hash = (db.prepare("SELECT blob_sha256 FROM sealed_blob WHERE entry_id = 'acme-s0001'").get() as { blob_sha256: string }).blob_sha256;
    expect(probe("sealed_blob_check", blobCheck("acme-s0001", 1, 1, "f".repeat(64), { verify_kind: "full" }))).toBe("sealed-blob-mismatch");
    expect(probe("sealed_blob_check", blobCheck("acme-s0001", 1, 1, hash, { verify_kind: "full" }))).toMatch(/CHECK/);
    // A full attestation under its own key: the statement is valid, one column says otherwise.
    const full = (statement: Record<string, unknown>, columns: SealedRow = {}): SealedRow =>
      blobCheck("acme-s0001", 1, 1, hash, {
        verify_kind: "full",
        statement: JSON.stringify({ v: 1, instance: "acme", scope: "acme", sid: "s0001", n: 1, blob_sha256: hash, holder: "h-a1b2c3d4", verify_kind: "full", ok: true, at: AT, ...statement }),
        ...columns,
      });
    expect(probe("sealed_blob_check", full({}))).toBeNull();
    expect(probe("sealed_blob_check", full({}, { ok: 0 }))).toMatch(/CHECK/);
    expect(probe("sealed_blob_check", full({ n: 2 }))).toMatch(/CHECK/);
    expect(probe("sealed_blob_check", full({ holder: "h-zzzzzzzz" }))).toMatch(/CHECK/);
    expect(probe("sealed_blob_check", blobCheck("acme-s0001", 1, 1, hash, { holder_id: "holder-1" }))).toMatch(/CHECK/);
    expect(probe("sealed_blob_check", blobCheck("acme-s0001", 1, 1, hash, { signature: "sig" }))).toMatch(/CHECK/);
    expect(probe("sealed_recipient_set", recipientSet("strict", 2, { signer_fingerprint: "SHA256:kurz" }))).toMatch(/CHECK/);
    expect(probe("sealed_recipient_set", recipientSet("strict", 2, { statement: JSON.stringify({ scope: "acme", tier: "standard", epoch: 2 }) }))).toMatch(/CHECK/);
    expect(sha256(ageBlob("erfundener Wert"))).toBe(hash);
  });

  it("only `blob` takes a BLOB, and integer columns take integers only", () => {
    const bytes = Buffer.from("person:1", "utf8");
    expect(probe("sealed_entry", entry(3, { created_by: bytes }))).toMatch(/CHECK/);
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { created_by: bytes }))).toMatch(/CHECK/);
    // Rows every BEFORE trigger lets through, so only the type CHECK can refuse them.
    expect(probe("sealed_version", sealedVersion("acme-s0002", 2, { media_type: Buffer.from("application/pdf"), size_bucket: 65536 }))).toMatch(/CHECK/);
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { size_bucket: 256.5 }))).toMatch(/CHECK/);
    const rename = { subject_type: "entity", subject_ref: "entity/acme-e0001", subject_label: "Neuer Name" };
    expect(probe("sealed_version_subject", subject("acme-s0001", 1, 2, rename))).toBeNull();
    expect(probe("sealed_version_subject", subject("acme-s0001", 1, 2, { ...rename, by: bytes }))).toMatch(/CHECK/);
    expect(probe("sealed_entry", entry(3, { created_at: "2026-11-10T09:00:00xZ" }))).toMatch(/CHECK/);
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { valid_until: "2026-02-30" }))).toMatch(/CHECK/);
    expect(probe("sealed_version", sealedVersion("acme-s0001", 2, { document_date: "2026-13-01" }))).toMatch(/CHECK/);
    expect(probe("sealed_recipient_set", recipientSet("strict", 2, { received_at: Buffer.from(AT) }))).toMatch(/CHECK/);
    expect(probe("sealed_blob", blob("acme-s0001", 1, 2, ageBlob("x"), { tier: Buffer.from("standard") }))).toMatch(/sealed-epoch-unknown/);
    expect(probe("sealed_entry", entry(3, { created_by: 7 }))).toBeNull();
  });

  it("before 0044, whose trigger answers first since: the CHECK on `tier` and the foreign key on the epoch", () => {
    const db = openConnection(":memory:", { mustExist: false });
    // The seed's pin confirmations need a later table, so the file stops just before 0044 rather than at 40.
    migrate(db, scopeMigrations.filter((m) => m.version < 44), (v) => {
      insert(db, "meta", { singleton: 1, scope: "acme", schema_version: v, created_at: AT });
    });
    addEntity(db, 1, null);
    addEntity(db, 2, null);
    seedSealed(db);
    expect(refused(db, "sealed_blob", blob("acme-s0001", 1, 2, ageBlob("x"), { tier: Buffer.from("standard") }))).toMatch(/CHECK/);
    expect(refused(db, "sealed_blob", blob("acme-s0001", 1, 2, ageBlob("x"), { epoch: 2 }))).toMatch(/FOREIGN KEY/);
    db.close();
  });
});

describe("the shape of the sealed tables", () => {
  const db = sealedScope();

  it("every table has exactly the contract's columns, and `blob` is the only BLOB column", () => {
    for (const [table, names] of Object.entries(CONTRACT)) expect(columns(db, table).map((c) => c.name), table).toEqual(names);
    const blobs = SEALED.flatMap((table) => columns(db, table).filter((c) => c.type === "BLOB").map((c) => `${table}.${c.name}`));
    expect(blobs).toEqual(["sealed_blob.blob"]);
    const named = SEALED.flatMap((table) => columns(db, table).map((c) => c.name)).filter((name) => /value|hash|hmac|sha/.test(name));
    expect([...new Set(named)]).toEqual(["blob_sha256"]);
  });

  it("no trigger on a sealed table writes into an FTS, lexical or passage index, and no derived purge names one", () => {
    const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name LIKE 'sealed\\_%' ESCAPE '\\'").all() as { name: string; sql: string }[];
    expect(triggers.length).toBeGreaterThan(SEALED.length);
    for (const t of triggers) {
      const flat = t.sql.replace(/\s+/g, " ");
      const body = flat.slice(flat.indexOf(" BEGIN "));
      expect(body, t.name).toMatch(/^ BEGIN SELECT RAISE\(ABORT, '[a-z-]+'\)( FROM [\s\S]*)?; ?\s*END$/);
      expect(t.sql, t.name).not.toMatch(/_fts|\blex_|passage/i);
    }
    const derived = DERIVED_PURGES.flatMap((entry) => entry.tables);
    for (const table of SEALED) expect(derived).not.toContain(table);
  });
});

describe("ops migration 0040: key_holder", () => {
  function ops(): Db {
    const db = openConnection(":memory:", { mustExist: false });
    // 0040 as shipped; ops 0041 refuses `recovery` ahead of these CHECKs (D425).
    migrate(db, opsMigrations.filter((m) => m.version <= 40), (v) => {
      db.prepare("INSERT INTO meta (singleton, schema_version, created_at) VALUES (1, ?, ?)").run(v, AT);
    });
    return db;
  }
  const holder = (overrides: Row = {}): Row => ({
    id: "h-a1b2c3d4", kind: "interactive", recipient: "age1tag1qerfundenqqq", auth_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIErfunden",
    enrolled_at: AT, revoked_at: null, ...overrides,
  });

  it("a holder is revoked once and never changed otherwise or deleted", () => {
    const db = ops();
    expect(schemaVersion(db)).toBe(40);
    insert(db, "key_holder", holder());
    expect(failure(() => db.prepare("UPDATE key_holder SET recipient = 'age1tag1qanders' WHERE id = 'h-a1b2c3d4'").run())).toBe("key-holder-revoke-only");
    expect(failure(() => db.prepare("UPDATE key_holder SET revoked_at = '2026-11-10T10:00:00Z', kind = 'recovery' WHERE id = 'h-a1b2c3d4'").run())).toMatch(/key-holder-revoke-only|CHECK/);
    expect(failure(() => db.prepare("DELETE FROM key_holder").run())).toBe("append-only");
    expect(failure(() => db.prepare("INSERT OR REPLACE INTO key_holder SELECT * FROM key_holder").run())).toBe("append-only");
    db.prepare("UPDATE key_holder SET revoked_at = '2026-11-10T10:00:00Z' WHERE id = 'h-a1b2c3d4'").run();
    expect(failure(() => db.prepare("UPDATE key_holder SET revoked_at = '2026-11-10T11:00:00Z' WHERE id = 'h-a1b2c3d4'").run())).toBe("key-holder-revoke-only");
    expect(db.prepare("SELECT revoked_at FROM key_holder").get()).toEqual({ revoked_at: "2026-11-10T10:00:00Z" });
    insert(db, "key_holder", holder({ id: "h-00000009" }));
    expect(failure(() => db.prepare("UPDATE key_holder SET revoked_at = '2099-01-01T00:00:00Z' WHERE id = 'h-00000009'").run())).toBe("key-holder-revoked-ahead");
    expect(failure(() => insert(db, "key_holder", holder({ id: "h-0000000a", revoked_at: "2099-01-01T00:00:00Z" })))).toBe("key-holder-revoked-ahead");
    // A time that matches the GLOB but no calendar: julianday is NULL, so neither guard nor CHECK may let it pass.
    expect(failure(() => db.prepare("UPDATE key_holder SET revoked_at = '2099-01-01T00:00:00xZ' WHERE id = 'h-00000009'").run())).toMatch(/key-holder-revoked-ahead|CHECK/);
    expect(failure(() => insert(db, "key_holder", holder({ id: "h-0000000b", revoked_at: "2026-11-10T09:00:00xZ" })))).toMatch(/key-holder-revoked-ahead|CHECK/);
    expect(failure(() => insert(db, "key_holder", holder({ id: "h-0000000c", enrolled_at: "2026-11-10T09:00:00xZ" })))).toMatch(/CHECK/);
    expect(db.prepare("SELECT count(*) AS n FROM key_holder WHERE revoked_at GLOB '*xZ'").get()).toEqual({ n: 0 });
    const soon = new Date(Date.now() + 60_000).toISOString();
    db.prepare("UPDATE key_holder SET revoked_at = ? WHERE id = 'h-00000009'").run(soon);
    db.close();
  });

  it("the formats of §16.5", () => {
    const db = ops();
    const bad = (row: Row): string | null => failure(() => insert(db, "key_holder", holder(row)));
    expect(bad({ id: "h-ABCD1234" })).toMatch(/CHECK/);
    expect(bad({ id: "holder-1" })).toMatch(/CHECK/);
    expect(bad({ kind: "always-on", recipient: "age1qerfunden", id: "h-00000001" })).toBeNull();
    expect(bad({ kind: "interactive", recipient: "age1qerfunden" })).toMatch(/CHECK/);
    expect(bad({ kind: "recovery", recipient: "age1tag1qerfunden" })).toMatch(/CHECK/);
    expect(bad({ recipient: "AGE1TAG1Q" })).toMatch(/CHECK/);
    expect(bad({ auth_key: "ssh-ed25519 AAAA erfunden@host" })).toMatch(/CHECK/);
    expect(bad({ auth_key: "ssh-rsa AAAAB3Nza" })).toMatch(/CHECK/);
    expect(bad({ auth_key: "ecdsa-sha2-nistp256 AAAAE2Vj===" })).toMatch(/CHECK/);
    expect(bad({ auth_key: "ssh-ed25519 ==" })).toMatch(/CHECK/);
    expect(bad({ auth_key: "ecdsa-sha2-nistp256 =" })).toMatch(/CHECK/);
    expect(failure(() => db.prepare("INSERT INTO key_holder (id, kind, recipient, auth_key, enrolled_at, revoked_at) VALUES ('h-00000003', 'recovery', 'age1qerfunden', ?, ?, NULL)").run(Buffer.from("ssh-ed25519 AAAA"), AT))).toMatch(/CHECK/);
    expect(bad({ id: "h-00000002", auth_key: "ecdsa-sha2-nistp256 AAAAE2VjZHNh==" })).toBeNull();
    expect(bad({ enrolled_at: "2026-11-10" })).toMatch(/CHECK/);
    db.close();
  });
});
