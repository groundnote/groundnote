import { afterEach, describe, expect, it } from "vitest";
import { delegateGate, type DelegateGate } from "../../src/auth/delegate.js";
import type { SignedRequest } from "../../src/auth/delegate-proof.js";
import { AccessError, authorizeScopes, checkAccess, logAccess, OPERATION_RIGHT, type Caller, type DelegateCaller, type Operation } from "../../src/auth/scope-check.js";
import { parseConfig } from "../../src/config/file.js";
import type { Grant, Right } from "../../src/db/ops-store.js";
import { jsonLogger, type Logger } from "../../src/log.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { DELEGATE_AUD, frontEndKey, proofPayload, signPayload, type ProofInput } from "../support/delegate.js";

const PERSON = "anna@example.org";
const AGENT = "memory-agent@example.org";
const key = frontEndKey();

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

type Whole = SignedRequest & { body: Uint8Array };

interface Fixture {
  stores: Stores;
  gate: DelegateGate;
  logs: string[];
  log: Logger;
  person(email?: string, scopes?: string[], rights?: Right[]): Grant;
  /** A `GET /v1/asks` with a fresh proof. */
  request(input?: Partial<ProofInput>): Whole;
}

function setup(options: { delegate?: Record<string, unknown> | null; mode?: "cloudflare-access" | "dev-token" } = {}): Fixture {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  stores.scopes.create("beta");
  const logs: string[] = [];
  let now = NOW;
  const log = jsonLogger((line) => logs.push(line), () => now);
  const delegate = options.delegate === null ? {} : { delegate: { aud: DELEGATE_AUD, keys: [key.jwk], scopes: ["acme"], ...options.delegate } };
  const config = parseConfig({
    ...validConfig(),
    access: { ...(validConfig().access as Record<string, unknown>), aud_mcp_agent: "aud-mcp-agent", agent_emails: [AGENT], ...delegate },
  });
  const gate = delegateGate({ auth: { mode: options.mode ?? "cloudflare-access" }, config, ops: stores.ops, log, now: () => now });
  now = new Date(NOW.getTime() + 60_000);
  return {
    stores,
    gate,
    logs,
    log,
    person: (email = PERSON, scopes = ["acme"], rights = ["read", "decide"]) =>
      stores.ops.createGrant({ kind: "person", auth: "email", identity: email, scopes, rights, label: null }),
    request: (input = {}) => ({ proof: signPayload(proofPayload({ at: now, ...input }), key), method: "GET", path: "/v1/asks?scope=acme", body: new Uint8Array() }),
  };
}

/** Both steps, as the server takes them for one request. */
const identify = (f: Fixture, { body, ...request }: Whole): DelegateCaller => f.gate.identify(f.gate.open(request), body);

function denial(run: () => unknown): { status: number; code: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof AccessError) return { status: error.status, code: error.code };
    throw error;
  }
  throw new Error("expected a denial");
}

/** The same answer for every reason, and the reason in the log without proof, key or e-mail. */
function expectUnauthorized(f: Fixture, request: Whole, reason: string, grant: string | null = null): void {
  expect(denial(() => identify(f, request))).toEqual({ status: 401, code: "unauthorized" });
  expect(JSON.parse(f.logs.at(-1) ?? "")).toMatchObject({ event: "access-denied", grant, channel: "delegate", code: "unauthorized", reason });
  const written = f.logs.join("");
  expect(written).not.toContain("@");
  expect(written).not.toContain(key.jwk.x);
  if (request.proof !== undefined && request.proof !== "") expect(written).not.toContain(request.proof);
}

const read = (scope: string) => ({ operation: "list_asks", scopes: [scope], crossScope: false }) as const;

