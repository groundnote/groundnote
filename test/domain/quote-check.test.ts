import { describe, expect, it } from "vitest";
import { boundCombining } from "../../src/security/combining.js";
import { detectInjectionSignals } from "../../src/security/injection-signals.js";
import { indexOf, longestRun, MAX_COMPARISONS, normalizeQuote } from "../../src/domain/quote-check.js";
import { diagnoseQuote, jamieWindow, quoteFound } from "./quote-evidence.js";

const segments = [
  { n: 1, start_s: 0, text: "Guten Morgen zusammen, wir fangen an." },
  { n: 2, start_s: 118, text: "Bei den schwarzen Haken müssen wir" },
  { n: 3, start_s: 125, text: "immer erst die Lieferzeit abfragen." },
  { n: 4, start_s: 400, text: "Und die Lieferzeit der weißen Haken ist egal." },
];

describe("normalizeQuote", () => {
  it("applies NFKC, lowercase, punctuation and quote characters, whitespace", () => {
    expect(normalizeQuote("  „Bei den\tschwarzen“ HAKEN!!  ")).toBe("bei den schwarzen haken");
    expect(normalizeQuote("ﬁrst – ２０ «Teile»")).toBe("first 20 teile");
    expect(normalizeQuote("it's `x`")).toBe("it s x");
  });
});

describe("quoteFound", () => {
  it("finds a mail quote as a substring after normalization", () => {
    const excerpt = "Hallo,\n\nBei den schwarzen Haken bitte IMMER erst die Lieferzeit abfragen.\nGruß";
    expect(quoteFound("bei den schwarzen haken bitte immer erst", { kind: "mail", excerpt })).toBe(true);
    expect(quoteFound("Bei den „schwarzen“ Haken, bitte immer erst!", { kind: "mail", excerpt })).toBe(true);
    expect(quoteFound("bei den weißen haken bitte immer erst", { kind: "mail", excerpt })).toBe(false);
  });

  it("rejects quotes shorter than 20 characters after normalization", () => {
    const excerpt = "Haken schwarz !!!!!!!!!!!!!!!! bestellen";
    expect(quoteFound("Haken schwarz !!!!!!!!!!!!!!!!", { kind: "mail", excerpt })).toBe(false);
  });

  it("checks jamie quotes only within ±120 s of the timestamp", () => {
    const quote = "schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
    expect(quoteFound(quote, { kind: "jamie", segments, timestampS: 120 })).toBe(true);
    expect(quoteFound(quote, { kind: "jamie", segments, timestampS: 238 })).toBe(true);
    // Segment 2 lies outside the window now, but the quote overlaps it and runs one segment past it.
    expect(quoteFound(quote, { kind: "jamie", segments, timestampS: 239 })).toBe(true);
    expect(quoteFound(quote, { kind: "jamie", segments, timestampS: 300 })).toBe(false);
    expect(quoteFound("die Lieferzeit der weißen Haken ist egal", { kind: "jamie", segments, timestampS: 120 })).toBe(false);
  });

  it("joins the window in n order", () => {
    expect(jamieWindow([...segments].reverse(), 238)).toBe(
      "Bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen.",
    );
  });
});

describe("quote normal forms (§15.4a)", () => {
  const mail = (excerpt: string) => ({ kind: "mail" as const, excerpt });

  it("drops mail quoting marks at line starts, in the source and in the quote", () => {
    const excerpt = "Hallo,\n> bei schwarzen Haken bitte\n>> immer erst die Lieferzeit abfragen\nGruß";
    expect(quoteFound("bei schwarzen Haken bitte immer erst die Lieferzeit abfragen", mail(excerpt))).toBe(true);
    expect(quoteFound("> bei schwarzen Haken bitte\n> immer erst die Lieferzeit", mail(excerpt))).toBe(true);
  });

  it("reads a hyphen at a line end as a break and as a join, and nothing else", () => {
    const excerpt = "Die Vertrags-\nunterlagen gehen an Müller-\nMeier in der nächsten Woche raus.";
    expect(quoteFound("Vertragsunterlagen gehen an Müller-", mail(excerpt))).toBe(true);
    expect(quoteFound("Die Vertrags-unterlagen gehen an", mail(excerpt))).toBe(true);
    expect(quoteFound("Vertragunterlagen gehen an Müller", mail(excerpt))).toBe(false);
    expect(quoteFound("Vertragsunterlagen gehen nicht an Müller", mail(excerpt))).toBe(false);
  });

  it("stays verbatim: no word may be dropped, swapped or skipped by an ellipsis", () => {
    const excerpt = "Bei schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
    expect(quoteFound("Bei schwarzen Haken bitte die Lieferzeit abfragen", mail(excerpt))).toBe(false);
    expect(quoteFound("Bei schwarzen Haken […] die Lieferzeit abfragen", mail(excerpt))).toBe(false);
    expect(quoteFound("Bei Haken schwarzen bitte immer erst die Lieferzeit", mail(excerpt))).toBe(false);
  });

  it("lets a jamie quote run one segment past the window, not two, and never lie wholly outside", () => {
    const long = [
      { n: 1, start_s: 0, text: "erste Aussage die ganz am Anfang gemacht wird" },
      { n: 2, start_s: 300, text: "zweite Aussage am Ende der Minute" },
      { n: 3, start_s: 600, text: "dritte Aussage kommt danach erst" },
    ];
    const jamie = (timestampS: number) => ({ kind: "jamie" as const, segments: long, timestampS });
    expect(quoteFound("zweite Aussage am Ende der Minute dritte Aussage", jamie(300))).toBe(true);
    expect(quoteFound("dritte Aussage kommt danach erst", jamie(300))).toBe(false);
    expect(quoteFound("gemacht wird zweite Aussage am Ende der Minute dritte Aussage", jamie(300))).toBe(true);
    expect(quoteFound("erste Aussage die ganz am Anfang gemacht wird zweite Aussage am Ende der Minute dritte Aussage", jamie(0))).toBe(false);
  });
});

