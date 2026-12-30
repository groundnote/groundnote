import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ExtractionResult, HANDLE_MESSAGES } from "../../../src/contracts/extraction.js";
import { checkWindow, dedupeAcrossWindows, parseOutput, quoteStartsIn, SCHEMA_REASONS, schemaIssue, unframedQuote, type WindowFrame } from "../../../src/extraction/check.js";
import { normalizeQuote } from "../../../src/domain/quote-check.js";
import { neutralize } from "../../../src/security/untrusted.js";
import { BERND, commitment, READING, result, SEGMENTS } from "./setup.js";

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
  relationKinds: ["customer", "supplier"],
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

  it("reads a spaced run back with one space between its characters, which the quote check reads as the preheader", () => {
    const x = String.fromCodePoint(0x34f);
    const shy = String.fromCodePoint(0xad);
    expect(unframedQuote("a[U+034F×3 spaced]b")).toBe(`a${x} ${x} ${x}b`);
    const preheader = `Ihre Rechnung ist da ${`${x}  `.repeat(40)}\n${`${shy} `.repeat(30)}\nDie Rechnung geht bis Freitag raus.`;
    const shown = neutralize(preheader, { foldRuns: true }).text;
    expect(shown).toBe("Ihre Rechnung ist da [U+034F×40 spaced]  \n[U+00AD×30 spaced] \nDie Rechnung geht bis Freitag raus.");
    expect(normalizeQuote(unframedQuote(shown))).toBe(normalizeQuote(preheader));
    const stored = [{ n: 1, speaker: null, start_s: 0, timed: false, text: preheader }];
    expect(quoteStartsIn(stored, 1, "ist da [U+034F×40 spaced]  ⏎ [U+00AD×30 spaced] ⏎ Die Rechnung geht")).toBe(true);
    expect(quoteStartsIn(stored, 1, "[U+034F×12 spaced]  ⏎ [U+00AD×30 spaced] ⏎ Die Rechnung geht")).toBe(true);
    expect(unframedQuote("[U+034F×1000 spaced]")).toHaveLength(1999);
    expect(unframedQuote("a[U+034F×1000 spaced]b")).toBe("a[U+034F×1000 spaced]b");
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

  it("says which coupling failed when a value comes without its key", () => {
    const unkeyed = commitment({ kind: "trait", details: { person: "entity/acme-e0001", key: null, value: "per Telefon", self_stated: true } });
    expect(issues(result([unkeyed], []))).toEqual(["window 1, entries[0].details.value: schema-custom (key and value are set together)"]);
  });

  it("says that the questions lack a language and that a day names no calendar day", () => {
    const oneLanguage = commitment({ reading: { ...READING, questions: READING.questions.map((q) => ({ ...q, lang: "de" })) } });
    expect(issues(result([oneLanguage]))).toEqual(["window 1, entries[0].reading.questions: schema-custom (questions need de and en)"]);
    expect(issues(result([commitment({ valid_from: "2026-02-30" })]))).toEqual(["window 1, entries[0].valid_from: schema-custom (must be a calendar day)"]);
  });

  it("adds only a listed message of the schema, never another one", () => {
    const at = { path: ["entries", 0, "details", "value"], code: "custom" };
    expect(schemaIssue("window 1", { ...at, message: "Gehalt von Frau X: 5000 EUR" })).toBe("window 1, entries[0].details.value: schema-custom");
    expect(schemaIssue("window 1", { ...at, code: "invalid_type", message: "key and value are set together" })).toBe(
      "window 1, entries[0].details.value: schema-invalid_type",
    );
  });

  it("names paths and codes only, never text of the output", () => {
    const all = issues(result([commitment({ quote: "streng geheime Formulierung des Modells hier" })]));
    expect(all.join()).not.toContain("geheime");
  });
});

interface Check {
  _zod: { def: { check?: string; error?: () => unknown } };
}
interface Node {
  _zod: { def: { checks?: Check[] } & Record<string, unknown> };
}
function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && "_zod" in value;
}

