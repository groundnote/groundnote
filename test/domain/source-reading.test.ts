import fc from "fast-check";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import { readSourceFacts } from "../../src/decision/policy/classify.js";
import { intake } from "../../src/decision/policy/intake.js";
import { storeAndRefresh } from "../../src/decision/policy/source-refresh.js";
import { ProposalRequest, type ProposalInput } from "../../src/domain/proposal-schemas.js";
import {
  checkQuote,
  diagnoseStoredQuote,
  ensureReadings,
  MAX_PROBE_CHARS,
  normalizeQuote,
  quoteSpan,
  searchPattern,
  searchWithin,
  spanSearch,
  storeReadings,
} from "../../src/domain/quote-check.js";
import { SourceRequest, type Segment } from "../../src/domain/source-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { storeSource } from "../../src/domain/sources.js";
import { derivedRowsOf, type PurgeContext } from "../../src/redaction/derived.js";
import { describeTarget, purgeInTransaction } from "../../src/redaction/purge.js";
import { residue } from "../../src/redaction/residue.js";
import { parseTarget } from "../../src/redaction/targets.js";
import { resolveOptions } from "../../src/search/lexical/options.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { tombstone } from "../support/redaction.js";
import { diagnoseQuote, quoteFound } from "./quote-evidence.js";
import { jamieRequest, mailRequest } from "./sources-fixtures.js";

const OWN = { feeder: "service:1", now: NOW };
const OTHER = { feeder: "service:2", now: NOW };
const MAIL = "mail:<reading@example.org>";
const CHAT = "chat:19:abc@thread.v2:d1";
const JAMIE = "jamie:reading";
const QUOTE = "bei den schwarzen haken erst die lieferzeit abfragen";
const MIB2 = 2 * 1024 * 1024;
const SEARCH = searchSettings(parseConfig(validConfig()));
const silentLog = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

let stores: Stores;
let db: Db;
let nextId = 0;
beforeEach(() => {
  stores = openStores(tempDir());
  stores.scopes.create("acme");
  db = stores.scopes.open("acme");
});
afterEach(() => {
  vi.restoreAllMocks();
  closeStores(stores);
});

const mailOf = (text: string, id = MAIL): SourceRequest =>
  SourceRequest.parse(mailRequest({ source: { ...(mailRequest().source as object), id }, text, attachments: [] }));
const seg = (text: string, start_s = 0, speaker: string | null = null): Segment => ({ start_s, speaker, text });
const chatOf = (segments: readonly Segment[], id = CHAT): SourceRequest =>
  SourceRequest.parse({ scope: "acme", source: { kind: "chat", id, title: "Chat", occurred_at: "2026-03-12T09:00:00Z", sender: null, link: null }, segments, attachments: [] });
const jamieOf = (segments: readonly Segment[], id = JAMIE): SourceRequest =>
  SourceRequest.parse(jamieRequest({ source: { ...(jamieRequest().source as object), id }, segments }));

const forms = (id: string, version = 1): Record<string, string> =>
  Object.fromEntries((db.prepare("SELECT form, value FROM source_reading WHERE source_id = ? AND version = ?").all(id, version) as { form: string; value: string }[]).map((r) => [r.form, r.value]));
const rows = (): number => (db.prepare("SELECT count(*) AS n FROM source_reading").get() as { n: number }).n;
const stored = (request: SourceRequest): void => {
  const result = storeSource(db, request, OWN);
  if (!result.ok) throw new Error(result.conflict);
};

/** The longest text `normalize` saw while `body` ran: what a probe costs, without a clock. */
function longestNormalized(body: () => void): number {
  const spy = vi.spyOn(String.prototype, "normalize");
  body();
  const longest = spy.mock.contexts.reduce<number>((most, text) => Math.max(most, String(text).length), 0);
  vi.restoreAllMocks();
  return longest;
}

function sqlOf(body: () => void): string[] {
  const seen: string[] = [];
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    seen.push(sql);
    return prepare(sql);
  });
  body();
  vi.restoreAllMocks();
  return seen;
}

