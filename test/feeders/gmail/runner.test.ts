import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GmailFeederConfig } from "../../../src/config/feeders.js";
import { parseConfig } from "../../../src/config/file.js";
import type { RunnerDeps } from "../../../src/connectors/runtime/runner.js";
import { addPending, cursorOf, itemOf } from "../../../src/connectors/runtime/state.js";
import { FakeSourceVersionListener } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import { buildRawMailRequest, storeRequest, trustedAuthOf } from "../../../src/feeders/ingest.js";
import { gmailFolderOf, gmailRunner, GMAIL_PENDING_REF } from "../../../src/feeders/gmail/runner.js";
import { parseRawMail } from "../../../src/feeders/mail-parse.js";
import { FeederCounters } from "../../../src/feeders/ops-tables.js";
import { jsonLogger } from "../../../src/log.js";
import { opsDbWith } from "../../helpers/migrate-with.js";
import { validConfig } from "../../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { FakeGmail, OWN_RESULT, rawMail } from "./fake-gmail.js";

const OWNER = "feeder:gmail-one";
const MINUTE = 60_000;
const SECRETS = { kind: "gmail" as const, clientSecret: "client-secret-value", refreshToken: "refresh-token-value" };

function feederJson(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "gmail-one", kind: "gmail", mailbox: "anna@example.org", scope: "acme", client_id: "1234567890-abc.apps.googleusercontent.com", ...changes };
}

let stores: Stores;
let ops: Db;
let gmail: FakeGmail;
let listener: FakeSourceVersionListener;
let now: Date;
let logs: string[];

beforeEach(() => {
  stores = openStores(tempDir());
  ops = opsDbWith([]);
  gmail = new FakeGmail();
  listener = new FakeSourceVersionListener();
  now = NOW;
  logs = [];
});
afterEach(() => {
  closeStores(stores);
  ops.close();
});

function createScope(name: string): Db {
  stores.scopes.create(name);
  const db = stores.scopes.open(name);
  return db;
}

function setup(changes: Record<string, unknown> = {}) {
  const config = parseConfig({ ...validConfig(), feeders: [feederJson(changes)] });
  const feeder = config.feeders[0] as GmailFeederConfig;
  const deps: RunnerDeps = { ops, scopes: stores.scopes, config, fetch: gmail.fetch, now: () => now, release: undefined, log: jsonLogger((line) => logs.push(line), () => now), listener };
  return { config, feeder, runner: gmailRunner(feeder, SECRETS, deps) };
}

const sources = (db: Db): string[] => (db.prepare("SELECT id FROM source ORDER BY id").all() as { id: string }[]).map((r) => r.id);
const events = (db: Db): unknown[] => db.prepare("SELECT source_id, kind, actor FROM source_event ORDER BY id").all();
const later = (minutes: number): void => {
  now = new Date(now.getTime() + minutes * MINUTE);
};

