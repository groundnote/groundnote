import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { IngestConnectorConfig } from "../../../src/config/memory/connectors.js";
import { ForeignDocument, type DocumentChange, type IngestConnector } from "../../../src/contracts/connector.js";
import { NOTION_VERSION } from "../../../src/connectors/notion/client.js";
import { isVerificationRequest, notionConnector, type NotionConnectorOptions } from "../../../src/connectors/notion/connector.js";
import { splitText } from "../../../src/connectors/notion/document.js";
import { FakeNotion, TOKEN } from "../../memory/sources/fake-notion.js";

const P1 = "a1000000-0000-4000-8000-000000000001";
const P2 = "a1000000-0000-4000-8000-000000000002";
const P3 = "a1000000-0000-4000-8000-000000000003";
const P4 = "a1000000-0000-4000-8000-000000000004";
const R1 = "b2000000-0000-4000-8000-000000000001";
const R2 = "b2000000-0000-4000-8000-000000000002";
const DS1 = "d4000000-0000-4000-8000-000000000001";
const SECRET = "secret_invented_webhook_token";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ALLOWED: [string, RegExp][] = [
  ["POST", /^\/v1\/search$/],
  ["POST", new RegExp(`^/v1/data_sources/${UUID}/query$`)],
  ["GET", new RegExp(`^/v1/pages/${UUID}$`)],
  ["GET", new RegExp(`^/v1/blocks/${UUID}/children$`)],
  ["GET", new RegExp(`^/v1/users/${UUID}$`)],
  ["GET", new RegExp(`^/v1/databases/${UUID}$`)],
];

function config(roots: string[]): IngestConnectorConfig {
  return {
    id: "acme-notion",
    kind: "ingest",
    system: "notion",
    scope: "acme",
    roots,
    extract: true,
    poll_minutes: 60,
    token_env: "GROUNDNOTE_CONNECTOR_NOTION_ACME",
    mcp: null,
  };
}

function connector(fake: FakeNotion, roots: string[], opts: NotionConnectorOptions = {}): IngestConnector {
  return notionConnector(config(roots), { fetch: fake.fetch, now: fake.now, token: TOKEN }, { sleep: fake.sleep, webhookSecret: SECRET, ...opts });
}

async function collect(changes: AsyncIterable<DocumentChange>): Promise<DocumentChange[]> {
  const out: DocumentChange[] = [];
  for await (const change of changes) out.push(change);
  return out;
}

/**
 * `got` holds every change of `expected` in order (no gap). Anything else in it is a repeat of a change
 * already given, edited within a minute of the newest one given: Notion keeps `last_edited_time` to the
 * minute, so the connector reads the last minute again, and the runtime finds the repeat unchanged.
 */
function expectNoGap(got: DocumentChange[], expected: DocumentChange[], given: DocumentChange[]): void {
  const newest = Math.max(...given.map((x) => Date.parse(x.edited_at)));
  let next = 0;
  for (const change of got) {
    if (next < expected.length && change.ref === expected[next]?.ref && change.edited_at === expected[next]?.edited_at) {
      next += 1;
      continue;
    }
    expect(given.some((x) => x.ref === change.ref && x.edited_at === change.edited_at), `unexpected ${change.ref}`).toBe(true);
    expect(Date.parse(change.edited_at)).toBeGreaterThanOrEqual(newest - 60_000);
  }
  expect(next).toBe(expected.length);
}

async function document(c: IngestConnector, ref: string): Promise<ForeignDocument> {
  const doc = await c.fetch(ref);
  if ("gone" in doc) throw new Error(`${ref} is gone`);
  return doc;
}

