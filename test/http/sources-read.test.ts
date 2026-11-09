import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { SourceOut } from "../../src/domain/source-schemas.js";
import { newServiceToken } from "../../src/ops/app.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, body, type AppFixture } from "./fixture.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function setup(): Promise<AppFixture> {
  const f = await accessApp();
  fixtures.push(f);
  return f;
}

function bearer(f: AppFixture, scopes: string[] = ["acme"], rights: Right[] = ["read", "propose"]): string {
  const token = newServiceToken();
  f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes, rights, label: null });
  return token;
}

async function store(f: AppFixture, token: string, payload: unknown): Promise<void> {
  const response = await f.app.request("/v1/sources", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(201);
}

function get(f: AppFixture, token: string, id: string, query: string): Promise<Response> {
  return Promise.resolve(
    f.app.request(`/v1/sources/${encodeURIComponent(id)}?${query}`, { headers: { authorization: `Bearer ${token}` } }),
  );
}

const MAIL = "mail:<abc@example.org>";
const JAMIE = "jamie:m-42";
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const MAIL_TEXT = mailRequest().text as string;

async function headersAndBody(response: Response): Promise<{ status: number; headers: [string, string][]; text: string }> {
  return { status: response.status, headers: [...response.headers.entries()].sort(), text: await response.text() };
}

describe("GET /v1/sources/:id (6.2a, D92)", () => {
  it("answers metadata, hash and the attachment list without content by default", async () => {
    const f = await setup();
    const token = bearer(f);
    await store(f, token, mailRequest());
    const response = await get(f, token, MAIL, "scope=acme");
    expect(response.status).toBe(200);
    const json = await body(response);
    expect(SourceOut.parse(json)).toEqual(json);
    expect(json).toEqual({
      id: MAIL,
      scope: "acme",
      kind: "mail",
      version: 1,
      latest_version: 1,
      changes: null,
      title: "Lieferzeit Haken",
      occurred_at: "2026-03-12T09:00:00Z",
      sender: "einkauf@example.org",
      thread: "mail:<root@example.org>",
      link: null,
      fulltext_sha256: sha256(MAIL_TEXT),
      fetched_at: expect.any(String) as unknown,
      text_chars: MAIL_TEXT.length,
      segment_count: null,
      attachments: [
        { ref: `attachment/${MAIL}#1`, n: 1, filename: "liste.pdf", media_type: "application/pdf", size: 1024, external: "paperless:12", text_origin: "ocr" },
        { ref: `attachment/${MAIL}#2`, n: 2, filename: "foto.heic", media_type: "image/heic", size: null, external: null, text_origin: "none" },
      ],
    });
    expect(json).not.toHaveProperty("feeder");
  });

  it("adds the mail text with include=text and the attachment texts with include=attachments", async () => {
    const f = await setup();
    const token = bearer(f);
    await store(f, token, mailRequest());
    const text = await body(await get(f, token, MAIL, "scope=acme&include=text"));
    expect(text.text).toBe(MAIL_TEXT);
    expect((text.attachments as Record<string, unknown>[]).every((a) => !("text" in a))).toBe(true);

    const attachments = await body(await get(f, token, MAIL, "scope=acme&include=attachments"));
    expect(attachments).not.toHaveProperty("text");
    expect((attachments.attachments as { text: unknown }[]).map((a) => a.text)).toEqual(["Preisliste", null]);

    const both = await body(await get(f, token, MAIL, "scope=acme&include=attachments,text"));
    expect(SourceOut.parse(both)).toEqual(both);
    expect(both.text).toBe(MAIL_TEXT);
    expect((both.attachments as { text: unknown }[]).map((a) => a.text)).toEqual(["Preisliste", null]);
  });

  it("answers a mail without text and subject alike from the stored source and from a lane copy: text \"\", 0 chars (D412)", async () => {
    const f = await setup();
    const own = bearer(f);
    const other = bearer(f);
    const attachment = { filename: "scan.pdf", media_type: "application/pdf", size: 10, external: null, text: "Rechnung", text_origin: "ocr" };
    const request = mailRequest({ text: undefined, attachments: [attachment], source: { ...(mailRequest().source as object), title: null } });
    await store(f, own, request);
    await store(f, other, request);
    for (const token of [own, other]) {
      const read = await body(await get(f, token, MAIL, "scope=acme&include=text,attachments"));
      expect(SourceOut.parse(read)).toEqual(read);
      expect(read).toMatchObject({ title: null, text: "", text_chars: 0, fulltext_sha256: sha256("") });
      expect((read.attachments as { text: unknown }[]).map((a) => a.text)).toEqual(["Rechnung"]);
    }
  });

  it("answers a jamie source with its segment count and the segments only with include=text", async () => {
    const f = await setup();
    const token = bearer(f);
    await store(f, token, jamieRequest());
    const plain = await body(await get(f, token, JAMIE, "scope=acme"));
    expect(plain).toMatchObject({ kind: "jamie", text_chars: null, segment_count: 3, attachments: [] });
    expect(plain).not.toHaveProperty("segments");
    const withText = await body(await get(f, token, JAMIE, "scope=acme&include=text"));
    expect(SourceOut.parse(withText)).toEqual(withText);
    expect(withText.segments).toEqual(jamieRequest().segments);
    expect(withText).not.toHaveProperty("text");
  });

  it("answers an unknown id, another grant's id and an id of another scope with the same 404", async () => {
    const f = await setup();
    const own = bearer(f, ["acme", "beta"]);
    const other = bearer(f, ["acme", "beta"]);
    await store(f, own, mailRequest());
    await store(f, other, jamieRequest());
    await store(f, own, mailRequest({ scope: "beta", source: { ...(mailRequest().source as object), id: "mail:<beta@example.org>" } }));

    const unknown = await headersAndBody(await get(f, own, "mail:<missing@example.org>", "scope=acme"));
    const foreign = await headersAndBody(await get(f, own, JAMIE, "scope=acme"));
    const otherScope = await headersAndBody(await get(f, own, "mail:<beta@example.org>", "scope=acme"));
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.text)).toEqual({ error: "not-found" });
    expect(foreign).toEqual(unknown);
    expect(otherScope).toEqual(unknown);
    expect((await get(f, own, "mail:<beta@example.org>", "scope=beta")).status).toBe(200);
  });

  it("writes a search_log row per read, with the ref only when found, and no process log line", async () => {
    const f = await setup();
    const token = bearer(f);
    await store(f, token, mailRequest());
    await get(f, token, MAIL, "scope=acme&include=text");
    await get(f, token, "mail:<missing@example.org>", "scope=acme");
    const logged = f.stores.scopes.open("acme")
      .prepare("SELECT channel, outcome, cross_scope, refs, terms, input_sha256 FROM search_log WHERE operation = 'read_source' ORDER BY rowid")
      .all();
    const common = { channel: "api", cross_scope: 0, terms: null, input_sha256: null };
    expect(logged).toEqual([
      { ...common, outcome: 200, refs: JSON.stringify([`source/${MAIL}`]) },
      { ...common, outcome: 404, refs: "[]" },
    ]);
    expect(f.logs.filter((l) => l.includes("source-read"))).toEqual([]);
  });

  it("answers 403 scope-not-allowed for a scope outside the grant, existing or not", async () => {
    const f = await setup();
    const token = bearer(f);
    await store(f, token, mailRequest());
    const existing = await get(f, token, MAIL, "scope=beta");
    const missing = await get(f, token, MAIL, "scope=nowhere");
    expect(existing.status).toBe(403);
    expect(await body(existing)).toEqual({ error: "scope-not-allowed" });
    expect(missing.status).toBe(403);
    expect(await body(missing)).toEqual({ error: "scope-not-allowed" });
  });

  it("needs the propose right", async () => {
    const f = await setup();
    const token = bearer(f, ["acme"], ["read"]);
    const response = await get(f, token, MAIL, "scope=acme");
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "channel-not-allowed" });
  });

  it("answers 400 validation-failed for a missing scope, an unknown or repeated include and an unknown query key", async () => {
    const f = await setup();
    const token = bearer(f);
    for (const query of ["", "scope=acme&include=excerpt", "scope=acme&include=text,text", "scope=acme&include=", "scope=acme&feeder=x"]) {
      const response = await get(f, token, MAIL, query);
      expect(response.status, query).toBe(400);
      expect(await body(response), query).toMatchObject({ error: "validation-failed" });
    }
  });

  it("answers 401 without credentials", async () => {
    const f = await setup();
    const response = await f.app.request(`/v1/sources/${encodeURIComponent(MAIL)}?scope=acme`);
    expect(response.status).toBe(401);
  });

  it("leaves the body limits alone: 10 MiB on POST /v1/sources, 256 KiB below it", async () => {
    const f = await setup();
    const token = bearer(f);
    await store(f, token, mailRequest({ text: "x".repeat(300 * 1024) }));
    const below = await f.app.request(`/v1/sources/${encodeURIComponent(MAIL)}?scope=acme`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "x".repeat(300 * 1024),
    });
    expect(below.status).toBe(413);
    expect(await body(below)).toEqual({ error: "payload-too-large" });
  });
});