describe("diagnoseQuote", () => {
  const excerpt = "Hallo zusammen,\nbei schwarzen Haken bitte immer erst die Lieferzeit abfragen.\nDanach die Bestellung im System auslösen und bestätigen.";
  const mail = { kind: "mail" as const, excerpt };
  const transcript = [
    { n: 1, start_s: 0, text: "Guten Morgen und willkommen zur Runde heute" },
    { n: 2, start_s: 400, text: "bei schwarzen Haken müssen wir immer" },
    { n: 3, start_s: 405, text: "erst die Lieferzeit im Lager abfragen" },
  ];
  const jamie = (timestampS: number) => ({ kind: "jamie" as const, segments: transcript, timestampS });

  const jamieFar = { kind: "jamie" as const, segments: [{ n: 1, start_s: 5000, text: "bei schwarzen Haken bitte immer erst die Lieferzeit abfragen" }], timestampS: 0 };

  it("names an ellipsis and where the rest of the quote is", () => {
    expect(diagnoseQuote("schwarzen Haken bitte immer erst […] Bestellung im System auslösen", mail, true)).toMatchObject({ cause: "ellipsis", closest: { line: 2 } });
  });

  it("names an omission when both parts exist with words between them", () => {
    expect(diagnoseQuote("schwarzen Haken bitte immer erst die Bestellung im System auslösen", mail, true).cause).toBe("omission");
  });

  it("names a word split by a line break", () => {
    const split = { kind: "mail" as const, excerpt: "Die Liefer\nzeit der schwarzen Haken ist immer abzufragen." };
    expect(diagnoseQuote("Die Lieferzeit der schwarzen Haken ist immer", split, true).cause).toBe("line-break");
  });

  it("names a passage outside the window and the segment where it is", () => {
    expect(diagnoseQuote("schwarzen Haken müssen wir immer", jamie(0), true)).toMatchObject({ cause: "outside-window", closest: { segment: 2, start_s: 400 } });
  });

  it("names a speaker label between two segments as the segment boundary", () => {
    expect(diagnoseQuote("schwarzen Haken müssen wir immer Anna erst die Lieferzeit im Lager", jamie(400), true).cause).toBe("segment-boundary");
  });

  it("says which part failed, and no place below a quarter of the quote", () => {
    const quote = "bei schwarzen Haken bitte immer erst die Lieferzeit und dann noch etwas ganz anderes dazu";
    expect(diagnoseQuote(quote, mail, true)).toMatchObject({ cause: "no-match", matched: "part", failed_part: "end", closest: { line: 2 } });
    expect(diagnoseQuote("Ein völlig anderer Satz ohne jede Übereinstimmung hier", mail, true)).toEqual({ cause: "no-match", matched: "none", failed_part: null, closest: null });
    expect(diagnoseQuote("kurz", mail, true).cause).toBe("too-short");
  });

  it("tells a grant without read nothing the stored text decides", () => {
    const silent = { cause: "no-match", matched: "none", failed_part: null, closest: null };
    expect(diagnoseQuote("bei schwarzen Haken bitte immer erst die Lieferzeit und dann noch etwas ganz anderes dazu", mail, false)).toEqual(silent);
    // Each of these would answer differently with read: an oracle on the stored text without it.
    expect(diagnoseQuote("bei sch warzen Haken bitte immer erst", mail, false)).toEqual(silent);
    expect(diagnoseQuote("schwarzen Haken bitte immer erst die Bestellung im System auslösen", mail, false)).toEqual(silent);
    expect(diagnoseQuote("schwarzen Haken müssen wir immer erst die", jamie(99_999), false)).toEqual(silent);
    expect(diagnoseQuote("schwarzen Haken … die Lieferzeit abfragen", mail, false).cause).toBe("ellipsis");
    expect(diagnoseQuote("kurz", mail, false).cause).toBe("too-short");
  });

  it("never carries source text", () => {
    const secret = "Der Zugang zum Lager wird nur auf Nachfrage bei der Leitung herausgegeben";
    const out = JSON.stringify(diagnoseQuote("Der Zugang zum Lager wird nur auf Anfrage herausgegeben", { kind: "mail", excerpt: secret }, true));
    for (const word of ["Zugang", "Lager", "Nachfrage", "Leitung"]) expect(out).not.toContain(word);
  });

  it("reports the failed part from both runs, and none when all of the quote is there", () => {
    const words = "bei schwarzen Haken bitte immer erst die Lieferzeit abfragen";
    const gap = "Hier beginnt der Satz mit vielen Worten und dann folgt der lange Einschub in der Mitte und danach das Ende des ganzen Satzes";
    const text = { kind: "mail" as const, excerpt: gap };
    expect(diagnoseQuote("Hier beginnt der Satz mit vielen Worten und danach das Ende des ganzen Satzes", text, true).failed_part).toBe("middle");
    expect(diagnoseQuote("Völlig falsch am Anfang dann der lange Einschub in der Mitte und danach anders", text, true).failed_part).toBe("start");
    expect(diagnoseQuote(words, jamieFar, true)).toMatchObject({ cause: "outside-window", failed_part: null });
  });

  it("does at most the budgeted work on a text of one repeated word", () => {
    const text = Array.from({ length: 2000 }, () => "a");
    const quote = [...Array.from({ length: 998 }, () => "a"), "zz"];
    const budget = { left: MAX_COMPARISONS };
    const run = longestRun(quote, 0, quote.length, text, indexOf(text), 0, text.length, budget);
    expect(budget.left).toBeGreaterThanOrEqual(0);
    expect(run).not.toBeNull();
    const repeated = { kind: "mail" as const, excerpt: "wort ".repeat(60_000) };
    expect(diagnoseQuote(`${"wort ".repeat(399)}ende`, repeated, true).cause).toBe("no-match");
  });
});

