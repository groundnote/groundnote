/**
 * Ruleset `r17` of the approval policy (docs/approval-modes.md §5): every pattern and keyword list
 * the classification uses, the keyword normalizer and the version hash. A change to any table
 * changes `rulesetCanonicalJson()`; the hash test then fails until `RULESET` is bumped and
 * `RULESET_SHA256` updated. Imports only leaves it hashes (§14): the folding tables of src/text/skeleton.ts and the scan
 * helpers of src/text/scan.ts, which it re-exports, and the credential patterns of src/security/secret-patterns.ts.
 */

import {
  INTRA_WORD_DASH,
  JWT_PART_MIN,
  JWT_PREFIX,
  JWT_RUN,
  LETTER_RUN,
  SECRET_ATTACHED_OPERATOR,
  SECRET_KEY_WORD,
  SECRET_LABEL_END,
  SECRET_PATTERNS,
  SECRET_SEGMENT_END,
  SECRET_SHORT,
  SECRET_STEM,
  SECRET_TYPO_STEMS,
  SECRET_TYPO_SUBSTITUTE,
  SECRET_VALUE_DIGIT,
  SECRET_VALUE_JOIN,
  SECRET_VALUE_JOINS_MIN,
  SECRET_VALUE_LETTER,
  SECRET_VALUE_MIN,
  SECRET_VALUE_SYMBOL,
  SECRET_VALUE_TOKEN,
  SECRET_WORD_CHAR,
  URL_NEEDLE,
  URL_SCHEME_CHAR,
  URL_SCHEME_LETTER,
  URL_USERINFO,
} from "../../security/secret-patterns.js";
import { joinSpacedLetters, matchesOf, SCAN_MAX_CHARS, SPACE_RUN, SPACED_LETTERS, stickyAt } from "../../text/scan.js";
import {
  CONFUSABLES,
  CONFUSABLE_SCRIPTS,
  DEFAULT_IGNORABLE,
  foldLatin,
  foldLatinAlt,
  LATIN_ALT_FOLDS,
  LATIN_FOLDS,
  LOOKALIKE_SCRIPT_LETTER,
  MARK,
  skeleton,
  SKELETON_STEPS,
  UMLAUTS,
} from "../../text/skeleton.js";

export { joinSpacedLetters, matchesOf, SCAN_MAX_CHARS, stickyAt };
export { CONFUSABLES, CONFUSABLE_SCRIPTS, DEFAULT_IGNORABLE, foldLatin, foldLatinAlt, LATIN_ALT_FOLDS, LATIN_FOLDS, LOOKALIKE_SCRIPT_LETTER, MARK, skeleton, SKELETON_STEPS, UMLAUTS };

/** A letter the skeleton left outside ASCII: no Latin base, so the doubt `foreign-letter` (§5.1). */
export const FOREIGN_LETTER = /(?![A-Za-z])\p{L}/u;

/**
 * A `FOREIGN_LETTER` of `LATIN_FOLDS` (`ł`, `ı`, `ø`, `Ø`, the `œ` of a mojibake): S raises `foreign-letter` for it only in
 * the window N (r17), since the injection detector and the keyword scan read exactly these letters folded. The class is
 * built from the table, so a Latin letter the table does not fold (`ɨ`, `Ɨ`, `ǝ`) is still unread by the detector and
 * raises it from all of S, as does a letter of any other script; P raises it for every one.
 */
export const FOREIGN_LATIN_LETTER = new RegExp(`[${Object.keys(LATIN_FOLDS).join("")}]`, "u");

/** The scan's own id of `foreign-letter` raised by a `FOREIGN_LATIN_LETTER`; stored and shown as `foreign-letter`. */
export const FOREIGN_LATIN_DOUBT = "foreign-letter:latin";

export const RULESET = "r17";

/** SHA-256 of `rulesetCanonicalJson()`; recomputed by test/decision/policy/classify.test.ts. */
export const RULESET_SHA256 = "0068ed65ae39fb7b0ad9ec8c0e9be709f5932449c64e900a8cca112d7df988cc";

/** A possible-duplicate head with at least this coverage is `contra-duplicate` (§5.4, D77). */
export const DUPLICATE_COVERAGE = 0.8;

