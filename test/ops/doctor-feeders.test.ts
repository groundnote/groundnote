import { describe, expect, it } from "vitest";
import { checkFeeders, type FeederFacts } from "../../src/ops/doctor/feeder-checks.js";
import { FeedersStatus, type Finding } from "../../src/ops/schemas.js";

const NOW = new Date("2026-11-06T12:00:00.000Z");
const IN = (ms: number): string => new Date(NOW.getTime() + ms).toISOString();
const DAY = 24 * 3_600_000;
type Feeder = FeedersStatus["feeders"][number];

function feeder(changes: Partial<Feeder> = {}): Feeder {
  return { id: "graph-one", kind: "graph", scopes: ["acme"], last_event_at: IN(-1000), silent: false, jobs: {}, job_codes: [], counters: {}, counters_since: IN(-DAY), subscriptions: [], watches: { due: 0, finished: 0, deleted: 0 }, unrouted: [], route_changed: [], ...changes };
}

const facts = (status: readonly Feeder[] | null, changes: Partial<FeederFacts> = {}): FeederFacts => ({ configured: [{ id: "graph-one", kind: "graph" }], missingSecrets: [], trustedProxy: true, status: status === null ? null : FeedersStatus.parse({ feeders: status }), now: NOW, ...changes });
const byId = (input: FeederFacts): Record<string, Finding> => Object.fromEntries(checkFeeders(input).map((f) => [f.id, f]));
const IDS = ["feeders-secrets", "feeders-auth", "feeders-subscriptions", "feeders-unrouted", "feeders-failed", "feeders-silent", "feeders-proxy", "feeders-delegated"];
const SUB = { mailbox: "post@example.org", folder: "inbox", expires_at: IN(3 * DAY), renew_at: IN(DAY), state: "active" as const, code: null };

