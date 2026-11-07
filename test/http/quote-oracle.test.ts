import { afterEach, describe, expect, it } from "vitest";
import { ProposalCreated } from "../../src/domain/proposals.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { mailRequest, jamieRequest } from "../domain/sources-fixtures.js";
import { NOW } from "../support/db.js";
import { tombstone } from "../support/redaction.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";
import { JAMIE_QUOTE, MAIL_QUOTE, postProposal, proposalBody, serviceBearer } from "./proposal-fixtures.js";

const KINDS = ["jamie", "mail", "chat"] as const;
type Kind = (typeof KINDS)[number];

const CHAT_QUOTE = "Vor jeder Bestellung schwarzer Haken bitte die Lieferzeit abfragen.";
const WRONG_QUOTE = "Dieser Satz steht in keiner gespeicherten Quelle dieses Scopes.";
const RIGHT: Record<Kind, string> = { jamie: JAMIE_QUOTE, mail: MAIL_QUOTE, chat: CHAT_QUOTE };
const UNKNOWN: Record<Kind, string> = { jamie: "jamie:nobody", mail: "mail:<nobody@example.org>", chat: "chat:19.nobody:d1" };
const FOREIGN_FEEDER = "service:0";
const SECRET_LINK = "https://files.example.org/angebot.pdf?token=Zx81kq7PbN4w";

const idOf = (kind: Kind, name: string): string => ({ mail: `mail:<${name}@example.org>`, jamie: `jamie:${name}`, chat: `chat:19.${name}:d1` })[kind];

function stored(kind: Kind, id: string, link: string | null = null): SourceRequest {
  const occurred_at = "2026-03-12T09:00:00Z";
  if (kind === "mail") {
    return SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), id, link }, attachments: [] }));
  }
  if (kind === "jamie") return SourceRequest.parse(jamieRequest({ source: { ...(jamieRequest().source as object), id, link: link ?? "https://jamie.example/m-42" } }));
  return SourceRequest.parse({
    scope: "acme",
    source: { kind, id, title: "Chat", occurred_at, sender: null, link },
    segments: [{ start_s: 0, speaker: null, text: CHAT_QUOTE }],
    attachments: [],
  });
}

function store(f: AppFixture, request: SourceRequest, feeder: string): void {
  const result = storeSource(f.stores.scopes.open("acme"), request, { feeder, now: NOW });
  if (!result.ok) throw new Error(result.conflict);
}

/** The source of a proposal: without `link`, so the stored one is taken. */
function cited(kind: Kind, id: string, quote: string, link?: string): Record<string, unknown> {
  return { kind, id, quote, ...(kind === "jamie" ? { timestamp_s: 120 } : {}), ...(link === undefined ? {} : { link }) };
}

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function setup(): Promise<{ f: AppFixture; token: string; grant: string; reader: string }> {
  const f = await accessApp(["acme"]);
  fixtures.push(f);
  for (const kind of KINDS) store(f, stored(kind, idOf(kind, "foreign")), FOREIGN_FEEDER);
  return { f, ...serviceBearer(f, ["acme"], ["propose"]), reader: serviceBearer(f, ["acme"], ["read", "propose"]).token };
}

async function answer(f: AppFixture, token: string, payload: unknown): Promise<{ status: number; body: unknown }> {
  const response = await postProposal(f, token, payload);
  return { status: response.status, body: await body(response) };
}

