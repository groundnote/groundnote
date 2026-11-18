import { afterEach, describe, expect, it } from "vitest";
import { ProposalCreated, ProposalSummary } from "../../src/domain/proposals.js";
import { reindexRule } from "../../src/db/fts.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { insert } from "../support/db.js";
import { accessApp, body, type AppFixture } from "./fixture.js";
import { MAIL_QUOTE, postProposal, proposalBody, serviceBearer, storeSources } from "./proposal-fixtures.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function setup(): Promise<{ f: AppFixture; token: string; grant: string }> {
  const f = await accessApp();
  fixtures.push(f);
  storeSources(f);
  return { f, ...serviceBearer(f) };
}

function logRows(f: AppFixture, scope = "acme"): { operation: string; outcome: number; refs: string }[] {
  return f.stores.scopes.open(scope).prepare("SELECT operation, outcome, refs FROM search_log ORDER BY rowid").all() as {
    operation: string;
    outcome: number;
    refs: string;
  }[];
}

function ruleCount(f: AppFixture): number {
  return (f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get() as { n: number }).n;
}

function confirmDirectly(f: AppFixture, id: string): void {
  const db = f.stores.scopes.open("acme");
  const current = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(id) as Record<string, string | number | null>;
  insert(db, "rule_version", { ...current, version: 2, status: "confirmed", reason: "confirmed" });
  reindexRule(db, id, DEFAULT_OPTIONS);
}

describe("POST /v1/proposals", () => {
  it("stores a jamie proposal with sequential ids and the approval url", async () => {
    const { f, token, grant } = await setup();
    const first = await postProposal(f, token, proposalBody());
    expect(first.status).toBe(201);
    const created = ProposalCreated.parse(await body(first));
    expect(created).toEqual({
      ref: "rule/acme-0001@1",
      status: "proposed",
      adoption: "review",
      valid: false,
      marking: null,
      reasons: ["mode"],
      quote_check: { checked: true },
      possible_duplicates: [],
      approval_url: "https://groundnote.example.org/approval/rules/acme-0001",
    });
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT * FROM rule_version").get()).toMatchObject({
      rule_id: "acme-0001",
      version: 1,
      status: "proposed",
      source_id: "jamie:m-42",
      timestamp_s: 120,
      source_link: "https://jamie.example/m-42?t=120",
      reason: "proposed via api",
      changed_by: grant,
      changed_at: "2026-11-05T12:00:00.000Z",
    });
    expect(db.prepare("SELECT count(*) AS n FROM rule_fts WHERE rule_fts MATCH 'lieferzeit'").get()).toEqual({ n: 1 });
    expect(f.stores.ops.getBackupState("acme")?.versionCount).toBe(1);

    const second = await postProposal(f, token, proposalBody({ statement: "Black hooks need a delivery time check first." }));
    expect(second.status).toBe(201);
    const duplicate = ProposalCreated.parse(await body(second));
    expect(duplicate.ref).toBe("rule/acme-0002@1");
    expect(duplicate.possible_duplicates.map((d) => d.ref)).toEqual(["rule/acme-0001@1"]);
    expect(logRows(f).map((r) => [r.operation, r.outcome])).toEqual([["propose", 201], ["propose", 201]]);
  });

  it("returns no possible_duplicates to a propose-only grant", async () => {
    const f = await accessApp();
    fixtures.push(f);
    const { token } = serviceBearer(f);
    const proposeOnly = serviceBearer(f, ["acme"], ["propose"]);
    storeSources(f, "acme", proposeOnly.grant);
    expect((await postProposal(f, token, proposalBody())).status).toBe(201);
    const second = await postProposal(f, proposeOnly.token, proposalBody({ statement: "Black hooks need a delivery time check first." }));
    expect(second.status).toBe(201);
    const created = ProposalCreated.parse(await body(second));
    expect(created.ref).toBe("rule/acme-0002@1");
    expect(created.possible_duplicates).toEqual([]);
  });

  it("checks mail quotes as substrings and leaves manual quotes unchecked", async () => {
    const { f, token, grant } = await setup();
    const mail = proposalBody({ source: { kind: "mail", id: "mail:<abc@example.org>", quote: `„${MAIL_QUOTE.toUpperCase()}!“`, link: null } });
    expect((await postProposal(f, token, mail)).status).toBe(201);
    const manual = await postProposal(f, token, proposalBody({ source: { kind: "manual", quote: "My own words.", link: null } }));
    expect(manual.status).toBe(201);
    expect(ProposalCreated.parse(await body(manual)).quote_check).toEqual({ checked: false });
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT id, kind, feeder FROM source WHERE kind = 'manual'").all()).toEqual([
      { id: `manual:${grant}`, kind: "manual", feeder: grant },
    ]);
    expect((await postProposal(f, token, proposalBody({ source: { kind: "manual", quote: "Again.", link: null } }))).status).toBe(201);
    expect(ruleCount(f)).toBe(3);
  });

  it.each([
    ["outside the ±120 s window", { kind: "jamie", id: "jamie:m-42", quote: "bei den schwarzen Haken müssen wir immer", timestamp_s: 300, link: "https://jamie.example/m-42" }],
    ["not in the mail", { kind: "mail", id: "mail:<abc@example.org>", quote: "bei den weißen Haken bitte immer erst", link: null }],
    ["shorter than 20 characters once normalized", { kind: "mail", id: "mail:<abc@example.org>", quote: "Haken!!!!!!!!!!!!!!!!!!!!", link: null }],
  ])("refuses a quote %s with 422 quote-not-found, stores nothing and logs it", async (_label, source) => {
    const { f, token } = await setup();
    const response = await postProposal(f, token, proposalBody({ source }));
    expect(response.status).toBe(422);
    expect(await body(response)).toMatchObject({ error: "quote-not-found", remedy: expect.any(String) as string, diagnosis: expect.anything() as object });
    expect(ruleCount(f)).toBe(0);
    expect(logRows(f)).toEqual([{ operation: "propose", outcome: 422, refs: "[]" }]);
    expect(f.logs.some((l) => l.includes('"event":"proposal-refused"') && l.includes('"code":"quote-not-found"'))).toBe(true);
  });

  it("refuses an unknown source with 422 source-unknown", async () => {
    const { f, token } = await setup();
    const source = { kind: "jamie", id: "jamie:other", quote: "bei den schwarzen Haken müssen wir immer", timestamp_s: 120, link: "https://jamie.example/x" };
    const response = await postProposal(f, token, proposalBody({ source }));
    expect(response.status).toBe(422);
    expect(await body(response)).toEqual({ error: "source-unknown" });
    expect(ruleCount(f)).toBe(0);
  });

  it("needs supersedes to name a confirmed rule of the scope or an open proposal of the caller's own", async () => {
    const { f, token } = await setup();
    expect((await postProposal(f, token, proposalBody())).status).toBe(201);
    expect((await postProposal(f, token, proposalBody({ supersedes: "acme-0099" }))).status).toBe(422);
    const own = await postProposal(f, token, proposalBody({ supersedes: "rule/acme-0001@1" }));
    expect(own.status).toBe(201);
    const { token: other } = serviceBearer(f);
    const foreign = await postProposal(f, other, proposalBody({ supersedes: "acme-0001" }));
    expect(foreign.status).toBe(422);
    expect(await body(foreign)).toEqual({ error: "reference-unknown" });
    confirmDirectly(f, "acme-0001");
    expect((await postProposal(f, other, proposalBody({ supersedes: "acme-0001" }))).status).toBe(201);
  });

  it("counts the scope of supersedes in the scope check", async () => {
    const { f, token } = await setup();
    const response = await postProposal(f, token, proposalBody({ supersedes: "beta-0001" }));
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "scope-not-allowed" });
  });

  it("validates the body strictly", async () => {
    const { f, token } = await setup();
    const withId = proposalBody({ source: { kind: "manual", id: "manual:person:9", quote: "x", link: null } });
    expect((await postProposal(f, token, withId)).status).toBe(400);
    const badLink = proposalBody({ source: { kind: "mail", id: "mail:<abc@example.org>", quote: MAIL_QUOTE, link: "javascript:alert(1)" } });
    expect((await postProposal(f, token, badLink)).status).toBe(400);
    expect((await postProposal(f, token, proposalBody({ status: "confirmed" }))).status).toBe(400);
  });

  it("needs the propose right", async () => {
    const { f } = await setup();
    const reader = serviceBearer(f, ["acme"], ["read"]);
    const response = await postProposal(f, reader.token, proposalBody());
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "channel-not-allowed" });
  });
});