describe("notionConnector.changes", () => {
  it.each([
    ["workspace", [P1, P2, R1, R2]],
    [`page:${P1}`, [P1, P2, R1, R2]],
    [`data_source:${DS1}`, [R1, R2]],
  ])("reads root %s in full on the first pass, oldest first with ties by id", async (root, expected) => {
    const fake = new FakeNotion();
    const changes = await collect(connector(fake, [root]).changes(null));
    expect(changes.map((c) => c.ref)).toEqual(expected);
    expect(changes.map((c) => c.edited_at)).toEqual([...changes.map((c) => c.edited_at)].sort());
    for (const change of changes) expect(JSON.parse(change.next_cursor)).toEqual({ [root]: { t: change.edited_at, id: change.ref } });
  });

  it("continues after any stored cursor without a gap; it repeats only pages of the last minute it already gave", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace", `data_source:${DS1}`]);
    const all = await collect(c.changes(null));
    expect(all.map((x) => x.ref)).toEqual([P1, P2, R1, R2, R1, R2]);
    for (let i = 0; i < all.length; i++) {
      const rest = await collect(c.changes(all[i]?.next_cursor ?? null));
      expectNoGap(rest, all.slice(i + 1), all.slice(0, i + 1));
    }
    const last = await collect(c.changes(all.at(-1)?.next_cursor ?? null));
    expectNoGap(last, [], all);
  });

  it("finds a later edit and a page edited in the same minute as the cursor with a higher id", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace"]);
    const before = await collect(c.changes(null));
    const last = before.at(-1)?.next_cursor ?? null;
    fake.edit(P1, "2026-03-12T12:00:00.000Z");
    const twin = structuredClone(fake.world.pages[R2]);
    if (twin === undefined) throw new Error("fixture lost R2");
    fake.world.pages["b2000000-0000-4000-8000-000000000009"] = { ...twin, id: "b2000000-0000-4000-8000-000000000009" };
    fake.world.shared.push("b2000000-0000-4000-8000-000000000009");
    const next = await collect(c.changes(last));
    const twinChange = next.find((x) => x.ref === "b2000000-0000-4000-8000-000000000009");
    const p1Change = next.find((x) => x.ref === P1 && x.edited_at === "2026-03-12T12:00:00.000Z");
    if (twinChange === undefined || p1Change === undefined) throw new Error(`missed a change: ${JSON.stringify(next.map((x) => x.ref))}`);
    expectNoGap(next, [twinChange, p1Change], before);
  });

  it("stops the search once it reaches pages older than the cursor", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace"]);
    const cursor = JSON.stringify({ workspace: { t: "2026-03-12T11:30:00.000Z", id: R2 } });
    expect(await collect(c.changes(cursor))).toEqual([]);
    expect(fake.calls.filter((call) => call.url.pathname === "/v1/search")).toHaveLength(1);
  });

  it("refuses a cursor it did not write", async () => {
    const c = connector(new FakeNotion(), ["workspace"]);
    await expect(collect(c.changes("not json"))).rejects.toThrow("cursor-invalid");
    await expect(collect(c.changes('{"workspace":{"t":"gestern","id":"x"}}'))).rejects.toThrow("cursor-invalid");
  });
});

describe("notionConnector writes nothing (§7)", () => {
  it("sends POST only to the two reads Notion offers as POST: search and a data source query", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace", `data_source:${DS1}`, `page:${P1}`]);
    for (const change of await collect(c.changes(null))) await c.fetch(change.ref);
    const writes = fake.calls.filter((call) => call.method !== "GET").map((call) => `${call.method} ${call.url.pathname.replace(/[0-9a-f-]{36}/, "<id>")}`);
    expect(writes.length).toBeGreaterThan(0);
    expect([...new Set(writes)].sort()).toEqual(["POST /v1/data_sources/<id>/query", "POST /v1/search"]);
  });
});

