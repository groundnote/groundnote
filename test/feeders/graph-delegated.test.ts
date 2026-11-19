import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GraphDelegatedFeederConfig } from "../../src/config/feeders.js";
import { parseConfig } from "../../src/config/file.js";
import { cursorOf } from "../../src/connectors/runtime/state.js";
import type { Db } from "../../src/db/connection.js";
import { graphDelegatedRunner } from "../../src/feeders/graph-delegated.js";
import type { StoredToken, TokenVault } from "../../src/feeders/token-vault.js";
import { jsonLogger } from "../../src/log.js";
import { opsDbWith } from "../helpers/migrate-with.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { json } from "../support/feeders.js";
import { fakeGraph, mailAnswer, MAILBOX, mailPath, MESSAGE_ID, TENANT, type FakeGraph } from "../support/graph.js";
import { memoryVault } from "../support/token-vault.js";

const CLIENT = "00000000-0000-4000-8000-000000000002";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000009";
const TOKEN_PATH = `/${TENANT}/oauth2/v2.0/token`;
const DEVICE_PATH = `/${TENANT}/oauth2/v2.0/devicecode`;
const DEVICE_CODE = "device-code-secret-never-in-an-answer";
const OWNER = "feeder:me-mail";
const DELTA_PATH = `/users/${encodeURIComponent(MAILBOX)}/mailFolders/inbox/messages/delta`;
const DELTA_LINK = `https://graph.microsoft.com/v1.0${DELTA_PATH}?$deltatoken=abc`;
const ME_INBOX = "/me/mailFolders/inbox";
const MAILBOX_INBOX = `/users/${encodeURIComponent(MAILBOX)}/mailFolders/inbox`;

const USER = "user-oid-anna";
const idToken = (tid: string, oid: string): string => `h.${Buffer.from(JSON.stringify({ tid, oid })).toString("base64url")}.s`;
const tokenAnswer = (refresh: string | null, tid = TENANT, oid = USER, withId = true): Response =>
  json(JSON.stringify({ access_token: `access-${refresh ?? "none"}`, expires_in: 3600, ...(refresh === null ? {} : { refresh_token: refresh }), ...(withId ? { id_token: idToken(tid, oid) } : {}) }));
const tokenError = (error: string, codes: number[] = []): Response => new Response(JSON.stringify({ error, error_codes: codes }), { status: 400, headers: { "content-type": "application/json" } });
const stored = (refresh = "refresh-one", changes: Partial<StoredToken> = {}): StoredToken => ({ feeder: "me-mail", tenant_id: TENANT, client_id: CLIENT, mailbox: MAILBOX, user_id: USER, refresh_token: refresh, obtained_at: NOW.toISOString(), ...changes });

let stores: Stores;
let ops: Db;
let graph: FakeGraph;
let now: Date;
let logs: string[];

beforeEach(() => {
  stores = openStores(tempDir());
  ops = opsDbWith([]);
  graph = fakeGraph();
  now = NOW;
  logs = [];
});
afterEach(() => {
  closeStores(stores);
  ops.close();
});

function setup(changes: Record<string, unknown> = {}, vault: TokenVault = memoryVault([stored()])) {
  const config = parseConfig({ ...validConfig(), feeders: [{ id: "me-mail", kind: "graph-delegated", tenant_id: TENANT, client_id: CLIENT, mailbox: MAILBOX, scope: "acme", folders: ["inbox"], ...changes }] });
  const feeder = config.feeders[0] as GraphDelegatedFeederConfig;
  const runner = graphDelegatedRunner(feeder, { ops, scopes: stores.scopes, config, fetch: graph.fetch, now: () => now, release: undefined, log: jsonLogger((line) => logs.push(line), () => now), listener: undefined, vault });
  return { runner, vault };
}

const later = (ms: number): void => {
  now = new Date(now.getTime() + ms);
};

function answerMail(): void {
  graph.on("GET", mailPath(), () => json(mailAnswer()));
  graph.on("GET", `${mailPath()}/attachments`, () => json(JSON.stringify({ value: [{ id: "att-1", name: "a.txt", contentType: "text/plain", size: 3, isInline: false }] })));
}

