import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import { FakeSourceVersionListener } from "../../src/contracts/fakes/index.js";
import type { Db } from "../../src/db/connection.js";
import { searchSettings } from "../../src/domain/rules.js";
import { NO_SOURCE_LIMITS, SourceRequest } from "../../src/domain/source-schemas.js";
import { buildRawMailRequest, storeNotified, trustedAuthOf } from "../../src/feeders/ingest.js";
import { parseRawMail, type RawMail } from "../../src/feeders/mail-parse.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";

const GOOGLE = "mx.google.com";
const OWN_RESULT = `${GOOGLE}; dkim=pass header.i=@example.org; spf=pass smtp.mailfrom=example.org; dmarc=pass (p=REJECT) header.from=example.org`;
const FORGED = `${GOOGLE}; dmarc=pass header.from=bank.example`;

function rawMail(headers: readonly string[], body = "Hallo Anna,\r\nbitte die Lieferzeit der Haken pruefen.\r\n"): Uint8Array {
  return Buffer.from(`${headers.join("\r\n")}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`, "utf8");
}

const BASE = ["Message-ID: <a1@example.org>", "Date: Tue, 03 Nov 2026 09:15:00 +0100", "From: Bob Beispiel <bob@example.org>", "Subject: =?utf-8?q?Lieferzeit_f=C3=BCr_Haken?="];

function parsed(bytes: Uint8Array): RawMail {
  const mail = parseRawMail(bytes);
  if (mail === null) throw new Error("unparsable");
  return mail;
}

describe("trustedAuthOf", () => {
  it("takes the topmost Authentication-Results of the own receiving server", () => {
    const mail = parsed(rawMail([`Authentication-Results: ${OWN_RESULT}`, ...BASE]));
    expect(trustedAuthOf(mail.headers, GOOGLE)).toEqual({ from: "bob@example.org", authentication_results: [OWN_RESULT] });
  });

  it("ignores a forged second header with the same authserv-id below the real one", () => {
    const mail = parsed(rawMail([`Authentication-Results: ${OWN_RESULT}`, `Authentication-Results: ${FORGED}`, ...BASE]));
    expect(trustedAuthOf(mail.headers, GOOGLE)?.authentication_results).toEqual([OWN_RESULT]);
  });

  it("gives no checked sender when the topmost header is someone else's, even with a forged one of ours below", () => {
    const mail = parsed(rawMail(["Authentication-Results: relay.example.net; dmarc=none", `Authentication-Results: ${FORGED}`, ...BASE]));
    expect(trustedAuthOf(mail.headers, GOOGLE)).toBeUndefined();
    expect(trustedAuthOf(parsed(rawMail(BASE)).headers, GOOGLE)).toBeUndefined();
  });

  it("does not take an authserv-id that only starts like ours", () => {
    const mail = parsed(rawMail([`Authentication-Results: ${GOOGLE}.attacker.example; dmarc=pass header.from=example.org`, ...BASE]));
    expect(trustedAuthOf(mail.headers, GOOGLE)).toBeUndefined();
  });
});

describe("buildRawMailRequest", () => {
  it("builds a mail source keyed on its Message-ID, with its thread and the checked sender", () => {
    const mail = parsed(rawMail([`Authentication-Results: ${OWN_RESULT}`, ...BASE, "References: <root@example.org>"]));
    const built = buildRawMailRequest(mail, [], { scope: "acme", limits: NO_SOURCE_LIMITS, auth: trustedAuthOf(mail.headers, GOOGLE), link: null });
    expect(built.ok).toBe(true);
    const request = built.ok ? SourceRequest.parse(built.request) : null;
    expect(request?.source).toMatchObject({ kind: "mail", id: "mail:<a1@example.org>", title: "Lieferzeit für Haken", thread: "mail:<root@example.org>", occurred_at: "2026-11-03T08:15:00.000Z", sender: "Bob Beispiel <bob@example.org>" });
    expect(request?.source.kind === "mail" ? request.source.auth?.from : null).toBe("bob@example.org");
  });

  it("refuses a message without id, date or text, and names why", () => {
    const noId = parsed(rawMail(BASE.slice(1)));
    const noDate = parsed(rawMail(BASE.filter((h) => !h.startsWith("Date"))));
    const noText = parsed(rawMail(BASE, "   \r\n"));
    const target = { scope: "acme", limits: NO_SOURCE_LIMITS, auth: undefined, link: null };
    expect([noId, noDate, noText].map((m) => buildRawMailRequest(m, [], target))).toEqual([
      { ok: false, code: "mail-no-id" },
      { ok: false, code: "mail-no-date" },
      { ok: false, code: "mail-no-text" },
    ]);
  });

  it("takes a blank mail whose attachment has readable text, without text; an attachment of spaces is no text (G4)", () => {
    const blank = parsed(rawMail(BASE, "   \r\n"));
    const target = { scope: "acme", limits: NO_SOURCE_LIMITS, auth: undefined, link: null };
    const pdf = { filename: "angebot.pdf", media_type: "application/pdf", size: 10, external: null };
    const read = buildRawMailRequest(blank, [{ ...pdf, text: "Angebot 2026-118", text_origin: "text-layer" }], target);
    expect(read.ok && read.request.text).toBe(undefined);
    expect(read.ok && read.request.attachments.map((a) => a.text)).toEqual(["Angebot 2026-118"]);
    expect(buildRawMailRequest(blank, [{ ...pdf, text: " \n ", text_origin: "text-layer" }], target)).toEqual({ ok: false, code: "mail-no-text" });
  });
});

describe("storeNotified", () => {
  let stores: Stores;
  let db: Db;
  beforeEach(() => {
    stores = openStores(tempDir());
    stores.scopes.create("acme");
    db = stores.scopes.open("acme");
  });
  afterEach(() => {
    closeStores(stores);
  });

  const config = parseConfig(validConfig());
  const context = (feeder: string) => ({ feeder, now: NOW, search: searchSettings(config), approval: config.approval, release: undefined, agentEmails: new Set<string>(), log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never });
  const request = (text: string): SourceRequest => {
    const built = buildRawMailRequest(parsed(rawMail(BASE, text)), [], { scope: "acme", limits: NO_SOURCE_LIMITS, auth: undefined, link: null });
    if (!built.ok) throw new Error(built.code);
    return built.request;
  };

  it("creates one job per new version, none for a repeat or a foreign copy", () => {
    const listener = new FakeSourceVersionListener();
    const notify = { listener, extract: true };
    storeNotified(db, request("Erste Fassung des Textes."), context("feeder:gmail-one"), notify);
    storeNotified(db, request("Erste Fassung des Textes."), context("feeder:gmail-one"), notify);
    storeNotified(db, request("Zweite Fassung des Textes."), context("feeder:gmail-one"), notify);
    storeNotified(db, request("Kopie aus einem anderen Postfach."), context("feeder:proton-one"), notify);
    expect(listener.jobs).toEqual([
      { scope: "acme", source_id: "mail:<a1@example.org>", version: 1, extract: true },
      { scope: "acme", source_id: "mail:<a1@example.org>", version: 2, extract: true },
    ]);
  });

  it("stores nothing when the listener throws: a version and its job exist together or not at all", () => {
    const failing = { stored: () => { throw new Error("job table locked"); } };
    expect(() => storeNotified(db, request("Erste Fassung des Textes."), context("feeder:gmail-one"), { listener: failing, extract: true })).toThrow("job table locked");
    expect(db.prepare("SELECT count(*) AS n FROM source").get()).toEqual({ n: 0 });
  });
});
