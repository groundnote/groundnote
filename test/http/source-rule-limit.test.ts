import { afterEach, describe, expect, it } from "vitest";
import { MAX_OPEN_PROPOSALS_PER_SOURCE, propose } from "../../src/domain/proposals.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { resolveOptions } from "../../src/search/lexical/options.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { NOW } from "../support/db.js";
import { tombstone } from "../support/redaction.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";
import { MAIL_QUOTE, postProposal, proposalBody, serviceBearer } from "./proposal-fixtures.js";

const MAIL = "mail:<limit@example.org>";
const OTHER_MAIL = "mail:<other@example.org>";
const PERSON = "person@example.org";
const WRONG_QUOTE = "Dieser Satz steht in keiner gespeicherten Quelle dieses Scopes.";
const ACME_SEARCH = { zone: "Europe/Berlin", lexical: resolveOptions(undefined) } as never;

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

const mailBody = (quote = MAIL_QUOTE, id = MAIL): Record<string, unknown> => proposalBody({ source: { kind: "mail", id, quote, link: null } });

function store(f: AppFixture, id: string, feeder: string): void {
  const request = SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), id }, attachments: [] }));
  const result = storeSource(f.stores.scopes.open("acme"), request, { feeder, now: NOW });
  if (!result.ok) throw new Error(result.conflict);
}

/** Files directly, so the test does not spend the bucket of the route on its setup. */
function fill(f: AppFixture, count: number, id = MAIL): string[] {
  const db = f.stores.scopes.open("acme");
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const request = ProposalRequest.parse({ ...mailBody(MAIL_QUOTE, id), statement: `Fall ${String(n)}: erst die Lieferzeit abfragen.` }) as ProposalRequest;
    const filed = propose(db, request, { channel: "api", grantId: "service:9", rights: ["propose"], now: NOW, publicUrl: "https://notes.example.org", search: ACME_SEARCH });
    if (!filed.ok) throw new Error(`refused: ${filed.refusal}`);
    ids.push(filed.ruleId);
  }
  return ids;
}

async function app(): Promise<AppFixture> {
  const f = await accessApp(["acme"], { config: { limits: { requests_per_minute: 100_000 } } });
  fixtures.push(f);
  f.person(PERSON, ["acme"], ["read", "propose", "decide"]);
  return f;
}

describe("the limit of open proposals per source", () => {
  it("files the hundredth, refuses the next on REST and MCP with a message and a remedy", async () => {
    const f = await app();
    store(f, MAIL, "service:0");
    fill(f, MAX_OPEN_PROPOSALS_PER_SOURCE - 1);
    const { token } = serviceBearer(f);
    expect((await postProposal(f, token, mailBody())).status).toBe(201);
    const refused = await postProposal(f, token, mailBody());
    expect(refused.status).toBe(422);
    const answer = await body(refused);
    expect(answer).toMatchObject({ error: "source-rule-limit" });
    expect(answer.message).toContain("100");
    expect(typeof answer.remedy).toBe("string");

    const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: PERSON }, { aud: AUD.mcp }) });
    const result = await callTool(client, "propose_rule", mailBody());
    expect(result.isError).toBe(true);
    expect(structured(result)).toEqual(answer);
    await client.close();
    const stored = f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get();
    expect(stored).toEqual({ n: MAX_OPEN_PROPOSALS_PER_SOURCE });
  });

  it("counts expired proposals too, so expiry does not lift the limit (threat model)", async () => {
    const f = await app();
    store(f, MAIL, "service:0");
    const db = f.stores.scopes.open("acme");
    const expire = db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, 1, ?, 14)");
    for (const id of fill(f, MAX_OPEN_PROPOSALS_PER_SOURCE)) expire.run(id, NOW.toISOString());
    expect(db.prepare("SELECT count(*) FROM open_proposal").pluck().get()).toBe(0);
    const { token } = serviceBearer(f);
    const refused = await postProposal(f, token, mailBody());
    expect(refused.status).toBe(422);
    expect(await body(refused)).toMatchObject({ error: "source-rule-limit" });
  });

  it("answers the same for a right and a wrong quote", async () => {
    const f = await app();
    store(f, MAIL, "service:0");
    fill(f, MAX_OPEN_PROPOSALS_PER_SOURCE);
    const { token } = serviceBearer(f);
    const right = await postProposal(f, token, mailBody(MAIL_QUOTE));
    const wrong = await postProposal(f, token, mailBody(WRONG_QUOTE));
    expect(wrong.status).toBe(right.status);
    expect(await body(wrong)).toEqual(await body(right));
  });

  it.each(["confirmed", "rejected"] as const)("frees a place when a proposal is %s", async (status) => {
    const f = await app();
    store(f, MAIL, "service:0");
    const [first] = fill(f, MAX_OPEN_PROPOSALS_PER_SOURCE);
    const { token } = serviceBearer(f);
    expect((await postProposal(f, token, mailBody())).status).toBe(422);
    f.stores.scopes.open("acme").prepare(
      `INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords,
         valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at)
       SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords,
         valid_from, valid_until, expires_on, supersedes, superseded_by, ?, 'decided', changed_by, changed_at FROM rule_version WHERE rule_id = ? AND version = 1`,
    ).run(status, first);
    expect((await postProposal(f, token, mailBody())).status).toBe(201);
    expect((await postProposal(f, token, mailBody())).status).toBe(422);
  });

  it("counts per source", async () => {
    const f = await app();
    store(f, MAIL, "service:0");
    store(f, OTHER_MAIL, "service:0");
    fill(f, MAX_OPEN_PROPOSALS_PER_SOURCE);
    const { token } = serviceBearer(f);
    expect((await postProposal(f, token, mailBody())).status).toBe(422);
    expect((await postProposal(f, token, mailBody(MAIL_QUOTE, OTHER_MAIL))).status).toBe(201);
  });

  it("does not count a redacted proposal", async () => {
    const f = await app();
    store(f, MAIL, "service:0");
    const [first] = fill(f, MAX_OPEN_PROPOSALS_PER_SOURCE);
    const { token } = serviceBearer(f);
    tombstone(f.stores.scopes.open("acme"), `rule/${String(first)}`);
    expect((await postProposal(f, token, mailBody())).status).toBe(201);
  });

  it("stays source-unknown for a foreign source without read", async () => {
    const f = await app();
    store(f, MAIL, "service:0");
    fill(f, MAX_OPEN_PROPOSALS_PER_SOURCE);
    const { token } = serviceBearer(f, ["acme"], ["propose"]);
    const foreign = await postProposal(f, token, mailBody());
    expect(foreign.status).toBe(422);
    expect(await body(foreign)).toEqual(await body(await postProposal(f, token, mailBody(MAIL_QUOTE, "mail:<nobody@example.org>"))));
    expect(await body(await postProposal(f, token, mailBody(MAIL_QUOTE, "mail:<nobody@example.org>")))).toMatchObject({ error: "source-unknown" });
  });

  it("leaves manual proposals alone: they have no quote to probe and no new version", async () => {
    const f = await app();
    const db = f.stores.scopes.open("acme");
    const context = { channel: "api", grantId: "service:9", rights: ["propose"], now: NOW, publicUrl: "https://notes.example.org", search: ACME_SEARCH } as const;
    for (let n = 0; n <= MAX_OPEN_PROPOSALS_PER_SOURCE; n++) {
      const request = ProposalRequest.parse({ ...proposalBody({ source: { kind: "manual", quote: "von Hand", link: null } }), statement: `Fall ${String(n)}: von Hand notiert.` }) as ProposalRequest;
      expect(propose(db, request, context).ok).toBe(true);
    }
  });
});