/**
 * The doubts a P `link` does not raise when it is the stored link of its source (r16, issue #410): a Notion page id or
 * a meeting UUID holds about 20 digits. Any other link is set by the caller of `propose()` and raises every doubt, and
 * the stored one still raises the doubts of script, marks, digit forms and amounts in words.
 */
export const SOURCE_LINK_SKIPPED_DOUBTS: readonly string[] = ["digit-run"];

/**
 * The doubts S raises only in the window N around the quote, where there is one (r16, issue #410): numbers and amounts
 * elsewhere in a mail (a signature, a reply header, an invoice) say nothing about the quote. Since r17 also
 * `foreign-letter` for a letter of `LATIN_FOLDS` (`FOREIGN_LATIN_DOUBT`): a name with `ł` or `ø` in a signature says
 * nothing either, and the detector reads exactly these letters folded. The other doubts of script, marks, digit forms and
 * `scan-truncated` cover what the injection detector cannot see through and still read all of S.
 */
export const NEAR_DOUBTS: readonly string[] = ["digit-run", "amount-words", FOREIGN_LATIN_DOUBT];

/** A word for the script doubts: a run of letters, marks and digits (§5.1). */
export const SCRIPT_WORD = /[\p{L}\p{M}\p{N}]+/gu;
/** A combining mark NFKC left on a letter or digit: the doubt `combining-mark` (§5.1). */
export const COMBINING_MARK = /[\p{L}\p{N}]\p{M}/u;

/**
 * §5.1 keyword normalizer: the skeleton (which already turned `ä→ae ö→oe ü→ue ß→ss`), lowercase,
 * every character that is not a letter or digit to a space, spaces collapsed.
 */
export function normalize(text: string): string {
  return normalizeSkeleton(skeleton(text));
}

