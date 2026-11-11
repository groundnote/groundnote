import { afterEach, describe, expect, it } from "vitest";
import {
  AccessError,
  checkAccess,
  identifyCaller,
  logAccess,
  type Caller,
  type ScopedRequest,
} from "../../src/auth/scope-check.js";
import type { Channel } from "../../src/auth/identity.js";
import type { Right } from "../../src/db/ops-store.js";
import { ScopeLockedError } from "../../src/db/scope-store.js";
import { jsonLogger } from "../../src/log.js";
import { closeStores, insert, jamieSource, NOW, openStores, tempDir, type Stores } from "../support/db.js";

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function setup(): { stores: Stores; logs: string[]; log: ReturnType<typeof jsonLogger> } {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  stores.scopes.create("beta");
  const logs: string[] = [];
  return { stores, logs, log: jsonLogger((line) => logs.push(line), () => NOW) };
}

function caller(stores: Stores, channel: Channel, scopes: string[], rights: Right[]): Caller {
  const grant = stores.ops.createGrant({
    kind: "person",
    auth: "email",
    identity: `p${String(Math.random()).slice(2)}@example.org`,
    scopes,
    rights,
    label: null,
  });
  return { channel, grant, credential: { auth: "email", identity: grant.identity } };
}

function denial(run: () => unknown): { status: number; code: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof AccessError) return { status: error.status, code: error.code };
    throw error;
  }
  throw new Error("expected a denial");
}

const search = (scopes: string[], crossScope = false): ScopedRequest => ({ operation: "search", scopes, crossScope });

describe("step 1: identity → grant", () => {
  it("answers 401 without credential or without an active grant", () => {
    const { stores, log, logs } = setup();
    expect(denial(() => identifyCaller(undefined, "api", { ops: stores.ops, log, agentApplicationEmails: new Set(), now: () => NOW }))).toEqual({ status: 401, code: "unauthorized" });
    expect(
      denial(() => identifyCaller({ auth: "email", identity: "nobody@example.org" }, "api", { ops: stores.ops, log, agentApplicationEmails: new Set(), now: () => NOW })),
    ).toEqual({ status: 401, code: "unauthorized" });
    expect(logs.at(-1)).toContain('"code":"unauthorized"');
    expect(logs.join("")).not.toContain("nobody@example.org");
  });

  it("answers 403 channel-not-allowed for a service on mcp and approval", () => {
    const { stores, log } = setup();
    stores.ops.createGrant({ kind: "service", auth: "access-service", identity: "svc", scopes: ["acme"], rights: ["read"], label: null });
    const credential = { auth: "access-service", identity: "svc" } as const;
    for (const channel of ["mcp", "approval"] as const) {
      expect(denial(() => identifyCaller(credential, channel, { ops: stores.ops, log, agentApplicationEmails: new Set(), now: () => NOW }))).toEqual({
        status: 403,
        code: "channel-not-allowed",
      });
    }
    expect(identifyCaller(credential, "api", { ops: stores.ops, log, agentApplicationEmails: new Set(), now: () => NOW }).grant.kind).toBe("service");
  });
});

describe("steps 2–5", () => {
  it("answers scope-not-allowed identically for an existing and a missing scope", () => {
    const { stores, log } = setup();
    const c = caller(stores, "api", ["acme"], ["read"]);
    const existing = denial(() => checkAccess(c, search(["beta"]), { scopes: stores.scopes, log }));
    const missing = denial(() => checkAccess(c, search(["nowhere"]), { scopes: stores.scopes, log }));
    expect(existing).toEqual({ status: 403, code: "scope-not-allowed" });
    expect(missing).toEqual(existing);
  });

  it("checks scopes before the right", () => {
    const { stores, log } = setup();
    const c = caller(stores, "api", ["acme"], ["read"]);
    expect(denial(() => checkAccess(c, { operation: "propose", scopes: ["beta"], crossScope: false }, { scopes: stores.scopes, log })))
      .toEqual({ status: 403, code: "scope-not-allowed" });
  });

  it("needs cross_scope for more than one scope and has no default scope", () => {
    const { stores, log } = setup();
    const c = caller(stores, "api", ["acme", "beta"], ["read"]);
    expect(denial(() => checkAccess(c, search(["acme", "beta"]), { scopes: stores.scopes, log }))).toEqual({
      status: 400,
      code: "multiple-scopes-without-flag",
    });
    expect(checkAccess(c, search(["beta", "acme"], true), { scopes: stores.scopes, log }).scopes).toEqual(["acme", "beta"]);
    expect(checkAccess(c, search(["acme", "acme"]), { scopes: stores.scopes, log }).scopes).toEqual(["acme"]);
    expect(denial(() => checkAccess(c, search([]), { scopes: stores.scopes, log }))).toEqual({
      status: 400,
      code: "validation-failed",
    });
  });

  it("covers exactly the grant's scopes for grant-wide listings", () => {
    const { stores, log } = setup();
    const c = caller(stores, "mcp", ["acme", "beta"], ["read"]);
    const access = checkAccess(c, { operation: "list_scopes", scopes: "grant", crossScope: false }, { scopes: stores.scopes, log });
    expect(access.scopes).toEqual(["acme", "beta"]);
    expect([...access.dbs.keys()]).toEqual(["acme", "beta"]);
  });

  it.each([
    ["api", ["read"], "propose"],
    ["mcp", ["read", "propose", "decide"], "decide"],
    ["approval", ["read", "propose", "decide"], "propose"],
    ["approval", ["read"], "decide"],
  ] as const)("on %s with rights %j denies %s with channel-not-allowed", (channel, rights, operation) => {
    const { stores, log } = setup();
    const c = caller(stores, channel, ["acme"], [...rights]);
    expect(denial(() => checkAccess(c, { operation, scopes: ["acme"], crossScope: false }, { scopes: stores.scopes, log })))
      .toEqual({ status: 403, code: "channel-not-allowed" });
  });

  it("answers scope-locked when a touched scope cannot be opened", () => {
    const { stores, log } = setup();
    const c = caller(stores, "api", ["acme"], ["read"]);
    stores.ops.raiseVersionCount("acme", 5);
    expect(() => checkAccess(c, search(["acme"]), { scopes: stores.scopes, log })).toThrow(ScopeLockedError);
  });
});

describe("step 6: access log", () => {
  it("writes one row with the same id in every touched scope", () => {
    const { stores, log } = setup();
    const c = caller(stores, "api", ["acme", "beta"], ["read", "propose"]);
    const access = checkAccess(c, { operation: "store_source", scopes: ["acme", "beta"], crossScope: true }, { scopes: stores.scopes, log });
    insert(access.dbs.get("acme") ?? stores.scopes.open("acme"), "source", jamieSource());
    const id = logAccess(access.dbs.values(), {
      caller: c,
      operation: "store_source",
      outcome: 201,
      crossScope: true,
      refs: ["source/jamie:m1"],
      at: NOW,
    });
    for (const db of access.dbs.values()) {
      expect(db.prepare("SELECT * FROM search_log").all()).toEqual([
        {
          id,
          at: NOW.toISOString(),
          grant_id: c.grant.id,
          channel: "api",
          operation: "store_source",
          outcome: 201,
          cross_scope: 1,
          refs: '["source/jamie:m1"]',
          terms: null,
          variants: null,
          stages: null,
          input_sha256: null,
        },
      ]);
    }
  });
});
