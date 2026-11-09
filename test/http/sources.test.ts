import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Right } from "../../src/db/ops-store.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { canonicalSegments } from "../../src/domain/sources.js";
import { SOURCE_CONFLICT_MESSAGE } from "../../src/http/routes/sources.js";
import { newServiceToken } from "../../src/ops/app.js";
import { NOW } from "../support/db.js";
import { jamieRequest, mailRequest } from "../domain/sources-fixtures.js";
import { accessApp, AUD, body, type AppFixture } from "./fixture.js";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
});

async function setup(): Promise<AppFixture> {
  const f = await accessApp();
  fixtures.push(f);
  return f;
}

function bearer(f: AppFixture, scopes: string[] = ["acme"], rights: Right[] = ["read", "propose"]): { token: string; grant: string } {
  const token = newServiceToken();
  const grant = f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes, rights, label: null });
  return { token, grant: grant.id };
}

function post(f: AppFixture, token: string, payload: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(
    f.app.request("/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    }),
  );
}

const CONFLICT = { error: "source-conflict", message: SOURCE_CONFLICT_MESSAGE };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

describe("POST /v1/sources", () => {
  it("stores a mail with a readable and an unreadable attachment", async () => {
    const f = await setup();
    const { token, grant } = bearer(f);
    const request = mailRequest();
    const response = await post(f, token, request);
    expect(response.status).toBe(201);
    expect(await body(response)).toEqual({ created: true, id: "mail:<abc@example.org>", version: 1 });

    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT * FROM source").all()).toEqual([
      {
        id: "mail:<abc@example.org>",
        kind: "mail",
        title: "Lieferzeit Haken",
        occurred_at: "2026-03-12T09:00:00Z",
        sender: "einkauf@example.org",
        thread: "mail:<root@example.org>",
        link: null,
        excerpt: request.text,
        fulltext_sha256: sha256(String(request.text)),
        fetched_at: NOW.toISOString(),
        feeder: grant,
      },
    ]);
    expect(db.prepare("SELECT n, filename, size, external, text, text_origin FROM source_attachment ORDER BY n").all()).toEqual([
      { n: 1, filename: "liste.pdf", size: 1024, external: "paperless:12", text: "Preisliste", text_origin: "ocr" },
      { n: 2, filename: "foto.heic", size: null, external: null, text: null, text_origin: "none" },
    ]);
    expect(db.prepare("SELECT count(*) AS n FROM source_segment").get()).toEqual({ n: 0 });
  });

  it("stores a jamie source with its segments", async () => {
    const f = await setup();
    const { token } = bearer(f);
    const request = jamieRequest();
    const response = await post(f, token, request);
    expect(response.status).toBe(201);
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT kind, excerpt, thread, link, fulltext_sha256 FROM source").get()).toEqual({
      kind: "jamie",
      excerpt: null,
      thread: null,
      link: "https://jamie.example/m-42",
      fulltext_sha256: sha256(canonicalSegments(SourceRequest.parse(request).segments ?? [])),
    });
    expect(db.prepare("SELECT n, start_s, speaker, text FROM source_segment ORDER BY n").all()).toEqual([
      { n: 1, start_s: 0, speaker: "Anna", text: "Guten Morgen." },
      { n: 2, start_s: 118, speaker: "Bob", text: "Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen." },
      { n: 3, start_s: 118, speaker: null, text: "Ja." },
    ]);
  });

  it("answers 200 created:false to an identical repeat and makes a later attachment a new version (D123)", async () => {
    const f = await setup();
    const { token } = bearer(f);
    const first = mailRequest();
    expect((await post(f, token, first)).status).toBe(201);
    const db = f.stores.scopes.open("acme");
    const before = db.prepare("SELECT * FROM source").all();

    const same = await post(f, token, first);
    expect(same.status).toBe(200);
    expect(await body(same)).toEqual({ created: false, id: "mail:<abc@example.org>", version: 1 });

    const attachments = first.attachments as Record<string, unknown>[];
    const extended = mailRequest({
      attachments: [
        ...attachments,
        { filename: "neu.txt", media_type: "text/plain", size: 3, external: null, text: "neu", text_origin: "description" },
      ],
    });
    const repeat = await post(f, token, extended);
    expect(repeat.status).toBe(201);
    expect(await body(repeat)).toEqual({ created: true, id: "mail:<abc@example.org>", version: 2 });
    expect(db.prepare("SELECT * FROM source").all()).toEqual(before);
    expect(db.prepare("SELECT n, filename FROM source_attachment ORDER BY n").all()).toEqual([
      { n: 1, filename: "liste.pdf" },
      { n: 2, filename: "foto.heic" },
    ]);
    expect(db.prepare("SELECT operation, outcome FROM search_log ORDER BY outcome DESC").all()).toEqual([
      { operation: "store_source", outcome: 201 },
      { operation: "store_source", outcome: 201 },
      { operation: "store_source", outcome: 200 },
    ]);
  });

  it("links a later attachment with the same Paperless id to the earliest one (same_as, code)", async () => {
    const f = await setup();
    const { token } = bearer(f);
    expect((await post(f, token, mailRequest())).status).toBe(201);
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT count(*) AS n FROM link").get()).toEqual({ n: 0 });
    const second = mailRequest({ source: { ...(mailRequest().source as object), id: "mail:<second@example.org>" } });
    expect((await post(f, token, second)).status).toBe(201);
    expect(db.prepare("SELECT from_ref, to_ref, type, origin, created_by, evidence FROM link").all()).toEqual([
      {
        from_ref: "attachment/mail:<second@example.org>#1",
        to_ref: "attachment/mail:<abc@example.org>#1",
        type: "same_as",
        origin: "deterministic",
        created_by: "code",
        evidence: "paperless:12",
      },
    ]);
    expect((await post(f, token, second)).status).toBe(200);
    expect(db.prepare("SELECT count(*) AS n FROM link").get()).toEqual({ n: 1 });
  });

  it("answers a repeat call from another grant from its lane: nothing reaches the stored source", async () => {
    const f = await setup();
    const first = bearer(f);
    const second = bearer(f);
    expect((await post(f, first.token, mailRequest())).status).toBe(201);
    const extra = { filename: "x.txt", media_type: "text/plain", size: 1, external: null, text: null, text_origin: null };
    const response = await post(f, second.token, mailRequest({ attachments: [...(mailRequest().attachments as object[]), extra] }));
    expect(response.status).toBe(201);
    expect(await body(response)).toEqual({ created: true, id: "mail:<abc@example.org>", version: 1 });
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT count(*) AS n FROM source_attachment").get()).toEqual({ n: 2 });
    expect(db.prepare("SELECT count(*) AS n FROM source_version").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT outcome, grant_id FROM search_log WHERE grant_id = ?").all(second.grant)).toEqual([
      { outcome: 201, grant_id: second.grant },
    ]);
  });

  it.each([
    ["title", { title: "Changed title" }, {}, ["metadata"]],
    ["occurred_at", { occurred_at: "2026-03-13T09:00:00Z" }, {}, ["metadata"]],
    ["sender", { sender: "other@example.org" }, {}, ["metadata"]],
    ["link", { link: "https://mail.example.org/other" }, {}, ["metadata"]],
    ["text", {}, { text: "Entirely different text that must not replace the stored one." }, ["text"]],
  ])("makes a repeat call that changes %s a new version and leaves version 1 alone", async (_field, sourceChange, requestChange, changes) => {
    const f = await setup();
    const { token } = bearer(f);
    const first = mailRequest();
    expect((await post(f, token, first)).status).toBe(201);
    const db = f.stores.scopes.open("acme");
    const before = db.prepare("SELECT * FROM source").all();
    const response = await post(f, token, mailRequest({ source: { ...(first.source as object), ...sourceChange }, ...requestChange }));
    expect(response.status).toBe(201);
    expect(await body(response)).toEqual({ created: true, id: "mail:<abc@example.org>", version: 2 });
    expect(db.prepare("SELECT * FROM source").all()).toEqual(before);
    expect(db.prepare("SELECT version, changes FROM source_version").all()).toEqual([{ version: 2, changes: JSON.stringify(changes) }]);
  });

  it("makes a changed transcript a new version; the old segments stay", async () => {
    const f = await setup();
    const { token } = bearer(f);
    expect((await post(f, token, jamieRequest())).status).toBe(201);
    const response = await post(f, token, jamieRequest({ segments: [{ start_s: 0, speaker: null, text: "Anders." }] }));
    expect(response.status).toBe(201);
    const db = f.stores.scopes.open("acme");
    expect(db.prepare("SELECT count(*) AS n FROM source_segment").get()).toEqual({ n: 3 });
    expect(db.prepare("SELECT text FROM current_source_segment").all()).toEqual([{ text: "Anders." }]);
  });

  it("makes attachments that differ by position or are missing a new version; version 1 keeps its list", async () => {
    const f = await setup();
    const { token } = bearer(f);
    const first = mailRequest();
    expect((await post(f, token, first)).status).toBe(201);
    const [a, b] = first.attachments as Record<string, unknown>[];
    let version = 1;
    for (const attachments of [[b, a], [{ ...a, filename: "renamed.pdf" }, b], [a]]) {
      version += 1;
      const response = await post(f, token, mailRequest({ attachments }));
      expect(response.status).toBe(201);
      expect(await body(response)).toEqual({ created: true, id: "mail:<abc@example.org>", version });
    }
    expect(f.stores.scopes.open("acme").prepare("SELECT n, filename FROM source_attachment ORDER BY n").all()).toEqual([
      { n: 1, filename: "liste.pdf" },
      { n: 2, filename: "foto.heic" },
    ]);
  });

  it("answers 409 when a repeat changes the thread, and every conflict byte-identically", async () => {
    const f = await setup();
    const owner = bearer(f);
    const other = bearer(f);
    const first = mailRequest();
    const moved = mailRequest({ source: { ...(first.source as object), thread: null } });
    expect((await post(f, owner.token, first)).status).toBe(201);
    expect((await post(f, other.token, first)).status).toBe(201);
    const db = f.stores.scopes.open("acme");
    const before = db.prepare("SELECT * FROM source").all();
    const responses = [await post(f, owner.token, moved), await post(f, other.token, moved)];
    const texts = await Promise.all(responses.map((r) => r.text()));
    expect(responses.map((r) => r.status)).toEqual([409, 409]);
    expect(new Set(texts).size).toBe(1);
    expect(JSON.parse(texts[0] ?? "")).toEqual(CONFLICT);
    for (const secret of ["abc@example.org", "root@example.org", owner.grant, other.grant, "Lieferzeit", "einkauf", "liste.pdf", "feeder"]) {
      expect(texts[0]).not.toContain(secret);
    }
    expect(db.prepare("SELECT * FROM source").all()).toEqual(before);
    const reasons = f.logs.filter((l) => l.includes('"event":"source-conflict"')).map((l) => (JSON.parse(l) as { reason: string }).reason);
    expect(reasons).toEqual(["thread-differs", "thread-differs"]);
    expect(f.logs.join("")).not.toContain("abc@example.org");
  });

  it("keeps sources per scope", async () => {
    const f = await setup();
    const { token } = bearer(f, ["acme", "beta"]);
    expect((await post(f, token, mailRequest())).status).toBe(201);
    expect((await post(f, token, mailRequest({ scope: "beta" }))).status).toBe(201);
  });

  it("accepts a person JWT on the API channel", async () => {
    const f = await setup();
    const grant = f.person("anna@example.org");
    const jwt = await f.sign({ email: "anna@example.org" }, { aud: AUD.api });
    const response = await f.app.request("/v1/sources", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" },
      body: JSON.stringify(jamieRequest()),
    });
    expect(response.status).toBe(201);
    expect(f.stores.scopes.open("acme").prepare("SELECT feeder FROM source").get()).toEqual({ feeder: grant.id });
  });

  it("answers scope-not-allowed identically for an existing and a missing scope", async () => {
    const f = await setup();
    const { token } = bearer(f);
    const existing = await post(f, token, mailRequest({ scope: "beta" }));
    const missing = await post(f, token, mailRequest({ scope: "nowhere" }));
    expect(existing.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(await body(existing)).toEqual({ error: "scope-not-allowed" });
    expect(await body(missing)).toEqual({ error: "scope-not-allowed" });
    expect(f.stores.scopes.open("beta").prepare("SELECT count(*) AS n FROM source").get()).toEqual({ n: 0 });
  });

  it("needs the propose right", async () => {
    const f = await setup();
    const { token } = bearer(f, ["acme"], ["read"]);
    const response = await post(f, token, mailRequest());
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "channel-not-allowed" });
  });

  it("answers 400 validation-failed with issues", async () => {
    const f = await setup();
    const { token } = bearer(f);
    const invalid = await post(f, token, mailRequest({ text: "" }));
    expect(invalid.status).toBe(400);
    const json = await body(invalid);
    expect(json.error).toBe("validation-failed");
    expect(json.issues).toEqual([expect.objectContaining({ path: ["text"] })]);
    const malformed = await post(f, token, "{not json");
    expect(malformed.status).toBe(400);
    expect(await body(malformed)).toMatchObject({ error: "validation-failed" });
  });

  describe("a mail without text or subject (G4)", () => {
    const PDF = { filename: "angebot.pdf", media_type: "application/pdf", size: 2048, external: null };
    const NO_TEXT = { error: "mail-no-text", message: "a mail needs text or an attachment with text" };

    it("stores a mail whose only text is in an attachment, and one without subject", async () => {
      const f = await setup();
      const { token } = bearer(f);
      const attachmentOnly = mailRequest({ text: undefined, attachments: [{ ...PDF, text: "Angebot 4711, gültig bis Mai", text_origin: "text-layer" }] });
      expect((await post(f, token, attachmentOnly)).status).toBe(201);
      const untitled = mailRequest({ source: { ...(mailRequest().source as object), id: "mail:<ohne-betreff@example.org>", title: null } });
      expect((await post(f, token, untitled)).status).toBe(201);
      const rows = f.stores.scopes.open("acme").prepare("SELECT id, title, excerpt FROM source ORDER BY id").all();
      expect(rows).toEqual([
        { id: "mail:<abc@example.org>", title: "Lieferzeit Haken", excerpt: "" },
        { id: "mail:<ohne-betreff@example.org>", title: null, excerpt: mailRequest().text },
      ]);
    });

    it.each([
      ["an attachment of spaces only", { text: undefined, attachments: [{ ...PDF, text: "  \n\t", text_origin: "ocr" }] }],
      ["neither text nor attachment text", { text: undefined, attachments: [{ ...PDF, text: null, text_origin: null }] }],
      ["a text of spaces only", { text: " \r\n ", attachments: [] }],
    ])("answers 422 mail-no-text for %s, without a field value, and stores nothing", async (_name, overrides) => {
      const f = await setup();
      const { token } = bearer(f);
      const response = await post(f, token, mailRequest(overrides));
      expect(response.status).toBe(422);
      expect(await body(response)).toEqual(NO_TEXT);
      expect(f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM source").get()).toEqual({ n: 0 });
    });

    it("answers 403 before the rule on text for a caller without the right", async () => {
      const f = await setup();
      const { token } = bearer(f, ["acme"], ["read"]);
      const response = await post(f, token, mailRequest({ text: undefined, attachments: [] }));
      expect(response.status).toBe(403);
      expect(await body(response)).toEqual({ error: "channel-not-allowed" });
    });
  });

  it("answers 503 scope-locked for a locked scope", async () => {
    const f = await setup();
    const { token } = bearer(f);
    f.stores.ops.raiseVersionCount("acme", 3);
    const response = await post(f, token, mailRequest());
    expect(response.status).toBe(503);
    expect(await body(response)).toEqual({ error: "scope-locked" });
  });

  it("accepts up to 10 MiB and answers 413 above", async () => {
    const f = await setup();
    const { token } = bearer(f);
    const large = await post(f, token, mailRequest({ text: "x".repeat(300 * 1024) }));
    expect(large.status).toBe(201);
    const tooLarge = await post(f, token, mailRequest({ text: "x".repeat(10 * 1024 * 1024) }));
    expect(tooLarge.status).toBe(413);
    expect(await body(tooLarge)).toEqual({ error: "payload-too-large" });
  });

  it("answers 401 without credentials before reading the body", async () => {
    const f = await setup();
    const response = await f.app.request("/v1/sources", { method: "POST", body: "x".repeat(11 * 1024 * 1024) });
    expect(response.status).toBe(401);
  });
});