const count = (f: AppFixture, table: string): number => (f.stores.scopes.open("acme").prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe.each(KINDS)("the quote oracle, %s", (kind) => {
  const foreign = idOf(kind, "foreign");
  const unknown = UNKNOWN[kind];

  it("a copy in a lane gives a grant without read no way to test quotes on the id (D248)", async () => {
    const { f, token, grant } = await setup();
    store(f, stored(kind, foreign, "https://example.org/kopie"), grant);
    expect(count(f, "source_lane")).toBe(1);
    const copied = stored(kind, foreign, "https://example.org/kopie");
    expect(copied.source.id).toBe(foreign);
    for (const quote of [RIGHT[kind], WRONG_QUOTE]) {
      const onCopy = await answer(f, token, proposalBody({ source: cited(kind, foreign, quote) }));
      expect(onCopy).toEqual(await answer(f, token, proposalBody({ source: cited(kind, unknown, quote) })));
      expect(onCopy).toMatchObject({ status: 422, body: { error: "source-unknown" } });
    }
  });

  it.each([["right", RIGHT[kind]], ["wrong", WRONG_QUOTE]])("answers a %s quote on a foreign source like an unknown id, without read", async (_name, quote) => {
    const { f, token } = await setup();
    const onForeign = await answer(f, token, proposalBody({ source: cited(kind, foreign, quote) }));
    const onUnknown = await answer(f, token, proposalBody({ source: cited(kind, unknown, quote) }));
    expect(onForeign).toEqual(onUnknown);
    expect(onForeign).toEqual({ status: 422, body: { error: "source-unknown" } });
    expect(count(f, "rule")).toBe(0);
  });

  it("does not let the stored link of a foreign source answer secret-detected", async () => {
    const { f, token } = await setup();
    const id = idOf(kind, "linked");
    store(f, stored(kind, id, SECRET_LINK), FOREIGN_FEEDER);
    const onForeign = await answer(f, token, proposalBody({ source: cited(kind, id, RIGHT[kind]) }));
    expect(onForeign).toEqual(await answer(f, token, proposalBody({ source: cited(kind, unknown, RIGHT[kind]) })));
    expect(onForeign).toEqual({ status: 422, body: { error: "source-unknown" } });
    expect(count(f, "secret_finding")).toBe(0);
  });

  it.each([
    ["a NUL in the text", { statement: "Mit einem \u0000 im Satz." }],
    ["expires_on before valid_from", { expires_on: "2020-01-01" }],
  ])("refuses %s as early for a foreign source as for an unknown id", async (_name, overrides) => {
    const { f, token } = await setup();
    const onForeign = await answer(f, token, proposalBody({ ...overrides, source: cited(kind, foreign, RIGHT[kind]) }));
    const onUnknown = await answer(f, token, proposalBody({ ...overrides, source: cited(kind, unknown, RIGHT[kind]) }));
    expect(onForeign).toEqual(onUnknown);
    expect(onForeign.status).toBe(400);
  });

  it("answers a secret the caller wrote the same on a foreign and an unknown id", async () => {
    const { f, token } = await setup();
    const onForeign = await answer(f, token, proposalBody({ source: cited(kind, foreign, RIGHT[kind], SECRET_LINK) }));
    const onUnknown = await answer(f, token, proposalBody({ source: cited(kind, unknown, RIGHT[kind], SECRET_LINK) }));
    expect(onForeign).toEqual(onUnknown);
    expect(onForeign).toMatchObject({ status: 422, body: { error: "secret-detected" } });
  });

  it("checks quotes on a source the grant stored itself, with the silent diagnosis", async () => {
    const { f, token, grant } = await setup();
    const own = idOf(kind, "own");
    store(f, stored(kind, own), grant);
    const right = await postProposal(f, token, proposalBody({ source: cited(kind, own, RIGHT[kind]) }));
    expect(right.status).toBe(201);
    expect(ProposalCreated.parse(await body(right)).quote_check).toEqual({ checked: true });
    const wrong = await answer(f, token, proposalBody({ source: cited(kind, own, WRONG_QUOTE) }));
    expect(wrong).toMatchObject({
      status: 422,
      body: { error: "quote-not-found", diagnosis: { cause: "no-match", matched: "none", failed_part: null, closest: null } },
    });
  });

  it("still checks a foreign source for a grant with read", async () => {
    const { f, reader } = await setup();
    expect((await postProposal(f, reader, proposalBody({ source: cited(kind, foreign, RIGHT[kind]) }))).status).toBe(201);
    expect(await answer(f, reader, proposalBody({ source: cited(kind, foreign, WRONG_QUOTE) }))).toMatchObject({ status: 422, body: { error: "quote-not-found" } });
    const id = idOf(kind, "linked");
    store(f, stored(kind, id, SECRET_LINK), FOREIGN_FEEDER);
    expect(await answer(f, reader, proposalBody({ source: cited(kind, id, RIGHT[kind]) }))).toMatchObject({ status: 422, body: { error: "secret-detected" } });
  });

  it("shows a redaction only to whom the source is visible", async () => {
    const { f, token, grant, reader } = await setup();
    const own = idOf(kind, "own");
    store(f, stored(kind, own), grant);
    const db = f.stores.scopes.open("acme");
    tombstone(db, `source/${foreign}`);
    tombstone(db, `source/${own}`);
    const onUnknown = await answer(f, token, proposalBody({ source: cited(kind, unknown, RIGHT[kind]) }));
    expect(await answer(f, token, proposalBody({ source: cited(kind, foreign, RIGHT[kind]) }))).toEqual(onUnknown);
    expect((await postProposal(f, token, proposalBody({ source: cited(kind, own, RIGHT[kind]) }))).status).toBe(409);
    expect((await postProposal(f, reader, proposalBody({ source: cited(kind, foreign, RIGHT[kind]) }))).status).toBe(409);
  });

  it("answers the same over MCP", async () => {
    const { f } = await setup();
    f.person("anna@example.org", ["acme"], ["propose"]);
    const client = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email: "anna@example.org" }, { aud: AUD.mcp }) });
    const onForeign = structured(await callTool(client, "propose_rule", proposalBody({ source: cited(kind, foreign, RIGHT[kind]) })));
    const onUnknown = structured(await callTool(client, "propose_rule", proposalBody({ source: cited(kind, unknown, RIGHT[kind]) })));
    expect(onForeign).toEqual(onUnknown);
    expect(onForeign).toMatchObject({ error: "source-unknown" });
  });
});
