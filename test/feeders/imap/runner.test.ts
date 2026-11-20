import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ImapFeederConfig, ImapSecrets } from "../../../src/config/feeders.js";
import { parseConfig } from "../../../src/config/file.js";
import type { RunnerDeps } from "../../../src/connectors/runtime/runner.js";
import { cursorOf, itemsWithPrefix } from "../../../src/connectors/runtime/state.js";
import { FakeSourceVersionListener } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import { buildRawMailRequest, storeNotified } from "../../../src/feeders/ingest.js";
import { parseRawMail } from "../../../src/feeders/mail-parse.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { imapRunner } from "../../../src/feeders/imap/runner.js";
import { ImapSessionError, MAX_RAW_MAIL_BYTES } from "../../../src/feeders/imap/session.js";
import { jsonLogger } from "../../../src/log.js";
import { rawMail } from "../../fixtures/feeders/imap/mails.js";
import { pdfWithPages } from "../../fixtures/feeders/pdf.js";
import { opsDbWith } from "../../helpers/migrate-with.js";
import { validConfig } from "../../support/config.js";
import { closeStores, openStores, tempDir, type Stores } from "../../support/db.js";
import { FakeImap, READ_ONLY_COMMAND } from "./fake-session.js";

const SECRETS: ImapSecrets = { kind: "imap", password: "bridge-pass-not-real" };
const OWNER = "feeder:proton";
const HOUR_MS = 3_600_000;

function feederOf(folders: ImapFeederConfig["folders"] = [{ path: "INBOX", scope: "acme", role: "received" }, { path: "Sent", scope: "acme", role: "sent" }]): ImapFeederConfig {
  return { id: "proton", kind: "imap", mailbox: "anna@example.org", host: "127.0.0.1", port: 1143, tls: "starttls", username: "anna@example.org", folders, poll_minutes: 5 };
}

let stores: Stores;
let ops: Db;
let acme: Db;
let imap: FakeImap;
let listener: FakeSourceVersionListener;
let logs: string[];
let clock: Date;

function deps(): RunnerDeps {
  return {
    ops,
    scopes: stores.scopes,
    config: parseConfig(validConfig()),
    fetch: () => Promise.reject(new Error("no network in tests")),
    now: () => clock,
    release: undefined, log: jsonLogger((line) => logs.push(line), () => clock),
    listener,
  };
}

function later(ms: number): void {
  clock = new Date(clock.getTime() + ms);
}

const sources = (db: Db = acme): string[] => (db.prepare("SELECT id FROM source ORDER BY id").all() as { id: string }[]).map((r) => r.id);
const events = (db: Db = acme): { source_id: string; kind: string }[] => db.prepare("SELECT source_id, kind FROM source_event ORDER BY rowid").all() as { source_id: string; kind: string }[];
const fetches = (): string[] => imap.commands.filter((c) => c.startsWith("UID FETCH"));

beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  acme = stores.scopes.open("acme");
  ops = opsDbWith([]);
  imap = new FakeImap();
  imap.folder("INBOX");
  imap.folder("Sent", "11");
  listener = new FakeSourceVersionListener();
  logs = [];
  clock = new Date("2026-11-05T12:00:00.000Z");
});

afterEach(() => {
  ops.close();
  closeStores(stores);
});

