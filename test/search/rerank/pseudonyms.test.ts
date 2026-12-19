import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RerankerConfig } from "../../../src/config/file.js";
import { jsonLogger } from "../../../src/log.js";
import { candidateText, CONTEXT_MAX_CHARS, FEATURE_COLUMNS, FEATURE_MAX_CHARS } from "../../../src/search/rerank/candidate-text.js";
import { jevClient } from "../../../src/search/rerank/jev-client.js";
import { CANDIDATE_FEATURES, checkedProbe } from "../../../src/search/rerank/probe.js";
import { maskPersonal, personRoster, PseudonymTable } from "../../../src/search/rerank/pseudonyms.js";
import { RerankStage } from "../../../src/search/rerank/stage-c.js";
import type { Candidate } from "../../../src/search/stage.js";
import { insert, jamieSource, NOW } from "../../support/db.js";
import { addEntity, tombstone } from "../../support/redaction.js";
import { addRule, run, searchScopes, SETTINGS } from "../support.js";
import { answerWith, API_KEY, FakeJev } from "./fake-jev.js";

/**
 * Variant D (hq docs/konzepte/2026-12-17-jev-schattenbetrieb/entscheidungen/2026-12-18-2045-messung-zusatzfelder-und-abdeckung.md):
 * one pseudonym table per measured case, the same person the same pseudonym in request, candidates, quotes and context;
 * no bank data, phone numbers, addresses or birth dates; context only the neighbouring sections. Every name invented.
 */

const ON: RerankerConfig = { enabled: true, provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 600_000, threshold: 0.3, threshold_proactive: 0.3 };

describe("pseudonym table of a case", () => {
  it("gives a person one pseudonym for the full name, the first name alone, the last name alone and the mail address", () => {
    const table = new PseudonymTable();
    table.add("Lena Beispiel <lena.beispiel@example.org>");
    table.add("Jonas Muster");
    const lena = table.pseudonymOf("Lena Beispiel") ?? "missing";
    const jonas = table.pseudonymOf("Jonas Muster") ?? "missing";
    expect([lena, jonas]).toEqual(["Person-A", "Person-B"]);
    expect(table.apply("Lena Beispiel sagt es. Lena auch. Frau Beispiel schreibt an lena.beispiel@example.org, Jonas liest.")).toBe(
      `${lena} sagt es. ${lena} auch. Frau ${lena} schreibt an ${lena}, ${jonas} liest.`,
    );
  });

  it("keeps the table across texts: what was added once holds for every later text of the case", () => {
    const table = new PseudonymTable();
    table.add("Lena Beispiel");
    const first = table.apply("Lena fragt.");
    table.add("Jonas Muster");
    expect(table.apply("Lena und Jonas Muster")).toBe(`${first.split(" ")[0] ?? ""} und ${table.pseudonymOf("Jonas Muster") ?? ""}`);
  });

  it("a mail address whose local part names a known person is that person; another is masked", () => {
    const table = new PseudonymTable();
    table.add("Lena Beispiel");
    expect(table.apply("an lena.beispiel@example.org und info@example.org")).toBe(`an ${table.pseudonymOf("Lena Beispiel") ?? ""} und info@example.org`);
    expect(maskPersonal(table.apply("an info@example.org"))).toBe("an [E-Mail]");
  });

  it("a first name two people share is masked without picking one of them", () => {
    const table = new PseudonymTable();
    table.add("Anna Beispiel");
    table.add("Anna Muster");
    expect(table.apply("Anna kommt.")).toBe("[Person] kommt.");
  });
});

describe("personal data that is no use to the judge stays out", () => {
  it.each([
    ["IBAN DE02 1203 0000 0000 2020 51 bitte nutzen", "IBAN [IBAN] bitte nutzen"],
    ["Kontonummer 12345678 bei der Bank", "Kontonummer [Nummer] bei der Bank"],
    ["Ruf an unter +49 170 1234567 oder 0170/7654321.", "Ruf an unter [Telefon] oder [Telefon]."],
    ["Lieferung an Musterstraße 12a, 12345 Musterstadt", "Lieferung an [Anschrift], [Ort]"],
    ["geb. 01.02.1980 in Bonn; Geburtsdatum: 1980-02-01", "geb. [Datum] in Bonn; Geburtsdatum: [Datum]"],
  ])("%s", (text, masked) => {
    expect(maskPersonal(text)).toBe(masked);
  });

  it("leaves dates of validity, amounts and quantities alone", () => {
    const text = "date: said 2026-03-12; valid from 2026-03-12\nquote: 250 Haken für 1200 Euro bis 30.04.";
    expect(maskPersonal(text)).toBe(text);
  });
});