describe("notionConnector.fetch", () => {
  it("reads a page named by an event only under a configured root (package sources)", async () => {
    const byRows = connector(new FakeNotion(), [`data_source:${DS1}`]);
    expect("gone" in (await byRows.fetch(R1))).toBe(false);
    expect(await byRows.fetch(P1)).toEqual({ gone: true });
    expect(await byRows.fetch(P2)).toEqual({ gone: true });
    const byTree = connector(new FakeNotion(), [`page:${P1.toUpperCase()}`]);
    for (const ref of [P1, P2, R1]) expect("gone" in (await byTree.fetch(ref)), ref).toBe(false);
    const byOther = connector(new FakeNotion(), ["page:a1000000-0000-4000-8000-000000000003"]);
    for (const ref of [P1, P2, R1]) expect(await byOther.fetch(ref), ref).toEqual({ gone: true });
  });

  it("places a page in a toggle under its page through the block, in a pass and from an event", async () => {
    const fake = new FakeNotion();
    const inToggle = "a1000000-0000-4000-8000-000000000009";
    const twin = structuredClone(fake.world.pages[P2]);
    if (twin === undefined) throw new Error("fixture lost P2");
    fake.world.pages[inToggle] = { ...twin, id: inToggle, parent: { type: "block_id", block_id: "f6000000-0000-4000-8000-000000000008" } };
    fake.world.blocks["f6000000-0000-4000-8000-000000000008"]?.push({ object: "block", id: inToggle, type: "child_page", has_children: false, child_page: { title: "Im Toggle" } });
    const byTree = connector(fake, [`page:${P1}`]);
    expect((await collect(byTree.changes(null))).map((x) => x.ref)).toContain(inToggle);
    expect("gone" in (await byTree.fetch(inToggle))).toBe(false);
    expect(await connector(fake, [`data_source:${DS1}`]).fetch(inToggle)).toEqual({ gone: true });
  });

  it("reads a page into segments with heading paths, attachments and authors", async () => {
    const doc = await document(connector(new FakeNotion(), ["workspace"]), P1.toUpperCase().replace(/-/g, ""));
    expect(ForeignDocument.safeParse(doc).success).toBe(true);
    expect(doc).toMatchObject({
      id: `notion:${P1}`,
      title: "Protokoll Einkauf",
      edited_at: "2026-03-12T09:00:00.000Z",
      link: "https://notion.example.org/Protokoll-Einkauf-a1000000000040008000000000000001",
      authors: [
        { name: "Anna Beispiel", user_id: "e5000000-0000-4000-8000-000000000001", email: "anna@example.org" },
        { name: "Import-Bot", user_id: "e5000000-0000-4000-8000-000000000002", email: null },
      ],
      attachments: [
        { filename: "preisliste.pdf", media_type: "application/pdf", size: null },
        { filename: "plan.png", media_type: "image/png", size: null },
      ],
    });
    expect(doc.segments.map((s) => [s.n, s.anchor.slice(-2), s.heading_path, s.text])).toEqual([
      [1, "01", ["Protokoll"], "Protokoll"],
      [2, "02", ["Protokoll"], "Acme bestellt die Haken nur noch über den Einkauf."],
      [3, "03", ["Protokoll", "Preise"], "Preise"],
      [4, "04", ["Protokoll", "Preise"], "Haken: 3 Euro"],
      [5, "06", ["Protokoll", "Preise"], "[x] Preisliste prüfen"],
      [6, "08", ["Protokoll", "Preise"], "Details"],
      [7, "09", ["Protokoll", "Preise"], "Lieferung freitags."],
      [8, "10", ["Anhang"], "Anhang"],
      [9, "12", ["Anhang"], "Ende."],
    ]);
    expect(JSON.stringify(doc)).not.toContain("files.example.org");
  });

  it("gives an unchanged page the same fulltext_sha256 and a changed one another", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace"]);
    const first = await document(c, P1);
    fake.edit(P1, "2026-03-12T12:00:00.000Z");
    const touched = await document(c, P1);
    expect(touched.fulltext_sha256).toBe(first.fulltext_sha256);
    const block = fake.world.blocks[P1]?.[12] as { paragraph: { rich_text: { plain_text: string }[] } };
    block.paragraph.rich_text = [{ plain_text: "Ende, mit Nachtrag." }];
    expect((await document(c, P1)).fulltext_sha256).not.toBe(first.fulltext_sha256);
  });

  it("puts each property of a data source row before the blocks, sorted, empty and volatile ones left out", async () => {
    const doc = await document(connector(new FakeNotion(), ["workspace"]), R1);
    expect(doc.title).toBe("Auftrag 1");
    expect(doc.segments.map((s) => [s.anchor, s.text])).toEqual([
      ["property:Erledigt", "Erledigt: nein"],
      ["property:Fällig", "Fällig: 2026-04-01"],
      ["property:Menge", "Menge: 3"],
      ["property:Status", "Status: Offen"],
      ["property:Tags", "Tags: Eilig, Neu"],
      ["f6000000-0000-4000-8000-000000000030", "Notiz zur Zeile."],
    ]);
  });

  it("names a page without title and splits a long block at word boundaries", async () => {
    const fake = new FakeNotion();
    const long = Array.from({ length: 3000 }, (_, i) => `Wort${String(i).padStart(4, "0")}`).join(" ");
    fake.world.blocks[P2] = [{ object: "block", id: "f6000000-0000-4000-8000-000000000021", type: "quote", has_children: false, quote: { rich_text: [{ plain_text: long }] } }];
    const doc = await document(connector(fake, ["workspace"]), P2);
    expect(doc.title).toBe("(ohne Titel)");
    expect(doc.segments.length).toBe(3);
    expect(doc.segments.every((s) => s.text.length <= 10_000 && /^Wort\d{4}$/.test(s.text.split(" ")[0] ?? ""))).toBe(true);
    expect(doc.segments.map((s) => s.text).join(" ")).toBe(long);
    expect(splitText("x".repeat(25_000)).map((p) => p.length)).toEqual([10_000, 10_000, 5000]);
  });

  it.each([
    ["archived", P3],
    ["in trash", P4],
    ["unknown or no longer shared", "a1000000-0000-4000-8000-0000000000ff"],
  ])("answers gone for a page that is %s", async (_, ref) => {
    expect(await connector(new FakeNotion(), ["workspace"]).fetch(ref)).toEqual({ gone: true });
  });

  it("refuses a ref that is no Notion id", async () => {
    await expect(connector(new FakeNotion(), ["workspace"]).fetch("../users/me")).rejects.toThrow("ref-invalid");
  });
});