describe("imapRunner: first sync and cursor", () => {
  it("stores every message of every folder, sets the cursors after the store and uses only EXAMINE and BODY.PEEK", async () => {
    imap.deliver("INBOX", rawMail({ id: "m1@example.org" }));
    imap.deliver("INBOX", rawMail({ id: "m2@example.org", subject: "Angebot" }));
    imap.deliver("Sent", rawMail({ id: "m3@example.org", from: "Anna Muster <anna@example.org>" }));
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();

    expect(sources()).toEqual(["mail:<m1@example.org>", "mail:<m2@example.org>", "mail:<m3@example.org>"]);
    expect(listener.jobs).toHaveLength(3);
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBe("7:2");
    expect(cursorOf(ops, OWNER, "folder:Sent")).toBe("11:1");
    expect(itemsWithPrefix(ops, OWNER, "imap:INBOX:").map((i) => i.external_id)).toEqual(["imap:INBOX:7:1", "imap:INBOX:7:2"]);
    expect(imap.commands.every((c) => READ_ONLY_COMMAND.test(c))).toBe(true);
    expect(imap.commands.some((c) => /^(?:SELECT|STORE|UID STORE|EXPUNGE|COPY|MOVE|APPEND)\b/.test(c))).toBe(false);
    expect(runner.status()).toMatchObject({ owner: OWNER, kind: "imap", scopes: ["acme"], failing: null, items: { present: 3, gone: 0 }, pending: 0, last_success_at: clock.toISOString() });
  });

  it("waits poll_minutes between passes and then reads only the UIDs above the cursor", async () => {
    imap.deliver("INBOX", rawMail({ id: "m1@example.org" }));
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();
    imap.deliver("INBOX", rawMail({ id: "m2@example.org" }));
    imap.commands.length = 0;
    later(4 * 60_000);
    await runner.tick();
    expect(imap.commands).toEqual([]);
    later(60_000);
    await runner.tick();
    expect(imap.commands).toContain("UID SEARCH UID 2:*");
    expect(fetches()).toEqual(["UID FETCH 2 RFC822.SIZE", "UID FETCH 2 BODY.PEEK[]"]);
    expect(sources()).toHaveLength(2);
  });
});

describe("imapRunner: a lost pass catches up", () => {
  it("sets the failing code on a refused connection, never throws, and reads everything on the next tick", async () => {
    imap.deliver("INBOX", rawMail({ id: "m1@example.org" }));
    imap.failConnect = new ImapSessionError("imap-connect-failed");
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await expect(runner.tick()).resolves.toBeUndefined();
    expect(runner.status()).toMatchObject({ failing: "imap-connect-failed", last_success_at: null });
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBeNull();

    imap.deliver("INBOX", rawMail({ id: "m2@example.org" }));
    await runner.tick();
    expect(sources()).toEqual(["mail:<m1@example.org>", "mail:<m2@example.org>"]);
    expect(runner.status().failing).toBeNull();
  });

  it("keeps the cursor at the last stored message when the connection breaks mid-folder", async () => {
    for (const n of [1, 2, 3]) imap.deliver("INBOX", rawMail({ id: `m${String(n)}@example.org` }));
    imap.failFetch = { uid: 2, error: new ImapSessionError("imap-timeout") };
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBe("7:1");
    expect(runner.status().failing).toBe("imap-timeout");
    expect(imap.commands.at(-1)).toBe("LOGOUT");

    await runner.tick();
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBe("7:3");
    expect(sources()).toHaveLength(3);
    expect(listener.jobs).toHaveLength(3);
  });
});