function caseWorld() {
  const { stores, acme } = searchScopes();
  insert(acme, "source", jamieSource({ id: "jamie:m3", title: "Haken mit Lena" }));
  const segments: [number, number, string | null, string][] = [
    [1, 0, "Jonas Muster", "Erster Punkt ohne Bezug."],
    [2, 50, "Lena Beispiel", "Hallo, hier Lena."],
    [3, 100, "Jonas Muster", "Lena sagt, die Haken kommen im Mai."],
    [4, 200, "Lena Beispiel", "Schreib mir an lena.beispiel@example.org."],
    [5, 300, null, "Ganz anderes Thema am Ende."],
  ];
  for (const [n, start_s, speaker, text] of segments) insert(acme, "source_segment", { source_id: "jamie:m3", n, start_s, speaker, text });
  addEntity(acme, 1, null, { type: "person", name: "Lena Beispiel" });
  const lena = addRule(acme, { status: "confirmed", statement: "Beispiel confirmed the haken arrive in May.", keywords: ["haken"], sourceId: "jamie:m3", timestampS: 120, quote: "Lena sagt, die Haken kommen im Mai", speaker: "Lena Beispiel" });
  const jonas = addRule(acme, { status: "confirmed", statement: "Jonas Muster orders the haken Lena asked for.", keywords: ["haken"], sourceId: "jamie:m3", timestampS: 120, quote: "Lena sagt, die Haken kommen im Mai", speaker: "Jonas Muster" });
  return { stores, db: acme, lena, jonas };
}

describe("context: only the neighbouring sections, of the current version", () => {
  it("reads the quote's section with the one before and the one after, each speaker named, nothing further", () => {
    const { db, lena } = caseWorld();
    const head: Candidate = { scope: "acme", ruleId: lena, seq: 0, version: 2, score: 0 };
    const result = candidateText(db, head, ["statement", "context"]);
    if (!("text" in result)) throw new Error("withheld");
    expect(result.text).toContain("context: Lena Beispiel: Hallo, hier Lena. / Jonas Muster: Lena sagt, die Haken kommen im Mai. / Lena Beispiel: Schreib mir an lena.beispiel@example.org.");
    expect(result.text).not.toContain("Erster Punkt");
    expect(result.text).not.toContain("anderes Thema");
    expect(result.people.sort()).toEqual(["Jonas Muster", "Lena Beispiel"]);
  });

  it("a mail gives a window around its quote, never the whole mail; title and text come from its current version", () => {
    const { acme } = searchScopes();
    const before = "Vorher. ".repeat(200);
    const after = " Danach.".repeat(200);
    insert(acme, "source", jamieSource({ id: "mail:<v@example.org>", kind: "mail", title: "Alter Betreff", excerpt: "alter Text", fulltext_sha256: "b".repeat(64) }));
    insert(acme, "source_version", { source_id: "mail:<v@example.org>", version: 2, title: "Neuer Betreff", occurred_at: "2026-03-13T09:00:00Z", sender: "Lena Beispiel <lena.beispiel@example.org>", link: null, excerpt: `${before}Die Haken kommen im Mai, sagt der Lieferant.${after}`, fulltext_sha256: "c".repeat(64), changes: JSON.stringify(["text"]), fetched_at: "2026-03-13T10:00:00Z", feeder: "service:1" });
    const id = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], sourceId: "mail:<v@example.org>", timestampS: null, quote: "Die Haken kommen im Mai, sagt der Lieferant" });
    const result = candidateText(acme, { scope: "acme", ruleId: id, seq: 0, version: 2, score: 0 }, ["statement", "subject_title", "speaker_sender", "context"]);
    if (!("text" in result)) throw new Error("withheld");
    expect(result.text).toContain("title: Neuer Betreff");
    expect(result.text).toContain("people: Lena Beispiel <lena.beispiel@example.org>");
    const context = result.text.split("\n").find((line) => line.startsWith("context: ")) ?? "";
    expect(context).toContain("Die Haken kommen im Mai, sagt der Lieferant.");
    expect(Array.from(context).length).toBeLessThanOrEqual("context: ".length + CONTEXT_MAX_CHARS);
    expect(context.length).toBeLessThan(before.length);
  });
});

