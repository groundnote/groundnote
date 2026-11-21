import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { bearerIdentity, type Right } from "../../src/db/ops-store.js";
import { newServiceToken } from "../../src/ops/app.js";
import { SearchResponse } from "../../src/search/schemas.js";
import type { StageReadiness } from "../../src/search/stage.js";
import { insert, jamieSource } from "../support/db.js";
import { addRule, supersede } from "../search/support.js";
import { accessApp, body, type AppFixture } from "./fixture.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  token: string;
  acme: Db;
}

async function setup(scopes: string[] = ["acme"], created: string[] = ["acme", "beta"], rights: Right[] = ["read"]): Promise<Setup> {
  const f = await accessApp(created);
  fixtures.push(f);
  const token = newServiceToken();
  f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes, rights, label: null });
  const acme = f.stores.scopes.open("acme");
  insert(acme, "source", jamieSource());
  return { f, token, acme };
}

function get(s: Setup, path: string): Promise<Response> {
  return Promise.resolve(s.f.app.request(path, { headers: { authorization: `Bearer ${s.token}` } }));
}

function post(s: Setup, path: string, payload: unknown): Promise<Response> {
  return Promise.resolve(
    s.f.app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

function logRows(db: Db): { operation: string; outcome: number; refs: string }[] {
  return db.prepare("SELECT operation, outcome, refs FROM search_log ORDER BY at, rowid").all() as {
    operation: string;
    outcome: number;
    refs: string;
  }[];
}

describe("POST /v1/search", () => {
  it("returns bundles and logs exactly one search row per scope", async () => {
    const s = await setup();
    const id = addRule(s.acme, { status: "confirmed" });
    const response = await post(s, "/v1/search", { scopes: ["acme"], text: "schwarze Haken" });
    expect(response.status).toBe(200);
    const result = SearchResponse.parse(await response.json());
    expect(result.bundles.map((b) => b.head.ref)).toEqual([`rule/${id}@2`]);
    expect(logRows(s.acme)).toEqual([{ operation: "search", outcome: 200, refs: JSON.stringify([`rule/${id}@2`]) }]);
  });

  it("applies the scope check", async () => {
    const s = await setup(["acme", "beta"]);
    expect((await post(s, "/v1/search", { scopes: ["acme", "beta"], text: "haken" })).status).toBe(400);
    const other = await setup(["acme"]);
    const denied = await post(other, "/v1/search", { scopes: ["beta"], text: "haken" });
    expect(denied.status).toBe(403);
    expect(await body(denied)).toEqual({ error: "scope-not-allowed" });
    expect((await post(other, "/v1/search", { scopes: ["acme"] })).status).toBe(400);
  });
});

describe("POST /v1/search/:search_id/feedback", () => {
  it("stores feedback for a logged search and 404s a foreign search id", async () => {
    const s = await setup();
    const id = addRule(s.acme, { status: "confirmed" });
    const searched = SearchResponse.parse(await (await post(s, "/v1/search", { scopes: ["acme"], text: "haken" })).json());
    const response = await post(s, `/v1/search/${searched.search_id}/feedback`, {
      bundles: [{ ref: `rule/${id}@2`, verdict: "relevant" }],
      missing: [`rule/${id}@1`],
    });
    expect(response.status).toBe(201);
    expect(await body(response)).toEqual({ stored: 2 });
    expect(s.acme.prepare("SELECT ref, verdict, given_by FROM feedback ORDER BY id").all()).toEqual([
      { ref: `rule/${id}@2`, verdict: "relevant", given_by: "service:1" },
      { ref: `rule/${id}`, verdict: "missing", given_by: "service:1" },
    ]);

    const foreign = await post(s, `/v1/search/${randomUUID()}/feedback`, { bundles: [], missing: [`rule/${id}`] });
    expect(foreign.status).toBe(404);
    expect(await body(foreign)).toEqual({ error: "not-found" });
    expect(logRows(s.acme).map((r) => [r.operation, r.outcome])).toEqual([
      ["search", 200],
      ["feedback", 201],
      ["feedback", 404],
    ]);
  });

  it("rejects refs outside the grant and empty feedback", async () => {
    const s = await setup();
    const denied = await post(s, `/v1/search/${randomUUID()}/feedback`, { bundles: [], missing: ["rule/beta-0001"] });
    expect(denied.status).toBe(403);
    expect((await post(s, `/v1/search/${randomUUID()}/feedback`, { bundles: [], missing: [] })).status).toBe(400);
  });
});

describe("GET /v1/rules", () => {
  it("lists current versions by seq with pagination and filters, never rejected ones", async () => {
    const s = await setup();
    const a = addRule(s.acme, { status: "confirmed" });
    const rejected = addRule(s.acme, { status: "rejected" });
    const b = addRule(s.acme, { status: "proposed", relations: [{ kind: "customer", name: "Müller GmbH", ref: null }] });
    const c = addRule(s.acme, { status: "confirmed" });

    const first = await body(await get(s, "/v1/rules?scope=acme&limit=2"));
    expect((first.rules as { ref: string }[]).map((r) => r.ref)).toEqual([`rule/${a}@2`, `rule/${b}@1`]);
    expect(first.next).toBe(b);
    const second = await body(await get(s, `/v1/rules?scope=acme&limit=2&after=${b}`));
    expect((second.rules as { ref: string }[]).map((r) => r.ref)).toEqual([`rule/${c}@2`]);
    expect(second.next).toBeNull();

    const all = await body(await get(s, "/v1/rules?scope=acme"));
    expect(JSON.stringify(all)).not.toContain(rejected);
    const proposed = await body(await get(s, "/v1/rules?scope=acme&status=proposed"));
    expect((proposed.rules as { rule_id: string }[]).map((r) => r.rule_id)).toEqual([b]);
    const related = await body(await get(s, `/v1/rules?scope=acme&relation=${encodeURIComponent("customer:MÜLLER gmbh")}`));
    expect((related.rules as { rule_id: string }[]).map((r) => r.rule_id)).toEqual([b]);

    const row = (all.rules as Record<string, unknown>[])[0];
    expect(row).toMatchObject({
      rule_id: a,
      version: 2,
      status: "confirmed",
      keywords: ["haken", "lieferzeit"],
      source: { kind: "jamie", id: "jamie:m1", timestamp_s: 120, link: null },
      changed_by: "person:1",
    });
  });

  it("rejects status=rejected, bad limits and a missing scope", async () => {
    const s = await setup();
    for (const query of ["scope=acme&status=rejected", "scope=acme&limit=0", "scope=acme&limit=201", "", "scope=acme&relation=nope"]) {
      const response = await get(s, `/v1/rules?${query}`);
      expect(response.status, query).toBe(400);
    }
    expect((await get(s, "/v1/rules?scope=beta")).status).toBe(403);
    expect((await get(s, "/v1/rules?scope=acme&after=beta-0001")).status).toBe(403);
  });
});

describe("GET /v1/rules/:id", () => {
  it("returns the current version as a bundle with all versions and decisions, without e-mail", async () => {
    const s = await setup();
    const id = addRule(s.acme, { status: "confirmed" });
    const response = await get(s, `/v1/rules/${id}`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("reviewer@example.org");
    const result = JSON.parse(text) as {
      bundle: { head: { ref: string; status: string; rank: { a: number | null } }; groups: { kind: string }[] };
      versions: { ref: string; status: string }[];
      decisions: Record<string, unknown>[];
    };
    expect(result.bundle.head).toMatchObject({ ref: `rule/${id}@2`, status: "confirmed", rank: { a: null } });
    expect(result.bundle.groups.map((g) => g.kind)).toEqual(["source"]);
    expect(result.versions.map((v) => [v.ref, v.status])).toEqual([
      [`rule/${id}@1`, "proposed"],
      [`rule/${id}@2`, "confirmed"],
    ]);
    expect(result.decisions).toEqual([
      { kind: "confirm", origin: "grant", mode: null, version: 1, decided_by: "person:1", decided_at: "2026-10-01T08:00:00Z", reason: null, new_version: 2, discard_policy: null },
    ]);
    expect(logRows(s.acme)).toEqual([{ operation: "read_rule", outcome: 200, refs: JSON.stringify([`rule/${id}@2`]) }]);
  });

  it("shows ?version= and 404s unknown rules and versions", async () => {
    const s = await setup();
    const id = addRule(s.acme, { status: "confirmed" });
    const old = await body(await get(s, `/v1/rules/${id}?version=1`));
    expect((old.bundle as { head: { ref: string; status: string } }).head).toMatchObject({ ref: `rule/${id}@1`, status: "proposed" });
    expect((await get(s, `/v1/rules/${id}?version=3`)).status).toBe(404);
    expect((await get(s, "/v1/rules/acme-0099")).status).toBe(404);
    expect((await get(s, `/v1/rules/${id}?version=0`)).status).toBe(400);
    expect((await get(s, "/v1/rules/not-a-rule")).status).toBe(400);
    expect((await get(s, "/v1/rules/beta-0001")).status).toBe(403);
    expect(logRows(s.acme).map((r) => r.outcome)).toEqual([200, 404, 404]);
  });

  it("shows the successor of a superseded rule", async () => {
    const s = await setup();
    const old = addRule(s.acme, { status: "confirmed" });
    const next = addRule(s.acme, { status: "confirmed", supersedes: old, validFrom: "2026-10-01" });
    supersede(s.acme, old, next, "2026-10-01");
    const result = await body(await get(s, `/v1/rules/${old}`));
    const head = (result.bundle as { head: Record<string, unknown> }).head;
    expect(head).toMatchObject({ ref: `rule/${old}@3`, status: "superseded", superseded_by: next });
  });
});

describe("rejected rules", () => {
  it("are 404 on every read route, also with ?version=", async () => {
    const s = await setup();
    const id = addRule(s.acme, { status: "rejected" });
    for (const path of [`/v1/rules/${id}`, `/v1/rules/${id}?version=1`, `/v1/provenance/${id}`, `/v1/provenance/${id}?version=1`]) {
      const response = await get(s, path);
      expect(response.status, path).toBe(404);
      expect(await body(response)).toEqual({ error: "not-found" });
    }
    const listed = await body(await get(s, "/v1/rules?scope=acme"));
    expect(listed.rules).toEqual([]);
    const searched = await body(await post(s, "/v1/search", { scopes: ["acme"], text: "haken", include_proposals: true }));
    expect(searched.bundles).toEqual([]);
    const feedback = await post(s, `/v1/search/${String(searched.search_id)}/feedback`, { bundles: [], missing: [`rule/${id}`] });
    expect(feedback.status).toBe(201);
  });
});

describe("GET /v1/provenance/:id", () => {
  it("returns the jamie window as lines and segments", async () => {
    const s = await setup();
    const segments = [
      { n: 1, start_s: 0, speaker: "Anna", text: "Guten Morgen" },
      { n: 2, start_s: 100, speaker: null, text: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen" },
      { n: 3, start_s: 240, speaker: "Ben", text: "Verstanden" },
      { n: 4, start_s: 241, speaker: "Ben", text: "Nächstes Thema" },
    ];
    for (const seg of segments) insert(s.acme, "source_segment", { source_id: "jamie:m1", ...seg });
    insert(s.acme, "source_attachment", {
      source_id: "jamie:m1", n: 1, filename: "plan.pdf", media_type: "application/pdf", size: 10, external: null, text: null, text_origin: "none",
    });
    const id = addRule(s.acme, { status: "confirmed" });
    const response = await get(s, `/v1/provenance/${id}`);
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      ref: `rule/${id}@2`,
      source: {
        id: "jamie:m1", kind: "jamie", version: 1, current_version: 1, quote_state: "found", title: "Weekly", occurred_at: "2026-03-12T09:00:00Z", sender: null, thread: null,
        link: null, fulltext_sha256: "a".repeat(64), fetched_at: "2026-03-12T10:00:00Z",
      },
      quote: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen",
      timestamp_s: 120,
      excerpt: "[0:00] Anna: Guten Morgen\n[1:40] bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen\n[4:00] Ben: Verstanden",
      segments: segments.slice(0, 3),
      thread: [],
      attachments: [
        { ref: "attachment/jamie:m1#1", filename: "plan.pdf", media_type: "application/pdf", size: 10, external: null, text_origin: "none", text: null },
      ],
      replaced: null,
    });
    expect(logRows(s.acme)).toEqual([{ operation: "provenance", outcome: 200, refs: JSON.stringify([`rule/${id}@2`]) }]);
  });

  it("returns the mail text, the other mails of the thread and the attachments", async () => {
    const s = await setup();
    const mail = (id: string, occurredAt: string, excerpt: string): Record<string, string | null> => ({
      id, kind: "mail", title: `Re ${id}`, occurred_at: occurredAt, sender: "einkauf@example.org", thread: "mail:<root@example.org>",
      link: null, excerpt, fulltext_sha256: "b".repeat(64), fetched_at: "2026-03-13T10:00:00Z", feeder: "service:1",
    });
    insert(s.acme, "source", mail("mail:<b@example.org>", "2026-03-13T09:00:00Z", "Bitte immer die Lieferzeit der Haken abfragen."));
    insert(s.acme, "source", mail("mail:<a@example.org>", "2026-03-12T09:00:00Z", "Erste Mail"));
    insert(s.acme, "source_attachment", {
      source_id: "mail:<b@example.org>", n: 1, filename: "scan.png", media_type: "image/png", size: null, external: "paperless:7", text: "Lieferzeit 3 Wochen", text_origin: "ocr",
    });
    const id = addRule(s.acme, { status: "proposed", sourceId: "mail:<b@example.org>", timestampS: null, quote: "immer die Lieferzeit der Haken abfragen" });
    const result = await body(await get(s, `/v1/provenance/${id}?version=1`));
    expect(result).toMatchObject({
      ref: `rule/${id}@1`,
      source: { id: "mail:<b@example.org>", kind: "mail", sender: "einkauf@example.org", thread: "mail:<root@example.org>" },
      timestamp_s: null,
      excerpt: "Bitte immer die Lieferzeit der Haken abfragen.",
      segments: null,
      thread: [{ ref: "source/mail:<a@example.org>", kind: "mail", date: "2026-03-12T09:00:00Z", title: "Re mail:<a@example.org>", excerpt: "Erste Mail", link: null }],
      attachments: [{ ref: "attachment/mail:<b@example.org>#1", external: "paperless:7", text_origin: "ocr", text: "Lieferzeit 3 Wochen" }],
    });
  });
});

describe("GET /v1/status", () => {
  it("reports stages b and c as a search of the grant would meet them, asking each stage for the grant's scopes", async () => {
    const asked: (readonly string[])[] = [];
    const grants: string[] = [];
    const fake = (name: "b" | "c", readiness: StageReadiness) => ({
      name,
      timeoutMs: 100,
      availability: () => null,
      readiness: (scopes: readonly string[], grantId: string) => (asked.push(scopes), grants.push(grantId), readiness),
      start: () => ({ run: () => Promise.resolve({ state: "failed" as const, reason: "not used" }) }),
    });
    const f = await accessApp(["acme", "beta"], { stages: { b: fake("b", "loading"), c: fake("c", "budget") } });
    fixtures.push(f);
    const token = newServiceToken();
    const grant = f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["read"], label: null });
    const response = await f.app.request("/v1/status", { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect(((await body(response)) as { stages: unknown }).stages).toEqual({ a: "on", b: "loading", c: "budget" });
    expect(asked).toEqual([["acme"], ["acme"]]);
    expect(grants).toEqual([grant.id, grant.id]);
  });

  it("counts current statuses per grant scope, reports locked scopes and never secrets", async () => {
    const s = await setup(["acme", "beta"], ["acme"]);
    addRule(s.acme, { status: "confirmed" });
    addRule(s.acme, { status: "proposed" });
    addRule(s.acme, { status: "rejected" });
    const response = await get(s, "/v1/status");
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const secret of Object.values(s.f.env)) {
      if (secret !== undefined && secret.length >= 32) expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(s.token);
    expect(JSON.parse(text)).toEqual({
      instance: "example",
      version: "0.0.0-test",
      scopes: [
        { scope: "acme", counts: { proposed: 1, confirmed: 1, superseded: 0, rejected: 1 }, locked: false },
        { scope: "beta", counts: null, locked: true },
      ],
      stages: { a: "on", b: "off", c: "off" },
      checks: [
        { id: "backup-age", status: "warn" },
        { id: "restore-probe", status: "fail" },
      ],
      // Package 7 wires the quality gate: nothing measured yet, so nothing is red or paused.
      quality: [
        { scope: "acme", red: [], adoption_paused: false, proactive_paused: false },
        { scope: "beta", red: [], adoption_paused: false, proactive_paused: false },
      ],
    });
    expect(logRows(s.acme)).toEqual([{ operation: "status", outcome: 200, refs: "[]" }]);
  });

  it("needs the read right", async () => {
    const s = await setup(["acme"], ["acme", "beta"], ["propose"]);
    const response = await get(s, "/v1/status");
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "channel-not-allowed" });
  });
});
