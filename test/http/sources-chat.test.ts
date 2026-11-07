import { afterEach, describe, expect, it } from "vitest";
import { parseEndpoint } from "../../src/graph/ids.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { ProposalSource } from "../../src/domain/proposal-schemas.js";
import { accessApp, type AppFixture } from "./fixture.js";
import { postProposal, proposalBody, serviceBearer } from "./proposal-fixtures.js";

const CHAT = "chat:19:abc-def@thread.v2:1730000000000";
const QUOTE_A = "bei den schwarzen Haken müssen wir";
const QUOTE_B = "immer erst die Lieferzeit abfragen";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});
async function setup(): Promise<{ f: AppFixture; token: string }> {
  const f = await accessApp();
  fixtures.push(f);
  return { f, token: serviceBearer(f).token };
}

const chatRequest = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  scope: "acme",
  source: { kind: "chat", id: CHAT, title: "Chat 2026-03-12", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null },
  segments: [
    ...Array.from({ length: 7 }, (_, i) => ({ start_s: i, speaker: "Anna", text: `Vorrede ${String(i + 1)}` })),
    { start_s: 600, speaker: "Bert", text: QUOTE_A },
    { start_s: 7200, speaker: "Cleo", text: QUOTE_B },
    ...Array.from({ length: 7 }, (_, i) => ({ start_s: 7300 + i, speaker: null, text: `Nachrede ${String(i + 1)}` })),
  ],
  participants: [{ name: "Bert", address: "bert@example.org" }],
  attachments: [],
  ...overrides,
});

