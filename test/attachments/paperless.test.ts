import { afterEach, describe, expect, it } from "vitest";
import { paperlessClient, withPaperlessText, type PaperlessClient } from "../../src/attachments/paperless.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { newServiceToken } from "../../src/ops/app.js";
import { accessApp, body, type AppFixture } from "../http/fixture.js";

const SECRETS = { kind: "paperless" as const, apiToken: "paperless-token-value" };
const SERVED = { scopes: new Set(["acme"]), grants: new Set(["service:1"]) };

function request(attachments: SourceRequest["attachments"], scope = "acme"): SourceRequest {
  return SourceRequest.parse({
    scope,
    source: { kind: "mail", id: "mail:<p1@example.org>", title: "Rechnung", occurred_at: "2026-11-03T08:00:00.000Z", sender: null, thread: null, link: null },
    text: "Anbei die Rechnung.",
    attachments,
  });
}

const scan = (external: string | null, text: string | null = null): SourceRequest["attachments"][number] => ({ filename: "scan.pdf", media_type: "application/pdf", size: 10, external, text, text_origin: text === null ? null : "description" });

function fakeFetch(answers: Record<string, () => Response>, calls: { url: string; init: RequestInit }[] = []) {
  return (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const answer = Object.entries(answers).find(([path]) => url.endsWith(path))?.[1];
    return Promise.resolve(answer === undefined ? new Response("", { status: 404 }) : answer());
  };
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the Paperless client", () => {
  it("reads the content of one document, read-only, with the token and without redirects", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = paperlessClient({ base_url: "https://paperless.example.org/" }, SECRETS, fakeFetch({ "/api/documents/42/?fields=content": json({ content: "Rechnung 2026-17 über 1.200 Euro" }) }, calls));
    expect(await client.documentText("42")).toEqual({ ok: true, text: "Rechnung 2026-17 über 1.200 Euro" });
    expect(calls[0]?.url).toBe("https://paperless.example.org/api/documents/42/?fields=content");
    expect(calls[0]?.init).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: "Token paperless-token-value" } });
  });

  it.each([
    ["a missing document", json({}, 404), "not-found"],
    ["a refused token", json({}, 401), "auth-failed"],
    ["a server error", json({}, 502), "unreachable"],
    ["an answer of another shape", json({ content: 7 }), "invalid"],
    ["a document without text", json({ content: "   " }), "empty"],
  ])("names %s as a miss", async (_name, answer, miss) => {
    const client = paperlessClient({ base_url: "https://paperless.example.org" }, SECRETS, fakeFetch({ "/api/documents/42/?fields=content": answer }));
    expect(await client.documentText("42")).toEqual({ ok: false, miss });
  });

  it("treats a network failure as unreachable, never as an error of the request", async () => {
    const client = paperlessClient({ base_url: "https://paperless.example.org" }, SECRETS, () => Promise.reject(new TypeError("fetch failed")));
    expect(await client.documentText("42")).toEqual({ ok: false, miss: "unreachable" });
  });
});

describe("withPaperlessText", () => {
  const client: PaperlessClient = { documentText: (id) => Promise.resolve(id === "42" ? { ok: true, text: "Text aus Paperless" } : { ok: false, miss: "not-found" }) };

  it("fills a named scan as ocr and leaves every other attachment as it came", async () => {
    const misses: string[] = [];
    const filled = await withPaperlessText(request([scan("paperless:42"), scan("paperless:7"), scan("graph:abc"), scan("paperless:42", "eigene Beschreibung")]), { grant: "service:1" }, SERVED, client, (m) => misses.push(m));
    expect(filled.attachments.map((a) => [a.text, a.text_origin])).toEqual([["Text aus Paperless", "ocr"], [null, null], [null, null], ["eigene Beschreibung", "description"]]);
    expect(misses).toEqual(["not-found"]);
  });

  it("asks Paperless for nobody but a configured grant, and for no scope it does not serve", async () => {
    let asked = 0;
    const counting: PaperlessClient = { documentText: () => { asked += 1; return Promise.resolve({ ok: true, text: "geheim" }); } };
    const misses: string[] = [];
    const byPerson = await withPaperlessText(request([scan("paperless:42")]), { grant: "person:2" }, SERVED, counting, (m) => misses.push(m));
    const otherScope = await withPaperlessText(request([scan("paperless:42")], "beta"), { grant: "service:1" }, SERVED, counting, (m) => misses.push(m));
    expect([byPerson.attachments[0]?.text, otherScope.attachments[0]?.text, asked]).toEqual([null, null, 0]);
    expect(misses).toEqual(["grant-not-allowed"]);
  });
});

describe("POST /v1/sources with a mail whose only text is in Paperless (G4)", () => {
  const fixtures: AppFixture[] = [];
  afterEach(() => {
    for (const f of fixtures.splice(0)) f.close();
  });

  async function store(text: string): Promise<{ status: number; body: Record<string, unknown>; f: AppFixture }> {
    const answering: PaperlessClient = { documentText: () => Promise.resolve({ ok: true, text }) };
    const f = await accessApp(["acme"], {
      memory: { attachmentText: (request, caller) => withPaperlessText(request, caller, { scopes: new Set(["acme"]), grants: new Set([caller.grant]) }, answering, () => undefined) },
    });
    fixtures.push(f);
    const token = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes: ["acme"], rights: ["read", "propose"], label: null });
    const payload = {
      scope: "acme",
      source: { kind: "mail", id: "mail:<p2@example.org>", title: null, occurred_at: "2026-11-03T08:00:00.000Z", sender: null, thread: null, link: null },
      attachments: [scan("paperless:42")],
    };
    const response = await f.app.request("/v1/sources", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
    return { status: response.status, body: await body(response), f };
  }

  it("stores it once Paperless gave the text", async () => {
    const stored = await store("Rechnung 2026-117, fällig am 30.11.");
    expect(stored.status).toBe(201);
    expect(stored.f.stores.scopes.open("acme").prepare("SELECT text, text_origin FROM source_attachment").all()).toEqual([{ text: "Rechnung 2026-117, fällig am 30.11.", text_origin: "ocr" }]);
  });

  it("answers 422 mail-no-text when Paperless gives no readable text", async () => {
    const refused = await store("  \n ");
    expect([refused.status, refused.body]).toEqual([422, { error: "mail-no-text", message: "a mail needs text or an attachment with text" }]);
  });
});