describe("the forms storeSource writes", () => {
  it("mail: plain and lines, joined only where it differs, blank lines kept so line numbers hold", () => {
    stored(mailOf("> Hallo,\n\nDie Zu-\nsage gilt.\r\n"));
    expect(forms(MAIL)).toEqual({ plain: "hallo die zu sage gilt", joined: "hallo die zusage gilt", lines: "hallo\n\ndie zu\nsage gilt\n" });
    stored(mailOf("Nichts zu trennen", "mail:<other@example.org>"));
    expect(Object.keys(forms("mail:<other@example.org>")).sort()).toEqual(["lines", "plain"]);
  });

  it("chat: the day as one text, one line per segment in n order", () => {
    stored(chatOf([seg("Erste Zeile."), seg("..."), seg("Zweite-\nZeile")]));
    expect(forms(CHAT)).toEqual({ plain: "erste zeile zweite zeile", joined: "erste zeile zweitezeile", lines: "erste zeile\n\nzweite zeile", lines_joined: "erste zeile\n\nzweitezeile" });
  });

  it("jamie: lines only, the check stays on the live window", () => {
    stored(jamieOf([seg("Guten Morgen."), seg("Ja.", 9)]));
    expect(forms(JAMIE)).toEqual({ lines: "guten morgen\nja" });
  });

  it("a new version gets its own forms, the old ones stay; a repeat and a lane copy compute nothing", () => {
    stored(mailOf("Der alte Text steht hier."));
    const first = rows();
    const repeat = longestNormalized(() => {
      stored(mailOf("Der alte Text steht hier."));
      expect(storeSource(db, mailOf("Ein Text aus einer fremden Spur."), OTHER)).toMatchObject({ ok: true, foreignCopy: true });
    });
    expect(repeat).toBeLessThan(10);
    expect(rows()).toBe(first);
    stored(mailOf("Der neue Text steht hier."));
    expect(forms(MAIL, 2).plain).toBe("der neue text steht hier");
  });

  it("a new version is checked against its own forms", () => {
    stored(mailOf(`${QUOTE}, so stand es zuerst.`));
    stored(mailOf("Eine andere Vereinbarung, mit ganz anderen Worten."));
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("not-found");
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: "eine andere Vereinbarung, mit ganz anderen" })).toBe("found");
  });

  it("the table refuses an update and allows a delete", () => {
    stored(mailOf("Der Text steht hier."));
    expect(() => db.prepare("UPDATE source_reading SET value = 'x' WHERE source_id = ?").run(MAIL)).toThrow("append-only");
    expect(db.prepare("DELETE FROM source_reading WHERE source_id = ?").run(MAIL).changes).toBe(2);
  });

  it("a gap in n stays a blank line, so a line is always a segment number", () => {
    stored(chatOf([seg("Eins.")]));
    storeReadings(db, CHAT, 5, { kind: "chat", segments: [{ n: 3, start_s: 0, text: "Drei." }, { n: 1, start_s: 0, text: "Eins." }] });
    expect(forms(CHAT, 5).lines).toBe("eins\n\ndrei");
  });
});

const fragment = fc.constantFrom(
  "> ", ">> ", "-\n", "‐\n", "­\n", "- \r\n", "\r\n", "\n", " ", ". ", ", ", "„", "“", "…", "̈", "́", "ﬁ", "Σ", "ς", "ß", "İ", "Ⅷ",
  "Lieferzeit", "schwarzen", "Haken", "abfragen", "bestellen", "zu-", "sage", "wir", "immer",
);
const prose = fc.array(fragment, { minLength: 8, maxLength: 60 }).map((parts) => parts.join(" ").replace(/ {2,}/g, " ") + "x");
const span = (text: string, from: number, width: number): string => text.slice(from % text.length, (from % text.length) + width);
const wantedFrom = (text: fc.Arbitrary<string>): fc.Arbitrary<[string, string]> =>
  fc.tuple(text, fc.nat(), fc.integer({ min: 15, max: 120 }), prose, fc.boolean()).map(([t, from, width, other, own]) => [t, own ? span(t, from, width) : other]);

describe("the stored forms answer like the text they come from", () => {
  it("mail, over markers, line-end hyphens, punctuation and combining marks", () => {
    fc.assert(
      fc.property(wantedFrom(prose), ([text, quote]) => {
        const id = `mail:<p${String(nextId++)}@example.org>`;
        stored(mailOf(text, id));
        const excerpt = db.prepare("SELECT excerpt FROM current_source WHERE id = ?").pluck().get(id) as string;
        const source = { kind: "mail", id, quote } as const;
        const raw = { kind: "mail", excerpt } as const;
        expect(checkQuote(db, source) === "found").toBe(quoteFound(quote, raw));
        expect(diagnoseStoredQuote(db, source, true)).toEqual(diagnoseQuote(quote, raw, true));
      }),
      { numRuns: 150 },
    );
  });

  it("chat, across segments", () => {
    fc.assert(
      fc.property(fc.array(prose, { minLength: 1, maxLength: 5 }), fc.nat(), fc.integer({ min: 15, max: 120 }), prose, fc.boolean(), (texts, from, width, other, own) => {
        const id = `chat:19:abc@thread.v2:p${String(nextId++)}`;
        stored(chatOf(texts.map((t, i) => seg(t, i * 3)), id));
        const quote = own ? span(texts.join(" "), from, width) : other;
        const segments = db.prepare("SELECT n, start_s, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(id) as { n: number; start_s: number; text: string }[];
        const source = { kind: "chat", id, quote } as const;
        expect(checkQuote(db, source) === "found").toBe(quoteFound(quote, { kind: "chat", segments }));
        expect(diagnoseStoredQuote(db, source, true)).toEqual(diagnoseQuote(quote, { kind: "chat", segments }, true));
      }),
      { numRuns: 150 },
    );
  });

  it("jamie: the diagnosis names the same cause and place as over the raw segments", () => {
    fc.assert(
      fc.property(fc.array(prose, { minLength: 1, maxLength: 6 }), fc.nat(), fc.integer({ min: 15, max: 120 }), (texts, from, width) => {
        const id = `jamie:p${String(nextId++)}`;
        stored(jamieOf(texts.map((t, i) => seg(t, i * 100)), id));
        const quote = `${span(texts.join(" "), from, width)} und noch mehr`;
        const segments = db.prepare("SELECT n, start_s, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(id) as { n: number; start_s: number; text: string }[];
        expect(diagnoseStoredQuote(db, { kind: "jamie", id, quote, timestamp_s: 0 }, true)).toEqual(diagnoseQuote(quote, { kind: "jamie", segments, timestampS: 0 }, true));
      }),
      { numRuns: 100 },
    );
  });

  it("a mail quote that needs the joined form", () => {
    stored(mailOf("Wir haben die Zu-\nsage für die schwarzen Haken erhalten."));
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: "die Zusage für die schwarzen Haken" })).toBe("found");
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: "die Zu sage für die schwarzen Haken" })).toBe("found");
  });
});