/** Each custom check under a schema: the message of a `.refine`, null for a `.superRefine`, which has none. */
function refinements(schema: Node, seen = new Set<Node>()): (string | null)[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const { checks = [], ...rest } = schema._zod.def;
  // A lazy schema holds only a getter; its schema is what the getter returns.
  if (rest.type === "lazy" && typeof rest.getter === "function") rest.getter = (rest.getter as () => unknown)();
  const own = checks
    .filter((check) => check._zod.def.check === "custom")
    .map((check) => {
      const message = check._zod.def.error?.();
      return typeof message === "string" ? message : null;
    });
  const nested = Object.values(rest)
    .flatMap((value): unknown[] => (isNode(value) ? [value] : Array.isArray(value) ? (value as unknown[]) : typeof value === "object" && value !== null ? Object.values(value) : []))
    .filter(isNode);
  return [...own, ...nested.flatMap((child) => refinements(child, seen))];
}

const resolution = (details: Record<string, unknown>) =>
  commitment({
    kind: "resolution",
    details: { subjects: ["entity/acme-e0001"], decided_by: ["entity/acme-e0001"], alternatives: [], ...details },
  });

/** One output per message of `SCHEMA_REASONS` that fails on exactly that refinement. */
const FAILING: Readonly<Record<string, string>> = {
  "key and value are set together": result([commitment({ kind: "trait", details: { person: "entity/acme-e0001", key: null, value: "per Telefon", self_stated: true } })], []),
  "rationale is set exactly when rationale_state is stated": result([resolution({ rationale_state: "not-stated", rationale: "Weil es billiger ist.", rationale_quote: null })], []),
  "rationale_quote is set exactly when rationale_state is stated": result([resolution({ rationale_state: "stated", rationale: "Weil es billiger ist.", rationale_quote: null })], []),
  "no due date can be derived": result([commitment({ details: { debtor: "new:1", creditor: null, due: "none", due_basis: "derived" } })]),
  "occurred does not fit precision": result([commitment({ kind: "event", details: { occurred: "2026-03", precision: "day", participants: [] } })], []),
  "questions need de and en": result([commitment({ reading: { ...READING, questions: READING.questions.map((q) => ({ ...q, lang: "en" })) } })]),
  "only a resolution has motivated_by": result([commitment({ motivated_by: ["rule/acme-0001@2"] })]),
  "a rule or note states when it applies": result([commitment({ kind: "rule", details: null })], []),
  "must be a calendar day": result([commitment({ valid_until: "2026-04-31" })]),
  "handle-duplicate": result([commitment()], [BERND, BERND]),
  "handle-undeclared": result([commitment()], []),
};

