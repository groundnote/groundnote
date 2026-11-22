import { afterEach, describe, expect, it } from "vitest";
import { QUOTE_MARK, supportWindow, type BuiltWindow } from "../../../src/domain/kinds/support-window.js";
import type { Stores } from "../../support/db.js";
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
 * 300 each with `ownText` 300 (a `supported` on the quote alone was kept); without a ground, quoted two lines and hyphen
 * were `quote` 300. Direct, own text, attachment and secret are as below.
 */
const AFTER: Record<Form, { ground: Tally; none: Tally }> = {
  forward: { ground: all("excerpt", 0), none: all("excerpt", 0) },
  "reply-history": { ground: all("excerpt", 0), none: all("excerpt", 0) },
  "quoted-two-lines": { ground: all("excerpt", 0), none: all("excerpt", 0) },
  hyphen: { ground: all("excerpt", CORPUS_SIZE), none: all("excerpt", 0) },
  direct: { ground: all("excerpt", CORPUS_SIZE), none: all("excerpt", 0) },
  "own-text": { ground: all("excerpt", CORPUS_SIZE), none: all("excerpt", 0) },
  attachment: { ground: all("attachment", CORPUS_SIZE), none: all("attachment", 0) },
  secret: { ground: all("quote", CORPUS_SIZE), none: all("quote", 0) },
};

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