describe("one table per case in stage c", () => {
  it("the same person has the same pseudonym in the request, both candidates, the quote and the neighbouring section; no name leaves", async () => {
    const { stores } = caseWorld();
    const table = new PseudonymTable();
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const c = new RerankStage({
      reranker: ON,
      scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }],
      client,
      ops: stores.ops,
      zone: "Europe/Berlin",
      now: () => NOW,
      log: jsonLogger(() => undefined),
      probe: { admit: "visible", features: ["statement", "speaker_sender", "quote", "context"], pseudonyms: () => table },
    });
    await run(stores, { scopes: ["acme"], text: "Was sagt Lena Beispiel zu den Haken?", include_proposals: true, limit: 50 }, NOW, SETTINGS, { b: null, c });
    const body = jev.calls[0]?.body ?? "";
    const parsed = JSON.parse(body) as { state: { request: string }; questions: Record<string, { instructions: { rule: string } }> };
    const lena = table.pseudonymOf("Lena Beispiel") ?? "missing";
    const items = Object.values(parsed.questions).map((q) => q.instructions.rule);
    expect(parsed.state.request).toBe(`Was sagt ${lena} zu den Haken?`);
    expect(items).toHaveLength(2);
    for (const item of items) expect(item).toContain(lena);
    const quoteLines = items.flatMap((item) => item.split("\n").filter((line) => line.startsWith("quote: ") || line.startsWith("context: ")));
    expect(quoteLines.length).toBeGreaterThanOrEqual(4);
    for (const line of quoteLines) expect(line).toContain(lena);
    for (const name of ["Lena", "Beispiel", "Jonas", "Muster", "lena.beispiel@example.org"]) expect(body).not.toContain(name);
  });
});