describe("notion client limits", () => {
  it("waits for Retry-After on a 429 by the injected sleep and then reads", async () => {
    const fake = new FakeNotion();
    fake.injected.push(new Response("{}", { status: 429, headers: { "retry-after": "2" } }));
    const doc = await document(connector(fake, ["workspace"]), P2);
    expect(doc.segments[0]?.text).toBe("Unterseite mit Text.");
    expect(fake.slept).toContain(2000);
    expect(fake.calls[0]?.url.pathname).toBe(fake.calls[1]?.url.pathname);
  });

  it("gives up with rate-limited when Notion keeps refusing", async () => {
    const fake = new FakeNotion();
    for (let i = 0; i < 10; i++) fake.injected.push(new Response("{}", { status: 429, headers: { "retry-after": "1" } }));
    await expect(connector(fake, ["workspace"]).fetch(P2)).rejects.toThrow("rate-limited");
  });

  it("sends at most three requests in any second of the injected clock", async () => {
    const fake = new FakeNotion();
    await collect(connector(fake, [`page:${P1}`]).changes(null));
    const times = fake.calls.map((c) => c.at);
    expect(times.length).toBeGreaterThan(6);
    for (let i = 3; i < times.length; i++) expect((times[i] ?? 0) - (times[i - 3] ?? 0)).toBeGreaterThanOrEqual(1000);
  });

  it("calls only the read endpoints, with version, token and no redirect", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace", `page:${P1}`, `data_source:${DS1}`]);
    for (const change of await collect(c.changes(null))) await c.fetch(change.ref);
    await c.fetch(P3);
    await c.fetch("a1000000-0000-4000-8000-0000000000ff");
    expect(fake.calls.length).toBeGreaterThan(20);
    for (const call of fake.calls) {
      expect(call.url.origin).toBe("https://api.notion.com");
      expect(ALLOWED.some(([method, path]) => method === call.method && path.test(call.url.pathname)), `${call.method} ${call.url.pathname}`).toBe(true);
      expect(call.headers).toMatchObject({ "notion-version": NOTION_VERSION, authorization: `Bearer ${TOKEN}` });
    }
  });

  it("fails without a token before any request", async () => {
    const fake = new FakeNotion();
    const c = notionConnector(config(["workspace"]), { fetch: fake.fetch, now: fake.now }, { sleep: fake.sleep });
    await expect(c.fetch(P1)).rejects.toThrow("token-missing");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("notionConnector.peek (D408)", () => {
  const open = (): AbortSignal => new AbortController().signal;
  const peek = (c: IngestConnector, ref: string, signal = open()) => {
    if (c.peek === undefined) throw new Error("no peek");
    return c.peek(ref, signal);
  };

  it("gives the edit time of a page with one GET of the page alone, the token only in the header", async () => {
    const fake = new FakeNotion();
    await expect(peek(connector(fake, ["workspace"]), P1)).resolves.toEqual({ state: "present", edited_at: "2026-03-12T09:00:00.000Z" });
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call?.method).toBe("GET");
    expect(call?.url.toString()).toBe(`https://api.notion.com/v1/pages/${P1}`);
    expect(call?.body).toBeNull();
    expect(call?.headers).toMatchObject({ "notion-version": NOTION_VERSION, authorization: `Bearer ${TOKEN}` });
    expect(call?.url.toString()).not.toContain(TOKEN);
  });

  it.each([
    ["not found", "a1000000-0000-4000-8000-0000000000ff"],
    ["archived", P3],
    ["in the trash", P4],
  ])("calls a page %s gone", async (_name, ref) => {
    const fake = new FakeNotion();
    await expect(peek(connector(fake, ["workspace"]), ref)).resolves.toEqual({ state: "gone" });
    expect(fake.calls).toHaveLength(1);
  });

  it.each([401, 403])("fails with auth-failed on %i", async (status) => {
    const fake = new FakeNotion();
    fake.injected.push(new Response("{}", { status }));
    await expect(peek(connector(fake, ["workspace"]), P1)).rejects.toMatchObject({ code: "auth-failed" });
  });

  it("passes any other status on as http-<n> and refuses a ref that is no Notion id", async () => {
    const fake = new FakeNotion();
    fake.injected.push(new Response("{}", { status: 502 }));
    await expect(peek(connector(fake, ["workspace"]), P1)).rejects.toMatchObject({ code: "http-502" });
    await expect(peek(connector(fake, ["workspace"]), "../users")).rejects.toMatchObject({ code: "ref-invalid" });
    expect(fake.calls).toHaveLength(1);
  });

  it("fails without a token before any request", async () => {
    const fake = new FakeNotion();
    const c = notionConnector(config(["workspace"]), { fetch: fake.fetch, now: fake.now }, { sleep: fake.sleep });
    await expect(peek(c, P1)).rejects.toMatchObject({ code: "token-missing" });
    expect(fake.calls).toHaveLength(0);
  });

  it("fails at once with rate-limited on a 429, and every request of the client then waits out Retry-After", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace"]);
    fake.injected.push(new Response("{}", { status: 429, headers: { "retry-after": "2" } }));
    await expect(peek(c, P1)).rejects.toMatchObject({ code: "rate-limited" });
    expect(fake.slept).toEqual([]);
    await expect(peek(c, P2)).rejects.toMatchObject({ code: "rate-limited" });
    expect(fake.calls).toHaveLength(1);
    const doc = await document(c, P2);
    expect(doc.segments[0]?.text).toBe("Unterseite mit Text.");
    expect(fake.slept[0]).toBe(2000);
    expect(fake.calls[1]?.at).toBe((fake.calls[0]?.at ?? 0) + 2000);
    await expect(peek(c, P1)).resolves.toMatchObject({ state: "present" });
  });

  it("makes the poll give up without a request while a check's 429 blocks longer than the poll would wait", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace"]);
    fake.injected.push(new Response("{}", { status: 429, headers: { "retry-after": "120" } }));
    await expect(peek(c, P1)).rejects.toMatchObject({ code: "rate-limited" });
    await expect(c.fetch(P2)).rejects.toMatchObject({ code: "rate-limited" });
    expect(fake.calls).toHaveLength(1);
  });

  it("never waits for a slot past its signal: an abort fails with timeout and sends nothing", async () => {
    const fake = new FakeNotion();
    const c = connector(fake, ["workspace"], { sleep: () => new Promise<void>(() => undefined) });
    const ac = new AbortController();
    ac.abort();
    await expect(peek(c, P1, ac.signal)).rejects.toMatchObject({ code: "timeout" });
    expect(fake.calls).toHaveLength(0);
    for (const ref of [P1, P2, R1]) await peek(c, ref);
    const waiting = new AbortController();
    const fourth = peek(c, R2, waiting.signal);
    waiting.abort();
    await expect(fourth).rejects.toMatchObject({ code: "timeout" });
    expect(fake.calls).toHaveLength(3);
  });

  it("fails with timeout when the signal aborts the request itself", async () => {
    const fake = new FakeNotion();
    const ac = new AbortController();
    let sent = (): void => undefined;
    const fetched = new Promise<void>((resolve) => (sent = resolve));
    const hanging = (_input: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
        sent();
      });
    const c = notionConnector(config(["workspace"]), { fetch: hanging, now: fake.now, token: TOKEN }, { sleep: fake.sleep });
    const pending = peek(c, P1, ac.signal);
    await fetched;
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
  });
});