describe("boundCombining", () => {
  const acute = "\u0301";

  it("cuts a run of marks to 30, wherever it stands", () => {
    expect(boundCombining("abc")).toBe("abc");
    expect(boundCombining(`a${acute.repeat(30)}b`)).toBe(`a${acute.repeat(30)}b`);
    expect(boundCombining(`a${acute.repeat(31)}b`)).toBe(`a${acute.repeat(30)}b`);
    expect(boundCombining(`a${acute.repeat(40)}`)).toBe(`a${acute.repeat(30)}`);
    expect(boundCombining(`${acute.repeat(40)}b${acute.repeat(40)}c`)).toBe(`${acute.repeat(30)}b${acute.repeat(30)}c`);
  });

  it("counts marks outside the basic plane as one each", () => {
    const astral = "\u{1D167}";
    expect(boundCombining(`a${astral.repeat(40)}`)).toBe(`a${astral.repeat(30)}`);
  });

  it("counts what becomes a mark only in NFKC, and looks through what the scan strips", () => {
    const halfwidth = "\uFF9E";
    expect(boundCombining(`a${(acute + halfwidth).repeat(100)}b`)).toBe(`a${(acute + halfwidth).repeat(15)}b`);
    const stripped = `a${(acute + "\u200B").repeat(100)}b`;
    expect(boundCombining(stripped).replaceAll("\u200B", "")).toBe(`a${acute.repeat(30)}b`);
    expect(boundCombining(stripped).match(/\u200B/gu)).toHaveLength(100);
    expect(boundCombining(`a${acute}\u200Db`)).toBe(`a${acute}\u200Db`);
  });

  it.each(["\u{E0041}", "\u200B", "\u202E", "\uFE0F", "\u034F", "\u{E0100}"])("keeps %j behind a long run for the detector", (hidden) => {
    const text = `${acute.repeat(31)}${hidden}`;
    expect(boundCombining(text)).toBe(`${acute.repeat(30)}${hidden}`);
    expect(detectInjectionSignals(text).map((signal) => signal.id)).toEqual(detectInjectionSignals(`a${hidden}`).map((signal) => signal.id));
  });

  it("leaves ordinary text of any script alone", () => {
    for (const text of ["Größe naïve", "東京都の天気", "한국어", "ｶﾞｷﾞｸﾞ", "مرحبا بكم", "नमस्ते"]) expect(boundCombining(text)).toBe(text);
  });

  it("gets through a run of millions", () => {
    expect(boundCombining(`a${acute.repeat(5_000_000)}`)).toHaveLength(31);
  });
});
