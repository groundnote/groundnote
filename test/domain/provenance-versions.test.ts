import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { provenance } from "../../src/domain/provenance.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { checkQuote } from "../../src/domain/quote-check.js";
import { closeStores, insert, NOW, openStores, ruleRow, tempDir, version, type Stores } from "../support/db.js";
import { jamieRequest, mailRequest } from "./sources-fixtures.js";

const A = { feeder: "service:1", now: NOW };
const JAMIE = "jamie:m-42";
const MAIL = "mail:<abc@example.org>";
const AT = "2026-11-06T00:00:00Z";
const QUOTE = "Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen.";
const RULE = "acme-0001";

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

const deps = (): { scopes: Stores["scopes"] } => ({ scopes: stores.scopes });
const read = (v: number | null): Extract<ReturnType<typeof provenance>, { kind: "found" }>["provenance"] => {
  const result = provenance(deps(), { id: RULE, version: v });
  if (result.kind !== "found") throw new Error("not found");
  return result.provenance;
};
const transcript = (speaker: string, title = "Weekly"): SourceRequest =>
  SourceRequest.parse(jamieRequest({
    source: { ...(jamieRequest().source as object), title },
    segments: [{ start_s: 118, speaker, text: QUOTE }],
  }));

function ruleOn(sourceId: string, timestamp: number | null): void {
  insert(db, "rule", ruleRow(1));
  insert(db, "rule_version", version({ source_id: sourceId, timestamp_s: timestamp, quote: QUOTE }));
}

function check(ruleVersion: number, sourceVersion: number, outcome: string): void {
  insert(db, "rule_source_check", { rule_id: RULE, rule_version: ruleVersion, source_id: JAMIE, source_version: sourceVersion, outcome, at: AT });
}

describe("provenance reads the source version of the rule version (§15)", () => {
  it("no check row: version 1, though the source moved on", () => {
    storeSource(db, transcript("Anna"), A);
    ruleOn(JAMIE, 118);
    storeSource(db, transcript("Bert", "Später"), A);
    const p = read(null);
    expect(p.source).toMatchObject({ version: 1, current_version: 2, quote_state: "found", title: "Weekly" });
    expect(p.segments?.map((s) => s.speaker)).toEqual(["Anna"]);
    expect(p.excerpt).toContain("Anna:");
  });

  it("the version comes from the newest check at or below the rule version, with its window", () => {
    storeSource(db, transcript("Anna"), A);
    ruleOn(JAMIE, 118);
    check(1, 1, "proposed");
    storeSource(db, transcript("Bert", "Später"), A);
    insert(db, "rule_version", version({ source_id: JAMIE, timestamp_s: 118, quote: QUOTE, version: 2, status: "confirmed", reason: "ok", changed_by: "person:1", changed_at: AT }));
    check(2, 2, "speaker-updated");
    expect(read(1).source).toMatchObject({ version: 1, current_version: 2, title: "Weekly" });
    expect(read(1).segments?.[0]?.speaker).toBe("Anna");
    expect(read(2).source).toMatchObject({ version: 2, current_version: 2, title: "Später", quote_state: "found" });
    expect(read(null).segments?.[0]?.speaker).toBe("Bert");
  });

  it("quote_state is lost iff that row's outcome is quote-lost", () => {
    storeSource(db, transcript("Anna"), A);
    ruleOn(JAMIE, 118);
    storeSource(db, SourceRequest.parse(jamieRequest({ segments: [{ start_s: 118, speaker: "Anna", text: "Ganz andere Worte." }] })), A);
    check(1, 2, "quote-lost");
    expect(read(1).source).toMatchObject({ quote_state: "lost" });
    expect(read(1).segments?.[0]?.text).toBe("Ganz andere Worte.");
  });

  it("a mail: excerpt and attachments of exactly that version; the thread shows current neighbours", () => {
    const mail = (text: string, attachments: unknown[]): SourceRequest => SourceRequest.parse(mailRequest({ text, attachments }));
    const [a] = mailRequest().attachments as object[];
    storeSource(db, mail(QUOTE, [a]), A);
    ruleOn(MAIL, null);
    storeSource(db, mail("Zweite Fassung der Mail.", []), A);
    const neighbour = (text: string): SourceRequest => SourceRequest.parse(mailRequest({ text, attachments: [], source: { ...(mailRequest().source as object), id: "mail:<n@example.org>" } }));
    storeSource(db, neighbour("Nachbar alt."), A);
    storeSource(db, neighbour("Nachbar neu."), A);
    const p = read(null);
    expect(p.source).toMatchObject({ version: 1, current_version: 2 });
    expect(p.excerpt).toBe(QUOTE);
    expect(p.attachments.map((x) => x.filename)).toEqual(["liste.pdf"]);
    expect(p.thread).toMatchObject([{ excerpt: "Nachbar neu." }]);
  });

  it("a mail without text or subject: its attachment with text, an empty excerpt and no title (G4)", () => {
    const attachment = { filename: "angebot.pdf", media_type: "application/pdf", size: 2048, external: null, text: QUOTE, text_origin: "text-layer" };
    storeSource(db, SourceRequest.parse(mailRequest({ text: undefined, attachments: [attachment], source: { ...(mailRequest().source as object), title: null } })), A);
    ruleOn(MAIL, null);
    const p = read(null);
    expect(p.source).toMatchObject({ version: 1, title: null });
    expect(p.excerpt).toBe("");
    expect(p.attachments.map((x) => [x.filename, x.text])).toEqual([["angebot.pdf", QUOTE]]);
  });

  it("a jamie source without a link reads with link null", () => {
    storeSource(db, SourceRequest.parse(jamieRequest({ source: { ...(jamieRequest().source as object), link: null }, segments: [{ start_s: 118, speaker: null, text: QUOTE }] })), A);
    ruleOn(JAMIE, 118);
    expect(read(null).source).toMatchObject({ link: null });
  });

  it("the quote check reads the current version", () => {
    storeSource(db, transcript("Anna"), A);
    const source = { kind: "jamie" as const, id: JAMIE, quote: QUOTE, timestamp_s: 118 };
    expect(checkQuote(db, source)).toBe("found");
    storeSource(db, SourceRequest.parse(jamieRequest({ segments: [{ start_s: 118, speaker: null, text: "Ganz andere Worte." }] })), A);
    expect(checkQuote(db, source)).toBe("not-found");
  });
});