const EVENTS = JSON.parse(readFileSync(new URL("../../fixtures/feeders/notion/events.json", import.meta.url), "utf8")) as Record<string, unknown>;

function signed(name: string, secret = SECRET): { headers: Headers; body: Uint8Array } {
  const body = new TextEncoder().encode(JSON.stringify(EVENTS[name]));
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return { headers: new Headers({ "X-Notion-Signature": signature }), body };
}

describe("notionConnector.verifyEvent", () => {
  const verify = (raw: { headers: Headers; body: Uint8Array }, opts: NotionConnectorOptions = {}) => {
    const c = connector(new FakeNotion(), ["workspace"], opts);
    if (c.verifyEvent === undefined) throw new Error("no verifyEvent");
    return c.verifyEvent(raw);
  };

  it("returns ids only for a valid signature", async () => {
    expect(await verify(signed("page_content_updated"))).toEqual([P1]);
    expect(await verify(signed("data_source_content_updated"))).toEqual([`data_source:${DS1}`]);
    expect(await verify(signed("database_created"))).toEqual(["database:c3000000-0000-4000-8000-000000000001"]);
    expect(await verify(signed("comment_created"))).toEqual([]);
  });

  it("throws for a wrong, a missing or an unconfigured secret", async () => {
    await expect(verify(signed("page_content_updated", "secret_other"))).rejects.toThrow("signature-invalid");
    const tampered = signed("page_content_updated");
    tampered.headers.set("X-Notion-Signature", "sha256=00");
    await expect(verify(tampered)).rejects.toThrow("signature-invalid");
    const unsigned = signed("page_content_updated");
    unsigned.headers.delete("X-Notion-Signature");
    await expect(verify(unsigned)).rejects.toThrow("signature-missing");
    await expect(verify(signed("page_content_updated"), { webhookSecret: undefined })).rejects.toThrow("webhook-secret-missing");
  });

  it("marks the one-time verification request and never returns its token", async () => {
    const body = new TextEncoder().encode(JSON.stringify(EVENTS.verification));
    expect(isVerificationRequest(body)).toBe(true);
    expect(isVerificationRequest(signed("page_content_updated").body)).toBe(false);
    const refs = await verify({ headers: new Headers(), body }, { webhookSecret: undefined });
    expect(refs).toEqual([]);
    expect(JSON.stringify(refs)).not.toContain("secret_invented");
    await expect(verify({ headers: new Headers(), body })).rejects.toThrow("signature-missing");
  });
});