describe("review of the variant D build (P1 to P4)", () => {
  function mailWorld() {
    const { stores, acme } = searchScopes();
    const id = "mail:<p1@example.org>";
    insert(acme, "source", jamieSource({ id, kind: "mail", title: "Haken", sender: "Lena Beispiel <lena.beispiel@example.org>", excerpt: "Hallo Erika, Lena hier: die Haken kommen im Mai, sagt Frau Probe. Gruß Lena", fulltext_sha256: "d".repeat(64) }));
    insert(acme, "source_participant", { source_id: id, version: 1, n: 1, name: "Erika Probe", address: "erika.probe@example.org" });
    const rule = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], sourceId: id, timestampS: null, quote: "die Haken kommen im Mai, sagt Frau Probe" });
    return { stores, acme, rule };
  }

  it("P1: the people of every source read enter the case's table whatever the features: sender and participants with their addresses", async () => {
    const { stores, acme, rule } = mailWorld();
    const built = candidateText(acme, { scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 }, ["statement"]);
    expect("people" in built ? [...built.people].sort() : []).toEqual(["Erika Probe <erika.probe@example.org>", "Lena Beispiel <lena.beispiel@example.org>"]);
    const table = new PseudonymTable();
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const c = new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "visible", features: ["statement", "context"], pseudonyms: () => table } });
    await run(stores, { scopes: ["acme"], text: "haken", include_proposals: true, limit: 50 }, NOW, SETTINGS, { b: null, c });
    const body = jev.calls[0]?.body ?? "";
    expect(body).toContain("context: ");
    for (const name of ["Lena", "Beispiel", "Erika", "Probe", "@example.org"]) expect(body).not.toContain(name);
  });

  it("P2: every name part of three letters or more, with genitive and apostrophe, a double surname, a middle name and mail local parts, in any case", () => {
    const table = new PseudonymTable();
    table.add("Thomas Meyer-Lüdenscheidt");
    table.add("Anna Maria Becker");
    const t = table.pseudonymOf("Thomas Meyer-Lüdenscheidt") ?? "missing";
    const a = table.pseudonymOf("Anna Maria Becker") ?? "missing";
    expect(table.apply("Thomas' Plan und Meyer-Lüdenscheidts Brief; Lüdenscheidt kam. Maria und BECKER schreiben an a.becker@example.org und anna-becker@example.org; Beckers Auftrag.")).toBe(
      `${t}' Plan und ${t}s Brief; ${t} kam. ${a} und ${a} schreiben an ${a} und ${a}; ${a}s Auftrag.`,
    );
  });

  it.each([
    ["iban de02-1203-0000-0000-2020-51 bitte", "iban [IBAN] bitte"],
    ["IBAN: DE02120300000000202051.", "IBAN: [IBAN]."],
    ["Konto:12345678 und Kto.-Nr. 123 456 78", "Konto:[Nummer] und Kto.-Nr. [Nummer]"],
    ["Tel. +49 (0) 170 1234567", "Tel. [Telefon]"],
    ["Tel. (0170) 1234567", "Tel. [Telefon]"],
    ["Tel. +49-170-1234567", "Tel. [Telefon]"],
    ["Tel. 0170 123 45 67", "Tel. [Telefon]"],
    ["Tel. 0049 170 1234567", "Tel. [Telefon]"],
  ])("P3: %s", (text, masked) => {
    expect(maskPersonal(text)).toBe(masked);
  });

  it("P4: names are replaced in the whole value before the cut, and a token the cut halves is dropped", () => {
    const { acme } = searchScopes();
    const long = `${"x".repeat(FEATURE_MAX_CHARS - 3)} Lena Beispiel`;
    const rule = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], quote: long });
    const table = new PseudonymTable();
    table.add("Lena Beispiel");
    const built = candidateText(acme, { scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 }, ["statement", "quote"], (text) => maskPersonal(table.apply(text)));
    if (!("text" in built)) throw new Error("withheld");
    expect(built.text.split("\n")[1]).toBe(`quote: ${"x".repeat(FEATURE_MAX_CHARS - 3)}`);
  });

  it("a known name part after a hyphen is replaced; a known double surname stays one pseudonym; a pseudonym is never replaced again", () => {
    const table = new PseudonymTable();
    table.add("Lena Schulz");
    table.add("Thomas Meyer-Lüdenscheidt");
    const lena = table.pseudonymOf("Lena Schulz") ?? "missing";
    const thomas = table.pseudonymOf("Thomas Meyer-Lüdenscheidt") ?? "missing";
    expect(table.apply("Frau Meier-Schulz, Hans-Lena und Meyer-Lüdenscheidt")).toBe(`Frau Meier-${lena}, Hans-${lena} und ${thomas}`);
    expect(table.apply(table.apply("Schulz"))).toBe(lena);
  });

  it.each([
    ["Tel. (+49) 30 1234567", "Tel. [Telefon]"],
    ["Tel. (0049) 30 1234567", "Tel. [Telefon]"],
    ["Tel. (030) 1234567", "Tel. [Telefon]"],
  ])("phone numbers in brackets: %s", (text, masked) => {
    expect(maskPersonal(text)).toBe(masked);
  });
});

