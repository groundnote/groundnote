import type { Db } from "../../../src/db/connection.js";
import type { WindowQuery } from "../../../src/domain/kinds/support-window.js";
import { checkQuote } from "../../../src/domain/quote-check.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { NOW, type Stores } from "../../support/db.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { kindsScope } from "./fixture.js";

/**
 * The corpus of D467: per form `CORPUS_SIZE` invented mail proposals, each a mail and the quote the extraction would cite.
 * Every name, address, item and amount is invented. The forms are the shapes a support window met in production.
 */
export const CORPUS_SIZE = 300;

export const FORMS = ["forward", "reply-history", "quoted-two-lines", "hyphen", "direct", "own-text", "attachment", "secret"] as const;
export type Form = (typeof FORMS)[number];

const SUPPLIERS = ["Beispiel Lieferant GmbH", "Muster Bau KG", "Erfunden Handel AG", "Probe Technik GmbH", "Fiktiv Logistik OHG"];
const ITEMS = ["graue Haken", "Schrauben M6", "Dübel 8 mm", "Kabelbinder", "Winkelprofile", "Dichtband", "Montageschaum"];
const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
/** Split so no scanner of the repository takes the test text for a credential. */
const SECRET = "Das Passwort ist " + "Sommer2026!";

interface Case {
  text: string;
  quote: string;
  attachments: unknown[];
}

function parts(i: number): { supplier: string; address: string; item: string; day: number; month: string; qty: number } {
  return {
    supplier: SUPPLIERS[i % SUPPLIERS.length] ?? "",
    address: `info@lieferant-${String(i)}.example`,
    item: ITEMS[i % ITEMS.length] ?? "",
    day: 1 + (i % 28),
    month: MONTHS[i % MONTHS.length] ?? "",
    qty: 10 + i,
  };
}

function forwarded(i: number, body: string): string {
  const { supplier, address } = parts(i);
  const from = `Von: ${supplier} <${address}>`;
  switch (i % 4) {
    case 0:
      return `\n---------- Forwarded message ---------\n${from}\nDate: Do., 12. März 2026 um 10:00\nSubject: Lieferung\n\n${body}`;
    case 1:
      return `${from}\nGesendet: Donnerstag, 12. März 2026 10:00\nAn: buero@firma.example\nBetreff: WG: Lieferung\n\n${body}`;
    case 2:
      return `Anfang der weitergeleiteten Nachricht:\n\n${from}\nBetreff: Lieferung\n\n${body}`;
    default:
      return `zur Info\n\n---------- Forwarded message ---------\n${from}\n\n${body}`;
  }
}

export function corpusCase(form: Form, i: number): Case {
  const { supplier, address, item, day, month, qty } = parts(i);
  const quote = `Wir liefern ${String(qty)} Stück ${item} am ${String(day)}. ${month} aus`;
  const body = `Sehr geehrte Damen und Herren,\n\n${quote}.\n\nMit freundlichen Grüßen\n${supplier}`;
  const said = `Am ${String(day)}.03.2026 um 10:00 schrieb ${supplier} <${address}>:`;
  switch (form) {
    case "forward":
      return { text: forwarded(i, body), quote, attachments: [] };
    case "reply-history":
      return { text: `Danke, passt so.\n\n${said}\n> ${quote}.`, quote, attachments: [] };
    case "quoted-two-lines": {
      const words = quote.split(" ");
      const half = Math.ceil(words.length / 2);
      return { text: `Danke.\n\n${said}\n> ${words.slice(0, half).join(" ")}\n> ${words.slice(half).join(" ")}.`, quote, attachments: [] };
    }
    case "hyphen":
      return {
        text: `Guten Tag,\n\ndie Liefe-\nrung von ${String(qty)} Stück ${item} erfolgt am ${String(day)}. ${month}.\n\nGruß\n${supplier}`,
        quote: `die Lieferung von ${String(qty)} Stück ${item} erfolgt am ${String(day)}. ${month}`,
        attachments: [],
      };
    case "direct":
      return { text: body, quote, attachments: [] };
    case "own-text":
      return { text: `${quote}.\nViele Grüße\nAnna\n\nAm 11.03.2026 um 10:00 schrieb Kunde <kunde@kunde.example>:\n> Bitte um Rückmeldung zur Lieferung.`, quote, attachments: [] };
    case "attachment": {
      const billed = `Rechnungsbetrag ${String(100 + i)},00 EUR fällig am ${String(day)}. ${month}`;
      return { text: "Anbei die Rechnung.", quote: billed, attachments: [{ filename: "rechnung.pdf", media_type: "application/pdf", size: null, external: `paperless:${String(i + 1)}`, text: `${billed}.`, text_origin: "ocr" }] };
    }
    case "secret":
      return { text: `Hallo,\n\n${SECRET}\n\n${quote}.`, quote, attachments: [] };
  }
}

/** What a window builder answers for one quote: where the window came from and whether a `supported` on it counts for a ground. */
export type Measured = (db: Db, query: WindowQuery) => { from: string; ownText: boolean };

export interface Tally {
  /** `checkQuote` found the quote, as intake requires before anything is judged. */
  found: number;
  from: Record<string, number>;
  /** Windows whose `supported` would be kept in `quote_supported`. */
  ownText: number;
}

/** Stores case `i` of `form` as a mail in `db`; answers its id and quote. */
export function storeCase(db: Db, form: Form, i: number): { id: string; quote: string } {
  const c = corpusCase(form, i);
  const raw = mailRequest({ text: c.text, attachments: c.attachments });
  const id = `mail:<d467-${form}-${String(i)}@example.org>`;
  const stored = storeSource(db, SourceRequest.parse({ ...raw, source: { ...(raw.source as object), id } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return { id, quote: c.quote };
}

/** Stores the corpus of `form` in one fresh scope and counts the windows with (`ground`) and without a trust ground. */
export function measureForm(form: Form, opened: Stores[], build: Measured): { ground: Tally; none: Tally } {
  const db = kindsScope(opened);
  const tally = (): Tally => ({ found: 0, from: {}, ownText: 0 });
  const result = { ground: tally(), none: tally() };
  for (let i = 0; i < CORPUS_SIZE; i++) {
    const c = storeCase(db, form, i);
    const id = c.id;
    const found = checkQuote(db, { kind: "mail", id, quote: c.quote }) === "found";
    for (const [key, ownTextOnly] of [["ground", true], ["none", false]] as const) {
      const window = build(db, { sourceId: id, quote: c.quote, canRead: true, ownTextOnly });
      const t = result[key];
      if (found) t.found++;
      t.from[window.from] = (t.from[window.from] ?? 0) + 1;
      if (window.ownText) t.ownText++;
    }
  }
  return result;
}