describe("a probe does not normalize the source", () => {
  const LINE = "Eine Zeile, die zu den langen Mails gehört und nichts zur Sache sagt.\n";
  const QUOTE_AT_END = "bei den schwarzen Haken erst die Lieferzeit abfragen";
  const big = LINE.repeat(Math.floor(MIB2 / 2 / LINE.length));

  it("mail: only the quote is normalized, found or not, and in the diagnosis too", () => {
    stored(mailOf(`${big}${QUOTE_AT_END}\n`));
    const source = { kind: "mail", id: MAIL, quote: QUOTE_AT_END } as const;
    const missing = { ...source, quote: "die Lieferzeit der weißen Haken ist hier egal" };
    expect(longestNormalized(() => {
      expect(checkQuote(db, source)).toBe("found");
      expect(checkQuote(db, missing)).toBe("not-found");
    })).toBeLessThanOrEqual(QUOTE_AT_END.length);
    expect(longestNormalized(() => {
      expect(diagnoseStoredQuote(db, missing, true).cause).toBe("no-match");
    })).toBeLessThanOrEqual(missing.quote.length);
  });

  it("chat: a quote not in the day reads the labels of nothing and normalizes nothing of the day", () => {
    stored(chatOf([seg(big.slice(0, 9_000), 0, "Anna"), seg(big.slice(0, 9_000), 1, "Anna"), seg(`${QUOTE_AT_END}.`, 5, "Bob")]));
    const request = (quote: string): ProposalRequest =>
      ProposalRequest.parse({ scope: "acme", kind: "rule", statement: "Eine Aussage über Haken.", source: { kind: "chat", id: CHAT, quote, link: null }, said_at: "2026-03-12T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null }) as ProposalRequest;
    const speakers = (quote: string): unknown => {
      const { sender } = readSourceFacts(db, request(quote));
      return sender.kind === "chat" ? sender.speakers : null;
    };
    expect(longestNormalized(() => {
      expect(speakers("die Lieferzeit der weißen Haken ist hier egal")).toEqual([]);
    })).toBeLessThan(100);
    expect(speakers(QUOTE_AT_END)).toEqual(["Bob"]);
  });
});

describe("ensureReadings", () => {
  it("fills a source from before the migration once, for the current version only, and the check answers", () => {
    stored(mailOf("Die alte Fassung hatte andere Worte als die neue."));
    stored(mailOf(`Hallo,\n${QUOTE}`));
    db.prepare("DELETE FROM source_reading").run();
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("found");
    expect(forms(MAIL, 1)).toEqual({});
    expect(forms(MAIL, 2)).toEqual({ plain: `hallo ${QUOTE}`, lines: `hallo\n${QUOTE}` });
    expect(longestNormalized(() => {
      ensureReadings(db, MAIL);
    })).toBe(0);
    expect(rows()).toBe(2);
  });

  it("fills chat and jamie from the stored segments", () => {
    stored(chatOf([seg("Erste Zeile."), seg("Zweite Zeile.")]));
    stored(jamieOf([seg("Guten Morgen.")]));
    db.prepare("DELETE FROM source_reading").run();
    ensureReadings(db, CHAT);
    ensureReadings(db, JAMIE);
    expect(forms(CHAT)).toEqual({ plain: "erste zeile zweite zeile", lines: "erste zeile\nzweite zeile" });
    expect(forms(JAMIE)).toEqual({ lines: "guten morgen" });
  });

  it("writes nothing for a tombstone, an unknown id or a manual source", () => {
    stored(mailOf(`Hallo, ${QUOTE}`));
    tombstone(db, `source/${MAIL}`);
    db.prepare("DELETE FROM source_reading").run();
    ensureReadings(db, MAIL);
    ensureReadings(db, "mail:<unknown@example.org>");
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("not-found");
    expect(diagnoseStoredQuote(db, { kind: "mail", id: MAIL, quote: QUOTE }, true)).toMatchObject({ cause: "no-match", closest: null });
    expect(rows()).toBe(0);
  });
});

describe("the budget of a probe", () => {
  const trap = `${"a".repeat(1000)}b${"a".repeat(999)}`;

  it("searchWithin answers like includes", () => {
    const text = fc.string({ unit: fc.constantFrom("a", "b", "ä"), maxLength: 60 });
    const wanted = fc.string({ unit: fc.constantFrom("a", "b", "ä"), minLength: 1, maxLength: 12 });
    fc.assert(
      fc.property(text, wanted, (t, w) => {
        expect(searchWithin(t, searchPattern(w), { left: 10_000 })).toBe(t.includes(w));
      }),
      { numRuns: 2000 },
    );
  });

  it("charges a run at most twice its length, wherever the quote fails, so 2 MiB cannot run out", () => {
    const run = "a".repeat(MIB2);
    for (const [text, quote] of [
      [run, trap],
      [run, `${"a".repeat(1999)}b`],
      [`${"a".repeat(1999)}c`.repeat(1100).slice(0, MIB2), `${"a".repeat(1999)}b`],
      ["ab".repeat(MIB2 / 2), `${"ab".repeat(999)}c`],
    ] as const) {
      const budget = { left: MAX_PROBE_CHARS };
      expect(searchWithin(text, searchPattern(quote), budget)).toBe(false);
      expect(MAX_PROBE_CHARS - budget.left).toBeLessThanOrEqual(2 * MIB2);
    }
  });

  it("finds the last place of a 2 MiB run through all four pairs of forms", () => {
    const text = `${"a".repeat(MIB2 - trap.length)}${trap}`;
    const budget = { left: MAX_PROBE_CHARS };
    for (let pair = 0; pair < 3; pair++) expect(searchWithin("a".repeat(MIB2), searchPattern(trap), budget)).toBe(false);
    expect(searchWithin(text, searchPattern(trap), budget)).toBe(true);
    expect(budget.left).toBeGreaterThan(0);
  });

  it("at the default limit, a mail of one letter finds a quote at its very end", () => {
    const quote = `${"a".repeat(1000)} hier endet es`;
    stored(mailOf(`${"a".repeat(MIB2 - quote.length)} ${quote}`));
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote })).toBe("found");
  });

  it("stops the same way every time: a spent budget is not-found, whatever the wall clock says", () => {
    const pattern = searchPattern("die lieferzeit abfragen");
    const text = `${"x".repeat(1000)}die lieferzeit abfragen`;
    expect(searchWithin(text, pattern, { left: 500 })).toBe(false);
    const spent = { left: 500 };
    searchWithin(text, pattern, spent);
    expect(spent.left).toBe(-501);
    expect(searchWithin(text, pattern, { left: 1023 })).toBe(true);
  });

  it("loads no form over the remaining budget: an old file answers not-found without reading it", () => {
    stored(mailOf("Ein kurzer Text."));
    const plain = `${"a".repeat(MAX_PROBE_CHARS + 1)} ${QUOTE}`;
    db.prepare("DELETE FROM source_reading WHERE source_id = ? AND form = 'plain'").run(MAIL);
    db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, 1, 'plain', ?)").run(MAIL, plain);
    const seen = sqlOf(() => {
      expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("not-found");
    });
    expect(seen.filter((sql) => /SELECT value\b/u.test(sql))).toEqual([]);
  });

  it("treats a form over the rest of the budget like the end of the budget, also with a shorter one after it", () => {
    stored(mailOf("Ein kurzer Text."));
    const plain = "a".repeat(MAX_PROBE_CHARS + 1);
    db.prepare("DELETE FROM source_reading WHERE source_id = ? AND form = 'plain'").run(MAIL);
    db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, 1, 'plain', ?)").run(MAIL, plain);
    db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, 1, 'joined', ?)").run(MAIL, QUOTE);
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("not-found");
  });

  it("measures a form with a NUL to its end", () => {
    stored(mailOf("Ein kurzer Text."));
    const plain = `a\0${"a".repeat(MAX_PROBE_CHARS + 1)} ${QUOTE}`;
    db.prepare("DELETE FROM source_reading WHERE source_id = ? AND form = 'plain'").run(MAIL);
    db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, 1, 'plain', ?)").run(MAIL, plain);
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("not-found");
  });

  it("a form over the budget is not-found from checkQuote, though the text holds the quote", () => {
    stored(mailOf("Ein kurzer Text."));
    const plain = `${"a ".repeat(MAX_PROBE_CHARS / 2 + 10)}${QUOTE}`;
    db.prepare("DELETE FROM source_reading WHERE source_id = ? AND form = 'plain'").run(MAIL);
    db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, 1, 'plain', ?)").run(MAIL, plain);
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("not-found");
  });
});

