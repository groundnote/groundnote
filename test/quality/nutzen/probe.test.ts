import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import type { Db } from "../../../src/db/connection.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { measureUse } from "../../../src/quality/nutzen/measure.js";
import { useQuotePort, useRecordPort, useSearchPort } from "../../../src/quality/nutzen/probe.js";
import { catchUpVectors } from "../../../src/search/semantic/indexer.js";
import { SemanticStage } from "../../../src/search/semantic/stage-b.js";
import { validConfig } from "../../support/config.js";
import { closeStores, insert, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { tombstone } from "../../support/redaction.js";
import { addClassification, addRule } from "../../search/support.js";
import { FAKE_SPEC, FakeEmbedder, fakeHandle } from "../../search/semantic/fake-embedder.js";

const MAIL = "mail:<gu-fixture-hooks@example.org>";
const JAMIE = "jamie:gu-fixture-weekly";
const MAIL_QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";
const JAMIE_QUOTE = "Die Lieferung der Schrauben kommt immer dienstags am Vormittag";
const AT = new Date("2026-11-01T12:00:00.000Z");
const silent = jsonLogger(() => undefined);

let stores: Stores;
let db: Db;

beforeEach(async () => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  db = stores.scopes.open("acme");
  const own = { feeder: "service:1", now: NOW };
  const mail = SourceRequest.parse({
    scope: "acme",
    source: { kind: "mail", id: MAIL, title: "Haken", occurred_at: "2026-03-12T09:00:00Z", sender: "einkauf@example.org", thread: null, link: null },
    text: `Hallo zusammen,\n\n${MAIL_QUOTE}.\n\nGruß`,
    attachments: [],
  });
  const jamie = SourceRequest.parse({
    scope: "acme",
    source: { kind: "jamie", id: JAMIE, title: "Weekly", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null },
    segments: [
      { start_s: 0, speaker: "Anna", text: "Guten Morgen." },
      { start_s: 300, speaker: "Bob", text: `${JAMIE_QUOTE}.` },
    ],
    attachments: [],
  });
  for (const request of [mail, jamie]) {
    const stored = storeSource(db, request, own);
    if (!stored.ok) throw new Error(stored.conflict);
  }
  addRule(db, { status: "confirmed", statement: "Ask for the delivery time of black hooks first.", keywords: ["haken", "lieferzeit"], sourceId: MAIL, quote: MAIL_QUOTE, timestampS: null });
  addRule(db, { status: "confirmed", kind: "note", statement: "Screws are delivered on Tuesday morning.", keywords: ["schrauben", "dienstag"], sourceId: JAMIE, quote: JAMIE_QUOTE, timestampS: 300 });
  const embedder = new FakeEmbedder(FAKE_SPEC);
  expect(await catchUpVectors(db, FAKE_SPEC, embedder, { scope: "acme", force: false, now: () => NOW, log: silent, stopped: () => false })).toBe(0);
});

afterEach(() => {
  closeStores(stores);
});

async function ports() {
  const handle = fakeHandle(new FakeEmbedder(FAKE_SPEC));
  await handle.ready;
  const b = new SemanticStage({ handle, allowed: () => true, monotonic: () => 0, log: silent });
  return { search: useSearchPort(db, { config: parseConfig(validConfig()), b, log: silent }), quotes: useQuotePort(db), record: useRecordPort(db), vectorsMissing: () => 0 };
}

const logged = (): { purpose: string | null; at: string; grant: string; channel: string }[] =>
  db.prepare("SELECT json_extract(stages, '$.purpose') AS purpose, at, grant_id AS grant, channel FROM search_log ORDER BY rowid").all() as never;

