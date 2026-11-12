import { afterEach, describe, expect, it } from "vitest";
import { AccessError, authorizeScopes, CHANNEL_MAX_RIGHTS, OPERATION_RIGHT, type Caller, type Operation } from "../../../src/auth/scope-check.js";
import type { Right } from "../../../src/db/ops-store.js";
import { jsonLogger } from "../../../src/log.js";
import { mcpCaller } from "../../helpers/mcp-with.js";
import { opsFixture, type OpsFixture } from "../../support/ops.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";

const OPERATIONS: readonly (readonly [Operation, Right])[] = [
  ["claim_extraction", "extract"],
  ["deliver_extraction", "extract"],
  ["report_handoff", "handoff"],
];

const stores: Stores[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) closeStores(s);
});

function caller(channel: Caller["channel"], rights: Right[]): Caller {
  const s = openStores(tempDir());
  stores.push(s);
  const grant = s.ops.createGrant({ kind: "service", auth: "bearer", identity: "a".repeat(64), scopes: ["acme"], rights, label: null });
  return { ...mcpCaller(grant), channel };
}

const log = jsonLogger(() => undefined, () => NOW);
const request = (operation: Operation) => ({ operation, scopes: ["acme"], crossScope: false });

describe.each(OPERATIONS)("operation %s", (operation, right) => {
  it(`needs the right ${right}`, () => {
    expect(OPERATION_RIGHT[operation]).toBe(right);
  });

  it("is allowed in the channel api", () => {
    expect(authorizeScopes(caller("api", [right]), request(operation), log)).toEqual(["acme"]);
  });

  it("is refused in the channel api without the right", () => {
    expect(() => authorizeScopes(caller("api", ["read", "propose"]), request(operation), log)).toThrow(AccessError);
  });

  it.each(["mcp", "approval"] as const)("is refused in the channel %s even with the right", (channel) => {
    expect(CHANNEL_MAX_RIGHTS[channel]).not.toContain(right);
    expect(() => authorizeScopes(caller(channel, [right]), request(operation), log)).toThrow(AccessError);
  });
});

describe("POST /ops/grants with the rights of a runner", () => {
  async function withScope(): Promise<OpsFixture> {
    const f = opsFixture();
    stores.push(f.stores);
    await f.post("/ops/scopes", { name: "acme" });
    return f;
  }

  it.each(["extract", "handoff"] as const)("gives a bearer service the right %s", async (right) => {
    const f = await withScope();
    const response = await f.post("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: [right], label: "runner" });
    expect(response.status).toBe(201);
    expect(f.stores.ops.getGrant("service:1")?.rights).toEqual([right]);
  });

  it.each(["extract", "handoff"] as const)("gives an Access service the right %s", async (right) => {
    const f = await withScope();
    const response = await f.post("/ops/grants", { kind: "service", auth: "access-service", common_name: "abc.access", scopes: ["acme"], rights: [right] });
    expect(response.status).toBe(201);
    expect(f.stores.ops.getGrant("service:1")?.rights).toEqual([right]);
  });

  it.each(["extract", "handoff"] as const)("refuses a person the right %s, alone or beside others", async (right) => {
    const f = await withScope();
    for (const rights of [[right], ["read", right]]) {
      const response = await f.post("/ops/grants", { kind: "person", email: "person@example.org", scopes: ["acme"], rights });
      expect(response.status).toBe(400);
    }
    expect(f.stores.ops.getGrant("person:1")).toBeUndefined();
  });
});