describe("the diagnosis over the stored lines", () => {
  const QUOTED = "die Lieferzeit muss vor der Bestellung abgefragt werden und zwar immer";

  it("names the line of a mail, blank lines counted", () => {
    stored(mailOf(`Hallo,\n\n\n> ${QUOTED}\n`));
    const source = { kind: "mail", id: MAIL, quote: `${QUOTED} ohne jede Ausnahme` } as const;
    expect(diagnoseStoredQuote(db, source, true).closest).toEqual({ line: 4 });
  });

  it("names the segment and its start_s for chat and jamie", () => {
    stored(chatOf([seg("Hallo.", 0), seg(QUOTED, 37)]));
    expect(diagnoseStoredQuote(db, { kind: "chat", id: CHAT, quote: `${QUOTED} ohne jede Ausnahme` }, true).closest).toEqual({ segment: 2, start_s: 37 });
    stored(jamieOf([seg("Hallo.", 0), seg("Ja.", 5), seg(QUOTED, 41)]));
    expect(diagnoseStoredQuote(db, { kind: "jamie", id: JAMIE, quote: `${QUOTED} ohne jede Ausnahme`, timestamp_s: 10 }, true).closest).toEqual({ segment: 3, start_s: 41 });
  });

  it("carries enums and numbers only", () => {
    stored(mailOf(QUOTED));
    const answer = JSON.stringify(diagnoseStoredQuote(db, { kind: "mail", id: MAIL, quote: `${QUOTED} ohne jede Ausnahme` }, true));
    expect(answer).not.toMatch(/lieferzeit/iu);
  });

  it("reads no source text without the read right, for any kind", () => {
    stored(mailOf(QUOTED));
    stored(chatOf([seg(QUOTED)]));
    stored(jamieOf([seg(QUOTED)]));
    const quote = `${QUOTED} ohne jede Ausnahme`;
    const sql = sqlOf(() => {
      expect(diagnoseStoredQuote(db, { kind: "mail", id: MAIL, quote }, false)).toEqual({ cause: "no-match", matched: "none", failed_part: null, closest: null });
      expect(diagnoseStoredQuote(db, { kind: "chat", id: CHAT, quote }, false).cause).toBe("no-match");
      expect(diagnoseStoredQuote(db, { kind: "jamie", id: JAMIE, quote, timestamp_s: 0 }, false).cause).toBe("no-match");
    });
    expect(sql.filter((s) => /source_reading|source_segment|excerpt/u.test(s))).toEqual([]);
  });

  it("reads the start of the lines, not more", () => {
    stored(mailOf(`Hallo.\n${QUOTED}\n${"lang ".repeat(200_000)}\nam Ende der langen Mail steht ein Satz`));
    const source = { kind: "mail", id: MAIL, quote: `${QUOTED} ohne jede Ausnahme` } as const;
    expect(diagnoseStoredQuote(db, source, true).closest).toEqual({ line: 2 });
    const beyond = { ...source, quote: "am Ende der langen Mail steht ein Satz der fehlt" };
    expect(diagnoseStoredQuote(db, beyond, true).closest).toBeNull();
  });

  it("reads past a NUL, which an older file may hold and which stops substr of text", () => {
    stored(mailOf("Ein kurzer Text."));
    db.prepare("DELETE FROM source_reading WHERE source_id = ? AND form = 'lines'").run(MAIL);
    db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, 1, 'lines', ?)").run(MAIL, `nul\u0000 am anfang\n${normalizeQuote(QUOTED)}`);
    expect(diagnoseStoredQuote(db, { kind: "mail", id: MAIL, quote: `${QUOTED} ohne jede Ausnahme` }, true).closest).toEqual({ line: 2 });
  });

  it("jamie: the window counts however far it lies behind the bound of the start", () => {
    const filler = Array.from({ length: 80 }, (_, i) => seg("wort ".repeat(1999), i));
    stored(jamieOf([...filler, seg(QUOTED, 5000)]));
    const answer = diagnoseStoredQuote(db, { kind: "jamie", id: JAMIE, quote: `${QUOTED} ohne jede Ausnahme`, timestamp_s: 5000 }, true);
    expect(answer.closest).toEqual({ segment: 81, start_s: 5000 });
    const normalized = longestNormalized(() => diagnoseStoredQuote(db, { kind: "jamie", id: JAMIE, quote: QUOTED, timestamp_s: 5000 }, true));
    expect(normalized).toBeLessThanOrEqual(10_000);
  });

  it("names a line break in a text of one letter without the quadratic work of includes", () => {
    const word = "a".repeat(100_000);
    stored(mailOf(`${word.slice(0, 50_000)}\n${word.slice(0, 50_000)}b`));
    const includes = vi.spyOn(String.prototype, "includes");
    expect(diagnoseStoredQuote(db, { kind: "mail", id: MAIL, quote: `${"a".repeat(1000)} ${"a".repeat(49_000)}b` }, true).cause).toBe("line-break");
    expect(includes.mock.calls.filter(([needle]) => needle.length > 100)).toEqual([]);
  });

  it("jamie: a dense window is named before anything is located", () => {
    stored(jamieOf(Array.from({ length: 6 }, () => seg("wort ".repeat(1999), 10))));
    expect(diagnoseStoredQuote(db, { kind: "jamie", id: JAMIE, quote: QUOTED, timestamp_s: 10 }, true).cause).toBe("dense-window");
  });
});