describe("doctor: feeders (§16.4)", () => {
  it("all eight ids in table order; healthy is ok", () => {
    const findings = checkFeeders(facts([feeder({ subscriptions: [SUB] })]));
    expect(findings.map((f) => f.id)).toEqual(IDS);
    expect(findings.map((f) => f.status)).toEqual([...Array.from({ length: 7 }, () => "ok"), "skip"]);
  });

  it("no feeders, or no host: all skip", () => {
    for (const configured of [[], null]) {
      expect(checkFeeders(facts(null, { configured })).map((f) => f.status)).toEqual(Array.from({ length: 8 }, () => "skip"));
    }
  });

  it("the service does not answer: secrets still checked, the rest skip", () => {
    const found = byId(facts(null, { missingSecrets: ["GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET"] }));
    expect(found["feeders-secrets"]?.status).toBe("fail");
    for (const id of IDS.slice(1, 6)) expect(found[id]?.status, id).toBe("skip");
    expect(found["feeders-proxy"]?.status).toBe("ok");
  });

  it("feeders-proxy: warns with feeders and trusted_proxy false, also when the service is down", () => {
    for (const status of [[feeder()], null]) {
      const found = byId(facts(status, { trustedProxy: false }))["feeders-proxy"];
      expect(found).toMatchObject({ status: "warn" });
      expect(found?.message).toContain("trusted_proxy");
      expect(found?.remedy).toContain("limits.trusted_proxy");
    }
  });

  it("feeders-proxy: no feeders, nothing to warn about", () => {
    expect(byId(facts(null, { configured: [], trustedProxy: false }))["feeders-proxy"]?.status).toBe("skip");
  });

  it("feeders-secrets: fail names the variable, and checks presence only", () => {
    const found = byId(facts([feeder()], { missingSecrets: ["GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE"] }))["feeders-secrets"];
    expect(found).toMatchObject({ status: "fail" });
    expect(found?.message).toContain("GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE");
    expect(found?.remedy).not.toBeNull();
  });

  it("feeders-auth: fail on a job in auth-failed", () => {
    const found = byId(facts([feeder({ jobs: { waiting: 2 }, job_codes: [{ state: "waiting", code: "auth-failed", count: 2 }] })]))["feeders-auth"];
    expect(found).toMatchObject({ status: "fail" });
    expect(found?.message).toContain("2 jobs");
  });

  it("feeders-auth: a subscription refused for its key fails too; such a feeder has no job", () => {
    const found = byId(facts([feeder({ subscriptions: [{ ...SUB, state: "failing", code: "auth-failed" }] })]));
    expect(found["feeders-auth"]).toMatchObject({ status: "fail" });
    expect(found["feeders-auth"]?.message).toContain("1 subscriptions");
    expect(found["feeders-subscriptions"]).toMatchObject({ status: "warn" });
  });

  it("feeders-auth: chats-forbidden is no auth failure (Q7)", () => {
    const found = byId(facts([feeder({ subscriptions: [{ ...SUB, folder: "chats", state: "failing", code: "chats-forbidden" }], job_codes: [{ state: "waiting", code: "chats-forbidden", count: 1 }] })]));
    expect(found["feeders-auth"]?.status).toBe("ok");
    expect(found["feeders-subscriptions"]?.status).toBe("warn");
    expect(found["feeders-subscriptions"]?.message).toContain("post@example.org/chats failing (chats-forbidden)");
    expect(found["feeders-subscriptions"]?.message).toContain("1 chat jobs in chats-forbidden");
  });

  it("feeders-subscriptions: warn on failing and under 24 h; skip without a graph feeder; a strange code is not shown", () => {
    expect(byId(facts([feeder({ subscriptions: [{ ...SUB, state: "failing", code: "upstream-unavailable" }] })]))["feeders-subscriptions"]?.message).toContain("failing (upstream-unavailable)");
    expect(byId(facts([feeder({ subscriptions: [{ ...SUB, state: "failing", code: "<b>x</b>" }] })]))["feeders-subscriptions"]?.message).not.toContain("<b>");
    expect(byId(facts([feeder({ subscriptions: [{ ...SUB, expires_at: IN(DAY - 1000) }] })]))["feeders-subscriptions"]).toMatchObject({ status: "warn" });
    expect(byId(facts([feeder({ subscriptions: [{ ...SUB, expires_at: IN(DAY) }] })]))["feeders-subscriptions"]?.status).toBe("ok");
    expect(byId(facts([feeder({ kind: "jamie" })], { configured: [{ id: "graph-one", kind: "jamie" }] }))["feeders-subscriptions"]?.status).toBe("skip");
  });

  it("feeders-unrouted: warn on unrouted and on route_changed", () => {
    expect(byId(facts([feeder({ unrouted: [{ external_id: "m", reason: "no-route", scopes: [], since: IN(-1) }] })]))["feeders-unrouted"]).toMatchObject({ status: "warn", message: "graph-one: 1 unrouted, 0 route-changed" });
    expect(byId(facts([feeder({ route_changed: [{ source_id: "jamie:m", scope: "acme" }] })]))["feeders-unrouted"]?.status).toBe("warn");
  });

  it("feeders-failed: warn per state, and only those", () => {
    for (const state of ["failed", "parse-failed", "ambiguous", "conflict", "foreign-copy"]) {
      expect(byId(facts([feeder({ jobs: { [state]: 3 } })]))["feeders-failed"], state).toMatchObject({ status: "warn", message: `graph-one: 3 ${state}` });
    }
    expect(byId(facts([feeder({ jobs: { stored: 9, queued: 1, waiting: 1, empty: 1, unrouted: 1 } })]))["feeders-failed"]?.status).toBe("ok");
  });

  it("feeders-silent: warn names the feeder", () => {
    expect(byId(facts([feeder({ silent: true })]))["feeders-silent"]).toMatchObject({ status: "warn", message: "no event for 48 h: graph-one" });
  });
});

describe("feeders-delegated (docs/m365.md)", () => {
  const runner = (failing: string | null) => ({ owner: "feeder:anna-mail", kind: "graph-delegated", scopes: ["acme"], last_success_at: null, failing, items: { present: 0, gone: 0 }, pending: 0, counters: {} });
  const delegated = (failing: string | null): FeederFacts => ({ configured: [{ id: "anna-mail", kind: "graph-delegated" }], missingSecrets: [], trustedProxy: true, status: FeedersStatus.parse({ feeders: [], runners: [runner(failing)] }), now: NOW });
  const found = (f: FeederFacts) => checkFeeders(f).find((x) => x.id === "feeders-delegated");

  it.each([["token-expired"], ["token-revoked"], ["login-required"], ["wrong-account"], ["token-undecryptable"]])("%s fails and names feeders login", (code) => {
    expect(found(delegated(code))).toMatchObject({ status: "fail", message: `anna-mail: ${code}` });
    expect(found(delegated(code))?.remedy).toContain("groundnote feeders login anna-mail");
  });

  it("a usable sign-in is ok; another failure stays memory-runners' business", () => {
    expect(found(delegated(null))?.status).toBe("ok");
    expect(found(delegated("http-503"))?.status).toBe("ok");
  });
});