describe("security review of the seam (S1 to S5)", () => {
  it("S1: the comma form „Nachname, Vorname“ is turned, quoted or not", () => {
    const table = new PseudonymTable();
    table.add("Becker, Anna <a@x.org>");
    expect(table.apply("Gruß Anna Becker")).toBe(`Gruß ${table.pseudonymOf("Anna Becker") ?? "missing"}`);
    const quoted = new PseudonymTable();
    quoted.add('"Becker, Anna" <anna.becker@bank.de>');
    const anna = quoted.pseudonymOf("Anna Becker") ?? "missing";
    // (b) the last name alone after a title is the person too
    expect(quoted.apply("Gruß Anna Becker / Frau Becker / Herr Becker")).toBe(`Gruß ${anna} / Frau ${anna} / Herr ${anna}`);
  });

  it("S1: text and table are NFC, and ä, ö, ü, ß match ae, oe, ue, ss either way", () => {
    const table = new PseudonymTable();
    table.add("Jürgen Müller");
    const j = table.pseudonymOf("Jürgen Müller") ?? "missing";
    expect(table.apply("Juergen Mueller")).toBe(j);
    expect(table.apply("Jürgen Müller".normalize("NFD"))).toBe(j);
    expect(table.apply("JÜRGEN und Mueller")).toBe(`${j} und ${j}`);
    const nfd = new PseudonymTable();
    nfd.add("Jürgen Müller".normalize("NFD"));
    expect(nfd.apply("Jürgen Müller")).toBe(nfd.pseudonymOf("Jürgen Müller") ?? "missing");
    for (const [stored, written] of [["Klaus Weiß", "Weiss"], ["Klaus Weiss", "Weiß"]] as const) {
      const w = new PseudonymTable();
      w.add(stored);
      expect(w.apply(`Herr ${written}`)).toBe(`Herr ${w.pseudonymOf(stored) ?? "missing"}`);
    }
  });

  it("S1: a bare address names its person by its local part; (a) a name added later to a known address gives its parts", () => {
    const bare = new PseudonymTable();
    bare.add("anna.becker@x.org");
    expect(bare.apply("Anna Becker und Frau Becker")).not.toMatch(/Anna|Becker/);
    const later = new PseudonymTable();
    later.add("a.b@x.de");
    later.add("Anna Becker <a.b@x.de>");
    const anna = later.pseudonymOf("Anna Becker") ?? "missing";
    expect(later.apply("Frau Becker an a.b@x.de")).toBe(`Frau ${anna} an ${anna}`);
  });

  it.each([
    "Tel. 030 12 34 56 78",
    "Tel.: 040 / 123 456-0",
    "+49 30 12 34 56 78",
    "0171 12 34 567",
    "Steuer-ID 12 345 678 901",
    "StNr. 27/123/45678",
    "Kontoverbindung: 1234567",
    "Sozialversicherungsnummer 12 150385 M 123",
  ])("S2: no digit of %s is left", (text) => {
    expect(maskPersonal(text)).not.toMatch(/\d/);
  });

  it.each(["Neuer Wall 10", "Jungfernstieg 7", "Schillerstr 5", "Berliner Straße 5", "Große Allee 3", "berliner strasse 5", "Sandtorkai 12a"])("S2: the address %s is masked", (text) => {
    expect(maskPersonal(text)).toBe("[Anschrift]");
  });

  it.each(["030 12.34.56 78", "0171 2020-21 34", "StNr. 12.3.2020"])("S2: a date inside a longer number protects none of it: %s", (text) => {
    expect(maskPersonal(text)).not.toMatch(/\d/);
  });

  it.each(["am 12.03.2026 um", "2020–2021", "12.03.2026", "1.234,56 €", "§ 15 Abs. 2", "Termin am 12.03.2026 um 10 Uhr", "Rechnung über 1.234.567,89 € und 1 200 000 Euro", "Geschäftsjahr 2025/2026"])("S2: %s stays", (text) => {
    expect(maskPersonal(text)).toBe(text);
  });

  it("S3: the mail is masked whole before the window is cut, so a window that would begin inside an IBAN sends none of its digits", () => {
    const { acme } = searchScopes();
    const quote = "Die Haken kommen im Mai, sagt der Lieferant";
    const iban = "DE02 1203 0000 0000 2020 51";
    // the raw window (300 characters before the quote) begins at „51“, the IBAN's last group
    const mid = `${"Wort ".repeat(59)}a `;
    const excerpt = `${"Vorher. ".repeat(80)}${iban} ${mid}${quote}.${" Danach.".repeat(80)}`;
    expect(excerpt.slice(excerpt.indexOf(quote) - 300).startsWith("51 ")).toBe(true);
    insert(acme, "source", jamieSource({ id: "mail:<s3@example.org>", kind: "mail", title: "Haken", excerpt, fulltext_sha256: "e".repeat(64) }));
    const id = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], sourceId: "mail:<s3@example.org>", timestampS: null, quote });
    const built = candidateText(acme, { scope: "acme", ruleId: id, seq: 0, version: 2, score: 0 }, ["statement", "context"], maskPersonal);
    if (!("text" in built)) throw new Error("withheld");
    const context = built.text.split("\n").find((line) => line.startsWith("context: ")) ?? "";
    expect(context).toContain(quote);
    expect(context).not.toMatch(/\d/);
  });

  it("S5: the people of a passage's source enter the case's table before any text is written", async () => {
    const { stores, acme } = searchScopes();
    insert(acme, "source", jamieSource({ id: "jamie:s5", title: "Lager" }));
    insert(acme, "source_segment", { source_id: "jamie:s5", n: 1, start_s: 0, speaker: "Erika Probe", text: "Die Haken liegen im Lager." });
    insert(acme, "passage", { source_id: "jamie:s5", version: 1, passage_no: 1, title: "Lager", heading_path: null, seg_from: 1, seg_to: 1, text: "Probe sagt, die Haken liegen im Lager.", text_sha256: "f".repeat(64), edited_at: "2026-03-12T09:00:00Z" });
    const rule = addRule(acme, { status: "confirmed", statement: "Erika orders the haken.", keywords: ["haken"] });
    const table = new PseudonymTable();
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const c = new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "visible", features: ["statement", "context"], pseudonyms: () => table } });
    const request = c.start({ query: { text: "Wo sind die Haken von Erika?", terms: ["haken"], variants: {}, includeProposals: true, proactive: false }, grantId: "service:1", deadline: performance.now() + 60_000, signal: new AbortController().signal });
    await request.run({ scope: "acme", db: acme, candidates: [{ scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 }], passages: [{ scope: "acme", sourceId: "jamie:s5", version: 1, passageNo: 1, seq: 0, score: 0 }] });
    const body = jev.calls[0]?.body ?? "";
    expect(body).toContain("die Haken liegen im Lager");
    for (const name of ["Erika", "Probe"]) expect(body).not.toContain(name);
  });
});