describe("feeders login (device code)", () => {
  function answerDevice(): void {
    graph.on("POST", DEVICE_PATH, () => json(JSON.stringify({ device_code: DEVICE_CODE, user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", expires_in: 900, interval: 5 })));
  }
  function answerInboxes(me: string, named: string | null): void {
    graph.on("GET", ME_INBOX, () => json(JSON.stringify({ id: me })));
    graph.on("GET", MAILBOX_INBOX, () => (named === null ? new Response(null, { status: 403 }) : json(JSON.stringify({ id: named }))));
  }

  it("asks for exactly the delegated read scopes and answers the code, never the device code", async () => {
    answerDevice();
    const { runner } = setup({ chats: true }, memoryVault());
    const started = await runner.login.start();
    expect(started.ok).toBe(true);
    expect(JSON.stringify(started)).not.toContain(DEVICE_CODE);
    expect(started).toMatchObject({ started: { user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", mailbox: MAILBOX, interval_s: 5 } });
    const form = new URLSearchParams(graph.to("POST", DEVICE_PATH)[0]?.body ?? "");
    expect(form.get("scope")).toBe("openid offline_access https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Chat.Read");
    expect(form.get("client_secret")).toBeNull();
  });

  it("polls no faster than the interval, then stores the refresh token bound to feeder, tenant, app and mailbox", async () => {
    answerDevice();
    answerInboxes("inbox-1", "inbox-1");
    let polls = 0;
    graph.on("POST", TOKEN_PATH, () => (++polls === 1 ? tokenError("authorization_pending") : tokenAnswer("refresh-new")));
    const vault = memoryVault();
    const { runner } = setup({}, vault);
    const started = await runner.login.start();
    if (!started.ok) throw new Error("not started");
    const id = started.started.login_id;
    expect(await runner.login.poll(id)).toEqual({ state: "pending", interval_s: 5 });
    expect(polls).toBe(0);
    later(5000);
    expect(await runner.login.poll(id)).toEqual({ state: "pending", interval_s: 5 });
    expect(await runner.login.poll(id)).toEqual({ state: "pending", interval_s: 5 });
    expect(polls).toBe(1);
    later(5000);
    expect(await runner.login.poll(id)).toEqual({ state: "done", mailbox: MAILBOX });
    expect(vault.tokens.get("me-mail")).toMatchObject({ feeder: "me-mail", tenant_id: TENANT, client_id: CLIENT, mailbox: MAILBOX, user_id: USER, refresh_token: "refresh-new" });
    const form = new URLSearchParams(graph.to("POST", TOKEN_PATH)[1]?.body ?? "");
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(await runner.login.poll(id)).toEqual({ state: "unknown-login" });
    expect(logs.join("\n")).not.toContain("refresh-new");
  });

  it("refuses a colleague's account: their token cannot read the configured mailbox, nothing is stored", async () => {
    answerDevice();
    answerInboxes("inbox-of-colleague", null);
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-colleague"));
    const vault = memoryVault();
    const { runner } = setup({}, vault);
    const started = await runner.login.start();
    if (!started.ok) throw new Error("not started");
    later(5000);
    expect(await runner.login.poll(started.started.login_id)).toEqual({ state: "wrong-account" });
    expect(vault.writes).toBe(0);
  });

  it("refuses a sign-in from another tenant before reading any mailbox", async () => {
    answerDevice();
    answerInboxes("inbox-1", "inbox-1");
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-foreign", OTHER_TENANT));
    const vault = memoryVault();
    const { runner } = setup({}, vault);
    const started = await runner.login.start();
    if (!started.ok) throw new Error("not started");
    later(5000);
    expect(await runner.login.poll(started.started.login_id)).toEqual({ state: "wrong-account" });
    expect(graph.to("GET", ME_INBOX)).toHaveLength(0);
    expect(vault.writes).toBe(0);
  });

  it("refuses a sign-in whose answer has no id token naming tenant and person", async () => {
    answerDevice();
    answerInboxes("inbox-1", "inbox-1");
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-anon", TENANT, USER, false));
    const vault = memoryVault();
    const { runner } = setup({}, vault);
    const started = await runner.login.start();
    if (!started.ok) throw new Error("not started");
    later(5000);
    expect(await runner.login.poll(started.started.login_id)).toEqual({ state: "wrong-account" });
    expect(vault.writes).toBe(0);
  });

  it("slow_down adds 5 s to the interval; declined and expiry end the sign-in", async () => {
    answerDevice();
    const answers = [tokenError("slow_down"), tokenError("authorization_declined")];
    graph.on("POST", TOKEN_PATH, () => answers.shift() ?? tokenError("expired_token"));
    const { runner } = setup({}, memoryVault());
    const started = await runner.login.start();
    if (!started.ok) throw new Error("not started");
    const id = started.started.login_id;
    later(5000);
    expect(await runner.login.poll(id)).toEqual({ state: "pending", interval_s: 10 });
    later(10_000);
    expect(await runner.login.poll(id)).toEqual({ state: "declined" });
    const again = await runner.login.start();
    if (!again.ok) throw new Error("not started");
    later(901_000);
    expect(await runner.login.poll(again.started.login_id)).toEqual({ state: "expired" });
  });
});

describe("delta sync", () => {
  it("stores a mail with the feeder as origin, keeps the delta link and starts the next run there", async () => {
    stores.scopes.create("acme");
    answerMail();
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-two"));
    graph.on("GET", DELTA_PATH, (call) => json(JSON.stringify({ value: call.url.includes("deltatoken") ? [] : [{ id: MESSAGE_ID }], "@odata.deltaLink": DELTA_LINK })));
    const { runner, vault } = setup();
    await runner.tick();
    const db = stores.scopes.open("acme");
    expect(db.prepare("SELECT id, feeder FROM source").all()).toEqual([{ id: "mail:<mail-one@example.org>", feeder: "feeder:me-mail" }]);
    expect(cursorOf(ops, OWNER, "delta:inbox")).toBe(DELTA_LINK);
    const refresh = new URLSearchParams(graph.to("POST", TOKEN_PATH)[0]?.body ?? "");
    expect(refresh.get("grant_type")).toBe("refresh_token");
    expect(refresh.get("refresh_token")).toBe("refresh-one");
    // Microsoft rotated the refresh token: the new one is stored.
    expect((vault as ReturnType<typeof memoryVault>).tokens.get("me-mail")?.refresh_token).toBe("refresh-two");
    expect(runner.status()).toMatchObject({ kind: "graph-delegated", failing: null, items: { present: 1, gone: 0 } });
    later(15 * 60_000);
    await runner.tick();
    expect(graph.to("GET", DELTA_PATH).at(-1)?.url).toBe(DELTA_LINK);
    expect(graph.to("GET", mailPath())).toHaveLength(1);
  });

  it("sights the mail in each folder: a repeat store from sentitems adds the sent sighting (architecture.md §17.3)", async () => {
    stores.scopes.create("acme");
    const sentId = "AAMkAGraphMessage-sent=";
    const sentDelta = `/users/${encodeURIComponent(MAILBOX)}/mailFolders/sentitems/messages/delta`;
    answerMail();
    graph.on("GET", mailPath(sentId), () => json(mailAnswer()));
    graph.on("GET", `${mailPath(sentId)}/attachments`, () => json(JSON.stringify({ value: [{ id: "att-1", name: "a.txt", contentType: "text/plain", size: 3, isInline: false }] })));
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-two"));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [{ id: MESSAGE_ID }], "@odata.deltaLink": DELTA_LINK })));
    graph.on("GET", sentDelta, () => json(JSON.stringify({ value: [{ id: sentId }], "@odata.deltaLink": `https://graph.microsoft.com/v1.0${sentDelta}?$deltatoken=s` })));
    const { runner } = setup({ folders: ["inbox", "sentitems"] });
    await runner.tick();
    const db = stores.scopes.open("acme");
    expect(db.prepare("SELECT count(*) FROM source_version").pluck().get()).toBe(0);
    expect(db.prepare("SELECT source_id, source_version, feeder, mailbox, folder, proof, text_form FROM source_sighting ORDER BY folder").all()).toEqual([
      { source_id: "mail:<mail-one@example.org>", source_version: 1, feeder: OWNER, mailbox: MAILBOX, folder: "received", proof: null, text_form: null },
      { source_id: "mail:<mail-one@example.org>", source_version: 1, feeder: OWNER, mailbox: MAILBOX, folder: "sent", proof: "graph-delta", text_form: "graph-text" },
    ]);
  });

  it("V7b S7: a Sent body Graph answers as HTML despite the Prefer header is sighted with text_form html", async () => {
    stores.scopes.create("acme");
    const sentId = "AAMkAGraphMessage-sent=";
    const sentDelta = `/users/${encodeURIComponent(MAILBOX)}/mailFolders/sentitems/messages/delta`;
    answerMail();
    graph.on("GET", mailPath(sentId), () => json(mailAnswer({ body: { contentType: "html", content: "<p>Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen, bevor wir bestellen.</p>" } })));
    graph.on("GET", `${mailPath(sentId)}/attachments`, () => json(JSON.stringify({ value: [{ id: "att-1", name: "a.txt", contentType: "text/plain", size: 3, isInline: false }] })));
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-two"));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [{ id: MESSAGE_ID }], "@odata.deltaLink": DELTA_LINK })));
    graph.on("GET", sentDelta, () => json(JSON.stringify({ value: [{ id: sentId }], "@odata.deltaLink": `https://graph.microsoft.com/v1.0${sentDelta}?$deltatoken=s` })));
    const { runner } = setup({ folders: ["inbox", "sentitems"] });
    await runner.tick();
    const db = stores.scopes.open("acme");
    expect(db.prepare("SELECT proof, text_form FROM source_sighting WHERE folder = 'sent'").all()).toEqual([{ proof: "graph-delta", text_form: "html" }]);
  });

  it("a Sent copy with other content is a new version, and only that version is sighted as sent", async () => {
    stores.scopes.create("acme");
    const sentId = "AAMkAGraphMessage-sent=";
    const sentDelta = `/users/${encodeURIComponent(MAILBOX)}/mailFolders/sentitems/messages/delta`;
    answerMail();
    graph.on("GET", mailPath(sentId), () => json(mailAnswer({ body: { contentType: "text", content: "Die echte Fassung aus dem Gesendet-Ordner." } })));
    graph.on("GET", `${mailPath(sentId)}/attachments`, () => json(JSON.stringify({ value: [{ id: "att-1", name: "a.txt", contentType: "text/plain", size: 3, isInline: false }] })));
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-two"));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [{ id: MESSAGE_ID }], "@odata.deltaLink": DELTA_LINK })));
    graph.on("GET", sentDelta, () => json(JSON.stringify({ value: [{ id: sentId }], "@odata.deltaLink": `https://graph.microsoft.com/v1.0${sentDelta}?$deltatoken=s` })));
    const { runner } = setup({ folders: ["inbox", "sentitems"] });
    await runner.tick();
    const db = stores.scopes.open("acme");
    expect(db.prepare("SELECT max(version) FROM source_version").pluck().get()).toBe(2);
    expect(db.prepare("SELECT source_version, folder FROM source_sighting ORDER BY source_version").all()).toEqual([
      { source_version: 1, folder: "received" },
      { source_version: 2, folder: "sent" },
    ]);
  });

  it("an expired refresh token is token-expired: no mailbox is read and the code says to sign in", async () => {
    stores.scopes.create("acme");
    graph.on("POST", TOKEN_PATH, () => tokenError("invalid_grant", [70008]));
    const { runner } = setup();
    await runner.tick();
    expect(runner.status().failing).toBe("token-expired");
    expect(graph.to("GET", DELTA_PATH)).toHaveLength(0);
  });

  it("a revoked token is token-revoked; without a stored token it is login-required with no request at all", async () => {
    stores.scopes.create("acme");
    graph.on("POST", TOKEN_PATH, () => tokenError("invalid_grant", [50173]));
    const revoked = setup();
    await revoked.runner.tick();
    expect(revoked.runner.status().failing).toBe("token-revoked");
    const calls = graph.calls.length;
    const none = setup({}, memoryVault());
    later(15 * 60_000);
    await none.runner.tick();
    expect(none.runner.status().failing).toBe("login-required");
    expect(graph.calls.length).toBe(calls);
  });

  it("a renewal whose id token names another person is wrong-account, and no mailbox is read", async () => {
    stores.scopes.create("acme");
    graph.on("POST", TOKEN_PATH, () => tokenAnswer("refresh-x", TENANT, "someone-else"));
    const { runner } = setup();
    await runner.tick();
    expect(runner.status().failing).toBe("wrong-account");
    expect(graph.to("GET", DELTA_PATH)).toHaveLength(0);
  });

  it("a token whose binding no longer fits the config is login-required", async () => {
    stores.scopes.create("acme");
    const { runner } = setup({}, memoryVault([stored("refresh-one", { mailbox: "other@example.org" })]));
    await runner.tick();
    expect(runner.status().failing).toBe("login-required");
    expect(graph.calls).toHaveLength(0);
  });

  it("a delta link Graph no longer reads starts over from the last success", async () => {
    stores.scopes.create("acme");
    answerMail();
    graph.on("POST", TOKEN_PATH, () => tokenAnswer(null));
    let first = true;
    graph.on("GET", DELTA_PATH, (call) => {
      if (call.url.includes("deltatoken")) return new Response(null, { status: 410 });
      const value = first ? [{ id: MESSAGE_ID }] : [];
      first = false;
      return json(JSON.stringify({ value, "@odata.deltaLink": DELTA_LINK }));
    });
    const { runner } = setup();
    await runner.tick();
    later(15 * 60_000);
    await runner.tick();
    const restart = new URL(graph.to("GET", DELTA_PATH).at(-1)?.url ?? "");
    expect(restart.searchParams.get("$filter")).toBe(`receivedDateTime ge ${new Date(NOW.getTime() - 3_600_000).toISOString()}`);
    expect(runner.status()).toMatchObject({ failing: null, counters: { delta_restart: 1 } });
  });
});

describe("chats", () => {
  const CHAT = "19:chat-one@unq.gbl.spaces";
  const message = (id: string, at: string): Record<string, unknown> => ({ id, chatId: CHAT, createdDateTime: at, lastModifiedDateTime: at, messageType: "message", from: { user: { displayName: "Anna" } }, body: { contentType: "text", content: `text ${id}` } });

  it("starts with the day of the first run and stores each chat and closed zone day once", async () => {
    stores.scopes.create("acme");
    graph.on("POST", TOKEN_PATH, () => tokenAnswer(null));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [], "@odata.deltaLink": DELTA_LINK })));
    graph.on("GET", "/me/chats", () => json(JSON.stringify({ value: [{ id: CHAT, lastMessagePreview: { createdDateTime: "2026-11-05T15:00:00Z" } }] })));
    graph.on("GET", `/chats/${encodeURIComponent(CHAT)}/messages`, () => json(JSON.stringify({ value: [message("m2", "2026-11-05T15:00:00Z"), message("m1", "2026-11-05T13:00:00Z"), message("m3", "2026-11-06T09:00:00Z")] })));
    graph.on("GET", `/chats/${encodeURIComponent(CHAT)}/members`, () => json(JSON.stringify({ value: [{ displayName: "Anna", email: "anna@example.org" }] })));
    const { runner } = setup({ chats: true });
    await runner.tick();
    expect(graph.to("GET", "/me/chats")).toHaveLength(0);
    later(24 * 3_600_000);
    await runner.tick();
    const db = stores.scopes.open("acme");
    expect(db.prepare("SELECT id, kind, feeder FROM source").all()).toEqual([{ id: `chat:${CHAT}:m1`, kind: "chat", feeder: "feeder:me-mail" }]);
    const url = new URL(graph.to("GET", `/chats/${encodeURIComponent(CHAT)}/messages`)[0]?.url ?? "");
    expect(url.searchParams.get("$orderby")).toBe("lastModifiedDateTime desc");
    expect(runner.status().failing).toBeNull();
  });
});

describe("cursor discipline (review)", () => {
  const SECOND = "AAMkAGraphMessage-two=";

  it("a transient failure of a mail mid-page keeps the delta cursor where it was; the next run reads the page again", async () => {
    stores.scopes.create("acme");
    answerMail();
    graph.on("POST", TOKEN_PATH, () => tokenAnswer(null));
    let down = true;
    graph.on("GET", mailPath(SECOND), () => (down ? new Response(null, { status: 503 }) : json(mailAnswer({ id: SECOND, internetMessageId: "<mail-two@example.org>", hasAttachments: false }))));
    graph.on("GET", `${mailPath(SECOND)}/attachments`, () => json(JSON.stringify({ value: [] })));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [{ id: MESSAGE_ID }, { id: SECOND }], "@odata.deltaLink": DELTA_LINK })));
    const { runner } = setup();
    await runner.tick();
    expect(cursorOf(ops, OWNER, "delta:inbox")).toBeNull();
    expect(cursorOf(ops, OWNER, "success")).toBeNull();
    expect(runner.status().failing).toBe("http-503");
    down = false;
    later(15 * 60_000);
    await runner.tick();
    expect(cursorOf(ops, OWNER, "delta:inbox")).toBe(DELTA_LINK);
    expect(stores.scopes.open("acme").prepare("SELECT id FROM source ORDER BY id").pluck().all()).toEqual(["mail:<mail-one@example.org>", "mail:<mail-two@example.org>"]);
  });

  it("a mail Graph answers with something unusable is passed with a count and does not hold the folder", async () => {
    stores.scopes.create("acme");
    answerMail();
    graph.on("POST", TOKEN_PATH, () => tokenAnswer(null));
    graph.on("GET", mailPath(SECOND), () => json(JSON.stringify({ not: "a mail" })));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [{ id: SECOND }, { id: MESSAGE_ID }], "@odata.deltaLink": DELTA_LINK })));
    const { runner } = setup();
    await runner.tick();
    expect(runner.status()).toMatchObject({ failing: null, counters: { "refused_mail-invalid": 1, stored: 1 } });
    expect(cursorOf(ops, OWNER, "delta:inbox")).toBe(DELTA_LINK);
  });

  it("a folder stopped at its limit keeps the next link but is no success", async () => {
    stores.scopes.create("acme");
    graph.on("POST", TOKEN_PATH, () => tokenAnswer(null));
    const next = `https://graph.microsoft.com/v1.0${DELTA_PATH}?$skiptoken=page2`;
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: Array.from({ length: 5000 }, (_, i) => ({ id: `gone-${String(i)}`, "@removed": { reason: "deleted" } })), "@odata.nextLink": next })));
    const { runner } = setup();
    await runner.tick();
    expect(cursorOf(ops, OWNER, "delta:inbox")).toBe(next);
    expect(cursorOf(ops, OWNER, "success")).toBeNull();
    expect(runner.status().failing).toBeNull();
  });

  it("a tenant id written upper case in the config still matches Microsoft's lower-case tid", async () => {
    stores.scopes.create("acme");
    graph.fetch = ((orig) => (input: string, init: RequestInit) => orig(input.replace(TENANT.toUpperCase(), TENANT), init))(graph.fetch);
    graph.on("POST", TOKEN_PATH, () => tokenAnswer(null));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [], "@odata.deltaLink": DELTA_LINK })));
    const { runner } = setup({ tenant_id: TENANT.toUpperCase() }, memoryVault([stored("refresh-one", { tenant_id: TENANT.toUpperCase() })]));
    await runner.tick();
    expect(runner.status().failing).toBeNull();
  });
});

