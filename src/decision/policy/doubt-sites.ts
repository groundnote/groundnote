/**
 * Where the text doubts of a proposal stand (D466): a measurement of the approval rerun, never part of the classification.
 * It reads the texts `classifyFacts` read, in the same forms, and decides nothing: for the doubts of script, marks and
 * digit forms the code point the rule read (only for Latin, Common, Inherited and the look-alike scripts; any other
 * script by its name alone) and whether it stands in P, in the window N or in S outside N; for `digit-run` only the place
 * and the window, and since D474 the fields, the rules of §5.3b that fire and whether the r18 candidate would still raise
 * it. Code points, script names, places, field names and counts only, never text.
 */

import { createHash } from "node:crypto";
import type { ProposalRequest } from "../../domain/proposal-schemas.js";
import { proposalTexts, type ScanText } from "../../domain/kinds/proposal-texts.js";
import { boundCombining } from "../../security/combining.js";
import { SPEAKER_LABEL, type SourceFacts } from "./classify.js";
import { digitRunTriggers, hasCandidateDigitRun, type DigitRunTrigger } from "./digits.js";
import {
  CONFUSABLE_SCRIPTS,
  FOREIGN_LATIN_DOUBT,
  FOREIGN_LATIN_LETTER,
  FOREIGN_LETTER,
  LOOKALIKE_SCRIPT_LETTER,
  NEAR_DOUBTS,
  NON_ASCII_DIGIT,
  SCAN_MAX_CHARS,
  SCRIPT_WORD,
  skeleton,
  SOURCE_LINK_SKIPPED_DOUBTS,
} from "./ruleset.js";

/** The doubts whose sites name a code point or a script (§5.1). */
export const SCRIPT_DOUBTS = ["non-ascii-digits", "mixed-script", "combining-mark", "foreign-letter"] as const;
export type ScriptDoubt = (typeof SCRIPT_DOUBTS)[number];

/** What the counter keeps apart: a Latin `foreign-letter` counts in S only inside N where there is one (r17). */
type CountedDoubt = ScriptDoubt | typeof FOREIGN_LATIN_DOUBT;

/** P: a field of the proposal; N: the window around the quote; S: the source outside N, or all of it where N is missing. */
export type DoubtPlace = "P" | "N" | "S";

/**
 * What the source's window was, as `mailNear` and `nearOf` built it: `window` found, `no-window` (the quote stands
 * nowhere or the search ran out, so all of S counts), `one-line` (the quote stands in a mail text or attachment without a
 * line break, so N holds that whole text), `not-read` (an internal sender or a manual source: S raises no doubt).
 */
export type SourceWindow = "window" | "no-window" | "one-line" | "not-read";

/** What a script site names: a code point of a named script, any other script by its name, or `other` beyond the bound. */
export type SiteChar = { codePoint: number } | { script: string } | "other";

export interface ScriptSite {
  doubt: ScriptDoubt;
  char: SiteChar;
  place: DoubtPlace;
}

/**
 * A text that raises `digit-run` (D474): its field (`attachment:<n>` as `attachment`), the rules of §5.3b that fire on it,
 * and whether it still raises `digit-run` under the r18 candidate, which is measured and never applied.
 */
export interface DigitText {
  field: string;
  triggers: readonly DigitRunTrigger[];
  candidate: boolean;
}

export interface DigitSite {
  place: DoubtPlace;
  window: SourceWindow;
  texts: DigitText[];
}

export interface DoubtSites {
  script: ScriptSite[];
  digit: DigitSite[];
}

/** Code points named per page of the rerun; any further one counts as `other`, so the answer stays small. */
export const MAX_SITE_CODE_POINTS = 200;

const NON_ASCII_DIGITS = new RegExp(NON_ASCII_DIGIT.source, "gu");
const FOREIGN_LETTERS = new RegExp(FOREIGN_LETTER.source, "gu");
const LOOKALIKE_LETTERS = new RegExp(LOOKALIKE_SCRIPT_LETTER.source, "gu");
const MARK_AFTER = /[\p{L}\p{N}](\p{M})/gu;

