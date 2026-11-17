import { afterEach, describe, expect, it } from "vitest";
import { OPERATION_MAX_DAYS_CEILING, SealedConfig } from "../../src/config/sealed.js";
import type { Db } from "../../src/db/connection.js";
import { OPERATION_MAX_DAYS } from "../../src/sealed/operation.js";
import { closeStores, openStores, tempDir } from "../support/db.js";

// Scope migration 0046 and the config of 4b (architecture.md §16.3, §16.4, §16.14 4b). The routes and the labels are
// tested in test/http/sealed-operations.test.ts; everything here is invented.

const OP = "op-abcdef123456";
const FP = `SHA256:${"A".repeat(43)}`;
const AT = "2026-11-01T10:00:00.000Z";
const stores: ReturnType<typeof openStores>[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) closeStores(s);
});

function scopeDb(): Db {
  const s = openStores(tempDir());
  stores.push(s);
  s.scopes.create("acme");
  return s.scopes.open("acme");
}

function draft(db: Db, op: string, statement: string): void {
  db.prepare("INSERT INTO sealed_operation (op, statement, drafted_by, drafted_at) VALUES (?, ?, 'person:1', ?)").run(op, statement, AT);
}

describe("scope migration 0046-sealed-operations", () => {
  it("takes only a JSON object whose $.op equals op", () => {
    const db = scopeDb();
    for (const statement of ["not json", "[1]", JSON.stringify({ op: "op-zzzzzzzzzzzz" }), JSON.stringify({})]) expect(() => { draft(db, OP, statement); }, statement).toThrow(/CHECK/);
    expect(() => { draft(db, "op-short", JSON.stringify({ op: "op-short" })); }).toThrow(/CHECK/);
    draft(db, OP, JSON.stringify({ op: OP }));
  });

  it("keeps at most one signature and one revoke-op per operation, each only for a stored operation", () => {
    const db = scopeDb();
    const sign = (op: string): unknown => db.prepare("INSERT INTO sealed_operation_signature (op, signature, signer_fingerprint, signed_at) VALUES (?, 'sig', ?, ?)").run(op, FP, AT);
    const revoke = (op: string, target = op): unknown =>
      db.prepare("INSERT INTO sealed_operation_revoke (op, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, 'sig', ?, ?)").run(op, JSON.stringify({ action: "revoke-op", target }), FP, AT);
    expect(() => sign(OP)).toThrow(/sealed-operation-unknown/);
    expect(() => revoke(OP)).toThrow(/sealed-operation-unknown/);
    draft(db, OP, JSON.stringify({ op: OP }));
    sign(OP);
    expect(() => sign(OP)).toThrow(/UNIQUE|PRIMARY/);
    expect(() => revoke(OP, "op-zzzzzzzzzzzz")).toThrow(/CHECK/);
    revoke(OP);
    expect(() => revoke(OP)).toThrow(/UNIQUE|PRIMARY/);
  });

  it("is append-only: no update and no delete of any of the three tables", () => {
    const db = scopeDb();
    draft(db, OP, JSON.stringify({ op: OP }));
    db.prepare("INSERT INTO sealed_operation_signature (op, signature, signer_fingerprint, signed_at) VALUES (?, 'sig', ?, ?)").run(OP, FP, AT);
    db.prepare("INSERT INTO sealed_operation_revoke (op, statement, signature, signer_fingerprint, received_at) VALUES (?, ?, 'sig', ?, ?)").run(OP, JSON.stringify({ action: "revoke-op", target: OP }), FP, AT);
    for (const table of ["sealed_operation", "sealed_operation_signature", "sealed_operation_revoke"]) {
      expect(() => db.prepare(`UPDATE ${table} SET op = op`).run(), table).toThrow(/append-only/);
      expect(() => db.prepare(`DELETE FROM ${table}`).run(), table).toThrow(/append-only/);
    }
  });
});

describe("sealed.purposes and sealed.release (16.3)", () => {
  const base = { scopes: {}, kinds: {} };

  it("defaults to no purposes, 7 days, the bound of src/sealed/operation.ts, and a wait of 20 s", () => {
    expect(OPERATION_MAX_DAYS_CEILING).toBe(OPERATION_MAX_DAYS);
    expect(SealedConfig.parse(base)).toMatchObject({ purposes: {}, release: { operation_max_days: 7, auto_wait_s: 20 } });
  });

  it("admits 1 to 7 whole days, a wait of 0 to 30 and a value ttl of 1 to 120 whole seconds only, and refuses every other release key", () => {
    for (const days of [1, 7]) expect(SealedConfig.safeParse({ ...base, release: { operation_max_days: days } }).success, String(days)).toBe(true);
    for (const days of [0, 8, 2.5]) expect(SealedConfig.safeParse({ ...base, release: { operation_max_days: days } }).success, String(days)).toBe(false);
    for (const wait of [0, 30]) expect(SealedConfig.safeParse({ ...base, release: { auto_wait_s: wait } }).success, String(wait)).toBe(true);
    for (const wait of [-1, 31, 1.5]) expect(SealedConfig.safeParse({ ...base, release: { auto_wait_s: wait } }).success, String(wait)).toBe(false);
    for (const ttl of [1, 120]) expect(SealedConfig.safeParse({ ...base, release: { delivery_ttl_s: ttl } }).success, String(ttl)).toBe(true);
    for (const ttl of [0, 121, 1.5]) expect(SealedConfig.safeParse({ ...base, release: { delivery_ttl_s: ttl } }).success, String(ttl)).toBe(false);
    expect(SealedConfig.safeParse({ ...base, release: { interactive_ttl_s: 1 } }).success).toBe(false);
  });

  it("takes a purpose with its basis and optional scopes, strictly", () => {
    expect(SealedConfig.safeParse({ ...base, purposes: { "tax-filing": { basis: "art-6-1-c", scopes: ["acme"] } } }).success).toBe(true);
    expect(SealedConfig.safeParse({ ...base, purposes: { "tax-filing": { basis: "art-9" } } }).success).toBe(false);
    expect(SealedConfig.safeParse({ ...base, purposes: { "Tax Filing": { basis: "art-6-1-c" } } }).success).toBe(false);
    expect(SealedConfig.safeParse({ ...base, purposes: { "tax-filing": { basis: "art-6-1-c", note: "x" } } }).success).toBe(false);
  });
});