describe("chats (review)", () => {
  const CHAT_A = "19:chat-a@unq.gbl.spaces";
  const CHAT_B = "19:chat-b@unq.gbl.spaces";
  const message = (chat: string, id: string, at: string): Record<string, unknown> => ({ id, chatId: chat, createdDateTime: at, lastModifiedDateTime: at, messageType: "message", from: { user: { displayName: "Anna" } }, body: { contentType: "text", content: `text ${id}` } });

  it("a chat whose members answer 404 is skipped, the next chat is still stored", async () => {
    stores.scopes.create("acme");
    graph.on("POST", TOKEN_PATH, () => tokenAnswer(null));
    graph.on("GET", DELTA_PATH, () => json(JSON.stringify({ value: [], "@odata.deltaLink": DELTA_LINK })));
    graph.on("GET", "/me/chats", () => json(JSON.stringify({ value: [CHAT_A, CHAT_B].map((id) => ({ id, lastMessagePreview: { createdDateTime: "2026-11-05T15:00:00Z" } })) })));
    for (const chat of [CHAT_A, CHAT_B]) graph.on("GET", `/chats/${encodeURIComponent(chat)}/messages`, () => json(JSON.stringify({ value: [message(chat, `${chat.slice(3, 9)}-m1`, "2026-11-05T13:00:00Z")] })));
    graph.on("GET", `/chats/${encodeURIComponent(CHAT_A)}/members`, () => new Response(null, { status: 404 }));
    graph.on("GET", `/chats/${encodeURIComponent(CHAT_B)}/members`, () => json(JSON.stringify({ value: [] })));
    const { runner } = setup({ chats: true });
    await runner.tick();
    later(24 * 3_600_000);
    await runner.tick();
    expect(stores.scopes.open("acme").prepare("SELECT id FROM source").pluck().all()).toEqual([`chat:${CHAT_B}:chat-b-m1`]);
  });
});
