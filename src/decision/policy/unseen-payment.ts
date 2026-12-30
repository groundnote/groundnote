import type { ApprovalConfig } from "../../config/approval.js";
import type { ScanText } from "../../domain/kinds/proposal-texts.js";
import { boundCombining } from "../../security/combining.js";
import { matchesOf, SCAN_MAX_CHARS } from "../../text/scan.js";
import { skeleton } from "../../text/skeleton.js";
import { amountThreshold, keywordsIn, moneyPatterns } from "./classify.js";
import { ibanPatterns } from "./iban.js";
import { foldLatin, IBAN_COUNTRIES, PAY_ACCOUNT, PD_PHONE_DATE } from "./ruleset.js";

/*
 * Payment data in what a front end does not show of a statement (architecture.md §17.6a). Not part of the ruleset: it
 * classifies nothing, it only sends an ask to the approval page. The patterns run over short stored fields, and every
 * quantifier next to another is bounded.
 */

const shapedOf = (text: string): string => skeleton(boundCombining(text.slice(0, SCAN_MAX_CHARS)));

const ASCII = /^[\x20-\x7e]*$/;
/** Whether the ASCII letters of a word may differ in case and still name the same place: a domain or mail address, no path. */
const CASELESS = /^[^/?#]*[.@][^/?#]*$/;
const OUTER = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}/#=]+$/gu;

const SCHEME = /\p{L}[\p{L}\p{N}+.-]{1,20}:\/\/\S/u;
/** The last label of a domain, also that of a mail address, and what follows it: nothing, or a port, path, query or fragment. */
const DOMAIN = /[\p{L}\p{N}]\.(xn--[a-z0-9-]{2,59}|\p{L}{2,24})(?=$|[^\p{L}\p{N}.-]|\.(?:$|[^\p{L}\p{N}]))/giu;
/** Endings of files, and of abbreviations and names written without a space (`inkl.MwSt`, `z.Hd.`, `Node.js`); none is a top-level domain. */
const NO_TLD: ReadonlySet<string> = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "xml", "json", "html", "htm", "jpg", "jpeg", "png", "gif", "tif", "tiff", "heic", "msg", "eml",
  "mwst", "ust", "hd", "js", "ts",
]);
/** `14.Dezember`, `2.Rate`, and the legal form `Co.KG`, written without a space. */
const NO_DOMAIN = /^\d{1,2}\.\p{L}+$|(?:^|&)co\.kg$/iu;
/** A run this long with letters and digits is an address of a wallet or a like key, no word. */
const KEY_RUN = /[A-Za-z0-9]{20,}/g;

function namesDomain(word: string): boolean {
  if (NO_DOMAIN.test(word)) return false;
  return matchesOf(DOMAIN, word).some((m) => m.index + m[0].length < word.length || !NO_TLD.has((m[1] ?? "").toLowerCase()));
}

const isPlace = (word: string): boolean =>
  SCHEME.test(word) || namesDomain(word) || matchesOf(KEY_RUN, word).some(([run]) => /[0-9]/.test(run) && /[A-Za-z]/.test(run));

/** The words of a text as written, without the punctuation around them. */
const wordsOf = (text: string): string[] => text.split(/\s+/u).map((word) => word.replace(OUTER, "")).filter((word) => word !== "");
/** What two spellings of one place share; letters of other scripts stay apart, so a look-alike is another place. */
const placeKey = (word: string): string => (ASCII.test(word) && CASELESS.test(word) ? word.toLowerCase() : word);

/** Below this a number is one of a year, a month or an amount. */
const NUMBER_DIGITS = 6;
/** Digits with up to three characters between two of them that are neither letter nor digit, as in `PAY_ACCOUNT`. */
const DIGIT_GROUP = /\d(?:[^\p{L}\p{N}\n]{0,3}\d)*/gu;
/** A month, a week or two years with a year: `2026-12`, `51/2026`, `2025/26`, `2025 2026`. */
const PERIOD = /(?<!\d)(?:(?:19|20)\d\d(?:\s?[-/.–]\s?|\s)(?:(?:19|20)\d\d|\d\d)|(?:0?[1-9]|[1-4]\d|5[0-3])(?:\s?[-/.]\s?|\s)(?:19|20)\d\d)(?!\d)/gu;
const YEAR = /(?<!\d)(?:19|20)\d\d(?!\d)/g;
/** A day with spaces or as a span, which `PD_PHONE_DATE` does not know: `14. 10. 2026`, `14.-16.10.2026`, `1.10.-5.10.2026`. */
const DAYS = /(?<!\d)(?:(?:0?[1-9]|[12]\d|3[01])\.(?:\s?(?:0?[1-9]|1[0-2])\.)?\s?[-–]\s?)?(?:0?[1-9]|[12]\d|3[01])\.\s?(?:0?[1-9]|1[0-2])\.\s?(?:19|20)\d\d(?!\d)/gu;
const DATE_FORMS = [PD_PHONE_DATE, DAYS, PERIOD, YEAR];

/** Without days, times and periods, which are no number to pay to. */
const undated = (shaped: string): string => shaped.replace(PD_PHONE_DATE, " ").replace(PERIOD, " ");
const digitsIn = (run: string): string => run.replace(/\D/gu, "");