describe("third parties no sender, participant or graph entry names (lead's decision after variant D)", () => {
  it("a name after a title, a first name with its last name, a quoted mail header and the name under a closing formula get pseudonyms", () => {
    const table = new PseudonymTable();
    const text = "Herr Krause rief an. Später schrieb Sabine Hoffmann dazu.\n\nVon: Becker, Anna <anna.becker@bank.de>\nAn: Tom Richter <t.richter@example.org>\n\nViele Grüße\nJens Albrecht";
    table.learn(text);
    const out = maskPersonal(table.apply(text));
    for (const name of ["Krause", "Sabine", "Hoffmann", "Becker", "Anna", "anna.becker", "Richter", "Jens", "Albrecht", "@"]) expect(out).not.toContain(name);
    expect(out).toContain(`Herr ${table.pseudonymOf("Krause") ?? "missing"} rief an.`);
    expect(out).toContain(`Viele Grüße\n${table.pseudonymOf("Jens Albrecht") ?? "missing"}`);
  });

  it("company and authority names and nouns at the start of a sentence stay", () => {
    const table = new PseudonymTable();
    const text = "Finanzamt Hamburg schreibt. Die Rechnung kam. Neue Lieferung folgt, Paket 3 von 4.";
    table.learn(text);
    expect(maskPersonal(table.apply(text))).toBe(text);
  });

  it("a third party in the request and in the quote of the same case has one pseudonym, read before any text is written", async () => {
    const { stores, acme } = searchScopes();
    insert(acme, "source", jamieSource({ id: "jamie:t3", title: "Lager" }));
    insert(acme, "source_segment", { source_id: "jamie:t3", n: 1, start_s: 0, speaker: null, text: "Krause meint, die Haken kommen im Mai." });
    const rule = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], sourceId: "jamie:t3", timestampS: 0, quote: "Krause meint, die Haken kommen im Mai" });
    const table = new PseudonymTable();
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const c = new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "visible", features: ["statement", "quote", "context"], pseudonyms: () => table } });
    const request = c.start({ query: { text: "Was sagt Herr Krause zu den Haken?", terms: ["haken"], variants: {}, includeProposals: true, proactive: false }, grantId: "service:1", deadline: performance.now() + 60_000, signal: new AbortController().signal });
    await request.run({ scope: "acme", db: acme, candidates: [{ scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 }] });
    const body = jev.calls[0]?.body ?? "";
    const krause = table.pseudonymOf("Krause") ?? "missing";
    const parsed = JSON.parse(body) as { state: { request: string }; questions: Record<string, { instructions: { rule: string } }> };
    expect(parsed.state.request).toBe(`Was sagt Herr ${krause} zu den Haken?`);
    expect(Object.values(parsed.questions)[0]?.instructions.rule).toContain(`quote: ${krause} meint`);
    expect(body).not.toContain("Krause");
  });
});

