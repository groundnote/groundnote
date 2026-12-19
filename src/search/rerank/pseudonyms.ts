import type { Db } from "../../db/connection.js";
import { FIRST_NAMES } from "./first-names.js";

/**
 * Pseudonyms and the personal data filter of the measurement's probe (docs/search/stages-b-c.md §18.5), variant D of
 * Ruben's release (hq docs/konzepte/2026-12-17-jev-schattenbetrieb/entscheidungen/2026-12-18-2045-messung-zusatzfelder-und-abdeckung.md):
 * one table per measured case, so the same person carries the same pseudonym in the request, every candidate, every
 * quote and the context. A table that began anew per text would give one person several names.
 */

/** A first or last name shorter than this stays: too many words of the language would match it. */
const MIN_PART_CHARS = 3;

/** Where a name part two people share stands: no person is picked. */
export const AMBIGUOUS = "[Person]";

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

interface Person {
  pseudonym: string;
  full: string;
  parts: string[];
  emails: string[];
  /**
   * Every name form as it was stored, comma and brackets kept: „Li, Wu“ or „Wu Li (WL)“ match neither the turned full
   * name nor a part when every part is under three letters (security review round 4).
   */
  raws: string[];
}

/** A stored name as it stands, without its mail address, angle brackets and quotes; comma and brackets kept. */
const rawOf = (text: string): string => text.replace(EMAIL, "").replace(/[<>"]/g, " ").replace(/\s+/g, " ").trim();

/**
 * The key a name is compared by: NFC, lower case, umlauts and ß as their transcription. „Jürgen Müller“ and „Juergen
 * Mueller“, „Weiß“ and „Weiss“, composed or decomposed, are one person (seam review S1).
 */
const fold = (text: string): string =>
  dotless(text.normalize("NFC")).toLocaleLowerCase("de-DE").replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss");

/**
 * „İ“ (U+0130) lowercases to „i“ with a combining dot and „ı“ (U+0131) to itself, and a case-insensitive pattern folds
 * neither to „i“: „İlknur Yılmaz“ would pass (review of #594, S1). Key and text compare both as I and i.
 */
const dotless = (text: string): string => text.replace(/\u0130/g, "I").replace(/\u0131/g, "i");

/**
 * A folded name part as a pattern that reads either spelling of each transcription, every i dotted or not, and any run
 * of white space for a space back: „Wu  Li“ or a line break between the names is still „Wu Li“ (review of #594, R13).
 */
const spellings = (key: string): string =>
  escape(key)
    .replace(/i/g, "[iı\u0130]")
    .replace(/ /g, "\\s+")
    .replace(/ae|oe|ue|ss/g, (pair) => ({ ae: "(?:ae|ä)", oe: "(?:oe|ö)", ue: "(?:ue|ü)", ss: "(?:ss|ß)" })[pair] ?? pair);

/** „Nachname, Vorname“ as stored in many address books turned to „Vorname Nachname“; anything else as it is. */
function turned(name: string): string {
  const halves = name.split(",").map((half) => half.trim());
  return halves.length === 2 && halves[0] !== "" && halves[1] !== "" ? `${halves[1] ?? ""} ${halves[0] ?? ""}` : name.replace(/,/g, " ");
}

/**
 * The name a bare address gives by its local part: `anna.becker`, `anna-becker`, `anna_becker` give „anna becker“; one
 * word or more than two give none, an initial gives the last name alone. The words are the person's, never a whole
 * mailbox such as `info`.
 */
function nameOfAddress(mail: string): string {
  const tokens = (mail.split("@")[0] ?? "").split(/[._-]+/);
  if (tokens.length !== 2 || !tokens.every((t) => /^\p{L}+$/u.test(t))) return "";
  return Array.from(tokens[1] ?? "").length >= MIN_PART_CHARS ? tokens.join(" ") : "";
}

/** Every part of three letters or more: first, middle and last names, a double surname whole and each half. */
function partsOf(full: string): string[] {
  const tokens = full === "" ? [] : full.split(" ");
  const pieces = tokens.length < 2 ? [] : tokens.flatMap((t) => (t.includes("-") ? [t, ...t.split("-")] : [t]));
  return [...new Set(pieces.filter((t) => Array.from(t).length >= MIN_PART_CHARS))];
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `Person-A`, `Person-B`, … `Person-Z`, `Person-AA`: no space, so the judge reads it as one name. */
function label(index: number): string {
  let n = index;
  let letters = "";
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Person-${letters}`;
}

/** A capitalised name word, a double name whole: „Becker“, „Meyer-Lüdenscheidt“. */
const NAME = "\\p{Lu}[\\p{Ll}ß]+(?:-\\p{Lu}[\\p{Ll}ß]+)?";

/** A title or salutation and the one or two name words after it: „Frau Becker“, „Herrn Dr. Anna Becker“. */
const TITLED = new RegExp(`(?<![\\p{L}])(?:Herrn?|Frau|Hr\\.|Fr\\.|Dr\\.|Prof\\.|Mr\\.?|Mrs\\.?|Ms\\.?)(?:[ \\t]+(?:Dr\\.|Prof\\.))*[ \\t]+(${NAME})(?:[ \\t]+(${NAME}))?`, "gu");

/** Every place where up to four capitalised words follow each other; the code keeps those led by a first name. */
const CAPITALISED_RUN = new RegExp(`(?<![\\p{L}])(?=(${NAME}(?:[ \\t]+${NAME}){1,3}))`, "gu");

/** The name under a closing formula, on its line or the next: „Viele Grüße\\nAnna Becker“, „Gruß Lena“. */
const SIGNED = new RegExp(
  `(?:Mit freundlichen Grüßen|Freundliche Grüße|Viele Grüße|Beste Grüße|Herzliche Grüße|Liebe Grüße|Schöne Grüße|Grüße|Gruß|Best regards|Kind regards|Regards|Cheers|MfG|LG|VG)[,.!]?[ \\t]*(?:\\r?\\n[ \\t]*)*(${NAME}(?:[ \\t]+${NAME}){0,2})`,
  "gu",
);

/** Words a closing formula is often followed by that name no person. */
const NOT_SIGNED = new Set(["ihr", "ihre", "dein", "deine", "euer", "eure", "das", "die", "der", "aus", "und", "team"]);

/** The header lines of a quoted mail: everything after the colon names people. */
const HEADER = /^[ \t>]*(?:Von|An|Cc|Bcc|From|To|Absender|Empfänger|Gesendet von)[ \t]*:[ \t]*(.+)$/gmu;

export class PseudonymTable {
  readonly #people: Person[] = [];

  /**
   * A name as stored: `Vorname Nachname`, `Nachname, Vorname`, `Name <mail>` or a mail address alone, whose local part
   * then names the person. Added once; a later add of the same person adds what it knows more: a name to an address
   * known alone gives its parts too (seam review a).
   */
  add(raw: string): void {
    const text = raw.normalize("NFC");
    const emails = [...text.matchAll(EMAIL)].map((m) => fold(m[0]));
    const given = turned(text.replace(EMAIL, "").replace(/[<>"()]/g, " ").replace(/\s+/g, " ").trim()).replace(/\s+/g, " ").trim();
    const full = given !== "" || emails.length !== 1 ? given : nameOfAddress(emails[0] ?? "");
    const stored = rawOf(text);
    const raws = stored === "" ? [] : [stored];
    const known = this.#people.find((p) => (full !== "" && fold(p.full) === fold(full)) || emails.some((e) => p.emails.includes(e)));
    if (known !== undefined) {
      for (const e of emails) if (!known.emails.includes(e)) known.emails.push(e);
      for (const r of raws) if (!known.raws.some((k) => fold(k) === fold(r))) known.raws.push(r);
      if (given !== "" && fold(known.full) !== fold(given)) {
        known.full = known.full === "" ? given : known.full;
        known.parts = [...new Set([...known.parts, ...partsOf(given)])];
      }
      return;
    }
    if (full === "" && emails.length === 0) return;
    this.#people.push({ pseudonym: label(this.#people.length), full, parts: partsOf(full), emails, raws });
  }

  /**
   * Third parties (seam review, decision of the lead after variant D): names no sender, participant or graph entry gives,
   * read from a text before any text of the case is written, so the request, every field and the context name them
   * alike. A name after a title, a first name with the words after it, the name under a closing formula and the
   * entries of a quoted mail's header. A name whose words a known person already holds is that person.
   */
  learn(raw: string): void {
    const text = raw.normalize("NFC");
    for (const m of text.matchAll(HEADER)) {
      for (const entry of (m[1] ?? "").split(/;|(?<=>)\s*,/)) {
        const trimmed = entry.trim();
        if (EMAIL.test(trimmed) || trimmed.includes(" ") || trimmed.includes(",")) this.#learnName(trimmed);
        EMAIL.lastIndex = 0;
      }
    }
    for (const m of text.matchAll(CAPITALISED_RUN)) {
      const words = (m[1] ?? "").split(/[ \t]+/);
      let firsts = 0;
      while (firsts < words.length && words[firsts]?.split("-").some((half) => FIRST_NAMES.has(half)) === true) firsts += 1;
      if (firsts >= 1 && firsts < words.length) this.#learnName(words.slice(0, firsts + 1).join(" "));
    }
    for (const m of text.matchAll(SIGNED)) {
      const words = (m[1] ?? "").split(/[ \t]+/);
      if (!NOT_SIGNED.has(fold(words[0] ?? ""))) this.#learnName(words.join(" "));
    }
    for (const m of text.matchAll(TITLED)) {
      const first = m[1] ?? "";
      const second = m[2];
      const isFirstName = first.split("-").some((half) => FIRST_NAMES.has(half));
      this.#learnName(second !== undefined && isFirstName ? `${first} ${second}` : first);
    }
  }

  /** Adds a name read from a text unless one known person holds every word of it: no person splits in two. */
  #learnName(name: string): void {
    const turnedName = turned(name.replace(EMAIL, "").replace(/[<>"()]/g, " ").replace(/\s+/g, " ").trim()).replace(/\s+/g, " ").trim();
    const words = turnedName === "" ? [] : turnedName.split(" ").map(fold);
    const known = words.length > 0 && this.#people.some((p) => fold(p.full) === words.join(" ") || words.every((w) => p.parts.some((part) => fold(part) === w)));
    if (!known) this.add(name);
  }

  /** The pseudonym of a name added before; null for one the table does not hold. */
  pseudonymOf(name: string): string | null {
    return this.#people.find((p) => fold(p.full) === fold(name.trim()))?.pseudonym ?? null;
  }

  /** The text with every known person replaced: mail addresses first, then full names, then a first or last name alone. */
  apply(text: string): string {
    if (this.#people.length === 0) return text;
    const withMails = text.normalize("NFC").replace(EMAIL, (mail) => this.#ownerOf(fold(mail))?.pseudonym ?? mail);
    const keys = new Map<string, string>();
    const partOwners = new Map<string, Set<string>>();
    for (const p of this.#people) {
      if (p.full !== "") keys.set(fold(p.full), p.pseudonym);
      for (const r of p.raws) if (!keys.has(fold(r))) keys.set(fold(r), p.pseudonym);
      for (const part of p.parts) partOwners.set(fold(part), (partOwners.get(fold(part)) ?? new Set()).add(p.pseudonym));
    }
    for (const [part, owners] of partOwners) if (!keys.has(part)) keys.set(part, owners.size === 1 ? [...owners][0] ?? AMBIGUOUS : AMBIGUOUS);
    if (keys.size === 0) return withMails;
    const alternatives = [...keys.keys()].sort((a, b) => b.length - a.length).map(spellings);
    // a German genitive or plural ending stays behind the pseudonym: „Müllers“ → „Person-As“, „Thomas'“ → „Person-A'“.
    // A hyphen may stand before a name („Meier-Schulz“); a known double surname is one alternative and, longest first,
    // matches whole. One pass over the text: a pseudonym written is never read again.
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(${alternatives.join("|")})(ens|es|s|'s|’s|'|’)?(?![\\p{L}\\p{N}])`, "giu");
    return withMails.replace(pattern, (_match: string, name: string, ending: string | undefined) => {
      // fail closed (review of #594, S4): the pattern folds case wider than `fold` („Haſe“ matches „Hase“), so a match
      // whose key is not found is still a name, masked and never returned in clear
      const pseudonym = keys.get(fold(name.replace(/\s+/g, " "))) ?? AMBIGUOUS;
      return `${pseudonym}${ending ?? ""}`;
    });
  }

  /**
   * A mail address added with a person, or one whose local part names a person: the last name with the first name or
   * its initial (`anna.becker`, `a.becker`, `anna-becker`, `annabecker`). Only one person may fit, else it stays unowned.
   */
  #ownerOf(mail: string): Person | undefined {
    const direct = this.#people.find((p) => p.emails.includes(mail));
    if (direct !== undefined) return direct;
    const localPart = mail.split("@")[0] ?? "";
    const tokens = localPart.split(/[._-]+/);
    const fits = this.#people.filter((p) => {
      const names = p.full.split(" ").map(fold);
      const first = names[0] ?? "";
      const last = names.at(-1) ?? "";
      if (names.length < 2 || Array.from(last).length < MIN_PART_CHARS) return false;
      const lastParts = [last, ...last.split("-")];
      const hasLast = lastParts.some((l) => tokens.includes(l)) || tokens.includes(last.replace(/-/g, ""));
      const hasFirst = tokens.includes(first) || tokens.includes(first.slice(0, 1));
      return (hasLast && hasFirst) || fold(localPart) === `${first}${last}`;
    });
    return fits.length === 1 ? fits[0] : undefined;
  }
}