describe("a tombstone takes the forms along", () => {
  const CANARY = "kanarienvogelwort";
  const ctx: PurgeContext = { lexical: resolveOptions({}) };

  it("deletes the rows of the current version, the only ones left, and the preview counts them", () => {
    stored(mailOf(`Hallo, ${CANARY} steht hier.`));
    stored(mailOf(`Hallo, ${CANARY} steht hier wieder, neu.`));
    stored(mailOf("Eine andere Mail bleibt.", "mail:<stays@example.org>"));
    const target = parseTarget(`source/${MAIL}`);
    if (target === undefined) throw new Error("no target");
    expect(derivedRowsOf(db, target)).toBe(2);
    db.transaction(() => {
      const purged = describeTarget(db, `source/${MAIL}`);
      tombstone(db, `source/${MAIL}`);
      purgeInTransaction(db, [purged], ctx);
    })();
    expect(forms(MAIL, 1)).toEqual({});
    expect(forms(MAIL, 2)).toEqual({});
    expect(forms("mail:<stays@example.org>").plain).toBe("eine andere mail bleibt");
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(readFileSync(db.name).includes(CANARY)).toBe(false);
  });
});

describe("one budget per probe", () => {
  const LONG_QUOTE = "die Lieferzeit der schwarzen Haken wird vor der Bestellung abgefragt";
  const reads = (seen: readonly string[]): number => seen.filter((sql) => sql.includes("form IN ('plain', 'joined')")).length;
  const context = {
    channel: "api",
    grantId: "service:1",
    rights: ["read", "propose"],
    now: NOW,
    publicUrl: "https://notes.example.org",
    search: SEARCH,
    approval: undefined,
    feeders: [],
    release: undefined, agentEmails: new Set<string>(), log: silentLog,
  } as const;
  const proposal = (quote: string): ProposalInput =>
    ProposalRequest.parse({ scope: "acme", kind: "rule", statement: "Die Lieferzeit vorher abfragen.", source: { kind: "chat", id: CHAT, quote, link: null }, speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null });

  it("searches a chat day once for a wrong quote, though classification and refusal both ask", () => {
    stored(chatOf([seg(LONG_QUOTE, 0, "Anna"), seg("Ja, so machen wir das.", 1, "Bob")]));
    let result: ReturnType<typeof intake> | undefined;
    const seen = sqlOf(() => {
      result = intake(db, proposal("dieser Satz steht in keinem Gespräch dieser Quelle"), context);
    });
    expect(result).toMatchObject({ ok: false, refusal: "quote-not-found" });
    expect(reads(seen)).toBe(1);
  });

  it("searches a chat day once for a right quote, and its speakers still count", () => {
    stored(chatOf([seg(LONG_QUOTE, 0, "Anna"), seg("Ja, so machen wir das.", 1, "Bob")]));
    let result: ReturnType<typeof intake> | undefined;
    const seen = sqlOf(() => {
      result = intake(db, proposal(LONG_QUOTE), context);
    });
    expect(result).toMatchObject({ ok: true });
    expect(reads(seen)).toBe(1);
  });

  it("asks again for another request object: nothing outlives the probe", () => {
    stored(chatOf([seg(LONG_QUOTE, 0, "Anna")]));
    const wrong = "dieser Satz steht in keinem Gespräch dieser Quelle";
    expect(intake(db, proposal(LONG_QUOTE), context)).toMatchObject({ ok: true });
    expect(intake(db, proposal(wrong), context)).toMatchObject({ ok: false, refusal: "quote-not-found" });
    expect(intake(db, proposal(LONG_QUOTE), context)).toMatchObject({ ok: true });
  });
});