describe("erasing a person (entity tombstone) changes no sent text without a new version (lead, point b)", () => {
  it("candidate text and body for every variant D feature stay byte for byte, the name stays replaced, the bestand pairs stay", async () => {
    const { stores, acme } = searchScopes();
    const id = "mail:<grab@example.org>";
    insert(acme, "source", jamieSource({ id, kind: "mail", title: "Haken von Lena Beispiel", sender: "Lena Beispiel <lena.beispiel@example.org>", excerpt: "Hallo, hier Lena Beispiel: die Haken kommen im Mai. Gruß Lena", fulltext_sha256: "a".repeat(64) }));
    const person = addEntity(acme, 1, null, { type: "person", name: "Lena Beispiel" });
    const rule = addRule(acme, { status: "confirmed", statement: "Lena Beispiel says the haken arrive in May.", keywords: ["haken"], sourceId: id, timestampS: null, quote: "hier Lena Beispiel: die Haken kommen im Mai", speaker: "Lena Beispiel" });
    const head: Candidate = { scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 };
    const pairs = (): unknown => [
      acme.prepare("SELECT id, created_at FROM rule ORDER BY id").all(),
      acme.prepare("SELECT id, fetched_at FROM source ORDER BY id").all(),
      acme.prepare("SELECT rule_id, version, changed_at FROM rule_version ORDER BY rule_id, version").all(),
      acme.prepare("SELECT source_id, version, fetched_at FROM source_version ORDER BY source_id, version").all(),
    ];
    const sent = async (): Promise<{ body: string; text: string }> => {
      const table = new PseudonymTable();
      const jev = new FakeJev([answerWith(() => 0.9)]);
      const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
      const c = new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "visible", features: [...CANDIDATE_FEATURES], pseudonyms: () => table } });
      const request = c.start({ query: { text: "Was sagt Lena Beispiel zu den Haken?", terms: ["haken"], variants: {}, includeProposals: true, proactive: false }, grantId: "service:1", deadline: performance.now() + 60_000, signal: new AbortController().signal });
      await request.run({ scope: "acme", db: acme, candidates: [head] });
      const built = candidateText(acme, head, CANDIDATE_FEATURES);
      return { body: jev.calls[0]?.body ?? "", text: "text" in built ? built.text : "withheld" };
    };
    const before = { sent: await sent(), pairs: pairs() };
    expect(personRoster(acme)).toContain("Lena Beispiel");
    tombstone(acme, `entity/${person}`);
    // the tombstone took effect: the graph no longer names the person
    expect(personRoster(acme)).not.toContain("Lena Beispiel");
    const after = { sent: await sent(), pairs: pairs() };
    expect(after).toEqual(before);
    for (const name of ["Lena", "Beispiel", "lena.beispiel"]) expect(after.sent.body).not.toContain(name);
  });
});

describe("variant A: speaker and sender come only from structured fields", () => {
  it("reads rule_version.speaker, the source's sender and the quote's section speaker, never a name of the quote or the text", () => {
    expect(FEATURE_COLUMNS.speaker_sender).toEqual(["rule_version.speaker", "source.sender", "source_version.sender", "source_segment.speaker", "source_version_segment.speaker"]);
    const { acme } = searchScopes();
    const id = "mail:<a@example.org>";
    insert(acme, "source", jamieSource({ id, kind: "mail", title: "Haken von Petra Fremd", sender: "Lena Beispiel <lena.beispiel@example.org>", excerpt: "Hallo, Petra Fremd sagt: die Haken kommen im Mai. Gruß Jonas Muster", fulltext_sha256: "a".repeat(64) }));
    const rule = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], sourceId: id, timestampS: null, quote: "Petra Fremd sagt: die Haken kommen im Mai", speaker: "Erika Probe" });
    const built = candidateText(acme, { scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 }, ["statement", "speaker_sender"]);
    if (!("text" in built)) throw new Error("withheld");
    expect(built.text).toBe("The haken arrive in May.\npeople: Erika Probe, Lena Beispiel <lena.beispiel@example.org>");
  });
});

describe("security review round 4: a stored raw form is a key of its own", () => {
  it("„Nachname, Vorname“ and „Name (Name)“ with parts under three letters are replaced whole", () => {
    const table = new PseudonymTable();
    table.add('"Li, Wu" <wu@example.org>');
    table.add("Wu Li (WL) <wl@example.org>");
    const out = table.apply('people: "Li, Wu" <wu@example.org>, Wu Li (WL), Wu Li');
    expect(out).toBe(`people: "${table.pseudonymOf("Wu Li") ?? "missing"}" <${table.pseudonymOf("Wu Li") ?? "missing"}>, ${table.pseudonymOf("Wu Li WL") ?? "missing"}, ${table.pseudonymOf("Wu Li") ?? "missing"}`);
    expect(out).not.toMatch(/\bLi\b|\bWu\b|WL/);
  });
});