describe("imapRunner: one mail, one source", () => {
  it("a double delivery in one folder is one source and one job", async () => {
    const bytes = rawMail({ id: "twice@example.org" });
    imap.deliver("INBOX", bytes);
    imap.deliver("INBOX", bytes);
    await imapRunner(feederOf(), SECRETS, deps(), imap.open).tick();
    expect(sources()).toEqual(["mail:<twice@example.org>"]);
    expect(listener.jobs).toHaveLength(1);
    expect(itemsWithPrefix(ops, OWNER, "imap:INBOX:")).toHaveLength(2);
  });

  it("the same mail in INBOX and Sent is one source", async () => {
    imap.deliver("INBOX", rawMail({ id: "both@example.org" }));
    imap.deliver("Sent", rawMail({ id: "both@example.org" }));
    await imapRunner(feederOf(), SECRETS, deps(), imap.open).tick();
    expect(sources()).toEqual(["mail:<both@example.org>"]);
    expect(listener.jobs).toHaveLength(1);
    expect(acme.prepare("SELECT count(*) AS n FROM source_version").get()).toEqual({ n: 0 });
    // Each folder's role is the folder of its sighting (architecture.md §17.3).
    expect(acme.prepare("SELECT feeder, mailbox, folder FROM source_sighting ORDER BY folder").all()).toEqual([
      { feeder: OWNER, mailbox: "anna@example.org", folder: "received" },
      { feeder: OWNER, mailbox: "anna@example.org", folder: "sent" },
    ]);
  });

  it("a folder with role sent the server does not mark \\Sent: stored, not sighted as sent (architecture.md §17.9 S2)", async () => {
    imap.sentPaths = new Set();
    imap.deliver("INBOX", rawMail({ id: "in@example.org" }));
    imap.deliver("Sent", rawMail({ id: "out@example.org" }));
    await imapRunner(feederOf(), SECRETS, deps(), imap.open).tick();
    expect(sources()).toEqual(["mail:<in@example.org>", "mail:<out@example.org>"]);
    expect(acme.prepare("SELECT source_id, folder, proof FROM source_sighting").all()).toEqual([{ source_id: "mail:<in@example.org>", folder: "received", proof: null }]);
  });

  it("a refused LIST stores without a sent sighting and goes on; a LIST timeout fails the pass", async () => {
    imap.deliver("Sent", rawMail({ id: "out@example.org" }));
    imap.failList = new ImapSessionError("imap-command-failed");
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();
    expect(sources()).toEqual(["mail:<out@example.org>"]);
    expect(acme.prepare("SELECT count(*) FROM source_sighting").pluck().get()).toBe(0);
    expect(runner.status()).toMatchObject({ failing: null, counters: { "sent-list-failed:imap-command-failed": 1, "sighting-unproven": 1 } });

    imap.failList = new ImapSessionError("imap-timeout");
    later(6 * 60_000);
    await runner.tick();
    expect(runner.status()).toMatchObject({ failing: "imap-timeout" });
  });

  it("a marked Sent folder proves the sighting, read by one LIST per pass", async () => {
    imap.deliver("Sent", rawMail({ id: "out@example.org" }));
    await imapRunner(feederOf(), SECRETS, deps(), imap.open).tick();
    expect(acme.prepare("SELECT folder, proof, text_form FROM source_sighting").all()).toEqual([{ folder: "sent", proof: "imap-special-use", text_form: "plain" }]);
    expect(imap.commands.filter((command) => command.startsWith("LIST"))).toHaveLength(1);
  });

  it("V7b: a Sent mail of HTML alone is sighted with text_form html (architecture.md §17.3, condition 5)", async () => {
    const html = ["Message-ID: <h1@example.org>", "Date: Tue, 03 Nov 2026 09:15:00 +0100", "From: Anna Muster <anna@example.org>", "Subject: Haken", "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "", "<p>Bitte die Lieferzeit der Haken bis Freitag bestätigen.</p>"];
    imap.deliver("Sent", Buffer.from(html.join("\r\n"), "utf8"));
    await imapRunner(feederOf(), SECRETS, deps(), imap.open).tick();
    expect(acme.prepare("SELECT folder, text_form FROM source_sighting").all()).toEqual([{ folder: "sent", text_form: "html" }]);
  });

  it("a login other than the mailbox stores the mail but sights it nowhere (architecture.md §17.3)", async () => {
    imap.deliver("Sent", rawMail({ id: "assist@example.org" }));
    await imapRunner({ ...feederOf(), username: "assistenz@example.org" }, SECRETS, deps(), imap.open).tick();
    expect(sources()).toEqual(["mail:<assist@example.org>"]);
    expect(acme.prepare("SELECT count(*) AS n FROM source_sighting").get()).toEqual({ n: 0 });
  });

  it("a new UIDVALIDITY re-reads the folder without a duplicate, a job or a deletion note", async () => {
    imap.deliver("INBOX", rawMail({ id: "m1@example.org" }));
    imap.deliver("INBOX", rawMail({ id: "m2@example.org" }));
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();
    imap.renumber("INBOX", "8");
    later(5 * 60_000);
    await runner.tick();

    expect(sources()).toEqual(["mail:<m1@example.org>", "mail:<m2@example.org>"]);
    expect(listener.jobs).toHaveLength(2);
    expect(events()).toEqual([]);
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBe("8:2");
    const items = itemsWithPrefix(ops, OWNER, "imap:INBOX:");
    expect(items.filter((i) => i.state === "present").map((i) => i.external_id)).toEqual(["imap:INBOX:8:1", "imap:INBOX:8:2"]);
    expect(items.filter((i) => i.state === "gone").map((i) => i.external_id)).toEqual(["imap:INBOX:7:1", "imap:INBOX:7:2"]);
    expect(runner.status().counters["uidvalidity-changed"]).toBe(1);
  });
});

describe("imapRunner: deleted upstream", () => {
  it("notes a deleted message once at the daily sweep, removes nothing, and notes its return", async () => {
    const bytes = rawMail({ id: "gone@example.org" });
    imap.deliver("INBOX", bytes);
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();
    imap.folder("INBOX").messages.delete(1);

    later(6 * HOUR_MS);
    await runner.tick();
    expect(events()).toEqual([]);

    later(18 * HOUR_MS);
    await runner.tick();
    expect(events()).toEqual([{ source_id: "mail:<gone@example.org>", kind: "deleted-upstream" }]);
    expect(sources()).toEqual(["mail:<gone@example.org>"]);
    expect(runner.status().items).toEqual({ present: 0, gone: 1 });

    later(24 * HOUR_MS);
    await runner.tick();
    expect(events()).toHaveLength(1);

    imap.deliver("INBOX", bytes);
    later(5 * 60_000);
    await runner.tick();
    expect(events().map((e) => e.kind)).toEqual(["deleted-upstream", "restored-upstream"]);
    expect(listener.jobs).toHaveLength(1);
  });

  it("a mail deleted from INBOX but kept in Sent is not gone", async () => {
    imap.deliver("INBOX", rawMail({ id: "kept@example.org" }));
    imap.deliver("Sent", rawMail({ id: "kept@example.org" }));
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();
    imap.folder("INBOX").messages.delete(1);
    later(25 * HOUR_MS);
    await runner.tick();
    expect(events()).toEqual([]);
    expect(runner.status().items).toEqual({ present: 1, gone: 1 });
  });
});

describe("imapRunner: wrong or missing scope", () => {
  it("does not move the cursor of a folder whose scope has no file, and reads it once the scope exists", async () => {
    imap.deliver("INBOX", rawMail({ id: "m1@example.org" }));
    const runner = imapRunner(feederOf([{ path: "INBOX", scope: "beta", role: "received" }]), SECRETS, deps(), imap.open);
    await runner.tick();
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBeNull();
    expect(imap.commands).not.toContain("EXAMINE INBOX");
    expect(runner.status().failing).toBe("scope-unavailable");

    stores.scopes.create("beta");
    const beta = stores.scopes.open("beta");
    later(5 * 60_000);
    await runner.tick();
    expect(sources(beta)).toEqual(["mail:<m1@example.org>"]);
    expect(runner.status().failing).toBeNull();
  });

  it("passes over a scope the instance does not know, and still reads the other folders", async () => {
    imap.deliver("INBOX", rawMail({ id: "m1@example.org" }));
    imap.deliver("Sent", rawMail({ id: "m2@example.org" }));
    const runner = imapRunner(feederOf([{ path: "INBOX", scope: "gamma", role: "received" }, { path: "Sent", scope: "acme", role: "sent" }]), SECRETS, deps(), imap.open);
    await runner.tick();
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBeNull();
    expect(sources()).toEqual(["mail:<m2@example.org>"]);
    expect(runner.status()).toMatchObject({ failing: "scope-unavailable", counters: { "folder-skipped:scope-unavailable": 1 } });
  });
});

describe("imapRunner: what a message becomes", () => {
  it("an Authentication-Results header does not make the sender checked: no auth is stored", async () => {
    imap.deliver("INBOX", rawMail({ id: "auth@example.org", headers: ["Authentication-Results: mail.protonmail.ch; dkim=pass header.d=example.org; spf=pass; dmarc=pass header.from=example.org"] }));
    await imapRunner(feederOf(), SECRETS, deps(), imap.open).tick();
    expect(sources()).toEqual(["mail:<auth@example.org>"]);
    expect(acme.prepare("SELECT count(*) AS n FROM source_auth").get()).toEqual({ n: 0 });
  });

  it("a PDF attachment with a text layer is stored as text-layer", async () => {
    const pdf = pdfWithPages([["Lieferschein 4711", "Haken verzinkt"]]);
    imap.deliver("INBOX", rawMail({ id: "pdf@example.org", pdf: { filename: "lieferschein.pdf", bytes: pdf } }));
    await imapRunner(feederOf(), SECRETS, deps(), imap.open).tick();
    const row = acme.prepare("SELECT filename, text_origin, text FROM source_attachment WHERE source_id = ?").get("mail:<pdf@example.org>") as { filename: string; text_origin: string; text: string };
    expect(row).toMatchObject({ filename: "lieferschein.pdf", text_origin: "text-layer" });
    expect(row.text).toContain("Lieferschein 4711");
  });

  it("never reads a message over the size limit: refused by its RFC822.SIZE, and the next one is stored", async () => {
    imap.deliver("INBOX", rawMail({ id: "gross@example.org" }));
    imap.deliver("INBOX", rawMail({ id: "ok@example.org" }));
    imap.sizes.set(1, MAX_RAW_MAIL_BYTES + 1);
    const runner = imapRunner(feederOf([{ path: "INBOX", scope: "acme", role: "received" }]), SECRETS, deps(), imap.open);
    await runner.tick();
    expect(sources()).toEqual(["mail:<ok@example.org>"]);
    expect(runner.status().counters["refused:mail-too-large"]).toBe(1);
    expect(fetches()).toEqual(["UID FETCH 1 RFC822.SIZE", "UID FETCH 2 RFC822.SIZE", "UID FETCH 2 BODY.PEEK[]"]);
  });

  it("a mail another feeder already stored is a foreign copy and kept as a present item here", async () => {
    const bytes = rawMail({ id: "beide@example.org" });
    const parsedMail = parseRawMail(bytes);
    const built = parsedMail === null ? null : buildRawMailRequest(parsedMail, [], { scope: "acme", limits: parseConfig(validConfig()).limits, auth: undefined, link: null });
    if (built?.ok !== true) throw new Error("fixture mail not buildable");
    const config = parseConfig(validConfig());
    storeNotified(acme, built.request, { feeder: "feeder:gmail-one", now: clock, search: searchSettings(config), approval: config.approval, release: undefined, agentEmails: new Set<string>(), log: deps().log }, { listener, extract: true });
    imap.deliver("INBOX", bytes);
    const runner = imapRunner(feederOf([{ path: "INBOX", scope: "acme", role: "received" }]), SECRETS, deps(), imap.open);
    await runner.tick();
    expect(runner.status().counters.foreign_copy).toBe(1);
    expect(itemsWithPrefix(ops, OWNER, "imap:INBOX:").map((i) => [i.source_id, i.state])).toEqual([["mail:<beide@example.org>", "present"]]);
  });

  it("counts a refused message, moves past it, never fetches it again and logs no content", async () => {
    imap.deliver("INBOX", rawMail({ id: null, subject: "Geheimer Betreff", body: "Geheimer Inhalt\r\n" }));
    imap.deliver("INBOX", rawMail({ id: "ok@example.org" }));
    const runner = imapRunner(feederOf(), SECRETS, deps(), imap.open);
    await runner.tick();
    expect(sources()).toEqual(["mail:<ok@example.org>"]);
    expect(runner.status().counters["refused:mail-no-id"]).toBe(1);
    expect(cursorOf(ops, OWNER, "folder:INBOX")).toBe("7:2");

    imap.commands.length = 0;
    later(5 * 60_000);
    await runner.tick();
    expect(fetches()).toEqual([]);
    const log = logs.join("");
    expect(log).toContain("imap-message-refused");
    for (const secret of ["Geheimer", "bob@example.org", "Lieferzeit", SECRETS.password]) expect(log).not.toContain(secret);
  });
});
