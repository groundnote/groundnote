import { describe, expect, it } from "vitest";
import { openConnection, type Db } from "../../src/db/connection.js";
import { migrate } from "../../src/db/migrate.js";
import { opsMigrations } from "../../src/db/migrations/ops/index.js";
import { insert } from "../support/db.js";

// Ops migrations 0041 (enrollment challenge, no recovery holder) and 0042 (one holder per key), D425. Invented data only.

const AT = "2026-11-05T12:00:00.000Z";
const LATER = "2026-11-05T12:15:00.000Z";
const AUTH = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIErfunden";
type Row = Record<string, string | number | null>;

function ops(version: number): Db {
  const db = openConnection(":memory:", { mustExist: false });
  migrate(db, opsMigrations.filter((m) => m.version <= version), (v) => {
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

const challenge = (overrides: Row = {}): Row => ({
  id: "a".repeat(32), holder_id: "h-a1b2c3d4", kind: "always-on", recipient: "age1qerfunden", auth_key: AUTH, statement: "{}",
  nonce_sha256: "b".repeat(64), issued_at: AT, expires_at: LATER, consumed_at: null, ...overrides,
});
const holder = (overrides: Row = {}): Row => ({ id: "h-a1b2c3d4", kind: "always-on", recipient: "age1qerfunden", auth_key: AUTH, enrolled_at: AT, revoked_at: null, ...overrides });

describe("ops migration 0041: sealed_enroll_challenge and no recovery holder", () => {
  it("a challenge is consumed once and changes nothing else", () => {
    const db = ops(41);
    insert(db, "sealed_enroll_challenge", challenge());
    expect(failure(() => db.prepare("UPDATE sealed_enroll_challenge SET nonce_sha256 = ?").run("c".repeat(64)))).toBe("sealed-enroll-consume-only");
    expect(failure(() => db.prepare("UPDATE sealed_enroll_challenge SET consumed_at = ?, statement = 'x'").run(LATER))).toBe("sealed-enroll-consume-only");
    db.prepare("UPDATE sealed_enroll_challenge SET consumed_at = ?").run(LATER);
    expect(failure(() => db.prepare("UPDATE sealed_enroll_challenge SET consumed_at = ?").run(AT))).toBe("sealed-enroll-consume-only");
    expect(failure(() => db.prepare("UPDATE sealed_enroll_challenge SET consumed_at = NULL").run())).toBe("sealed-enroll-consume-only");
    expect(db.prepare("SELECT consumed_at FROM sealed_enroll_challenge").get()).toEqual({ consumed_at: LATER });
  });

  it("the CHECKs of every column", () => {
    const db = ops(41);
    const bad = (row: Row): string | null => failure(() => insert(db, "sealed_enroll_challenge", challenge(row)));
    expect(bad({ id: "A".repeat(32) })).toMatch(/CHECK/);
    expect(bad({ id: "a".repeat(31) })).toMatch(/CHECK/);
    expect(bad({ holder_id: "holder-1" })).toMatch(/CHECK/);
    expect(bad({ kind: "recovery" })).toMatch(/CHECK/);
    expect(bad({ recipient: "AGE1Q" })).toMatch(/CHECK/);
    expect(bad({ auth_key: "ssh-rsa AAAAB3Nza" })).toMatch(/CHECK/);
    expect(bad({ statement: "" })).toMatch(/CHECK/);
    expect(bad({ nonce_sha256: "B".repeat(64) })).toMatch(/CHECK/);
    expect(bad({ issued_at: "2026-11-05" })).toMatch(/CHECK/);
    expect(bad({ expires_at: AT })).toMatch(/CHECK/);
    expect(bad({ consumed_at: "gestern" })).toMatch(/CHECK/);
    expect(failure(() => db.prepare("INSERT INTO sealed_enroll_challenge (id, holder_id, kind, recipient, auth_key, statement, nonce_sha256, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("c".repeat(32), "h-a1b2c3d4", "always-on", "age1qerfunden", AUTH, Buffer.from("{}"), "b".repeat(64), AT, LATER))).toMatch(/CHECK/);
    expect(bad({})).toBeNull();
  });

  it("a recovery holder is refused; 0040 alone admitted it", () => {
    expect(failure(() => insert(ops(41), "key_holder", holder({ kind: "recovery" })))).toBe("key-holder-recovery");
    expect(failure(() => insert(ops(40), "key_holder", holder({ kind: "recovery" })))).toBeNull();
  });
});

describe("ops migration 0042: one holder per recipient and auth key", () => {
  it("refuses a second holder with a taken key, revoked or not, and a challenge for one", () => {
    const db = ops(42);
    insert(db, "key_holder", holder());
    db.prepare("UPDATE key_holder SET revoked_at = ?").run(LATER);
    expect(failure(() => insert(db, "key_holder", holder({ id: "h-00000002", auth_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnders" })))).toMatch(/UNIQUE.*recipient/);
    expect(failure(() => insert(db, "key_holder", holder({ id: "h-00000002", recipient: "age1qanders" })))).toMatch(/UNIQUE.*auth_key/);
    expect(failure(() => insert(db, "sealed_enroll_challenge", challenge({ holder_id: "h-00000002", recipient: "age1qanders" })))).toBe("sealed-enroll-key-taken");
    expect(failure(() => insert(db, "sealed_enroll_challenge", challenge({ holder_id: "h-00000002", auth_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnders" })))).toBe("sealed-enroll-key-taken");
    expect(failure(() => insert(db, "sealed_enroll_challenge", challenge({ holder_id: "h-00000002", recipient: "age1qanders", auth_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnders" })))).toBeNull();
  });

  it("applies over a file at 0041 whose holders have distinct keys", () => {
    const db = ops(41);
    insert(db, "key_holder", holder());
    insert(db, "key_holder", holder({ id: "h-00000002", recipient: "age1qanders", auth_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAnders" }));
    migrate(db, opsMigrations, () => undefined);
    expect(db.prepare("SELECT count(*) AS n FROM key_holder").get()).toEqual({ n: 2 });
  });
});
