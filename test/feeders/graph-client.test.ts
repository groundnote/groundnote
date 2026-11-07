import { describe, expect, it } from "vitest";
import { appTokens, CATCH_UP_LIMIT, graphClient, isGraphLink, type GraphClient } from "../../src/feeders/graph-client.js";
import type { FetchLike } from "../../src/feeders/provider-http.js";
import { htmlToText } from "../../src/feeders/mail-parse.js";
import { MAX_ANSWER_BYTES } from "../../src/feeders/provider-http.js";
import { json, recording } from "../support/feeders.js";
import { ACCESS_TOKEN, CLIENT_SECRET, fakeGraph, GRAPH, mailAnswer, MAILBOX, mailPath, MESSAGE_ID, TENANT, type FakeGraph } from "../support/graph.js";

const START = new Date("2026-11-05T12:00:00.000Z");
const TOKEN_PATH = `/${TENANT}/oauth2/v2.0/token`;

function appClient(fetch: FetchLike, now: () => Date): GraphClient {
  return graphClient({ tokens: appTokens({ tenantId: TENANT, clientId: "client-id", credential: { kind: "secret", secret: CLIENT_SECRET }, fetch, now }), fetch, now });
}

function setup(): { fake: FakeGraph; client: GraphClient; advance: (ms: number) => void } {
  const fake = fakeGraph();
  let now = START;
  const client = appClient(fake.fetch, () => now);
  return {
    fake,
    client,
    advance: (ms) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

const answerMail = (fake: FakeGraph): void => {
  fake.on("GET", mailPath(), () => json(mailAnswer()));
};

describe("token", () => {
  it("asks for the .default scope once and caches until expires_in minus 60 s", async () => {
    const { fake, client, advance } = setup();
    answerMail(fake);
    await client.getMail(MAILBOX, MESSAGE_ID);
    await client.getMail(MAILBOX, MESSAGE_ID);
    expect(fake.to("POST", TOKEN_PATH)).toHaveLength(1);
    const form = new URLSearchParams(fake.to("POST", TOKEN_PATH)[0]?.body ?? "");
    expect(form.get("scope")).toBe("https://graph.microsoft.com/.default");
    expect(form.get("grant_type")).toBe("client_credentials");
    advance((3600 - 60 - 1) * 1000);
    await client.getMail(MAILBOX, MESSAGE_ID);
    expect(fake.to("POST", TOKEN_PATH)).toHaveLength(1);
    advance(1000);
    await client.getMail(MAILBOX, MESSAGE_ID);
    expect(fake.to("POST", TOKEN_PATH)).toHaveLength(2);
  });

  it("a 401 fetches one new token and tries once more", async () => {
    const { fake, client } = setup();
    let answers = 0;
    fake.on("GET", mailPath(), () => (++answers === 1 ? new Response(null, { status: 401 }) : json(mailAnswer())));
    expect((await client.getMail(MAILBOX, MESSAGE_ID)).ok).toBe(true);
    expect(fake.to("POST", TOKEN_PATH)).toHaveLength(2);
    expect(answers).toBe(2);
  });

  it("a second 401 is auth-failed, with no third try", async () => {
    const { fake, client } = setup();
    fake.on("GET", mailPath(), () => new Response(null, { status: 401 }));
    expect(await client.getMail(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "auth-failed" });
    expect(fake.to("GET", mailPath())).toHaveLength(2);
  });

  it("a refused token is auth-failed, and no failure carries a secret or a URL", async () => {
    const { fake, client } = setup();
    fake.on("POST", TOKEN_PATH, () => new Response(`{"error":"invalid_client","secret":"${CLIENT_SECRET}"}`, { status: 401 }));
    const failure = await client.getMail(MAILBOX, MESSAGE_ID);
    expect(failure).toEqual({ ok: false, kind: "auth-failed" });
    expect(JSON.stringify(failure)).not.toContain(CLIENT_SECRET);
  });

  it("sends the token only in the header, the secret only in the token request", async () => {
    const { fake, client } = setup();
    answerMail(fake);
    await client.getMail(MAILBOX, MESSAGE_ID);
    const call = fake.to("GET", mailPath())[0];
    expect(call?.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(call?.url).not.toContain(ACCESS_TOKEN);
    expect(call?.url).not.toContain(CLIENT_SECRET);
  });
});

describe("answers", () => {
  it("a 429 reads Retry-After in seconds", async () => {
    const { fake, client } = setup();
    fake.on("GET", mailPath(), () => new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    expect(await client.getMail(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "rate-limited", retry: { afterS: 120 } });
  });

  it("a 429 without a usable Retry-After names no time", async () => {
    const { fake, client } = setup();
    fake.on("GET", mailPath(), () => new Response(null, { status: 429, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" } }));
    expect(await client.getMail(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "rate-limited", retry: null });
  });

  it.each<[number, string]>([
    [403, "forbidden"],
    [404, "not-found"],
    [503, "unreachable"],
  ])("a %i is %s", async (status, kind) => {
    const { fake, client } = setup();
    fake.on("GET", mailPath(), () => new Response("the body stays unread", { status }));
    const failure = await client.getMail(MAILBOX, MESSAGE_ID);
    expect(failure).toMatchObject({ ok: false, kind });
    expect(JSON.stringify(failure)).not.toContain("body");
  });

  it("a transport error is unreachable; a body that does not fit is invalid; an oversized one unreachable", async () => {
    const { fake, client } = setup();
    fake.on("GET", mailPath(), () => {
      throw new TypeError("fetch failed");
    });
    expect(await client.getMail(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "unreachable", code: "transport" });
    fake.on("GET", mailPath(), () => json('{"id":"x"}'));
    expect(await client.getMail(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "invalid" });
    const chunk = new Uint8Array(1024 * 1024);
    fake.on("GET", mailPath(), () => {
      let sent = 0;
      return new Response(new ReadableStream({ pull: (c) => { sent += chunk.byteLength; if (sent > MAX_ANSWER_BYTES + chunk.byteLength) c.close(); else c.enqueue(chunk); } }));
    });
    expect(await client.getMail(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "unreachable", code: "answer-too-large" });
  });

  it("every request refuses redirects and has a timeout", async () => {
    const seen: RequestInit[] = [];
    const fake = fakeGraph();
    answerMail(fake);
    const client = appClient((url, init) => { seen.push(init); return fake.fetch(url, init); }, () => START);
    await client.getMail(MAILBOX, MESSAGE_ID);
    expect(seen).toHaveLength(2);
    for (const init of seen) {
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe("URLs", () => {
  it("asks for the mail's fields, the plain body and the immutable id", async () => {
    const { fake, client } = setup();
    answerMail(fake);
    await client.getMail(MAILBOX, MESSAGE_ID);
    const call = fake.to("GET", mailPath())[0];
    expect(call?.url).toContain("$select=id,internetMessageId,subject,from,sentDateTime,receivedDateTime,isDraft,hasAttachments,body,internetMessageHeaders");
    expect(call?.headers.prefer).toBe('outlook.body-content-type="text", IdType="ImmutableId"');
  });

  it("encodes every part: a slash in an id stays inside its segment", async () => {
    const { fake, client } = setup();
    const path = `/users/post%40example.org/messages/a%2Fb%2F..%2Fc`;
    fake.on("GET", path, () => json(mailAnswer()));
    expect((await client.getMail(MAILBOX, "a/b/../c")).ok).toBe(true);
    expect(fake.refused).toEqual([]);
  });

  it("the attachment list never names contentBytes, and drops it from a recording that has it", async () => {
    const { fake, client } = setup();
    fake.on("GET", `${mailPath()}/attachments`, () => json(recording("graph-attachments.json")));
    const list = await client.listAttachments(MAILBOX, MESSAGE_ID);
    expect(JSON.stringify(list)).not.toContain("contentBytes");
    expect(JSON.stringify(list)).not.toContain("R0VIRUlN");
    expect(list.ok && list.value.map((a) => a.id)).toEqual(["attachment-one", "attachment-two"]);
    expect(fake.calls.every((call) => !call.url.toLowerCase().includes("contentbytes"))).toBe(true);
  });

  it("delta filters on receivedDateTime with the immutable id, and skips removed entries", async () => {
    const { fake, client } = setup();
    const path = `/users/post%40example.org/mailFolders/inbox/messages/delta`;
    fake.on("GET", path, () => json(JSON.stringify({ value: [{ id: "one" }, { id: "gone", "@removed": { reason: "deleted" } }] })));
    const answer = await client.mailFolderDelta(MAILBOX, "inbox", START);
    expect(answer).toEqual({ ok: true, value: { ids: ["one"], next: null, delta: null } });
    const url = new URL(fake.to("GET", path)[0]?.url ?? "");
    expect(url.searchParams.get("$filter")).toBe(`receivedDateTime ge ${START.toISOString()}`);
    expect(fake.to("GET", path)[0]?.headers.prefer).toBe('IdType="ImmutableId"');
  });
});

describe("paging", () => {
  const ATTACHMENTS = `${mailPath()}/attachments`;
  const page = (ids: string[], next?: string): Response => json(JSON.stringify({ value: ids.map((id) => ({ id, name: id, contentType: "text/plain", size: 1 })), ...(next === undefined ? {} : { "@odata.nextLink": next }) }));

  it("follows nextLink through every page", async () => {
    const { fake, client } = setup();
    let page2 = false;
    fake.on("GET", ATTACHMENTS, () => {
      if (page2) return page(["b"]);
      page2 = true;
      return page(["a"], `${GRAPH}${ATTACHMENTS}?$skip=1`);
    });
    const list = await client.listAttachments(MAILBOX, MESSAGE_ID);
    expect(list.ok && list.value.map((a) => a.id)).toEqual(["a", "b"]);
  });

  it.each([
    "https://example.com/v1.0/users",
    "http://graph.microsoft.com/v1.0/users",
    "https://graph.microsoft.com.example.com/v1.0/users",
    "https://graph.microsoft.com@example.com/v1.0/users",
    "https://graph.microsoft.com/beta/users",
    "https://graph.microsoft.com/v1.0/../beta/users",
    "https://graph.microsoft.com/v1.0/%2e%2e/beta/users",
    "https://graph.microsoft.com/v1.0/..\\..\\beta",
    "https://user:pass@graph.microsoft.com/v1.0/users",
    "//example.com/v1.0/users",
  ])("refuses the foreign nextLink %s and sends nothing to it", async (link) => {
    const { fake, client } = setup();
    fake.on("GET", ATTACHMENTS, () => page(["a"], link));
    expect(await client.listAttachments(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "bad-link" });
    expect(fake.refused).toEqual([]);
    expect(isGraphLink(link)).toBe(false);
  });

  it("refuses a foreign deltaLink although it is never followed", async () => {
    const { fake, client } = setup();
    const path = `/users/post%40example.org/mailFolders/inbox/messages/delta`;
    fake.on("GET", path, () => json(JSON.stringify({ value: [], "@odata.deltaLink": "https://example.com/delta" })));
    expect(await client.mailFolderDelta(MAILBOX, "inbox", START)).toEqual({ ok: false, kind: "bad-link" });
  });

  it("a later page that fails gives no partial list", async () => {
    const { fake, client } = setup();
    let second = false;
    fake.on("GET", ATTACHMENTS, () => {
      if (second) return new Response(null, { status: 503 });
      second = true;
      return page(["a"], `${GRAPH}${ATTACHMENTS}?$skip=1`);
    });
    expect(await client.listAttachments(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "unreachable", code: "http-503" });
  });

  it("a later page that answers 404 does not read as a missing mail", async () => {
    const { fake, client } = setup();
    let second = false;
    fake.on("GET", ATTACHMENTS, () => {
      if (second) return new Response(null, { status: 404 });
      second = true;
      return page(["a"], `${GRAPH}${ATTACHMENTS}?$skip=1`);
    });
    expect(await client.listAttachments(MAILBOX, MESSAGE_ID)).toEqual({ ok: false, kind: "unreachable", code: "http-404" });
  });

  it("stops the delta at the limit of one run and says so", async () => {
    const { fake, client } = setup();
    const path = `/users/post%40example.org/mailFolders/inbox/messages/delta`;
    let page2 = 0;
    fake.on("GET", path, () => {
      page2 += 1;
      return json(JSON.stringify({ value: Array.from({ length: 3000 }, (_, i) => ({ id: `${String(page2)}-${String(i)}` })), "@odata.nextLink": `${GRAPH}${path}?page=${String(page2)}` }));
    });
    const answer = await client.mailFolderDelta(MAILBOX, "inbox", START);
    // The whole second page: its link goes on after it, so a cut here would lose mails for good.
    expect(answer.ok && answer.value.ids.length).toBe(2 * 3000);
    expect(CATCH_UP_LIMIT).toBe(5000);
    expect(answer.ok && answer.value.next).toBe(`${GRAPH}${path}?page=2`);
    expect(page2).toBe(2);
  });
});

describe("htmlToText (§7)", () => {
  it.each<[string, string]>([
    ["<p>Eins</p><p>Zwei</p>", "Eins Zwei"],
    ["Hal<b>lo</b> Welt", "Hallo Welt"],
    ["a<br/>b", "a b"],
    ["A &amp; B &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x2764; &nbsp;f", `A & B <c> "d" 'e' ❤ f`],
    ["&amp;lt;b&amp;gt;", "&lt;b&gt;"],
    ["&lt;script&gt;", "<script>"],
    ["  viel \n\t  Luft  ", "viel Luft"],
    ["&unknown; &#0; &#xD800; &#x110000;", "&unknown; &#0; &#xD800; &#x110000;"],
    ["a < b ohne Ende", "a < b ohne Ende"],
    ['<attachment id="1"></attachment>', ""],
  ])("%s", (html, text) => {
    expect(htmlToText(html)).toBe(text);
  });

  it("stays linear on an input full of open brackets", () => {
    expect(htmlToText("<".repeat(200_000))).toBe("<".repeat(200_000));
  });
});

describe("attachmentContent (package sources)", () => {
  const contentPath = `${mailPath()}/attachments/attachment-one/$value`;

  it("reads the bytes with the token and the immutable id", async () => {
    const { fake, client } = setup();
    fake.on("GET", contentPath, () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 }));
    const got = await client.attachmentContent(MAILBOX, MESSAGE_ID, "attachment-one", 1024);
    expect(got.ok && [...got.value]).toEqual([37, 80, 68, 70]);
    expect(fake.to("GET", contentPath)[0]?.headers).toMatchObject({ authorization: `Bearer ${ACCESS_TOKEN}`, prefer: 'IdType="ImmutableId"' });
  });

  it("stops reading past the limit, and names a missing attachment", async () => {
    const { fake, client } = setup();
    fake.on("GET", contentPath, () => new Response(new Uint8Array(2048), { status: 200 }));
    expect(await client.attachmentContent(MAILBOX, MESSAGE_ID, "attachment-one", 1024)).toEqual({ ok: false, kind: "unreachable", code: "answer-too-large" });
    fake.on("GET", contentPath, () => new Response(null, { status: 404 }));
    expect(await client.attachmentContent(MAILBOX, MESSAGE_ID, "attachment-one", 1024)).toEqual({ ok: false, kind: "not-found" });
  });
});