describe("a new version of a chat day", () => {
  const SAID = "die Lieferzeit der schwarzen Haken wird vor der Bestellung abgefragt";
  const context = { feeder: OWN.feeder, now: NOW, search: SEARCH, approval: undefined, release: undefined, agentEmails: new Set<string>(), log: silentLog };
  const intakeContext = { channel: "api", grantId: OWN.feeder, rights: ["read", "propose"], now: NOW, publicUrl: "https://notes.example.org", search: SEARCH, approval: undefined, feeders: [], release: undefined, agentEmails: new Set<string>(), log: silentLog } as const;
  const proposal = (quote: string): ProposalInput =>
    ProposalRequest.parse({ scope: "acme", kind: "rule", statement: "Die Lieferzeit vorher abfragen.", source: { kind: "chat", id: CHAT, quote, link: null }, speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null });
  const actions = (request: SourceRequest): string[] => {
    const result = storeAndRefresh(db, request, context);
    if (!result.ok) throw new Error(result.conflict);
    return (result.refresh?.rules ?? []).map((r) => r.action);
  };

  beforeEach(() => {
    stored(chatOf([seg(SAID, 0), seg("Ja, so machen wir das.", 1)]));
    expect(intake(db, proposal(SAID), intakeContext)).toMatchObject({ ok: true });
  });

  it("keeps a rule whose quote stays, also across a hyphen at a line end", () => {
    expect(actions(chatOf([seg("Die Liefer-\nzeit bleibt.", 0), seg(SAID, 1)]))).toEqual(["none"]);
    expect(actions(chatOf([seg(`die Liefer-\nzeit der schwarzen Haken wird vor der Bestellung abgefragt`, 0)]))).toEqual(["none"]);
  });

  it("finds a quote that now runs over two segments", () => {
    expect(actions(chatOf([seg("die Lieferzeit der schwarzen Haken", 0), seg("wird vor der Bestellung abgefragt", 1)]))).toEqual(["none"]);
  });

  it("loses a rule whose quote is gone", () => {
    expect(actions(chatOf([seg("Ganz andere Worte in diesem Gespräch.", 0)]))).toEqual(["quote-lost"]);
  });

  it("reads the stored forms of the new version", () => {
    const result = sqlOf(() => {
      actions(chatOf([seg(SAID, 0), seg("Noch ein Satz dazu.", 1)]));
    });
    expect(result.filter((sql) => /SELECT value\b/u.test(sql)).length).toBeGreaterThan(0);
  });
});

