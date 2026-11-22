import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../../src/db/connection.js";
import { QUOTE_MARK, supportWindow, type BuiltWindow } from "../../../src/domain/kinds/support-window.js";
import { checkQuote } from "../../../src/domain/quote-check.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { NOW, type Stores } from "../../support/db.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { CORPUS_SIZE, FORMS, measureForm, storeCase, type Form, type Tally } from "./support-corpus.js";
import { closeAll, kindsScope } from "./fixture.js";

// D467 (#434): a quote outside the mail's own text gets the whole mail's window also in a scope with a trust ground, and
// the window reads as `checkQuote` reads. Every mail is invented (`support-corpus.ts`).

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const all = (from: string, ownText: number): Tally => ({ found: CORPUS_SIZE, from: { [from]: CORPUS_SIZE }, ownText });

/**
 * Measured before D467 on the same corpus: with a ground, forward, reply history, quoted two lines and hyphen were `quote`
 * 300 each, and every window of a scope with a ground counted as own text (300 in each form, attachment and secret
 * included); without a ground, quoted two lines and hyphen were `quote` 300. The kinds of direct, own text, attachment
 * and secret are as below.
 */
const AFTER: Record<Form, { ground: Tally; none: Tally }> = {
  forward: { ground: all("excerpt", 0), none: all("excerpt", 0) },
  "reply-history": { ground: all("excerpt", 0), none: all("excerpt", 0) },
  "quoted-two-lines": { ground: all("excerpt", 0), none: all("excerpt", 0) },
  hyphen: { ground: all("excerpt", CORPUS_SIZE), none: all("excerpt", 0) },
  direct: { ground: all("excerpt", CORPUS_SIZE), none: all("excerpt", 0) },
  "own-text": { ground: all("excerpt", CORPUS_SIZE), none: all("excerpt", 0) },
  attachment: { ground: all("attachment", 0), none: all("attachment", 0) },
  secret: { ground: all("quote", 0), none: all("quote", 0) },
};

/** Split so no scanner of the repository takes the test text for a credential. */
const SECRET = "Das Passwort ist " + "Sommer2026!";

function windowOf(form: Form, i: number, ownTextOnly: boolean): BuiltWindow {
  const db = kindsScope(opened);
  const { id, quote } = storeCase(db, form, i);
  return supportWindow(db, { sourceId: id, quote, canRead: true, ownTextOnly });
}

function text(built: BuiltWindow): string {
  if (built.window.from === "attachment") throw new Error("no window");
  return built.window.window;
}

describe("support window with a trust ground (D467)", () => {
  it.each(FORMS)("corpus of %s: windows per kind with and without a ground", (form) => {
    const measured = measureForm(form, opened, (db, query) => {
      const built = supportWindow(db, query);
      return { from: built.window.from, ownText: built.ownText };
    });
    expect(measured).toEqual(AFTER[form]);
  });

  it("a forwarded quote with a ground: the forwarded paragraphs around it, the title in the header, ownText false", () => {
    const built = windowOf("forward", 0, true);
    expect(built).toMatchObject({ window: { from: "excerpt" }, ownText: false });
    expect(text(built).split("\n")[0]).toBe("From: einkauf@example.org | Title: Lieferzeit Haken | Date: 2026-03-12T09:00:00Z");
    expect(text(built)).toContain(`${QUOTE_MARK}Wir liefern 10 Stück graue Haken am 1. Januar aus.`);
    expect(text(built)).toContain("   Sehr geehrte Damen und Herren,");
  });

  it("a quote in the own text with a ground: the own text alone, without the title, ownText true", () => {
    const built = windowOf("own-text", 0, true);
    expect(built).toMatchObject({ window: { from: "excerpt" }, ownText: true });
    expect(text(built)).not.toContain("Title:");
    expect(text(built)).not.toContain("Rückmeldung");
    expect(text(built)).not.toContain("schrieb");
  });

  it("a quote over two quoted lines and a hyphen at a line end find their paragraph, as checkQuote finds them", () => {
    const quoted = windowOf("quoted-two-lines", 3, false);
    const hyphen = windowOf("hyphen", 3, false);
    expect(quoted.window.from).toBe("excerpt");
    expect(hyphen.window.from).toBe("excerpt");
    expect(text(quoted)).toContain(`${QUOTE_MARK}> > Wir liefern`);
    expect(text(hyphen)).toContain(`${QUOTE_MARK}die Liefe-`);
  });
});