describe("review of #594 (S1 to S3)", () => {
  it("S1: a dotted capital I and a dotless i compare as I and i, in the key and in the text", () => {
    const table = new PseudonymTable();
    table.add("İlknur Yılmaz");
    expect(table.apply("people: İlknur Yılmaz")).toBe("people: Person-A");
    expect(table.apply("Frau Yilmaz und Ilknur")).toBe("Frau Person-A und Person-A");
  });

  it("S1: a sender with a dotted capital I leaves no name in the recorded body", async () => {
    const { stores, acme } = searchScopes();
    const id = "mail:<s1@example.org>";
    insert(acme, "source", jamieSource({ id, kind: "mail", title: "Haken", sender: "İsmail Kaya <ik@example.org>", excerpt: "Die Haken kommen im Mai.", fulltext_sha256: "b".repeat(64) }));
    const rule = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], sourceId: id, timestampS: null, quote: "Die Haken kommen im Mai" });
    const table = new PseudonymTable();
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const c = new RerankStage({ reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe"] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined), probe: { admit: "visible", features: ["statement", "speaker_sender"], pseudonyms: () => table } });
    const request = c.start({ query: { text: "haken", terms: ["haken"], variants: {}, includeProposals: true, proactive: false }, grantId: "service:1", deadline: performance.now() + 60_000, signal: new AbortController().signal });
    await request.run({ scope: "acme", db: acme, candidates: [{ scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 }] });
    const body = jev.calls[0]?.body ?? "";
    expect(body).toContain("people: Person-A");
    for (const name of ["İsmail", "Ismail", "Kaya", "ik@example.org"]) expect(body).not.toContain(name);
  });

  it("S2: the people line is built from the normalised names, so a doubled space still meets the table", () => {
    const { acme } = searchScopes();
    const rule = addRule(acme, { status: "confirmed", statement: "The haken arrive in May.", keywords: ["haken"], speaker: "Wu  Li" });
    const table = new PseudonymTable();
    table.add("Wu  Li");
    const built = candidateText(acme, { scope: "acme", ruleId: rule, seq: 0, version: 2, score: 0 }, ["statement", "speaker_sender"], (text) => maskPersonal(table.apply(text)));
    if (!("text" in built)) throw new Error("withheld");
    expect(built.text.split("\n")[1]).toBe("people: Person-A");
  });

  it("S3: a probe with features beyond the statement and no pseudonym table is refused", () => {
    expect(() => checkedProbe({ admit: "visible", features: ["statement", "speaker_sender"] })).toThrow(/pseudonym/);
    expect(() => checkedProbe({ admit: "visible", features: ["statement"] })).not.toThrow();
    expect(() => checkedProbe({ admit: "visible", features: ["statement", "status"], pseudonyms: () => new PseudonymTable() })).not.toThrow();
  });
});

describe("review of #594, round 2 (R11, R13)", () => {
  it("R13: a space in a stored name reads any run of white space in the text", () => {
    const table = new PseudonymTable();
    table.add("Wu Li");
    expect(table.apply("Wu  Li sagt es")).toBe("Person-A sagt es");
    expect(table.apply("Wu\nLi")).toBe("Person-A");
    expect(table.apply("Wu \t Li")).not.toMatch(/Wu|Li/);
  });

  it("R11: stage c refuses a probe with features beyond the statement and no pseudonym table at construction", () => {
    const { stores } = searchScopes();
    const jev = new FakeJev([answerWith(() => 0.9)]);
    const client = jevClient({ apiKey: API_KEY, model: "jev-1.14.0", fetch: jev.fetch, now: () => performance.now() });
    const deps = { reranker: ON, scopes: [{ name: "acme", reranker: true, providers_allowed: ["typesafe" as const] }], client, ops: stores.ops, zone: "Europe/Berlin", now: () => NOW, log: jsonLogger(() => undefined) };
    expect(() => new RerankStage({ ...deps, probe: { admit: "visible", features: ["statement", "status"] } })).toThrow(/pseudonym/);
    expect(() => new RerankStage({ ...deps, probe: { admit: "visible", features: ["statement"] } })).not.toThrow();
  });
});

describe("review of #594, round 2 (S4)", () => {
  it("S4: a match whose folded form names no key is masked, never returned in clear", () => {
    const table = new PseudonymTable();
    table.add("Anna Hase");
    const out = table.apply("Anna Haſe kommt");
    expect(out).not.toMatch(/Anna|Haſe/);
    expect(out.endsWith(" kommt")).toBe(true);
  });
});