describe("a mail with many rules, on a new version", () => {
  const SAID = "die Lieferzeit der schwarzen Haken wird vor der Bestellung abgefragt";
  const context = { feeder: OWN.feeder, now: NOW, search: SEARCH, approval: undefined, release: undefined, agentEmails: new Set<string>(), log: silentLog };
  const intakeContext = { channel: "api", grantId: OWN.feeder, rights: ["read", "propose"], now: NOW, publicUrl: "https://notes.example.org", search: SEARCH, approval: undefined, feeders: [], release: undefined, agentEmails: new Set<string>(), log: silentLog } as const;
  const LONG = `${"Ein langer Text, damit das Normalisieren auffällt. ".repeat(40)}${SAID}.`;

  const normalizations = (rules: number, id: string): number => {
    stored(mailOf(LONG, id));
    for (let n = 0; n < rules; n++) {
      const proposal = ProposalRequest.parse({ scope: "acme", kind: "rule", statement: `Die Lieferzeit vorher abfragen, Fall ${String(n)}.`, source: { kind: "mail", id, quote: SAID, link: null }, said_at: "2026-03-12T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null });
      expect(intake(db, proposal, intakeContext)).toMatchObject({ ok: true });
    }
    const spy = vi.spyOn(String.prototype, "normalize");
    const result = storeAndRefresh(db, mailOf(`${LONG} Noch ein Satz, Nummer ${String(rules)}.`, id), context);
    const whole = spy.mock.contexts.filter((text) => String(text).length >= LONG.length).length;
    vi.restoreAllMocks();
    if (!result.ok) throw new Error(result.conflict);
    expect(result.refresh?.rules.map((r) => r.action)).toEqual(Array.from({ length: rules }, () => "none"));
    return whole;
  };

  it("normalizes the text for its forms and its scan, not once per rule", () => {
    expect(normalizations(5, "mail:<five@example.org>")).toBe(normalizations(1, "mail:<one@example.org>"));
  });
});

describe("source_reading as residue", () => {
  it("reports the forms of a redacted source, and none of a clean file", () => {
    stored(mailOf("Die schwarzen Haken erst nach der Lieferzeit bestellen."));
    expect(residue(db)).toEqual([]);
    const planted = [...db.prepare("SELECT source_id, version, form, value FROM source_reading").all()] as { source_id: string; version: number; form: string; value: string }[];
    tombstone(db, `source/${MAIL}`);
    db.prepare("DELETE FROM source_reading").run();
    expect(residue(db).map((hit) => hit.place)).not.toContain("source_reading");
    const insert = db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, ?, ?, ?)");
    for (const row of planted) insert.run(row.source_id, row.version, row.form, row.value);
    expect(residue(db)).toContainEqual({ place: "source_reading", rows: planted.length });
  });
});

describe("the forms of a replaced version", () => {
  it("are gone once the new version is written, and only the current one is read", () => {
    stored(mailOf(`Der alte Text: ${QUOTE}.`));
    stored(mailOf("Der neue Text hat etwas anderes im Sinn."));
    expect(forms(MAIL, 1)).toEqual({});
    expect(Object.keys(forms(MAIL, 2)).sort()).toEqual(["lines", "plain"]);
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote: QUOTE })).toBe("not-found");
  });

  it("stay for a repeat that writes no version", () => {
    stored(mailOf("Der gleiche Text bleibt."));
    stored(mailOf("Der gleiche Text bleibt."));
    expect(Object.keys(forms(MAIL, 1)).sort()).toEqual(["lines", "plain"]);
  });
});