describe("GET /v1/proposals", () => {
  it("lists open proposals oldest first and logs the listing", async () => {
    const { f, token } = await setup();
    await postProposal(f, token, proposalBody());
    await postProposal(f, token, proposalBody({ kind: "note", statement: "Second proposal about black hooks." }));
    confirmDirectly(f, "acme-0001");
    const response = await f.app.request("/v1/proposals?scope=acme", { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const listed = (await body(response)) as { scope: string; proposals: unknown[] };
    expect(listed.scope).toBe("acme");
    expect(listed.proposals.map((p) => ProposalSummary.parse(p))).toEqual([
      {
        ref: "rule/acme-0002@1",
        kind: "note",
        statement: "Second proposal about black hooks.",
        said_at: "2026-03-12T09:02:00Z",
        source: { kind: "jamie", id: "jamie:m-42" },
        supersedes: null,
        created_at: "2026-11-05T12:00:00.000Z",
        approval_url: "https://groundnote.example.org/approval/rules/acme-0002",
        reasons: ["mode"],
        trust: { level: "unconfirmed", basis: null, conflicts: [] },
      },
    ]);
    expect(logRows(f).at(-1)).toEqual({ operation: "list_proposals", outcome: 200, refs: '["rule/acme-0002@1"]' });
  });

  it("requires exactly a scope parameter within the grant", async () => {
    const { f, token } = await setup();
    const get = (query: string): Promise<Response> =>
      Promise.resolve(f.app.request(`/v1/proposals${query}`, { headers: { authorization: `Bearer ${token}` } }));
    expect((await get("")).status).toBe(400);
    expect((await get("?scope=acme&extra=1")).status).toBe(400);
    expect((await get("?scope=beta")).status).toBe(403);
  });
});