const MAIL = "mail:<abc@example.org>";

/** Stores `text` as version 1 of the fixture mail, or as its next version where the scope `db` holds it already. */
function store(db: Db, body: string): void {
  const stored = storeSource(db, SourceRequest.parse(mailRequest({ text: body, attachments: [] })), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
}

describe("only a window of the own text alone counts as own text (D467, review R5/S2)", () => {
  const QUOTE = "Wir liefern die grauen Haken ab sofort nur noch einzeln verpackt";

  it("the quote alone for an agent without read: ownText false, also with a ground", () => {
    const db = kindsScope(opened);
    store(db, `${QUOTE}.\n\nViele Grüße`);
    expect(supportWindow(db, { sourceId: MAIL, quote: QUOTE, canRead: false, ownTextOnly: true })).toEqual({ window: { from: "quote", window: QUOTE }, ownText: false });
  });

  it("a quote the newest version no longer holds: the quote alone, ownText false", () => {
    const db = kindsScope(opened);
    store(db, `${QUOTE}.\n\nViele Grüße`);
    store(db, "Die Lieferung ist wie besprochen.\n\nViele Grüße");
    const built = supportWindow(db, { sourceId: MAIL, quote: QUOTE, canRead: true, ownTextOnly: true });
    expect(built.window.from).toBe("quote");
    expect(built.ownText).toBe(false);
  });

  it("a secret in the own text cuts the window to the quote alone: ownText false", () => {
    const db = kindsScope(opened);
    store(db, `Hallo,\n\n${SECRET}\n\n${QUOTE}.`);
    expect(supportWindow(db, { sourceId: MAIL, quote: QUOTE, canRead: true, ownTextOnly: true })).toEqual({ window: { from: "quote", window: QUOTE }, ownText: false });
  });
});

describe("a paragraph of mail markers alone (D467, review R4)", () => {
  it("reads as empty, as in checkQuote, so a quote over it finds its paragraphs", () => {
    const db = kindsScope(opened);
    const quote = "Die Rechnung ist bis zum 30. April fällig und wird per Lastschrift eingezogen";
    store(db, "Danke.\n\nAm 12.03.2026 um 10:00 schrieb Beispiel Lieferant <info@lieferant.example>:\n> Die Rechnung ist bis zum 30. April fällig\n\n>\n\n> und wird per Lastschrift eingezogen.");
    expect(checkQuote(db, { kind: "mail", id: MAIL, quote })).toBe("found");
    const built = supportWindow(db, { sourceId: MAIL, quote, canRead: true, ownTextOnly: false });
    expect(built.window.from).toBe("excerpt");
    expect(text(built)).toContain(`${QUOTE_MARK}> > Die Rechnung ist bis zum 30. April fällig`);
    expect(text(built)).toContain(`${QUOTE_MARK}> > und wird per Lastschrift eingezogen.`);
  });
});

describe("a secret beside a forwarded quote (D467, review R3)", () => {
  it("with a ground: the quote alone, ownText false, and the secret never in the window", () => {
    const db = kindsScope(opened);
    const quote = "Wir liefern 40 Stück graue Haken am 14. Mai aus";
    store(db, `---------- Forwarded message ---------\nVon: Beispiel Lieferant <info@lieferant.example>\n\nSehr geehrte Damen und Herren,\n\n${SECRET}\n\n${quote}.\n\nMit freundlichen Grüßen`);
    const built = supportWindow(db, { sourceId: MAIL, quote, canRead: true, ownTextOnly: true });
    expect(built).toEqual({ window: { from: "quote", window: quote }, ownText: false });
    expect(JSON.stringify(built)).not.toContain("Sommer");
  });
});