/**
 * The persons of a scope's graph, name and aliases, current version, not archived, not erased: every name a case may
 * meet. An erased person's name reads `[redacted, see tombstone]`; as a name it would mask the word „see“ everywhere.
 */
export function personRoster(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT v.name, v.aliases FROM entity_version v
         WHERE v.type = 'person' AND v.status <> 'archived' AND v.version = (SELECT max(version) FROM entity_version w WHERE w.id = v.id)
           AND NOT EXISTS (SELECT 1 FROM redaction x WHERE x.target = 'entity/' || v.id)`,
    )
    .all() as { name: string; aliases: string }[];
  return rows.flatMap((row) => [row.name, ...(JSON.parse(row.aliases) as string[])]);
}

/**
 * Personal data no judge needs, masked in place (variant D: bank data and irrelevant personal details stay out):
 * birth dates, IBANs, numbers after a keyword (account, tax, social insurance), phone numbers, any other run of six digits
 * or more with separators, street addresses, postcode with town, then any mail address left. Dates, amounts, quantities
 * and paragraphs stay: they are set aside before the number masks run and put back after (seam review S2).
 */
const KEYWORD_NUMBER =
  /(?<![\p{L}\p{N}])(Kontoverbindung|Kontonummer|Konto-Nr\.?|Kontonr\.?|Kto\.?(?:-Nr\.?)?|Konto|BLZ|Bankleitzahl|Steueridentifikationsnummer|Identifikationsnummer|Steuer-?ID|Steuer-?IdNr\.?|IdNr\.?|Steuernummer|Steuer-Nr\.?|St\.?-?Nr\.?|Sozialversicherungsnummer|Rentenversicherungsnummer|Versicherungsnummer|SV-Nr\.?|SV-Nummer)(:?\s*)\d(?:[ ./-]?\d|[ ./-]?[a-z](?=[ ./-]?\d))+(?![\p{L}\p{N}])/giu;

/** A run of digits groups with a space, dot, slash or hyphen between them; masked from six digits on. */
const DIGIT_RUN = /(?<![\p{L}\p{N}])(?:\+|\(?00)?\(?\d+\)?(?:(?:[ \t]*[./-][ \t]*|[ \t])\(?\d+\)?)+(?![\p{L}\p{N}])/gu;

const STREET_ENDINGS = "straße|strasse|str\\.?|weg|platz|allee|gasse|ring|damm|ufer|wall|stieg|steig|chaussee|markt|kai|pfad|twiete|deich|graben";

/** What looks like a number but is none of a person's: dates, year spans, amounts with a currency or a cent part, quantities. */
const KEPT = [
  /(?<![\p{N}])\d{1,2}\.\s?\d{1,2}\.\s?(?:\d{4}|\d{2})?(?![\p{N}])/gu,
  /(?<![\p{N}])\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?(?![\p{N}])/gu,
  /(?<![\p{N}])(?:19|20)\d{2}\s?[/–-]\s?(?:(?:19|20)\d{2}|\d{2})(?![\p{N}])/gu,
  /(?:€|EUR|Euro)\s?\d{1,3}(?:[. \u00a0]\d{3})*(?:,\d{1,2})?(?![\p{N}])/gu,
  /(?<![\p{N}])\d{1,3}(?:[. \u00a0]\d{3})*(?:,\d{1,2})?\s?(?:€|EUR\b|Euro\b|Stück\b|Stk\b|%)/gu,
  /(?<![\p{N}])\d{1,3}(?:\.\d{3})*,\d{1,2}(?![\p{N}])/gu,
];

const PHONE = /(?<![\p{L}\p{N}+])(?:\(?(?:\+|00)\d{1,3}\)?[ ./-]?(?:\(0\)[ ./-]?)?\(?\d{2,5}\)?|\(0\d{2,5}\)|0\d{2,5})[ ./-]?\d{3,}(?:[ .-]?\d{2,})*(?![\p{L}\p{N}])/gu;

/** Masks that read the number before dates are set aside: „StNr. 12.3.2020“ is a tax number, not a date. */
const FIRST_MASKS: readonly [RegExp, string][] = [
  [birthDatePattern(), "$1$2[Datum]"],
  [ibanPattern(), "[IBAN]"],
  [KEYWORD_NUMBER, "$1$2[Nummer]"],
  [PHONE, "[Telefon]"],
];

const MASKS: readonly [RegExp, string | ((match: string) => string)][] = [
  [DIGIT_RUN, (match) => ((match.match(/\d/g) ?? []).length >= 6 ? "[Nummer]" : match)],
  // a street with a house number, written as one word or apart, any case: „Musterstraße 12a“, „Berliner Straße 5“,
  // „Neuer Wall 10“, „Jungfernstieg 7“, „Schillerstr 5“; only these endings, so „§ 15 Abs. 2“ or „Seite 3“ stay. A word
  // before the street of four letters or more belongs to it („Große Allee“); a shorter one is a preposition („an“, „am“)
  [new RegExp(`(?<![\\p{L}\\p{N}])(?:\\p{L}{4,}[ -])?\\p{L}*?(?:${STREET_ENDINGS})\\s+\\d{1,4}\\s?[a-z]?(?![\\p{L}\\p{N}])`, "giu"), "[Anschrift]"],
  // any words with a house number before a postcode and town: an address whatever the street is called
  [/(?<![\p{L}\p{N}])\p{Lu}[\p{L}.-]*(?:\s\p{L}[\p{L}.-]*)?\s\d{1,4}\s?[a-z]?,?\s+\d{5}\s+\p{Lu}[\p{L}-]+/gu, "[Anschrift]"],
  [/(?<![\p{L}\p{N}])\d{5}\s+(?!Euro\b|EUR\b|Stück\b|Stk\b)\p{Lu}[\p{L}-]+/gu, "[Ort]"],
  [EMAIL, "[E-Mail]"],
];

/** Before dates and amounts are set aside: an IBAN's groups may look like a year span („2020-51“). */
function ibanPattern(): RegExp {
  return /(?<![\p{L}\p{N}])[a-z]{2}\d{2}(?:[ .-]?[a-z0-9]{4}){2,7}(?:[ .-]?[a-z0-9]{1,4})?(?![\p{L}\p{N}])/giu;
}

function birthDatePattern(): RegExp {
  return /(geb\.|geboren(?: am)?|Geburtsdatum:?|Geburtstag:?)(\s*)(?:\d{1,2}\.\s?\d{1,2}\.\s?\d{2,4}|\d{4}-\d{2}-\d{2})/giu;
}

/** A digit next to a kept value, alone or behind a separator: the value is part of a longer number and stays in it. */
const DIGIT_BEFORE = /\d[ ./-]?$/u;
const DIGIT_AFTER = /^[ ./-]?\d/u;

/** A kept value stands as a private-use mark while the masks run: it holds no digit and no letter they could read. */
const MARK = /\uE000([\uE100-\uF8FF])\uE001/gu;

export function maskPersonal(text: string): string {
  const kept: string[] = [];
  // a mark that came with the text is no kept value of ours: it goes before any of ours is set
  let out = FIRST_MASKS.reduce((done, [pattern, replacement]) => done.replace(pattern, replacement), text.replace(/[\uE000-\uF8FF]/gu, ""));
  for (const pattern of KEPT) {
    out = out.replace(pattern, (match: string, offset: number, whole: string) => {
      // „030 12.34.56 78“, „0171 2020-21 34“: a date or span inside a longer run of digits is no date
      if (DIGIT_BEFORE.test(whole.slice(0, offset)) || DIGIT_AFTER.test(whole.slice(offset + match.length))) return match;
      kept.push(match);
      return `\uE000${String.fromCharCode(0xe100 + kept.length - 1)}\uE001`;
    });
  }
  for (const [pattern, replacement] of MASKS) out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
  return out.replace(MARK, (_mark, index: string) => kept[index.charCodeAt(0) - 0xe100] ?? "");
}