describe("SCHEMA_REASONS", () => {
  it("finds a refinement behind z.lazy, whose schema only its getter returns", () => {
    const lazy = z.object({ entry: z.lazy(() => z.string().refine((value) => value !== "", "hidden behind lazy")) });
    expect(refinements(lazy as unknown as Node)).toEqual(["hidden behind lazy"]);
  });

  it("holds the message of every refinement ExtractionResult runs, so a new one without an entry fails here", () => {
    const found = refinements(ExtractionResult as unknown as Node);
    const messages = found.filter((message): message is string => message !== null);
    expect(new Set([...messages, ...Object.values(HANDLE_MESSAGES)])).toEqual(SCHEMA_REASONS);
    // The one `.superRefine` is the handle check; its messages are HANDLE_MESSAGES.
    expect(found.filter((message) => message === null)).toHaveLength(1);
    expect(Object.keys(FAILING).sort()).toEqual([...SCHEMA_REASONS].sort());
  });

  it.each(Object.entries(FAILING))("names %s in the retry", (message, output) => {
    const found = issues(output);
    expect(found).toHaveLength(1);
    expect(found[0]?.endsWith(`: schema-custom (${message})`)).toBe(true);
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

/*
 * D501: a relation of a kind outside `graph.relation_kinds` falls away alone. Refusing the window over it would cost a
 * second call and, after that, every statement of the source.
 */
describe("relations of an unknown kind (D501)", () => {
  const relation = (kind: unknown, name = "Einkauf"): Record<string, unknown> => ({ kind, name, ref: null });

  it("drops the relation, keeps the statement, its quote and the other relations, and counts what it dropped", () => {
    const checked = checkWindow(frame, result([commitment({ relations: [relation("customer"), relation("hersteller"), relation("supplier", "Lager"), relation("product")] }), commitment({ kind: "rule", details: null, reading: { ...READING, applies_when: "Bei jeder Preisliste." } })]));
    if (!checked.ok) throw new Error(checked.issues.join("; "));
    expect(checked.entries.map((e) => e.entry.relations)).toEqual([[relation("customer"), relation("supplier", "Lager")], []]);
    expect(checked.entries.map((e) => e.relationsDropped)).toEqual([2, 0]);
    expect(checked.entries[0]?.entry.quote).toBe(commitment().quote);
    expect(checked.entries[0]?.entry.statement).toBe(commitment().statement);
  });

  it.each(["Hersteller GmbH", "Customer", "", "customer ", "constructor", "x".repeat(200)])("drops a kind the schema would refuse the window for, %j", (kind) => {
    const checked = checkWindow(frame, result([commitment({ relations: [relation(kind), relation("customer")] })]));
    if (!checked.ok) throw new Error(checked.issues.join("; "));
    expect(checked.entries[0]?.entry.relations).toEqual([relation("customer")]);
    expect(checked.entries[0]?.relationsDropped).toBe(1);
  });

  it("still refuses what is no relation: a kind that is no text, a missing name or an unknown field on a known kind", () => {
    expect(issues(result([commitment({ relations: [relation(7)] })]))).toEqual(["window 1, entries[0].relations[0].kind: schema-invalid_type"]);
    expect(issues(result([commitment({ relations: ["hersteller"] })]))).toEqual(["window 1, entries[0].relations[0]: schema-invalid_type"]);
    expect(issues(result([commitment({ relations: [relation("customer", "")] })]))).toEqual(["window 1, entries[0].relations[0].name: schema-too_small"]);
    expect(issues(result([commitment({ relations: [{ ...relation("customer"), extra: 1 }] })]))).toEqual(["window 1, entries[0].relations[0]: schema-unrecognized_keys"]);
  });

  it("leaves an output of another shape to the schema", () => {
    for (const output of [null, 1, [], {}, { entries: null }, { nothing_found: false, entries: [null, 1, { relations: null }], new_entities: [] }]) expect(checkWindow(frame, output).ok).toBe(false);
    expect(checkWindow(frame, { nothing_found: true })).toEqual({ ok: true, entries: [], newEntities: [] });
  });

  it("counts an overlapping window's copy of a statement once", () => {
    const checked = checkWindow(frame, result([commitment({ relations: [relation("hersteller")] })]));
    if (!checked.ok) throw new Error(checked.issues.join("; "));
    const kept = dedupeAcrossWindows([...checked.entries, ...checked.entries]);
    expect(kept.map((e) => e.relationsDropped)).toEqual([1]);
  });

  it.each([[[0, 1], 1], [[2, 1], 2], [[0, 3, 1], 3]])("keeps the highest number of the copies %j: a window may have left out what another did not name (S21)", (dropped, highest) => {
    const copies = dropped.map((n) => {
      const checked = checkWindow(frame, result([commitment({ relations: [relation("customer"), ...Array.from({ length: n }, () => relation("hersteller"))] })]));
      if (!checked.ok) throw new Error(checked.issues.join("; "));
      return checked.entries;
    });
    const other = checkWindow(frame, result([commitment({ kind: "rule", details: null, reading: { ...READING, applies_when: "Bei jeder Preisliste." } })]));
    if (!other.ok) throw new Error(other.issues.join("; "));
    const kept = dedupeAcrossWindows([...(copies[0] ?? []), ...other.entries, ...copies.slice(1).flat()]);
    expect(kept.map((e) => [e.entry.kind, e.relationsDropped])).toEqual([["commitment", highest], ["rule", 0]]);
    expect(kept[0]?.entry).toEqual(copies[0]?.[0]?.entry);
  });

  it("raises the number only: statement and window stay those of the first copy (R26)", () => {
    const checked = checkWindow(frame, result([commitment({ relations: [relation("hersteller")] })]));
    if (!checked.ok || checked.entries[0] === undefined) throw new Error("the fixture must pass");
    const [first] = checked.entries;
    const later = { ...first, window: first.window + 1, entry: { ...first.entry, statement: "Another wording of the later window." }, relationsDropped: 2 };
    expect(dedupeAcrossWindows([{ ...first, relationsDropped: 0 }, later])).toEqual([{ ...first, relationsDropped: 2 }]);
  });
});
