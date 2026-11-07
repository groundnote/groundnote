import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { classifySender } from "../../../src/decision/policy/sender.js";
import { ProposalSource } from "../../../src/domain/proposal-schemas.js";
import { checkQuote } from "../../../src/domain/quote-check.js";
import { readSourceVersion } from "../../../src/domain/source-read.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { scopeDbWith } from "../../helpers/migrate-with.js";
import { NOW } from "../../support/db.js";

const PAGE = "notion:0f1e2d3c-4b5a-4968-8776-655443322110";
const OWN = { feeder: "feeder:acme-notion", now: NOW };

function notionRequest(texts: readonly string[], attachments: SourceRequest["attachments"] = []): SourceRequest {
  return SourceRequest.parse({
    scope: "acme",
    source: { kind: "notion", id: PAGE, title: "Lieferanten", occurred_at: "2026-11-02T08:00:00.000Z", sender: null, link: "https://www.notion.so/0f1e2d3c4b5a49688776655443322110" },
    segments: texts.map((text) => ({ start_s: 0, speaker: null, text })),
    attachments,
  });
}

let db: Db;
beforeEach(() => {
  db = scopeDbWith([]);
});
afterEach(() => {
  db.close();
});

describe("scope migration 0020", () => {
  it("lets a notion source and a text-layer attachment in, and keeps the old kinds and origins", () => {
    const pdf = { filename: "angebot.pdf", media_type: "application/pdf", size: 1200, external: null, text: "Zahlungsziel dreißig Tage netto", text_origin: "text-layer" as const };
    expect(storeSource(db, notionRequest(["Lieferzeit Haken: vor Bestellung abfragen"], [pdf]), OWN)).toMatchObject({ ok: true, stored: { created: true, version: 1 } });
    expect(db.prepare("SELECT kind FROM source WHERE id = ?").get(PAGE)).toEqual({ kind: "notion" });
    expect(db.prepare("SELECT text_origin FROM source_attachment WHERE source_id = ?").get(PAGE)).toEqual({ text_origin: "text-layer" });
    expect(() => db.prepare("UPDATE source SET kind = 'fax' WHERE id = ?").run(PAGE)).toThrow();
  });

  it("keeps every guard of the rebuilt tables", () => {
    storeSource(db, notionRequest(["Lieferzeit Haken: vor Bestellung abfragen"]), OWN);
    expect(() => db.prepare("UPDATE source SET title = 'x' WHERE id = ?").run(PAGE)).toThrow(/append-only/);
    expect(() =>
      db.prepare("INSERT INTO source_attachment (source_id, n, filename, media_type, size, external, text, text_origin) VALUES (?, 3, 'a', 'b/c', NULL, NULL, NULL, 'none')").run(PAGE),
    ).toThrow(/attachment-gap/);
  });

  it("a changed page is a new version with the new origin in source_version_attachment", () => {
    storeSource(db, notionRequest(["Lieferzeit Haken: vor Bestellung abfragen"]), OWN);
    const pdf = { filename: "a.pdf", media_type: "application/pdf", size: 10, external: null, text: "Text der Textebene eines PDF", text_origin: "text-layer" as const };
    expect(storeSource(db, notionRequest(["Lieferzeit Haken: vor Bestellung beim Lager abfragen"], [pdf]), OWN)).toMatchObject({ ok: true, stored: { version: 2 } });
    expect(readSourceVersion(db, PAGE, 2)?.attachments[0]?.text_origin).toBe("text-layer");
  });
});

describe("a notion source", () => {
  it("carries a quote over two blocks, as a chat day does", () => {
    storeSource(db, notionRequest(["Bei schwarzen Haken immer", "erst die Lieferzeit abfragen."]), OWN);
    expect(checkQuote(db, { kind: "notion", id: PAGE, quote: "Bei schwarzen Haken immer erst die Lieferzeit abfragen" })).toBe("found");
    expect(checkQuote(db, { kind: "notion", id: PAGE, quote: "Bei roten Haken nie die Lieferzeit abfragen" })).toBe("not-found");
  });

  it("is never internal, whoever wrote it", () => {
    expect(classifySender({ kind: "notion", feeder: OWN.feeder }, { internal_senders: ["anna@example.org"], authserv_ids: [], internalParticipants: [] })).toEqual({ sender: "external", basis: "sender-notion" });
  });

  it("refuses a page id Notion would not give, and takes the hyphenated lowercase form only", () => {
    const quote = "Bei schwarzen Haken immer erst die Lieferzeit abfragen";
    expect(ProposalSource.safeParse({ kind: "notion", id: PAGE, quote }).success).toBe(true);
    expect(ProposalSource.safeParse({ kind: "notion", id: "notion:0F1E2D3C4B5A49688776655443322110", quote }).success).toBe(false);
    expect(SourceRequest.safeParse({ ...notionRequest(["x y z"]), source: { ...notionRequest(["x"]).source, id: "notion:../../etc" } }).success).toBe(false);
  });
});