/**
 * What one scanned text yields for the sites: per `<doubt> <what>` its count, `<what>` being a code point of a named script
 * (in decimal, at most `MAX_SITE_CODE_POINTS` a text), the name of any other script, or `other`; and whether it raises
 * `digit-run`. At most about 200 code points, the scripts and four `other` a text, whatever its length (#436 S4/R7).
 */
interface TextSites {
  codePoints: ReadonlyMap<string, number>;
  /** The rules of §5.3b that fire on the text, empty where it raises no `digit-run` (D474). */
  digitTriggers: readonly DigitRunTrigger[];
  /** Whether it still raises `digit-run` under the r18 candidate of D474; read only where `r17` raises it. */
  candidateDigitRun: boolean;
}

/** Counts the characters of one text by what a site names of them, the named code points bounded. */
class TextCounter {
  readonly counts = new Map<string, number>();
  private readonly named = new Set<number>();
  /** Per code point seen, the name of its script where a site names the script alone, null where it names the code point. */
  private readonly scripts = new Map<number, string | null>();

  add(doubt: CountedDoubt, ch: string): void {
    const codePoint = ch.codePointAt(0) ?? 0;
    let script = this.scripts.get(codePoint);
    if (script === undefined) {
      script = namesCodePoint(codePoint) ? null : scriptOf(codePoint);
      this.scripts.set(codePoint, script);
    }
    if (script === null && !this.named.has(codePoint) && this.named.size < MAX_SITE_CODE_POINTS) this.named.add(codePoint);
    const what = script ?? (this.named.has(codePoint) ? String(codePoint) : "other");
    const key = `${doubt} ${what}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }
}

/** One text as `textDoubts` reads it (NFKC, or the skeleton), counted over the matches without collecting them. */
function textSites(text: string): TextSites {
  const nfkc = text.normalize("NFKC");
  const shaped = skeleton(text);
  const counter = new TextCounter();
  for (const m of nfkc.matchAll(NON_ASCII_DIGITS)) counter.add("non-ascii-digits", m[0]);
  if (LOOKALIKE_SCRIPT_LETTER.test(nfkc)) {
    for (const word of nfkc.matchAll(SCRIPT_WORD)) {
      if (CONFUSABLE_SCRIPTS.filter((script) => script.test(word[0])).length < 2) continue;
      for (const letter of word[0].matchAll(LOOKALIKE_LETTERS)) counter.add("mixed-script", letter[0]);
    }
  }
  for (const m of nfkc.matchAll(MARK_AFTER)) counter.add("combining-mark", m[1] ?? "");
  for (const m of shaped.matchAll(FOREIGN_LETTERS)) counter.add(FOREIGN_LATIN_LETTER.test(m[0]) ? FOREIGN_LATIN_DOUBT : "foreign-letter", m[0]);
  const digitTriggers = digitRunTriggers(shaped);
  return { codePoints: counter.counts, digitTriggers, candidateDigitRun: digitTriggers.length > 0 && hasCandidateDigitRun(shaped) };
}

/**
 * Texts the memo of a page holds. A page reads at most 200 proposals, each a handful of texts, and a source's texts are
 * one entry for all its proposals; an entry holds at most about 550 counts (200 code points, the scripts per doubt, four
 * `other`), so the memo stays below about 60 MB even for texts built to fill it.
 */
export const SITE_MEMO_ENTRIES = 1024;

/**
 * The sites of each text read once per page: a page reads up to 200 proposals, often many of one source whose texts run
 * to 200 000 characters each (security review of #436, S1). Keyed by the hash of the scanned text, holds counts only,
 * least recently used out beyond `SITE_MEMO_ENTRIES` (S4/R7), and lives as long as the page.
 */
export class SiteMemo {
  /** Least recently used first: a `Map` iterates in insertion order. */
  private readonly known = new Map<string, TextSites>();

  get size(): number {
    return this.known.size;
  }

  of(text: string): TextSites {
    const cut = boundCombining(text.slice(0, SCAN_MAX_CHARS));
    // UTF-16, not UTF-8: UTF-8 would give a lone surrogate the hash of U+FFFD.
    const key = createHash("sha256").update(cut, "utf16le").digest("hex");
    const held = this.known.get(key);
    if (held !== undefined) {
      this.known.delete(key);
      this.known.set(key, held);
      return held;
    }
    const found = textSites(cut);
    this.known.set(key, found);
    for (const oldest of this.known.keys()) {
      if (this.known.size <= SITE_MEMO_ENTRIES) break;
      this.known.delete(oldest);
    }
    return found;
  }
}

/** Per `<doubt> <what>`, how often the texts hold it. */
function codePointCounts(texts: readonly ScanText[], memo: SiteMemo, skipped: (field: string) => readonly string[] = () => []): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { field, text } of texts) {
    for (const [key, n] of memo.of(text).codePoints) {
      if (skipped(field).includes(key.split(" ")[0] ?? "")) continue;
      counts.set(key, (counts.get(key) ?? 0) + n);
    }
  }
  return counts;
}

const siteOf = (key: string, place: DoubtPlace): ScriptSite => {
  const [doubt = "", what = ""] = key.split(" ");
  const char: SiteChar = what === "other" ? "other" : /^\d+$/u.test(what) ? { codePoint: Number(what) } : { script: what };
  return { doubt: (doubt === FOREIGN_LATIN_DOUBT ? "foreign-letter" : doubt) as ScriptDoubt, char, place };
};

/**
 * S's script sites. Without N every occurrence counts as S. A doubt of `NEAR_DOUBTS` (a Latin `foreign-letter`, r17) is
 * read on N alone, so only what N holds counts, as N. Any other script doubt reads all of S, so its occurrences in S count
 * as N as far as N holds them too and as S beyond that; N is not always cut from S (a meeting's N holds the wide window,
 * S only the core), and what stands only in N raises nothing for it and counts nowhere.
 */
function sourceScriptSites(texts: readonly ScanText[], near: readonly ScanText[] | undefined, memo: SiteMemo): ScriptSite[] {
  const inS = codePointCounts(texts, memo);
  if (near === undefined) return [...inS.keys()].map((key) => siteOf(key, "S"));
  const inN = codePointCounts(near, memo);
  const sites: ScriptSite[] = [];
  for (const key of new Set([...inS.keys(), ...inN.keys()])) {
    const nearOnly = NEAR_DOUBTS.includes(key.split(" ")[0] ?? "");
    const inside = nearOnly ? (inN.get(key) ?? 0) : Math.min(inS.get(key) ?? 0, inN.get(key) ?? 0);
    const outside = nearOnly ? 0 : (inS.get(key) ?? 0) - inside;
    if (inside > 0) sites.push(siteOf(key, "N"));
    if (outside > 0) sites.push(siteOf(key, "S"));
  }
  return sites;
}

/** A mail text or attachment `mailNear` cut by lines. */
const cutByLines = (field: string): boolean => field === "excerpt" || field.startsWith("attachment:");

function windowOf(source: SourceFacts, external: boolean): SourceWindow {
  if (!external || source.texts.length === 0) return "not-read";
  if (source.near === undefined) return "no-window";
  // A window of a text without a line break is that whole text: `nearText` joins the lines of a window with spaces.
  const windows = new Set(source.near.filter((t) => t.field === "near").map((t) => t.text));
  return source.texts.some((t) => cutByLines(t.field) && !/\r?\n/u.test(t.text) && windows.has(t.text)) ? "one-line" : "window";
}

/**
 * The sites of the text doubts of `request` against its source, read as `classifyFacts` read them: every P field (the
 * stored link without the doubts it skips), and for an external sender S without its speaker labels, `digit-run` from N
 * where there is one. `external` is the sender of the classification the sites explain.
 */
export function doubtSites(request: ProposalRequest, source: SourceFacts, external: boolean, memo: SiteMemo = new SiteMemo()): DoubtSites {
  const storedLink = request.source.link !== null && request.source.link === source.link;
  const skipped = (field: string): readonly string[] => (storedLink && field === "link" ? SOURCE_LINK_SKIPPED_DOUBTS : []);
  const pTexts = proposalTexts(request);
  const sTexts = source.texts.filter((t) => t.field !== SPEAKER_LABEL);
  const script = [...codePointCounts(pTexts, memo, skipped).keys()].map((key) => siteOf(key, "P"));
  if (external) script.push(...sourceScriptSites(sTexts, source.near, memo));
  const window = windowOf(source, external);
  const digit: DigitSite[] = [];
  const add = (place: DoubtPlace, texts: readonly ScanText[]): void => {
    const raising = digitTexts(texts, memo);
    if (raising.length > 0) digit.push({ place, window, texts: raising });
  };
  add("P", pTexts.filter((t) => !skipped(t.field).includes("digit-run")));
  if (external && source.near !== undefined) add("N", source.near);
  if (external && source.near === undefined) add("S", sTexts);
  return { script, digit };
}

/** The texts that raise `digit-run`, each with its field; an attachment's number is left out, the field is enough. */
function digitTexts(texts: readonly ScanText[], memo: SiteMemo): DigitText[] {
  return texts.flatMap(({ field, text }) => {
    const { digitTriggers, candidateDigitRun } = memo.of(text);
    if (digitTriggers.length === 0) return [];
    return [{ field: digitField(field), triggers: digitTriggers, candidate: candidateDigitRun }];
  });
}

/** The field a `digit-run` site names (D474): a scan's field name, an attachment without its number. */
export const digitField = (field: string): string => (field.startsWith("attachment:") ? "attachment" : field);

/**
 * Unicode `Script` values, the frequent ones first. A code point of a script not listed reads `unlisted`: a newer Unicode
 * version than this list, never a guess.
 */
const SCRIPT_NAMES = [
  "Latin", "Greek", "Cyrillic", "Common", "Inherited", "Han", "Arabic", "Hebrew", "Armenian", "Georgian", "Hiragana", "Katakana", "Hangul", "Thai",
  "Devanagari", "Adlam", "Ahom", "Anatolian_Hieroglyphs", "Avestan", "Balinese", "Bamum", "Bassa_Vah", "Batak", "Bengali", "Bhaiksuki", "Bopomofo",
  "Brahmi", "Braille", "Buginese", "Buhid", "Canadian_Aboriginal", "Carian", "Caucasian_Albanian", "Chakma", "Cham", "Cherokee", "Chorasmian",
  "Coptic", "Cuneiform", "Cypriot", "Cypro_Minoan", "Deseret", "Dives_Akuru", "Dogra", "Duployan", "Egyptian_Hieroglyphs", "Elbasan", "Elymaic",
  "Ethiopic", "Glagolitic", "Gothic", "Grantha", "Gujarati", "Gunjala_Gondi", "Gurmukhi", "Hanifi_Rohingya", "Hanunoo", "Hatran",
  "Imperial_Aramaic", "Inscriptional_Pahlavi", "Inscriptional_Parthian", "Javanese", "Kaithi", "Kannada", "Kawi", "Kayah_Li", "Kharoshthi",
  "Khitan_Small_Script", "Khmer", "Khojki", "Khudawadi", "Lao", "Lepcha", "Limbu", "Linear_A", "Linear_B", "Lisu", "Lycian", "Lydian", "Mahajani",
  "Makasar", "Malayalam", "Mandaic", "Manichaean", "Marchen", "Masaram_Gondi", "Medefaidrin", "Meetei_Mayek", "Mende_Kikakui", "Meroitic_Cursive",
  "Meroitic_Hieroglyphs", "Miao", "Modi", "Mongolian", "Mro", "Multani", "Myanmar", "Nabataean", "Nag_Mundari", "Nandinagari", "New_Tai_Lue", "Newa",
  "Nko", "Nushu", "Nyiakeng_Puachue_Hmong", "Ogham", "Ol_Chiki", "Old_Hungarian", "Old_Italic", "Old_North_Arabian", "Old_Permic", "Old_Persian",
  "Old_Sogdian", "Old_South_Arabian", "Old_Turkic", "Old_Uyghur", "Oriya", "Osage", "Osmanya", "Pahawh_Hmong", "Palmyrene", "Pau_Cin_Hau",
  "Phags_Pa", "Phoenician", "Psalter_Pahlavi", "Rejang", "Runic", "Samaritan", "Saurashtra", "Sharada", "Shavian", "Siddham", "SignWriting",
  "Sinhala", "Sogdian", "Sora_Sompeng", "Soyombo", "Sundanese", "Syloti_Nagri", "Syriac", "Tagalog", "Tagbanwa", "Tai_Le", "Tai_Tham", "Tai_Viet",
  "Takri", "Tamil", "Tangsa", "Tangut", "Telugu", "Thaana", "Tibetan", "Tifinagh", "Tirhuta", "Toto", "Ugaritic", "Vai", "Vithkuqi", "Wancho",
  "Warang_Citi", "Yezidi", "Yi", "Zanabazar_Square", "Unknown",
] as const;
const SCRIPTS = SCRIPT_NAMES.map((name) => [name, new RegExp(`^\\p{Script=${name}}$`, "u")] as const);

/** The Unicode `Script` of a code point. */
export function scriptOf(codePoint: number): string {
  const ch = String.fromCodePoint(codePoint);
  return SCRIPTS.find(([, pattern]) => pattern.test(ch))?.[0] ?? "unlisted";
}

/**
 * The scripts whose code points a site names (#436 R1): Latin, the look-alike scripts of the ruleset, and Common and
 * Inherited (marks, digits, signs). A letter of any other script is named by its script alone, so that the code points
 * of a page spell no text of a language like Chinese, where one character is a word.
 */
const NAMED_POINT_SCRIPTS: readonly RegExp[] = [...CONFUSABLE_SCRIPTS, /\p{Script=Common}/u, /\p{Script=Inherited}/u];
const namesCodePoint = (codePoint: number): boolean => NAMED_POINT_SCRIPTS.some((script) => script.test(String.fromCodePoint(codePoint)));

const hex = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;

/** The part of a key that says what was read: `U+XXXX|<script>`, `other` beyond the bound of a text or the page, or `<script>` alone. */
function pointOf(char: SiteChar, named: Set<number>): string {
  if (char === "other") return "other";
  if ("script" in char) return char.script;
  const { codePoint } = char;
  if (!named.has(codePoint) && named.size < MAX_SITE_CODE_POINTS) named.add(codePoint);
  return named.has(codePoint) ? `${hex(codePoint)}|${scriptOf(codePoint)}` : "other";
}

/**
 * The keys one proposal counts under, each once, for the doubts the counted classification raises:
 * `<doubt>|U+XXXX|<script>|<source kind>|<place>` for a code point of a named script, beyond `MAX_SITE_CODE_POINTS` of
 * the page (`named`, kept by the caller) `<doubt>|other|<source kind>|<place>`, `<doubt>|<script>|<source kind>|<place>`
 * for any other script, and `digit-run|<source kind>|<place>|<window>`.
 */
export function siteKeys(sites: DoubtSites, kind: string, raised: ReadonlySet<string>, named: Set<number>): string[] {
  const keys = new Set<string>();
  for (const site of sites.script) if (raised.has(site.doubt)) keys.add(`${site.doubt}|${pointOf(site.char, named)}|${kind}|${site.place}`);
  if (raised.has("digit-run")) for (const site of sites.digit) keys.add(`digit-run|${kind}|${site.place}|${site.window}`);
  return [...keys];
}