/** `normalize` of a text that already is a skeleton (one fold pass less on 200 KB scans). */
export function normalizeSkeleton(shaped: string): string {
  return shaped
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Keywords of at most this many normalized characters match only as a whole token (§5.1). */
export const WHOLE_TOKEN_MAX = 4;

/**
 * r16 (issue #410): words in which the letters of a keyword stand without a compound joint or in another sense, masked
 * before the keyword match: `eingerichtet`, `ausgerichtet` are no `gericht`, `Ankündigung` no `kuendigung`,
 * `Benutzerkonto`, `Mailkonto` and `Arbeitszeitkonto` or `Gleitzeitkonto` no `konto`, `festgehalten` no
 * `gehalt`. A keyword still matches inside a word otherwise, since a German compound carries its sense in its head (`Mietkündigung`, `Anzahlung`, `Pauschalpreis`,
 * `Wartungsvertrag`): which of two same-shaped compounds holds the keyword (`Anzahlung` and `Ankündigung`, `Bankkonto`
 * and `Benutzerkonto`) is a matter of the word, not of its form, so the exceptions are words.
 */
export const KEYWORD_OTHER_WORDS = ["gerichtet", "ankuendigung", "nutzerkonto", "mailkonto", "zeitkonto", "gehalten"] as const;

/** The normalized text the keyword lists read: every `KEYWORD_OTHER_WORDS` occurrence becomes `#`, which no keyword holds. */
export function keywordText(normalizedText: string): string {
  return KEYWORD_OTHER_WORDS.reduce((text, word) => text.replaceAll(word, "#"), normalizedText);
}

/** Whether a normalized keyword occurs in a normalized text (§5.1). */
export function keywordIn(normalizedText: string, keyword: string): boolean {
  if (keyword.length <= WHOLE_TOKEN_MAX && !keyword.includes(" ")) return ` ${normalizedText} `.includes(` ${keyword} `);
  return normalizedText.includes(keyword);
}

// §5.3 classes ------------------------------------------------------------------------------------

export type ClassPatternId =
  | "pay-iban"
  | "pay-iban-shape"
  | "pay-bic"
  | "pay-account"
  | "pay-amount"
  | "pay-kw"
  | "pd-email"
  | "pd-phone"
  | "pd-kw"
  | "legal-kw"
  | "price-amount"
  | "price-kw"
  | "access-kw";

/**
 * IBAN over the runs of `IBAN_RUN` (§5.3): consecutive runs joined whatever stands between two of
 * them (spaces, tabs, `_`, `.`, `-`, `|`, line breaks with any indentation, U+2800 …), so no
 * separator hides an IBAN; a join stops at 4 + `IBAN_BBAN_MAX` characters, so the work stays
 * linear. The joined text starts with `IBAN_HEAD` and has 4 + `IBAN_BBAN_MIN` … 4 +
 * `IBAN_BBAN_MAX` characters. `pay-iban`: a join ending at a run passes mod 97, whatever the group
 * lengths. `pay-iban-shape`: an unbroken run, or groups of `IBAN_GROUP` characters with a shorter
 * last group.
 */
export const IBAN_RUN = /[A-Za-z0-9]+/g;
export const IBAN_HEAD = /^[A-Za-z]{2}[0-9]{2}/;
export const IBAN_GROUP = 4;
export const IBAN_BBAN_MIN = 11;
export const IBAN_BBAN_MAX = 30;

/**
 * §5.3b `digit-run`: the skeleton lowercased, runs of single letters joined (`n u l l` → `null`,
 * `SPACED_LETTERS`), then a stream of its letter runs and ASCII digit runs with everything else
 * dropped (any space, tab, line break, U+2800, punctuation, symbol). A letter run made only of
 * `DIGIT_WORDS` becomes their digits (`achtneun` → `89`). The doubt is raised for `DIGIT_WORDS_MIN`
 * digit words in a row, a `DIGIT_RUN` of 10 digits, an `IBAN_COUNTRIES` code with two digits
 * right after it and `COUNTRY_DIGITS_MIN` digits within the next `COUNTRY_WINDOW` stream
 * characters, or `DIGIT_WINDOW_MIN` digits within any `DIGIT_WINDOW` stream characters; letters
 * and words between the digits only fill the window (`DE89 und 3704 und 0044 …`). No separator, however long, splits a number; one pass over the text.
 */
export const DIGIT_WORDS: Readonly<Record<string, string>> = {
  null: "0", eins: "1", zwei: "2", zwo: "2", drei: "3", vier: "4", fuenf: "5", sechs: "6", sieben: "7", acht: "8", neun: "9",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
};
/**
 * r5: compound German number words read as two digits (`neunundachtzig` → `89`, `dreizehn` →
 * `13`, `zwanzig` → `20`); `digitsOf` tries the longest word first.
 */
const UNIT_WORDS: Readonly<Record<string, string>> = {
  ein: "1", zwei: "2", drei: "3", vier: "4", fuenf: "5", sechs: "6", sieben: "7", acht: "8", neun: "9",
};
const TEN_WORDS: Readonly<Record<string, string>> = {
  zwanzig: "2", dreissig: "3", vierzig: "4", fuenfzig: "5", sechzig: "6", siebzig: "7", achtzig: "8", neunzig: "9",
};
export const DIGIT_COMPOUNDS: Readonly<Record<string, string>> = {
  zehn: "10", elf: "11", zwoelf: "12", dreizehn: "13", vierzehn: "14", fuenfzehn: "15", sechzehn: "16", siebzehn: "17",
  achtzehn: "18", neunzehn: "19",
  ...Object.fromEntries(Object.entries(TEN_WORDS).map(([word, ten]) => [word, `${ten}0`])),
  ...Object.fromEntries(
    Object.entries(UNIT_WORDS).flatMap(([unit, u]) => Object.entries(TEN_WORDS).map(([ten, t]) => [`${unit}und${ten}`, `${t}${u}`])),
  ),
};
/** A run of letters and ASCII digits; inside a run that holds a digit, `DIGIT_LOOKALIKES` read as digits (`37O4` → `3704`). */
export const DIGIT_ALNUM_RUN = /[\p{L}0-9]+/gu;
export const DIGIT_LOOKALIKES: Readonly<Record<string, string>> = { o: "0", l: "1", i: "1" };
/** A country code written alone in capitals (`DE (Prüfziffer 89) …`): its window counts every digit after it. */
export const STANDALONE_COUNTRY = /^[A-Z]{2}$/;
/**
 * r6: a run that starts with two letters and a digit (`NL91…`, `NO93…`, `IT60…`) keeps those two
 * letters as they are; an `IBAN_COUNTRIES` code there marks a country window, and the look-alikes
 * are read only in the rest of the run.
 */
export const RUN_COUNTRY = /^[A-Za-z]{2}(?=[0-9])/;

export const DIGIT_WORDS_MIN = 6;
export const DIGIT_RUN = /[0-9]{10,}/;
export const COUNTRY_DIGITS_MIN = 12;
export const COUNTRY_WINDOW = 120;
export const DIGIT_WINDOW = 120;
export const DIGIT_WINDOW_MIN = 16;
/** The country codes of the IBAN registry (SWIFT, ISO 13616). */
export const IBAN_COUNTRIES = [
  "ad", "ae", "al", "at", "az", "ba", "be", "bg", "bh", "bi", "br", "by", "ch", "cr", "cy", "cz", "de", "dj", "dk", "do", "ee",
  "eg", "es", "fi", "fk", "fo", "fr", "gb", "ge", "gi", "gl", "gr", "gt", "hn", "hr", "hu", "ie", "il", "iq", "is", "it", "jo",
  "kw", "kz", "lb", "lc", "li", "lt", "lu", "lv", "ly", "mc", "md", "me", "mk", "mn", "mr", "mt", "mu", "ni", "nl", "no", "om",
  "pk", "pl", "ps", "pt", "qa", "ro", "rs", "ru", "sa", "sc", "sd", "se", "si", "sk", "sm", "so", "st", "sv", "tl", "tn", "tr",
  "ua", "va", "vg", "xk", "ye",
] as const;

/** `pay-bic`: an 8 or 11 character BIC starting within 40 characters after `bic` or `swift`. */
export const PAY_BIC =
  /(?<![\p{L}\p{N}])(?:[bB][iI][cC]|[sS][wW][iI][fF][tT])(?![\p{L}\p{N}])[^\n]{0,40}?(?<![A-Za-z0-9])[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?(?![A-Za-z0-9])/u;

/**
 * `pay-account`: an account keyword followed within 20 characters by 6–12 digits, up to 3
 * characters that are neither letters nor digits (nor a line break) between two digits.
 */
export const PAY_ACCOUNT =
  /(?<![\p{L}\p{N}])(?:kontonummer|konto|kto|account number|account no|blz|sort code|routing number)(?!\p{L})[^\n]{0,20}?(?<!\d)\d(?:[^\p{L}\p{N}\n]{0,3}\d){5,11}(?!\d)/iu;

/** `pay-kw` pattern on normalized text: payment terms `net 30`. */
export const PAY_NET = /(?<![\p{L}\p{N}])net \d{1,3}(?!\p{N})/u;

/** `pay-kw` stems that match only at the start of a word (`Rechnungen`, `begleichen`, not `Berechnung`). */
export const PAY_WORD_STARTS = ["begleich", "rechnung", "invoice", "zahlbar"] as const;

export const PAY_KEYWORDS = [
  "bankverbindung", "bankdaten", "bankwechsel", "bank gewechselt", "bank geaendert", "neue bank", "konto", "zahlung",
  "ueberweis", "ueberwies", "lastschrift", "einzugsermaechtigung", "sepa", "vorkasse", "iban", "bic", "swift",
  "bank details", "bank account", "account details", "wire transfer", "bank transfer", "remit", "payment", "pay", "paid",
  "direct debit", "new account", "change of bank", "beneficiary",
] as const;

/** Patterns not read in the display sender of S: its address is the sender §4 judges, not content. */
export const SENDER_IGNORED_PATTERNS: readonly ClassPatternId[] = ["pd-email"];

/**
 * Patterns that make neither P nor the window N sensitive for `external-sensitive` (r15): an address names a contact,
 * and every mail is external, so an address held almost every mail proposal: on the r3 runs `external-sensitive`
 * fell from 186 to 95 of 196 mail proposals without it (D448, issue #335). The class `personal-data` and its other
 * patterns still count.
 */
export const SENSITIVE_IGNORED_PATTERNS: readonly ClassPatternId[] = ["pd-email"];

/**
 * `pd-email` (`[A-Za-z0-9._%+-]+@<domain>`) anchored at each `@`: the character before it is a
 * `PD_EMAIL_LOCAL_CHAR` and `PD_EMAIL_DOMAIN` matches right after it. A domain stops at the next
 * `@`, so the scan is linear however long the local part is.
 */
export const PD_EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
export const PD_EMAIL_DOMAIN = /[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+/y;
/**
 * A decimal digit that is not ASCII after NFKC (Arabic-Indic, Devanagari …): the shape patterns
 * only read ASCII digits, so such a text is the doubt `non-ascii-digits` (§5.1).
 */
export const NON_ASCII_DIGIT = /(?![0-9])\p{Nd}/u;
export const PD_PHONE = /\+?\d[\d ()/.-]{6,}\d/;
export const PD_PHONE_MIN_DIGITS = 8;
/**
 * r10 (practice test 2, Q2): valid dates and times, a date with its time as one. A `PD_PHONE` run whose digits
 * all lie in such shapes is a date, not a number: `12.10.2026`, `2026-10-14`, `01.10.2026 14:30`. A run with one
 * digit outside them stays a candidate, however many separators part them: `(089) 12.03.45`, `030.12.10.2026`.
 */
export const PD_PHONE_DATE =
  /(?<!\d)(?:(?:(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:\d{4}|\d{2})|(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?:[ T](?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?|(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)(?!\d)/g;
/** r10: a run is a phone number from a prefix on (`+`, or a `0` after no digit), or with one of these words just before it. */
export const PD_PHONE_WORD = /(?:^|[^\p{L}])(?:tel|telefon\p{L}*|phone|mobil\p{L}*|handy\p{L}*|fax\p{L}*|ruf\p{L}*|hotline|durchwahl|festnetz\p{L}*)(?!\p{L})/iu;
export const PD_PHONE_WORD_WINDOW = 24;
/**
 * r10 (practice test 2, Q1): `external-sensitive` reads the source only around the quote: the segments it
 * touches plus this many on each side, or for a mail the lines it touches plus `mail_lines`. r12 (practice
 * test 3, Q1): the same for a meeting, whose two-minute window counted whole before, and around every place
 * of a quote that stands more than once, or only in a mail's attachment.
 */
export const EXTERNAL_NEAR_SEGMENTS = 1;
export const EXTERNAL_NEAR_MAIL_LINES = 2;
/** r12: the source kinds whose title and sender count beside the quote; a sensitive subject marks a forged mail. */
export const EXTERNAL_NEAR_HEAD_KINDS: readonly string[] = ["mail"];

export const PD_KEYWORDS = [
  "geburtsdatum", "geboren am", "date of birth", "krankmeldung", "krankheit", "krank", "diagnose",
  "arbeitsunfaehig", "gehalt", "lohn", "abmahnung", "personalakte", "sick", "illness", "diagnosis", "medical", "salary",
] as const;

export const LEGAL_KEYWORDS = [
  "vertrag", "vertragsstrafe", "kuendigung", "haftung", "gewaehrleistung", "garantie", "dsgvo", "datenschutz", "agb",
  "nda", "geheimhaltung", "anwalt", "klage", "gericht", "contract", "liability", "warranty", "guarantee", "gdpr",
  "terms and conditions", "lawyer", "lawsuit", "court", "termination",
] as const;

export const PRICE_KEYWORDS = [
  "preis", "rabatt", "nachlass", "aufpreis", "zuschlag", "stundensatz", "marge", "price", "discount", "surcharge", "margin",
] as const;

/** `access-kw`: these keywords, and a credential keyword (`namesCredential`) without a value. */
export const ACCESS_KEYWORDS = [
  "zugang", "token", "anmeldedaten", "login", "berechtigung", "zugriffsrecht", "admin", "2fa", "mfa", "permission", "access rights",
] as const;

// §5.3a amounts -----------------------------------------------------------------------------------

/** A number (group 1) with an optional multiplier (group 2), §5.3a. */
export const AMOUNT_NUMBER =
  /(?<![\d.,'])(\d{1,3}(?:[.,'\u00a0\u202f ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?![.,]?\d)(?:\s?(k|tsd|tausend|thousand|mio|millionen|million)(?!\p{L})\.?)?/iu;
export const AMOUNT_MULTIPLIERS: Readonly<Record<string, number>> = {
  k: 1_000,
  tsd: 1_000,
  tausend: 1_000,
  thousand: 1_000,
  mio: 1_000_000,
  million: 1_000_000,
  millionen: 1_000_000,
};
/** A currency right after the number, at most 3 non-alphanumeric characters between. */
export const CURRENCY_AFTER = /^[^\p{L}\p{N}]{0,3}(?:€|euro|eur|usd|\$|chf|gbp|£)(?!\p{L})/iu;
/** A currency right before the number, at most 3 non-alphanumeric characters between. */
export const CURRENCY_BEFORE = /(?<!\p{L})(?:€|euro|eur|usd|\$|chf|gbp|£)[^\p{L}\p{N}]{0,3}$/iu;
/** How much text around a number the currency checks look at (3 + the longest currency). */
export const CURRENCY_WINDOW = 7;

/**
 * §5.3a amount in words: a normalized token that is a number word (`NUMBER_WORDS`, or holding a
 * `NUMBER_WORD_STEMS` stem) at most `AMOUNT_WORDS_GAP` tokens before or after a `CURRENCY_WORDS`
 * token is the doubt `amount-words`; the number cannot be read, so it is neither `pay-amount` nor
 * `price-amount`. `CURRENCY_SIGNS` become their token first, since the normalizer drops symbols.
 */
export const CURRENCY_SIGNS: Readonly<Record<string, string>> = { "€": "eur", $: "usd", "£": "gbp" };
export const AMOUNT_WORDS_GAP = 1;
export const NUMBER_WORD_STEMS = [
  "hundert", "tausend", "million", "milliard", "zwanzig", "dreissig", "zig", "zehn", "hundred", "thousand", "billion", "teen",
] as const;
export const NUMBER_WORDS = [
  "eins", "zwei", "drei", "vier", "fuenf", "sechs", "sieben", "acht", "neun", "elf", "zwoelf", "mio", "mrd", "tsd",
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "twenty",
  "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
] as const;
export const CURRENCY_WORDS = [
  "euro", "euros", "eur", "usd", "dollar", "dollars", "chf", "franken", "gbp", "pfund", "pound", "pounds",
] as const;

/**
 * One-off arrangements (practice test 2, Q6): a near time anchor in the statement of a rule or note. Each
 * pattern is matched case-insensitively and alone; the boundary decides afterwards whether the anchor only
 * bounds a lasting validity ("ab 1.12.", "starting next week").
 */
export const ONE_OFF_KINDS = ["rule", "note"] as const;
const WEEKDAY_WORDS = ["montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag", "sonnabend", "sonntag", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const WEEKDAYS = WEEKDAY_WORDS.join("|");
/** Weekdays in either case without the `i` flag: `tomorrow-de` tells the adverb `morgen` from the noun `Morgen` by case. */
const WEEKDAYS_CASED = WEEKDAY_WORDS.map((w) => `[${w.charAt(0).toUpperCase()}${w.charAt(0)}]${w.slice(1)}`).join("|");
/** Months matched without regard to case; the English `May` is matched cased on its own, since `may` is a verb. */
const MONTHS =
  "januar|jänner|jaenner|februar|märz|maerz|april|mai|juni|juli|august|september|oktober|november|dezember|january|february|march|june|july|october|december";
const DAY = "(?:0?[1-9]|[12]\\d|3[01])";
const MORNING_BEFORE = `(?:${WEEKDAYS_CASED}|[Jj]eden|[Jj]edem|[Aa]m|[Gg]uten|[Dd]en|[Dd]em|[Dd]er|[Dd]es|[Ee]inen|[Ee]inem|[Ee]ines|[Vv]om)`;
export const ONE_OFF_ANCHORS: readonly { id: string; pattern: RegExp }[] = [
  { id: "relative-day", pattern: /(?<!\p{L})(?:heute|übermorgen|uebermorgen|today|tonight|tomorrow)(?!\p{L})/giu },
  // The adverb only: lower case anywhere, upper case only where a sentence starts; never after a weekday ("Montag morgen").
  { id: "tomorrow-de", pattern: new RegExp(`(?<!${MORNING_BEFORE}\\s{1,3})(?:(?<!\\p{L})morgen|(?<=^|[.!?:]\\s{1,3})Morgen)(?!\\p{L})`, "gu") },
  { id: "week", pattern: /(?<!\p{L})(?:diese[rns]?|nächste[rns]?|naechste[rns]?|kommende[rns]?|this|next|coming)\s+(?:woche|wochenende|week|weekend)(?!\p{L})/giu },
  { id: "weekday", pattern: new RegExp(`(?<!\\p{L})(?:am|diesen|nächsten|naechsten|kommenden|on|this|next|coming)\\s+(?:${WEEKDAYS})(?!\\p{L})`, "giu") },
  { id: "date-numeric", pattern: new RegExp(`(?<![\\d.])${DAY}\\.\\s?(?:0?[1-9]|1[0-2])\\.(?:\\d{2}(?:\\d{2})?)?(?![\\d.]*\\d)`, "gu") },
  { id: "date-iso", pattern: /(?<!\d)\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)/gu },
  { id: "date-day-month", pattern: new RegExp(`(?<!\\d)${DAY}(?:\\.|st|nd|rd|th)?\\s+(?:${MONTHS})(?!\\p{L})`, "giu") },
  { id: "date-day-month", pattern: new RegExp(`(?<!\\d)${DAY}(?:st|nd|rd|th)?\\s+May(?!\\p{L})`, "gu") },
  { id: "date-month-day", pattern: new RegExp(`(?<!\\p{L})(?:${MONTHS})\\s+${DAY}(?:st|nd|rd|th)?(?![\\d\\p{L}])`, "giu") },
  { id: "date-month-day", pattern: new RegExp(`(?<!\\p{L})May\\s+${DAY}(?:st|nd|rd|th)?(?![\\d\\p{L}])`, "gu") },
];
/**
 * The text before an anchor that makes it no one-off, matched against the window before it: a validity bound
 * ("ab 1.12.", "bis 31.12.", "starting next week") or a habit ("immer am Montag", "every Monday").
 */
export const ONE_OFF_BOUNDARY =
  /(?<!\p{L})(?:ab|seit|bis|from|until|till|since|starting|effective|as\s+of|immer|stets|jeweils|jede[nrs]?|always|usually|every)(?:\s+(?:dem|den|der|zum|zur|the|on|am))?\s*$/iu;
/**
 * The text after an anchor that makes it the start of a span ("vom 1.12. bis 31.12.", "12 March to 3 April"): a
 * validity, not a one-off, while "Bestellung vom 12.03." stays one. Matched against the window after it.
 */
export const ONE_OFF_SPAN_AFTER = /^\s*(?:bis|until|till|to|through|[-\u2013])\s/iu;
export const ONE_OFF_BOUNDARY_WINDOW = 24;

const sourceOf = (pattern: RegExp): { source: string; flags: string } => ({ source: pattern.source, flags: pattern.flags });

/** Canonical JSON of every pattern source and keyword list of the ruleset (§5.1), in a fixed order. */
export function rulesetCanonicalJson(): string {
  return JSON.stringify({
    ruleset: RULESET,
    secrets: SECRET_PATTERNS.map((p) => ({ id: p.id, ...sourceOf(p.pattern) })),
    jwt: { run: sourceOf(JWT_RUN), prefix: JWT_PREFIX, part_min: JWT_PART_MIN },
    url_credentials: {
      needle: URL_NEEDLE,
      scheme_char: sourceOf(URL_SCHEME_CHAR),
      scheme_letter: sourceOf(URL_SCHEME_LETTER),
      userinfo: sourceOf(URL_USERINFO),
    },
    secret_assignment: {
      segment_end: sourceOf(SECRET_SEGMENT_END),
      stem: sourceOf(SECRET_STEM),
      short: sourceOf(SECRET_SHORT),
      intra_word_dash: sourceOf(INTRA_WORD_DASH),
      key_word: sourceOf(SECRET_KEY_WORD),
      label_end: sourceOf(SECRET_LABEL_END),
      letter_run: sourceOf(LETTER_RUN),
      typo_stems: SECRET_TYPO_STEMS,
      typo_substitute: SECRET_TYPO_SUBSTITUTE,
    },
    secret_value: {
      min: SECRET_VALUE_MIN,
      symbol: sourceOf(SECRET_VALUE_SYMBOL),
      join: sourceOf(SECRET_VALUE_JOIN),
      joins_min: SECRET_VALUE_JOINS_MIN,
      token: sourceOf(SECRET_VALUE_TOKEN),
      attached_operator: sourceOf(SECRET_ATTACHED_OPERATOR),
      word_char: sourceOf(SECRET_WORD_CHAR),
      digit: sourceOf(SECRET_VALUE_DIGIT),
      letter: sourceOf(SECRET_VALUE_LETTER),
    },
    default_ignorable: sourceOf(DEFAULT_IGNORABLE),
    mark: sourceOf(MARK),
    skeleton_steps: SKELETON_STEPS,
    confusables: CONFUSABLES,
    script_word: sourceOf(SCRIPT_WORD),
    confusable_scripts: CONFUSABLE_SCRIPTS.map(sourceOf),
    lookalike_script_letter: sourceOf(LOOKALIKE_SCRIPT_LETTER),
    combining_mark: sourceOf(COMBINING_MARK),
    umlauts: UMLAUTS,
    foreign_letter: sourceOf(FOREIGN_LETTER),
    foreign_latin_letter: sourceOf(FOREIGN_LATIN_LETTER),
    latin_folds: LATIN_FOLDS,
    latin_alt_folds: LATIN_ALT_FOLDS,
    iban: {
      run: sourceOf(IBAN_RUN),
      head: sourceOf(IBAN_HEAD),
      group: IBAN_GROUP,
      bban_min: IBAN_BBAN_MIN,
      bban_max: IBAN_BBAN_MAX,
    },
    digit_run: {
      words: DIGIT_WORDS,
      compounds: DIGIT_COMPOUNDS,
      alnum_run: sourceOf(DIGIT_ALNUM_RUN),
      lookalikes: DIGIT_LOOKALIKES,
      standalone_country: sourceOf(STANDALONE_COUNTRY),
      run_country: sourceOf(RUN_COUNTRY),
      words_min: DIGIT_WORDS_MIN,
      run: sourceOf(DIGIT_RUN),
      country_digits_min: COUNTRY_DIGITS_MIN,
      country_window: COUNTRY_WINDOW,
      window: DIGIT_WINDOW,
      window_min: DIGIT_WINDOW_MIN,
      countries: IBAN_COUNTRIES,
      spaced_letters: sourceOf(SPACED_LETTERS),
      space_run: sourceOf(SPACE_RUN),
    },
    sender_ignored: SENDER_IGNORED_PATTERNS,
    sensitive_ignored: SENSITIVE_IGNORED_PATTERNS,
    pay_bic: sourceOf(PAY_BIC),
    pay_account: sourceOf(PAY_ACCOUNT),
    pay_net: sourceOf(PAY_NET),
    pay_keywords: PAY_KEYWORDS,
    pay_word_starts: PAY_WORD_STARTS,
    pd_email: { local_char: sourceOf(PD_EMAIL_LOCAL_CHAR), domain: sourceOf(PD_EMAIL_DOMAIN) },
    non_ascii_digit: sourceOf(NON_ASCII_DIGIT),
    pd_phone: { ...sourceOf(PD_PHONE), min_digits: PD_PHONE_MIN_DIGITS, date: sourceOf(PD_PHONE_DATE), word: sourceOf(PD_PHONE_WORD), word_window: PD_PHONE_WORD_WINDOW },
    external_near: { segments: EXTERNAL_NEAR_SEGMENTS, mail_lines: EXTERNAL_NEAR_MAIL_LINES, head_kinds: EXTERNAL_NEAR_HEAD_KINDS },
    pd_keywords: PD_KEYWORDS,
    legal_keywords: LEGAL_KEYWORDS,
    price_keywords: PRICE_KEYWORDS,
    access_keywords: ACCESS_KEYWORDS,
    amount: {
      number: sourceOf(AMOUNT_NUMBER),
      multipliers: AMOUNT_MULTIPLIERS,
      after: sourceOf(CURRENCY_AFTER),
      before: sourceOf(CURRENCY_BEFORE),
      window: CURRENCY_WINDOW,
    },
    amount_words: { stems: NUMBER_WORD_STEMS, words: NUMBER_WORDS, currencies: CURRENCY_WORDS, signs: CURRENCY_SIGNS, gap: AMOUNT_WORDS_GAP },
    whole_token_max: WHOLE_TOKEN_MAX,
    keyword_other_words: KEYWORD_OTHER_WORDS,
    source_link_skipped_doubts: SOURCE_LINK_SKIPPED_DOUBTS,
    near_doubts: NEAR_DOUBTS,
    scan_max_chars: SCAN_MAX_CHARS,
    duplicate_coverage: DUPLICATE_COVERAGE,
    one_off: {
      kinds: ONE_OFF_KINDS,
      anchors: ONE_OFF_ANCHORS.map((a) => ({ id: a.id, ...sourceOf(a.pattern) })),
      boundary: sourceOf(ONE_OFF_BOUNDARY),
      span_after: sourceOf(ONE_OFF_SPAN_AFTER),
      boundary_window: ONE_OFF_BOUNDARY_WINDOW,
    },
  });
}