describe("the probe of the use watch over the real search (SCHNITT §2.3)", () => {
  it("finds the statements of a mail and a meeting with stage b, and their quotes are faithful", async () => {
    const result = await measureUse(
      "acme",
      [
        { id: "gu-fixture-question", art: "question", text: "Was müssen wir bei schwarzen Haken abfragen?", expected: [{ quote: "schwarzen Haken bitte immer erst die Lieferzeit abfragen", source: { id: MAIL } }] },
        { id: "gu-fixture-mail", art: "mail", text: "Schrauben\n\nWann kommt die Lieferung der Schrauben?", expected: [{ quote: JAMIE_QUOTE, source: { id: JAMIE } }] },
      ],
      await ports(),
      AT,
      true,
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.numbers.metrics.top1).toEqual({ numerator: 2, denominator: 2 });
    expect(result.numbers.reported.stage_b_ran).toBe(4);
    expect(result.numbers.metrics.default_top5).toEqual({ numerator: 2, denominator: 2 });
    expect(result.numbers.metrics.quote_fidelity.denominator).toBeGreaterThan(0);
    expect(result.numbers.metrics.quote_fidelity.numerator).toBe(result.numbers.metrics.quote_fidelity.denominator);
  });

  it("a question is a lookup, a mail and a negative a message; now is the case's moment", async () => {
    await measureUse(
      "acme",
      [
        { id: "gu-fixture-question", art: "question", text: "schwarze Haken", expected: [{ quote: MAIL_QUOTE, source: { id: MAIL } }], at: "2026-06-01T08:00:00Z" },
        { id: "gu-fixture-mail", art: "mail", text: "Haken\n\nLieferzeit?", expected: [{ quote: MAIL_QUOTE, source: { id: MAIL } }] },
        { id: "gu-fixture-negative", art: "question", text: "Urlaubsplanung im Sommer", expected: [] },
      ],
      await ports(),
      AT,
      true,
    );
    const question = { purpose: null, at: "2026-06-01T08:00:00.000Z", grant: "service:nutzen", channel: "mcp" };
    const message = { purpose: "message", at: AT.toISOString(), grant: "service:nutzen", channel: "mcp" };
    // positive cases twice: with proposals for the metrics, then the agent's default request for default_top5
    expect(logged()).toEqual([question, question, message, message, message]);
  });

  it("asks the default request without include_proposals: a classified proposal counts for default_top5, marked unconfirmed (§17.8)", async () => {
    const quote = "Die Rechnungen gehen künftig immer an die Buchhaltung in Köln";
    const stored = storeSource(db, SourceRequest.parse({ scope: "acme", source: { kind: "mail", id: "mail:<gu-fixture-proposed@example.org>", title: "Rechnung", occurred_at: "2026-03-12T09:00:00Z", sender: "x@example.org", thread: null, link: null }, text: `${quote}.`, attachments: [] }), { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
    const id = addRule(db, { status: "proposed", statement: "Invoices go to accounting in Cologne.", keywords: ["rechnungen", "buchhaltung"], sourceId: "mail:<gu-fixture-proposed@example.org>", quote, timestampS: null });
    addClassification(db, id);
    expect(await catchUpVectors(db, FAKE_SPEC, new FakeEmbedder(FAKE_SPEC), { scope: "acme", force: false, now: () => NOW, log: silent, stopped: () => false })).toBe(0);
    const result = await measureUse("acme", [{ id: "gu-fixture-invoice", art: "question", text: "Wohin gehen die Rechnungen?", expected: [{ quote, source: { id: "mail:<gu-fixture-proposed@example.org>" } }] }], await ports(), AT, true);
    if (!result.ok) throw new Error(result.error);
    // the default view puts the confirmed hooks rule first and the proposal after it (§17.2)
    expect(result.numbers.metrics.default_top1).toEqual({ numerator: 0, denominator: 1 });
    expect(result.numbers.metrics.default_top5).toEqual({ numerator: 1, denominator: 1 });
    expect(result.numbers.reported.default_confirmed_share).toEqual({ numerator: 1, denominator: 2 });
    expect(result.numbers.reported.unconfirmed_off_target).toEqual({ numerator: 0, denominator: 0 });
    expect(result.numbers.unconfirmed_refs).toEqual([`rule/${id}@1`]);
  });

  it("a proposal the default view holds (unclassified) counts for the metrics, not for default_top5", async () => {
    const quote = "Die Rechnungen gehen künftig immer an die Buchhaltung in Köln";
    const stored = storeSource(db, SourceRequest.parse({ scope: "acme", source: { kind: "mail", id: "mail:<gu-fixture-proposed@example.org>", title: "Rechnung", occurred_at: "2026-03-12T09:00:00Z", sender: "x@example.org", thread: null, link: null }, text: `${quote}.`, attachments: [] }), { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
    addRule(db, { status: "proposed", statement: "Invoices go to accounting in Cologne.", keywords: ["rechnungen", "buchhaltung"], sourceId: "mail:<gu-fixture-proposed@example.org>", quote, timestampS: null });
    expect(await catchUpVectors(db, FAKE_SPEC, new FakeEmbedder(FAKE_SPEC), { scope: "acme", force: false, now: () => NOW, log: silent, stopped: () => false })).toBe(0);
    const result = await measureUse("acme", [{ id: "gu-fixture-invoice", art: "question", text: "Wohin gehen die Rechnungen?", expected: [{ quote, source: { id: "mail:<gu-fixture-proposed@example.org>" } }] }], await ports(), AT, true);
    if (!result.ok) throw new Error(result.error);
    expect(result.numbers.metrics.top5).toEqual({ numerator: 1, denominator: 1 });
    expect(result.numbers.metrics.default_top5).toEqual({ numerator: 0, denominator: 1 });
    expect(result.numbers.unconfirmed_refs).toEqual([]);
  });

  it("holds a statement of a current version that is not rejected, by source and quote (§2.1)", () => {
    const record = useRecordPort(db);
    const rejectedQuote = "Die alten Haken werden nicht mehr nachbestellt, nur noch die neuen";
    addRule(db, { status: "rejected", statement: "Old hooks are not reordered.", sourceId: MAIL, quote: rejectedQuote, timestampS: null });
    expect(record.holds({ quote: "schwarzen Haken bitte immer erst die Lieferzeit abfragen", source: { id: MAIL } })).toBe(true);
    expect(record.holds({ quote: JAMIE_QUOTE, source: { id: JAMIE } })).toBe(true);
    expect(record.holds({ quote: rejectedQuote, source: { id: MAIL } })).toBe(false);
    expect(record.holds({ quote: MAIL_QUOTE, source: { id: "mail:<gu-fixture-other@example.org>" } })).toBe(false);
    expect(record.holds({ quote: "Ganz etwas anderes steht hier in keiner Mail", source: { id: MAIL } })).toBe(false);
  });

  it("holds no statement that only an older version carries, nor one of a redacted rule (review R2 of groundnote#459)", () => {
    const record = useRecordPort(db);
    const oldQuote = "Die alten Haken bitte immer erst beim Lager anfragen, nicht beim Händler";
    const id = addRule(db, { status: "proposed", statement: "Ask the warehouse for old hooks.", sourceId: MAIL, quote: oldQuote, timestampS: null });
    expect(record.holds({ quote: oldQuote, source: { id: MAIL } })).toBe(true);
    const current = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(id) as Record<string, string | number | null>;
    insert(db, "rule_version", { ...current, version: Number(current.version) + 1, quote: MAIL_QUOTE, reason: "re-extracted", changed_at: "2026-10-02T08:00:00Z" });
    expect(record.holds({ quote: oldQuote, source: { id: MAIL } })).toBe(false);
    const ruleOfMail = (db.prepare("SELECT rule_id FROM current_version WHERE source_id = ? AND quote = ? AND rule_id <> ?").get(MAIL, MAIL_QUOTE, id) as { rule_id: string }).rule_id;
    tombstone(db, `rule/${ruleOfMail}`);
    tombstone(db, `rule/${id}`);
    expect(record.holds({ quote: MAIL_QUOTE, source: { id: MAIL } })).toBe(false);
  });

  it("reads a jamie head's second from its row: a quote outside its window is not faithful", () => {
    const quotes = useQuotePort(db);
    const ref = (db.prepare("SELECT rule_id || '@' || max(version) AS ref FROM rule_version WHERE source_id = ?").get(JAMIE) as { ref: string }).ref;
    const head = { ref: `rule/${ref}`, passage: false, source: { kind: "jamie", id: JAMIE, quote: JAMIE_QUOTE, redacted: false }, trust: "confirmed" as const };
    expect(quotes.check(head)).toBe("found");
    expect(quotes.check({ ...head, source: { ...head.source, quote: "Guten Morgen und noch etwas dazu gesagt" } })).toBe("not-found");
    expect(quotes.check({ ...head, source: { ...head.source, id: "jamie:gu-fixture-unknown" } })).toBe("source-unknown");
  });
});