describe("the person a proof names", () => {
  it("is found by e-mail in any ASCII case, with the grant that decides", () => {
    const f = setup();
    const grant = f.person();
    const caller = identify(f, f.request({ sub: "Anna@Example.ORG" }));
    expect(caller).toEqual({ channel: "delegate", grant, credential: { auth: "email", identity: PERSON } });
    expect(checkAccess(caller, read("acme"), { scopes: f.stores.scopes, log: f.log }).scopes).toEqual(["acme"]);
    expect(checkAccess(caller, { ...read("acme"), operation: "answer_ask" }, { scopes: f.stores.scopes, log: f.log }).dbs.size).toBe(1);
  });

  it("needs a grant", () => {
    const f = setup();
    expectUnauthorized(f, f.request(), "no-person-grant");
  });

  it("needs a grant that is still active on every request", () => {
    const f = setup();
    const grant = f.person();
    expect(identify(f, f.request()).grant.id).toBe(grant.id);
    f.stores.ops.disableGrant(grant.id);
    expectUnauthorized(f, f.request(), "no-person-grant");
  });

  it("needs a grant that has not expired", () => {
    const f = setup();
    const grant = f.person();
    f.stores.ops.findActiveGrant = () => ({ ...grant, expiresAt: NOW.toISOString() });
    expectUnauthorized(f, f.request(), "grant-expired", grant.id);
  });

  it("is never an address of agent_emails, whatever its grant", () => {
    const f = setup();
    const grant = f.person(AGENT);
    expectUnauthorized(f, f.request({ sub: "Memory-Agent@Example.org" }), "agent-application", grant.id);
  });

  it("is never a service or an agent, even one whose identity spells an e-mail", () => {
    const f = setup();
    f.stores.ops.createGrant({ kind: "service", auth: "access-service", identity: "svc@example.org", scopes: ["acme"], rights: ["read"], label: null });
    f.stores.ops.createGrant({ kind: "agent", auth: "access-agent", identity: "agent@example.org", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    for (const sub of ["svc@example.org", "agent@example.org"]) expectUnauthorized(f, f.request({ sub }), "no-person-grant");
  });

  it("is refused when the address is not printable ASCII", () => {
    const f = setup();
    f.person("änna@example.org");
    for (const sub of ["änna@example.org", " anna@example.org"]) expectUnauthorized(f, f.request({ sub }), "subject-malformed");
  });
});

describe("right and scope", () => {
  it("needs `decide` in the grant, also to read", () => {
    const f = setup();
    f.person(PERSON, ["acme"], ["read", "propose", "redact"]);
    const caller = identify(f, f.request());
    for (const operation of ["list_asks", "answer_ask"] as const) {
      expect(denial(() => authorizeScopes(caller, { ...read("acme"), operation }, f.log))).toEqual({ status: 403, code: "channel-not-allowed" });
    }
  });

  it("reaches only scopes named by the grant and by the configuration", () => {
    const f = setup({ delegate: { scopes: ["acme"] } });
    f.person(PERSON, ["acme", "beta"]);
    const caller = identify(f, f.request());
    expect(caller.grant.scopes).toEqual(["acme"]);
    expect(denial(() => authorizeScopes(caller, read("beta"), f.log))).toEqual({ status: 403, code: "scope-not-allowed" });

    const wide = setup({ delegate: { scopes: ["acme", "beta"] } });
    wide.person(PERSON, ["beta"]);
    const other = identify(wide, wide.request());
    expect(other.grant.scopes).toEqual(["beta"]);
    expect(denial(() => authorizeScopes(other, read("acme"), wide.log))).toEqual({ status: 403, code: "scope-not-allowed" });
  });

  const EVERY_RIGHT: Right[] = ["read", "propose", "decide", "redact", "extract", "handoff", "sealed-write", "sealed-release", "sealed-release-mcp", "judge"];
  const admitted = (caller: Caller | DelegateCaller, log: Logger): Operation[] =>
    (Object.keys(OPERATION_RIGHT) as Operation[]).filter((operation) => {
      try {
        authorizeScopes(caller, { operation, scopes: ["acme"], crossScope: false }, log);
        return true;
      } catch (error) {
        if (error instanceof AccessError && error.code === "channel-not-allowed") return false;
        throw error;
      }
    });

  it("runs exactly the two ask operations, whatever the grant holds, and no other channel runs them", () => {
    const f = setup();
    f.person();
    const caller = identify(f, f.request());
    const grant = { ...caller.grant, rights: EVERY_RIGHT };
    expect(admitted({ ...caller, grant }, f.log)).toEqual(["list_asks", "answer_ask"]);
    for (const channel of ["mcp", "approval", "api"] as const) {
      const others = admitted({ channel, grant, credential: caller.credential }, f.log);
      expect(others).not.toContain("list_asks");
      expect(others).not.toContain("answer_ask");
      expect(others).toContain("search");
    }
  });
});

describe("the gate", () => {
  it("refuses a valid proof without access.delegate", () => {
    const f = setup({ delegate: null });
    f.person();
    expectUnauthorized(f, f.request(), "delegate-off");
  });

  it("refuses a valid proof in dev-token mode, where the access block is unused", () => {
    const f = setup({ mode: "dev-token" });
    f.person();
    expectUnauthorized(f, f.request(), "delegate-off");
  });

  it("answers the same 401 for a missing, a wrong and a used proof", () => {
    const f = setup();
    f.person();
    const request = f.request();
    expectUnauthorized(f, { ...request, proof: undefined }, "proof-missing");
    expectUnauthorized(f, { ...request, path: "/v1/asks?scope=beta" }, "proof-path");
    identify(f, request);
    expectUnauthorized(f, request, "proof-replayed");
  });

  it("counts a proof as used even when its person is refused", () => {
    const f = setup();
    const request = f.request();
    expectUnauthorized(f, request, "no-person-grant");
    f.person();
    expectUnauthorized(f, request, "proof-replayed");
  });
});

describe("the access log", () => {
  it("stores a delegated request as approval, told apart by its operation", () => {
    const f = setup();
    const grant = f.person();
    const caller = identify(f, f.request());
    const access = checkAccess(caller, read("acme"), { scopes: f.stores.scopes, log: f.log });
    logAccess(access.dbs.values(), { caller, operation: "list_asks", outcome: 200, crossScope: false, refs: [], at: NOW });
    expect(access.dbs.get("acme")?.prepare("SELECT grant_id, channel, operation, outcome FROM search_log").all()).toEqual([
      { grant_id: grant.id, channel: "approval", operation: "list_asks", outcome: 200 },
    ]);
  });
});