const post = (f: AppFixture, token: string, payload: unknown): Response | Promise<Response> =>
  f.app.request("/v1/sources", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
const get = (f: AppFixture, token: string, path: string): Response | Promise<Response> => f.app.request(path, { headers: { authorization: `Bearer ${token}` } });
const chatProposal = (quote: string): Record<string, unknown> => proposalBody({ source: { kind: "chat", id: CHAT, quote, link: null } });

describe("chats (§7)", () => {
  it("POST stores a chat, an identical repeat is 200, GET shows segments and participants", async () => {
    const { f, token } = await setup();
    const first = await post(f, token, chatRequest());
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ created: true, id: CHAT, version: 1 });
    expect((await post(f, token, chatRequest())).status).toBe(200);
    const read = (await (await get(f, token, `/v1/sources/${encodeURIComponent(CHAT)}?scope=acme&include=text`)).json()) as Record<string, unknown>;
    expect(read).toMatchObject({ kind: "chat", segment_count: 16, text_chars: null, version: 1, latest_version: 1, changes: null, participants: [{ name: "Bert", address: "bert@example.org" }] });
    expect((read.segments as unknown[]).length).toBe(16);
  });

  it("the schema: chat needs segments and no text; a mail takes no participants", () => {
    expect(SourceRequest.safeParse(chatRequest()).success).toBe(true);
    expect(SourceRequest.safeParse(chatRequest({ segments: undefined })).success).toBe(false);
    expect(SourceRequest.safeParse(chatRequest({ text: "x" })).success).toBe(false);
    const decreasing = [{ start_s: 5, speaker: null, text: "b" }, { start_s: 1, speaker: null, text: "a" }];
    expect(SourceRequest.safeParse(chatRequest({ segments: decreasing })).success).toBe(false);
    expect(SourceRequest.safeParse(chatRequest({ source: { kind: "chat", id: "chat:nocolon", title: "T", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null } })).success).toBe(false);
    expect(SourceRequest.safeParse(chatRequest({ segments: [{ start_s: 0, speaker: null, text: "\0" }] })).success).toBe(false);
    expect(SourceRequest.safeParse(chatRequest({ participants: [{ name: "\0", address: null }] })).success).toBe(false);
    expect(SourceRequest.safeParse(chatRequest({ participants: [{ name: "A", address: "UPPER@example.org" }] })).success).toBe(false);
    const mail = { scope: "acme", text: "t", attachments: [], source: { kind: "mail", id: "mail:<a@example.org>", title: "T", occurred_at: "2026-03-12T09:00:00Z", sender: null, thread: null, link: null } };
    expect(SourceRequest.safeParse(mail).success).toBe(true);
    expect(SourceRequest.safeParse({ ...mail, participants: [] }).success).toBe(false);
  });

  it("a jamie source and a jamie proposal may have no link; a chat proposal takes no timestamp", () => {
    expect(ProposalSource.safeParse({ kind: "jamie", id: "jamie:m", quote: "x".repeat(20), timestamp_s: 1, link: null }).success).toBe(true);
    expect(ProposalSource.safeParse({ kind: "chat", id: CHAT, quote: "x".repeat(20), link: null }).success).toBe(true);
    expect(ProposalSource.safeParse({ kind: "chat", id: CHAT, quote: "x".repeat(20), link: null, timestamp_s: 1 }).success).toBe(false);
  });

  it("propose: the quote over all segments, across hours; timestamp_s NULL; a check row; an external sender", async () => {
    const { f, token } = await setup();
    await post(f, token, chatRequest());
    const response = await postProposal(f, token, chatProposal(`${QUOTE_A} ${QUOTE_B}`));
    expect(response.status).toBe(201);
    const { ref } = (await response.json()) as { ref: string };
    const id = /^rule\/(.+)@\d+$/.exec(ref)?.[1] ?? "";
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT timestamp_s, source_id FROM rule_version WHERE rule_id = ? AND version = 1").get(id)).toEqual({ timestamp_s: null, source_id: CHAT });
    expect(db.prepare("SELECT rule_version, source_id, source_version, outcome FROM rule_source_check WHERE rule_id = ?").all(id)).toEqual([{ rule_version: 1, source_id: CHAT, source_version: 1, outcome: "proposed" }]);
    expect(db.prepare("SELECT sender, sender_basis FROM classification WHERE rule_id = ?").get(id)).toEqual({ sender: "external", sender_basis: "sender-chat" });
    expect((await postProposal(f, token, chatProposal("dieser Satz steht nirgends im ganzen Chat"))).status).toBe(422);
  });

  it("bundle and provenance: kind chat, the span with its context, the approval page reads it", async () => {
    const { f, token } = await setup();
    await post(f, token, chatRequest());
    const { ref } = (await (await postProposal(f, token, chatProposal(`${QUOTE_A} ${QUOTE_B}`))).json()) as { ref: string };
    const id = /^rule\/(.+)@\d+$/.exec(ref)?.[1] ?? "";
    const rule = (await (await get(f, token, `/v1/rules/${id}`)).json()) as { bundle: { head: { source: { kind: string; timestamp: string | null } }; groups: { kind: string; entries: { kind: string }[] }[]; line: string } };
    expect(rule.bundle.head.source).toMatchObject({ kind: "chat", timestamp: null });
    expect(rule.bundle.groups.find((g) => g.kind === "source")?.entries[0]?.kind).toBe("chat");
    expect(rule.bundle.line).toContain("1 chat");
    const provenance = (await (await get(f, token, `/v1/provenance/${id}`)).json()) as { source: Record<string, unknown>; segments: { n: number }[]; excerpt: string; timestamp_s: number | null };
    expect(provenance.source).toMatchObject({ kind: "chat", version: 1, current_version: 1, quote_state: "found" });
    expect(provenance.timestamp_s).toBeNull();
    expect(provenance.segments.map((s) => s.n)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(provenance.excerpt).toContain(`Bert: ${QUOTE_A}`);
    expect(provenance.excerpt).not.toContain("Vorrede 2");
  });

  it("link ends and the link list accept a chat source", async () => {
    const { f, token } = await setup();
    await post(f, token, chatRequest());
    expect(parseEndpoint(`source/${CHAT}`)).toEqual({ kind: "source", ref: `source/${CHAT}`, sourceId: CHAT });
    expect(parseEndpoint(`attachment/${CHAT}#1`)).toEqual({ kind: "attachment", ref: `attachment/${CHAT}#1`, sourceId: CHAT, n: 1 });
    const { ref } = (await (await postProposal(f, token, chatProposal(`${QUOTE_A} ${QUOTE_B}`))).json()) as { ref: string };
    const listed = await get(f, token, `/v1/links?scope=acme&ref=${encodeURIComponent(`source/${CHAT}`)}`);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain(ref.slice(0, ref.indexOf("@")));
  });
});