describe("the span from the stored forms", () => {
  const rowsOf = (id: string): (Segment & { n: number })[] => db.prepare("SELECT n, start_s, speaker, text FROM current_source_segment WHERE source_id = ? ORDER BY n").all(id) as (Segment & { n: number })[];
  const spanOf = (id: string, quote: string): ReturnType<typeof quoteSpan> => spanSearch(db, id, 1)(quote);
  const part = fc.oneof(
    fc.constantFrom("Haken", "Lieferzeit", "abfragen", "bei den schwarzen Haken erst", "die Lieferzeit abfragen", "-\n", "\n> ", "> ", "...", "!", "“", "ß", "ﬁ", "Ⅷ", "İ", "\u0301"),
    fc.string({ unit: "grapheme-ascii", maxLength: 8 }),
  );
  const segmentText = fc.array(part, { minLength: 1, maxLength: 6 }).map((p) => p.join(" "));
  let serial = 0;

  it("stores the second reading only where a hyphen makes it differ", () => {
    stored(chatOf([seg("Zu-\nsage bleibt"), seg("zweite Zeile")]));
    expect(forms(CHAT).lines_joined).toBe("zusage bleibt\nzweite zeile");
    stored(chatOf([seg("nichts zu trennen")], "chat:19:other@thread.v2:d1"));
    expect(forms("chat:19:other@thread.v2:d1").lines_joined).toBeUndefined();
  });

  it("names the segments, gaps of empty ones counted", () => {
    stored(chatOf([seg("Guten Morgen"), seg("..."), seg("bei den schwarzen"), seg("Haken erst die Lieferzeit abfragen")]));
    expect(spanOf(CHAT, QUOTE)).toEqual({ first: 3, last: 4 });
    expect(spanOf(CHAT, "bei den roten Haken erst die Lieferzeit abfragen")).toBeNull();
  });

  it("finds a quote only the second reading holds", () => {
    stored(chatOf([seg("die Zu-\nsage für die schwarzen Haken gilt immer"), seg("Ja.")]));
    expect(spanOf(CHAT, "die Zusage für die schwarzen Haken gilt")).toEqual({ first: 1, last: 1 });
  });

  it("reads a marker at a segment start as quoteSpan does, not as the whole day does", () => {
    stored(chatOf([seg("bei den schwarzen Haken"), seg("> erst die Lieferzeit abfragen")]));
    expect(checkQuote(db, { kind: "chat", id: CHAT, quote: QUOTE })).toBe("not-found");
    expect(spanOf(CHAT, QUOTE)).toEqual({ first: 1, last: 2 });
    expect(quoteSpan(rowsOf(CHAT), QUOTE)).toEqual({ first: 1, last: 2 });
  });

  it("treats a form over the budget like the end of the budget", () => {
    stored(chatOf([seg("Ein kurzer Satz.")]));
    db.prepare("DELETE FROM source_reading WHERE source_id = ? AND form = 'lines'").run(CHAT);
    db.prepare("INSERT INTO source_reading (source_id, version, form, value) VALUES (?, 1, 'lines', ?)").run(CHAT, `${"a".repeat(MAX_PROBE_CHARS + 1)} ${QUOTE}`);
    expect(spanOf(CHAT, QUOTE)).toBeNull();
  });

  it("gives what quoteSpan gives on the segments, without normalizing them", () => {
    fc.assert(
      fc.property(fc.array(segmentText, { minLength: 1, maxLength: 6 }), fc.nat(5), fc.nat(5), fc.nat(40), (texts, from, to, skip) => {
        const blank = texts.filter((text) => text.trim() === "").length;
        fc.pre(blank === 0);
        const id = `chat:19:span${String(serial++)}@thread.v2:d1`;
        const parsed = SourceRequest.safeParse(JSON.parse(JSON.stringify(chatOf(texts.map((text) => seg(`x${text}`)), id))));
        fc.pre(parsed.success);
        stored(chatOf(texts.map((text) => seg(`x${text}`)), id));
        const rows = rowsOf(id);
        const whole = rows.slice(Math.min(from, to), Math.max(from, to) + 1).map((r) => r.text).join(" ");
        for (const quote of [whole.slice(skip), whole.slice(skip, skip + 30), "bei den schwarzen Haken erst die Lieferzeit abfragen"]) {
          expect(spanOf(id, quote)).toEqual(quoteSpan(rows, quote));
        }
      }),
      { numRuns: 300 },
    );
  });

  it("does not normalize the day for a right quote", () => {
    const day = Array.from({ length: 40 }, (_, i) => seg(`Ein Satz zum Füllen des Tages, Nummer ${String(i)}, und noch etwas mehr Text.`, i, "Anna"));
    stored(chatOf([...day, seg(QUOTE, 41, "Bob")]));
    const proposal = ProposalRequest.parse({ scope: "acme", kind: "rule", statement: "Die Lieferzeit vorher abfragen.", source: { kind: "chat", id: CHAT, quote: QUOTE, link: null }, said_at: "2026-03-12T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-03-12", supersedes: null }) as ProposalRequest;
    expect(readSourceFacts(db, proposal).texts.filter((t) => t.field === "speaker-label")).toEqual([{ field: "speaker-label", text: "Bob" }]);
    const spy = vi.spyOn(String.prototype, "normalize");
    readSourceFacts(db, proposal);
    const asked = spy.mock.contexts.map((text) => String(text));
    vi.restoreAllMocks();
    expect(asked.filter((text) => text.includes("Füllen"))).toEqual([]);
  });
});