describe("first sync", () => {
  it("runs once when ticks overlap: a tick during the first sync joins it", async () => {
    createScope("acme");
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org" }), labels: ["INBOX"] });
    const { runner } = setup();
    await Promise.all([runner.tick(), runner.tick(), runner.tick()]);
    expect(gmail.count("GET /gmail/v1/users/me/profile")).toBe(1);
    expect(gmail.count("GET /gmail/v1/users/me/messages/m1")).toBe(1);
  });

  it("takes the historyId from the profile and reads only the last 7 days of each label", async () => {
    const acme = createScope("acme");
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org", authResults: [OWN_RESULT] }), labels: ["INBOX"] });
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org" }), labels: ["SENT"] });
    gmail.messages.set("m3", { bytes: rawMail({ messageId: "a3@example.org" }), labels: ["SPAM"] });
    const { runner } = setup();
    await runner.tick();

    expect(sources(acme)).toEqual(["mail:<a1@example.org>", "mail:<a2@example.org>"]);
    expect(listener.jobs.map((j) => j.source_id)).toEqual(["mail:<a1@example.org>", "mail:<a2@example.org>"]);
    expect(cursorOf(ops, OWNER, "history")).toBe("1000");
    const after = `after%3A${String(Math.floor(NOW.getTime() / 1000) - 7 * 86_400)}`;
    expect(gmail.calls.filter((c) => c.includes("/messages?"))).toEqual([expect.stringContaining(`q=${after}&labelIds=INBOX`), expect.stringContaining(`q=${after}&labelIds=SENT`)]);
    expect(gmail.count("GET /gmail/v1/users/me/history")).toBe(0);
    expect(acme.prepare("SELECT link FROM source WHERE id = 'mail:<a1@example.org>'").get()).toEqual({ link: "https://mail.google.com/mail/u/0/#all/m1" });
    expect(itemOf(ops, OWNER, "gmail:m1")).toMatchObject({ scope: "acme", source_id: "mail:<a1@example.org>", state: "present" });
    expect(runner.status()).toMatchObject({ owner: OWNER, kind: "gmail", failing: null, items: { present: 2, gone: 0 }, last_success_at: NOW.toISOString() });
    expect(acme.prepare("SELECT source_id, folder FROM source_sighting ORDER BY source_id").all()).toEqual([
      { source_id: "mail:<a1@example.org>", folder: "received" },
      { source_id: "mail:<a2@example.org>", folder: "sent" },
    ]);
  });

  it("proves a sent sighting by the profile's address (architecture.md §17.9 S2)", async () => {
    const acme = createScope("acme");
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org" }), labels: ["SENT"] });
    await setup().runner.tick();
    expect(acme.prepare("SELECT folder, proof, text_form FROM source_sighting").all()).toEqual([{ folder: "sent", proof: "gmail-account", text_form: "plain" }]);
  });

  it("V7b: a Sent mail of HTML alone is sighted with text_form html (architecture.md §17.3, condition 5)", async () => {
    const acme = createScope("acme");
    const html = ["Message-ID: <h1@example.org>", "Date: Tue, 03 Nov 2026 09:15:00 +0100", "From: Anna Muster <anna@example.org>", "Subject: Haken", "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "", "<p>Bitte die Lieferzeit der Haken bis Freitag bestätigen.</p>"];
    gmail.messages.set("m3", { bytes: Buffer.from(html.join("\r\n"), "utf8"), labels: ["SENT"] });
    await setup().runner.tick();
    expect(acme.prepare("SELECT folder, text_form FROM source_sighting").all()).toEqual([{ folder: "sent", text_form: "html" }]);
  });

  it("a profile that does not answer proves nothing: stored, not sighted as sent, counted", async () => {
    const acme = createScope("acme");
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org" }), labels: ["SENT"] });
    gmail.profileFailsFrom = 2;
    const { runner } = setup();
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a2@example.org>"]);
    expect(acme.prepare("SELECT count(*) FROM source_sighting").pluck().get()).toBe(0);
    expect(runner.status().counters.sighting_unproven).toBe(1);
  });

  it("a token of another account than the mailbox: the mail is stored, the sent sighting is not", async () => {
    const acme = createScope("acme");
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org" }), labels: ["INBOX"] });
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org" }), labels: ["SENT"] });
    const { runner } = setup({ mailbox: "chef@example.org" });
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a1@example.org>", "mail:<a2@example.org>"]);
    expect(acme.prepare("SELECT source_id, folder FROM source_sighting").all()).toEqual([{ source_id: "mail:<a1@example.org>", folder: "received" }]);
    expect(gmail.calls.filter((call) => call === "GET /gmail/v1/users/me/profile")).toHaveLength(2);
  });

  it("sights by label: SENT is sent, a draft nowhere (architecture.md §17.3)", () => {
    expect(gmailFolderOf(["INBOX"])).toBe("received");
    expect(gmailFolderOf(["SENT"])).toBe("sent");
    expect(gmailFolderOf(["SENT", "INBOX"])).toBe("sent");
    expect(gmailFolderOf(["DRAFT"])).toBeNull();
    expect(gmailFolderOf(["SENT", "DRAFT"])).toBeNull();
  });

  it("renews the watch with the topic and labels, then not again within 24 h", async () => {
    createScope("acme");
    const { runner } = setup({ topic: "projects/acme-mail/topics/gmail-push", push_service_account: "push@acme-mail.iam.gserviceaccount.com" });
    await runner.tick();
    later(23 * 60);
    await runner.tick();
    expect(gmail.count("POST /gmail/v1/users/me/watch")).toBe(1);
    expect(JSON.parse(gmail.bodies.find((b) => b.includes("topicName")) ?? "{}")).toEqual({ topicName: "projects/acme-mail/topics/gmail-push", labelIds: ["INBOX", "SENT"], labelFilterBehavior: "include" });
    later(61);
    await runner.tick();
    expect(gmail.count("POST /gmail/v1/users/me/watch")).toBe(2);
  });
});

describe("after the first sync", () => {
  async function synced(changes: Record<string, unknown> = {}) {
    const acme = createScope("acme");
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org" }), labels: ["INBOX"] });
    const made = setup(changes);
    await made.runner.tick();
    return { acme, ...made };
  }

  it("a lost notification: the poll fetches the new mail after poll_minutes, not before", async () => {
    const { acme, runner } = await synced();
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org" }), labels: ["INBOX"] });
    gmail.histories.set("1000", { changes: [{ added: { id: "m2", labels: ["INBOX"] } }], historyId: "1005" });
    later(14);
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a1@example.org>"]);
    later(1);
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a1@example.org>", "mail:<a2@example.org>"]);
    expect(cursorOf(ops, OWNER, "history")).toBe("1005");
  });

  it("a push reads at once and is cleared", async () => {
    const { acme, runner } = await synced();
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org" }), labels: ["INBOX"] });
    gmail.histories.set("1000", { changes: [{ added: { id: "m2", labels: ["INBOX"] } }], historyId: "1005" });
    addPending(ops, OWNER, [GMAIL_PENDING_REF], now);
    later(1);
    await runner.tick();
    expect(sources(acme)).toHaveLength(2);
    expect(runner.status().pending).toBe(0);
  });

  it("a double delivery gives one source and one job, and reads the message once", async () => {
    const { acme, runner } = await synced();
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org" }), labels: ["INBOX"] });
    const page = { changes: [{ added: { id: "m2", labels: ["INBOX"] } }, { added: { id: "m2", labels: ["INBOX"] } }], historyId: "1005" };
    gmail.histories.set("1000", page);
    gmail.histories.set("1005", page);
    for (let i = 0; i < 2; i += 1) {
      addPending(ops, OWNER, [GMAIL_PENDING_REF], now);
      addPending(ops, OWNER, [GMAIL_PENDING_REF], now);
      later(1);
      await runner.tick();
    }
    expect(sources(acme)).toHaveLength(2);
    expect(listener.jobs.filter((j) => j.source_id === "mail:<a2@example.org>")).toHaveLength(1);
    expect(gmail.count("GET /gmail/v1/users/me/messages/m2")).toBe(1);
  });

  it("a deleted message leaves a note and removes nothing; a returning one a second note", async () => {
    const { acme, runner } = await synced();
    gmail.histories.set("1000", { changes: [{ deleted: "m1" }], historyId: "1004" });
    later(15);
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a1@example.org>"]);
    expect(events(acme)).toEqual([{ source_id: "mail:<a1@example.org>", kind: "deleted-upstream", actor: OWNER }]);
    expect(runner.status().items).toEqual({ present: 0, gone: 1 });

    gmail.histories.set("1004", { changes: [{ added: { id: "m1", labels: ["INBOX"] } }], historyId: "1006" });
    later(15);
    await runner.tick();
    expect(events(acme)).toEqual([
      { source_id: "mail:<a1@example.org>", kind: "deleted-upstream", actor: OWNER },
      { source_id: "mail:<a1@example.org>", kind: "restored-upstream", actor: OWNER },
    ]);
    expect(listener.jobs).toHaveLength(1);
  });

  it("history 404 gives a full sync from the date of the last success", async () => {
    const { acme, runner } = await synced();
    gmail.histories.set("1000", { status: 404, body: '{"error":{"code":404,"status":"NOT_FOUND"}}' });
    gmail.historyId = "2000";
    gmail.messages.set("m4", { bytes: rawMail({ messageId: "a4@example.org" }), labels: ["SENT"] });
    later(15);
    await runner.tick();
    expect(sources(acme)).toContain("mail:<a4@example.org>");
    expect(gmail.calls.filter((c) => c.includes("/messages?")).slice(-2)).toEqual([
      expect.stringContaining(`q=after%3A${String(NOW.getTime() / 1000)}&labelIds=INBOX`),
      expect.stringContaining(`q=after%3A${String(NOW.getTime() / 1000)}&labelIds=SENT`),
    ]);
    expect(cursorOf(ops, OWNER, "history")).toBe("2000");
    expect(gmail.count("GET /gmail/v1/users/me/messages/m1")).toBe(1);
  });

  it("a mail too large to read is refused, and the history moves on to the next one", async () => {
    const { acme, runner } = await synced();
    const huge = new Uint8Array(38 * 1024 * 1024).fill(0x41);
    gmail.messages.set("m6", { bytes: huge, labels: ["INBOX"] });
    gmail.messages.set("m7", { bytes: rawMail({ messageId: "a7@example.org" }), labels: ["INBOX"] });
    gmail.histories.set("1000", { changes: [{ added: { id: "m6", labels: ["INBOX"] } }, { added: { id: "m7", labels: ["INBOX"] } }], historyId: "1007" });
    later(15);
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a1@example.org>", "mail:<a7@example.org>"]);
    expect(runner.status().counters["refused_mail-too-large"]).toBe(1);
    expect(cursorOf(ops, OWNER, "history")).toBe("1007");
  });

  it("a refused mail is counted, never logged with content and not read again by the next history", async () => {
    const { acme, runner } = await synced();
    gmail.messages.set("m5", { bytes: rawMail({ messageId: "a5@example.org", subject: "Geheimes Angebot", text: "   \r\n" }), labels: ["INBOX"] });
    gmail.histories.set("1000", { changes: [{ added: { id: "m5", labels: ["INBOX"] } }], historyId: "1005" });
    later(15);
    await runner.tick();
    later(15);
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a1@example.org>"]);
    expect(runner.status().counters["refused_mail-no-text"]).toBe(1);
    expect(gmail.count("GET /gmail/v1/users/me/messages/m5")).toBe(1);
    expect(logs.join("")).not.toMatch(/Geheimes|a5@example|bob@example/);
    expect(cursorOf(ops, OWNER, "history")).toBe("1005");
  });

  it("a rate limit keeps the cursor and waits as long as Gmail says", async () => {
    const { runner } = await synced();
    gmail.histories.set("1000", { status: 429, headers: { "retry-after": "600" } });
    later(15);
    await runner.tick();
    expect(runner.status().failing).toBe("rate-limited");
    expect(cursorOf(ops, OWNER, "history")).toBe("1000");
    gmail.histories.delete("1000");
    addPending(ops, OWNER, [GMAIL_PENDING_REF], now);
    later(5);
    await runner.tick();
    expect(gmail.count("GET /gmail/v1/users/me/history")).toBe(1);
    later(6);
    await runner.tick();
    expect(runner.status().failing).toBeNull();
  });
});

describe("scopes", () => {
  it("a missing scope moves no cursor and stores nowhere; once it exists, the waiting push is read", async () => {
    const acme = createScope("acme");
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org" }), labels: ["INBOX"] });
    const { runner } = setup({ scope: "beta" });
    addPending(ops, OWNER, [GMAIL_PENDING_REF], now);
    await runner.tick();
    expect(runner.status()).toMatchObject({ failing: "scope-unavailable", pending: 1, last_success_at: null });
    expect(cursorOf(ops, OWNER, "history")).toBeNull();
    expect(gmail.calls).toEqual([]);

    const beta = createScope("beta");
    later(1);
    await runner.tick();
    expect(sources(beta)).toEqual(["mail:<a1@example.org>"]);
    expect(sources(acme)).toEqual([]);
  });

  it("the same Message-ID from a second feeder stays one source with one job", async () => {
    const acme = createScope("acme");
    const bytes = rawMail({ messageId: "a1@example.org" });
    const { config, runner } = setup();
    const mail = parseRawMail(bytes);
    if (mail === null) throw new Error("unparsable");
    const built = buildRawMailRequest(mail, [], { scope: "acme", limits: config.limits, auth: undefined, link: null });
    if (!built.ok) throw new Error(built.code);
    const log = jsonLogger(() => undefined);
    storeRequest({ ops, scopes: stores.scopes, config, now: () => now, release: undefined, log, counters: new FeederCounters(() => now, log), listener }, "proton-one", acme, built.request);

    gmail.messages.set("m1", { bytes, labels: ["INBOX"] });
    await runner.tick();
    expect(sources(acme)).toEqual(["mail:<a1@example.org>"]);
    expect(listener.jobs).toHaveLength(1);
    expect(itemOf(ops, OWNER, "gmail:m1")?.state).toBe("present");
  });
});

describe("content", () => {
  it("a forged second Authentication-Results does not count", async () => {
    const acme = createScope("acme");
    const forged = "mx.google.com; dmarc=pass header.from=bank.example.org";
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org", authResults: [OWN_RESULT, forged] }), labels: ["INBOX"] });
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org", authResults: ["relay.example.net; dmarc=none", forged] }), labels: ["INBOX"] });
    await setup().runner.tick();
    const auth = acme.prepare("SELECT source_id, authentication_results FROM source_auth ORDER BY source_id").all();
    expect(auth).toEqual([{ source_id: "mail:<a1@example.org>", authentication_results: JSON.stringify([OWN_RESULT]) }]);
    const mail = parseRawMail(gmail.messages.get("m1")?.bytes ?? new Uint8Array());
    expect(mail === null ? null : trustedAuthOf(mail.headers, "mx.google.com")?.authentication_results).toEqual([OWN_RESULT]);
  });

  it("a sent mail or a draft gets no auth, even with Gmail's own Authentication-Results on top", async () => {
    const acme = createScope("acme");
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org", authResults: [OWN_RESULT] }), labels: ["SENT"] });
    gmail.messages.set("m2", { bytes: rawMail({ messageId: "a2@example.org", authResults: [OWN_RESULT] }), labels: ["DRAFT"] });
    gmail.messages.set("m3", { bytes: rawMail({ messageId: "a3@example.org", authResults: [OWN_RESULT] }), labels: ["INBOX"] });
    await setup().runner.tick();
    expect(acme.prepare("SELECT source_id FROM source_auth ORDER BY source_id").all()).toEqual([{ source_id: "mail:<a3@example.org>" }]);
  });

  it("a PDF attachment with a text layer is stored as text-layer", async () => {
    const acme = createScope("acme");
    gmail.messages.set("m1", { bytes: rawMail({ messageId: "a1@example.org", pdf: [["Angebot 4711", "Lieferung bis Freitag"]] }), labels: ["INBOX"] });
    await setup().runner.tick();
    const rows = acme.prepare("SELECT filename, media_type, text, text_origin FROM source_attachment").all() as { filename: string; media_type: string; text: string | null; text_origin: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ filename: "angebot.pdf", media_type: "application/pdf", text_origin: "text-layer" });
    expect(rows[0]?.text).toContain("Angebot 4711");
  });
});
