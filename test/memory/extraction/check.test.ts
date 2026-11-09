import { describe, expect, it } from "vitest";
import { checkWindow, dedupeAcrossWindows, parseOutput, quoteStartsIn, unframedQuote, type WindowFrame } from "../../../src/extraction/check.js";
import { commitment, result, SEGMENTS } from "./setup.js";

const segments = SEGMENTS.map((s) => ({ ...s, timed: true }));
const frame: WindowFrame = {
  bounds: { index: 1, count: 1, first: 1, last: 2 },
  segments,
  refs: ["rule/acme-0001@2"],
  participants: [
    { n: 1, entity: "entity/acme-e0001" },
    { n: 2, entity: null },
  ],
  traitKeys: ["contact.preferred_channel"],
  entityTypes: ["organisation", "person"],
  kinds: ["commitment", "trait", "rule"],
};

function issues(output: unknown): string[] {
  const checked = checkWindow(frame, output);
  return checked.ok ? [] : checked.issues;
}

describe("checkWindow", () => {
  it("passes a valid output, as text, as an object and inside a code fence", () => {
    expect(checkWindow(frame, result()).ok).toBe(true);
    expect(checkWindow(frame, JSON.parse(result()) as unknown).ok).toBe(true);
    expect(checkWindow(frame, "```json\n" + result() + "\n```").ok).toBe(true);
  });

  it("refuses silence: an empty answer or prose is no result", () => {
    expect(issues("").length).toBeGreaterThan(0);
    expect(issues("Ich habe nichts gefunden.").length).toBeGreaterThan(0);
  });

  it("checks that the quote starts in the cited segment and may run on into the next", () => {
    expect(quoteStartsIn(segments, 1, "die Preisliste an den Einkauf? Ja, mache ich")).toBe(true);
    expect(quoteStartsIn(segments, 2, "die Preisliste an den Einkauf? Ja, mache ich")).toBe(false);
    expect(issues(result([commitment({ segment: 1 })]))).toEqual(["window 1, entries[0].quote: quote-not-found-in-segment"]);
  });

  it("reads a quote that carries the frame's line mark or a revealed hidden character as the stored text", () => {
    const stored = [{ n: 1, speaker: null, start_s: 0, timed: true, text: "Die Preisliste\ngeht bis\u200b Freitag an den Einkauf." }];
    expect(quoteStartsIn(stored, 1, "Die Preisliste ⏎ geht bis[U+200B] Freitag an den Einkauf")).toBe(true);
    expect(unframedQuote("Die Preisliste ⏎ geht bis[U+200B] Freitag [U+27EA]x")).toBe("Die Preisliste\ngeht bis\u200b Freitag \u27EAx");
  });

  it("reads a folded run of hidden characters back as that many characters, also when a quote holds part of it", () => {
    const cgj = String.fromCodePoint(0x34f);
    expect(unframedQuote("a[U+034F×12]b")).toBe(`a${cgj.repeat(12)}b`);
    const stored = [{ n: 1, speaker: null, start_s: 0, timed: false, text: `Vorschau${cgj.repeat(12)}Die Rechnung geht bis Freitag raus.` }];
    expect(quoteStartsIn(stored, 1, "Vorschau[U+034F×12]Die Rechnung geht bis Freitag")).toBe(true);
    expect(quoteStartsIn(stored, 1, "[U+034F×4]Die Rechnung geht bis Freitag")).toBe(true);
    expect(quoteStartsIn(stored, 1, "Vorschau[U+034F×13]Die Rechnung geht bis Freitag")).toBe(false);
  });

  it("leaves a count beyond any segment as written instead of building that text", () => {
    expect(unframedQuote("[U+034F×100000]")).toBe("[U+034F×100000]");
    expect(unframedQuote("[U+034F×0]")).toBe("[U+034F×0]");
  });

  it("unfolds no run when the quote would grow beyond the longest quote, and the check refuses it", () => {
    const cgj = String.fromCodePoint(0x34f);
    expect(unframedQuote("a[U+200B][U+034F×1997]b")).toBe(`a\u200b${cgj.repeat(1997)}b`);
    expect(unframedQuote("a[U+200B][U+034F×1998]b")).toBe("a\u200b[U+034F×1998]b");
    const blowUp = "[U+034F×99999]".repeat(140);
    expect(unframedQuote(blowUp)).toBe(blowUp);
    expect(issues(result([commitment({ quote: blowUp })]))).toEqual(["window 1, entries[0].quote: quote-not-found-in-segment"]);
  });

  it("builds schema issues from path and code only, never from a key or value of the output", () => {
    const output = JSON.parse(result()) as { entries: Record<string, unknown>[] };
    const first = output.entries[0] ?? {};
    first["Gehalt von Frau X: 5000 EUR, IBAN DE00"] = "x";
    first.kind = "Geheimnis";
    const all = issues(output).join("\n");
    expect(all).not.toMatch(/Gehalt|IBAN|Geheimnis/u);
    expect(all).toContain("schema-");
  });

  it("refuses a segment outside the window, a kind not enabled and a key outside the vocabulary", () => {
    expect(issues(result([commitment({ segment: 3 })]))).toEqual(["window 1, entries[0].segment: segment-outside-window"]);
    const trait = commitment({ kind: "event", details: { occurred: "2026-03-12", precision: "day", participants: [] } });
    expect(issues(result([trait], []))).toEqual(["window 1, entries[0].kind: kind-not-enabled"]);
    const keyed = commitment({ kind: "trait", details: { person: "entity/acme-e0001", key: "contact.birthday", value: "März", self_stated: true } });
    expect(issues(result([keyed], []))).toEqual(["window 1, entries[0].details.key: key-not-in-vocabulary"]);
  });

  it("takes a ref of the pack with or without its version and gives the pack's versioned ref on", () => {
    const checked = checkWindow(frame, result([commitment({ supersedes: "rule/acme-0001", corroborates: ["rule/acme-0001@1"] })]));
    if (!checked.ok) throw new Error(checked.issues.join());
    expect(checked.entries[0]?.entry.supersedes).toBe("rule/acme-0001@2");
    expect(checked.entries[0]?.entry.corroborates).toEqual(["rule/acme-0001@2"]);
  });

  it("refuses a new entity naming a participant the pack does not list", () => {
    expect(issues(result([commitment()], [{ handle: "new:1", type: "person", name: "Bernd Muster", aliases: [], participant: 7 }]))).toEqual([
      "window 1, new_entities[0].participant: participant-not-in-pack",
    ]);
  });

  it("refuses a new entity whose type is not configured and names the configured ones", () => {
    expect(issues(result([commitment()], [{ handle: "new:1", type: "organization", name: "Einkauf", aliases: [], participant: null }]))).toEqual([
      "window 1, new_entities[0].type: entity-type-unknown, use one of organisation, person",
    ]);
  });

  it("names paths and codes only, never text of the output", () => {
    const all = issues(result([commitment({ quote: "streng geheime Formulierung des Modells hier" })]));
    expect(all.join()).not.toContain("geheime");
  });
});

describe("dedupeAcrossWindows", () => {
  it("keeps one entry per kind and normalized quote", () => {
    const checked = checkWindow(frame, result([commitment(), commitment({ quote: "Die Preisliste geht bis Freitag an den Einkauf raus!" })]));
    if (!checked.ok) throw new Error(checked.issues.join());
    expect(dedupeAcrossWindows([...checked.entries, ...checked.entries])).toHaveLength(1);
  });
});

describe("parseOutput", () => {
  it("answers undefined for text that is not JSON", () => {
    expect(parseOutput("{not json")).toBeUndefined();
  });
});