/** The runs of digits of a text that are no date; one is a date only with every digit in a date form, as in r10: `5320 2013 00` is none (S19). */
function numbersOf(shaped: string): string[] {
  const inDate = new Uint8Array(shaped.length);
  for (const form of DATE_FORMS) for (const date of matchesOf(form, shaped)) inDate.fill(1, date.index, date.index + date[0].length);
  return matchesOf(DIGIT_GROUP, shaped).filter((m) => !matchesOf(/\d/g, m[0]).every((digit) => inDate[m.index + digit.index] === 1)).map((m) => m[0]);
}

/** Whether a person who sees `run` sees the number: as whole groups of it, also beside a date, but as no part of a group. */
function shows(run: string, digits: string): boolean {
  const all = digitsIn(run);
  const edges = new Set([0]);
  let read = 0;
  for (const group of run.match(/\d+/g) ?? []) edges.add((read += group.length));
  for (let i = all.indexOf(digits); i >= 0; i = all.indexOf(digits, i + 1)) if (edges.has(i) && edges.has(i + digits.length)) return true;
  return false;
}

/**
 * Words about money beside `pay-kw`, on the skeleton (`ue` for `ü`), so the ruleset stays as it is (S18). Each says where a
 * word of it may begin or end, so `Anzahl`, `erzählen`, `vermieten`, `Beitrag` and `Postleitzahl` are none.
 */
const MONEY_WORD = new RegExp(
  [
    "bezahl",
    "(?<!\\p{L})(?:ab|an|aus|ein|nach|vor|voraus|zu|zurueck)?(?:ge|zu)?zahl(?:en?|t|te|ten|st)(?!\\p{L})",
    "geld(?:e?s|ern?)?(?!\\p{L})|(?<!\\p{L})geld",
    "(?<!ver)miete(?!\\p{L})|(?<!\\p{L})miet(?:en(?!\\p{L})|zins|preis|kosten|kaution)",
    "gebuehr(?:en(?!d)|(?!\\p{L}))",
    "honorar(?!y)",
    "betrag(?:e?s|(?!\\p{L}))|betraegen?(?!\\p{L})",
    "bankleitzahl",
    "empfaenger",
    "kreditkarte",
    "(?<!\\p{L})(?:transfer(?:s|red|ring|ier\\p{L}*)?|refund(?:s|ed|ing|able)?)(?!\\p{L})",
  ].join("|"),
  "iu",
);
const aboutMoney = (shaped: string): boolean => keywordsIn(shaped).includes("pay-kw") || MONEY_WORD.test(shaped) || MONEY_WORD.test(foldLatin(shaped));

const BIC_WORD = /(?<![\p{L}\p{N}])(?:bic|swift)(?![\p{L}\p{N}])/iu;
const BIC_CODE = /^[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/;
const IBAN_START = new RegExp(`(?<![A-Za-z0-9])(?:${IBAN_COUNTRIES.join("|")})[0-9]{2}`, "i");

/** An account cut into several texts, in the order they are stored; only what no single text can be taken for. */
function namesSplitAccount(shaped: readonly string[]): boolean {
  const joined = shaped.filter((text) => /[0-9]/.test(text)).join(" ");
  // By its check digits alone: groups of four would take `KW51 2026 0815 4711` for one.
  if (IBAN_START.test(joined) && ibanPatterns(joined).includes("pay-iban")) return true;
  return PAY_ACCOUNT.test(undated(shaped.join(" ")).replace(YEAR, " "));
}

/**
 * Whether the unseen texts of one version hold payment data, read as the classification reads them (§5.3): in one text an
 * account or an amount from the threshold of the class on; over all of them an account cut into pieces, or a place money
 * may go to (a number, mail address, domain, link or wallet) while any text of the version, seen or not, has a word about
 * money (`pay-kw` or {@link MONEY_WORD}). A place the person sees whole in the statement or its quote (`seen`) is none, and neither is the word
 * alone: it tells nobody where to pay or how much.
 */
export function namesPayment(unseen: readonly ScanText[], seen: readonly string[], approval: ApprovalConfig | undefined): boolean {
  const threshold = amountThreshold(approval);
  const texts = unseen.map(({ text }) => ({ text, shaped: shapedOf(text) }));
  if (texts.some(({ shaped }) => moneyPatterns(shaped, threshold).some((id) => id !== "price-amount"))) return true;

  const seenWords = new Set(seen.flatMap(wordsOf).map(placeKey));
  const shown = seen.map(shapedOf);
  const hidden = texts.filter(({ text }) => !wordsOf(text).every((word) => seenWords.has(placeKey(word))) || !/[0-9]/.test(text));
  if (namesSplitAccount(hidden.map(({ shaped }) => shaped))) return true;

  const all = [...texts.map(({ shaped }) => shaped), ...shown];
  const words = texts.flatMap(({ text }) => wordsOf(text)).filter((word) => !seenWords.has(placeKey(word)));
  if (words.some((word) => BIC_CODE.test(shapedOf(word))) && all.some((shaped) => BIC_WORD.test(shaped))) return true;
  const seenNumbers = shown.flatMap(numbersOf);
  const numbers = texts.flatMap(({ shaped }) => numbersOf(shaped)).map(digitsIn).filter((digits) => digits.length >= NUMBER_DIGITS);
  const goesSomewhere = numbers.some((digits) => !seenNumbers.some((run) => shows(run, digits))) || words.some((word) => isPlace(shapedOf(word)));
  return goesSomewhere && all.some(aboutMoney);
}
