/**
 * Where the text doubts of a proposal stand (D466): a measurement of the approval rerun, never part of the classification.
 * It reads the texts `classifyFacts` reads, in the same forms, and decides nothing: for the doubts of script, marks and
 * digit forms the code point the rule read and whether it stands in P, in the window N or in S outside N; for `digit-run`
 * only the place and the window. Code points, places and counts only, never text.
 */

import type { ProposalRequest } from "../../domain/proposal-schemas.js";
import { proposalTexts, type ScanText } from "../../domain/kinds/proposal-texts.js";
import { boundCombining } from "../../security/combining.js";
import { SPEAKER_LABEL, type SourceFacts } from "./classify.js";
import { hasDigitRun } from "./digits.js";
import {
  CONFUSABLE_SCRIPTS,
  FOREIGN_LETTER,
  LOOKALIKE_SCRIPT_LETTER,
  matchesOf,
  NEAR_DOUBTS,
  NON_ASCII_DIGIT,
  SCAN_MAX_CHARS,
  SCRIPT_WORD,
  skeleton,
  SOURCE_LINK_SKIPPED_DOUBTS,
} from "./ruleset.js";

/** The doubts whose sites name a code point (§5.1). */
export const SCRIPT_DOUBTS = ["non-ascii-digits", "mixed-script", "combining-mark", "foreign-letter"] as const;
export type ScriptDoubt = (typeof SCRIPT_DOUBTS)[number];

/** P: a field of the proposal; N: the window around the quote; S: the source outside N, or all of it where N is missing. */
export type DoubtPlace = "P" | "N" | "S";

/**
 * What the source's window was: `window` found, `no-window` (the quote stands nowhere or the search ran out, so all of S
 * counts), `one-line` (a mail without a line break, so N is the whole mail), `not-read` (an internal sender or a manual
 * source: S raises no doubt).
 */
export type SourceWindow = "window" | "no-window" | "one-line" | "not-read";

export interface ScriptSite {
  doubt: ScriptDoubt;
  codePoint: number;
  place: DoubtPlace;
}

export interface DigitSite {
  place: DoubtPlace;
  window: SourceWindow;
}

export interface DoubtSites {
  script: ScriptSite[];
  digit: DigitSite[];
}

/** Code points named per page of the rerun; any further one counts as `other`, so the answer stays small. */
export const MAX_SITE_CODE_POINTS = 200;

/** The form `findingsFor` scans: cut, with long runs of marks bounded. */
const scanned = (text: string): string => boundCombining(text.slice(0, SCAN_MAX_CHARS));

const MARK_AFTER = /[\p{L}\p{N}](\p{M})/u;

/** The code points one text raises each script doubt with, as `textDoubts` reads them (NFKC, or the skeleton). */
function scriptCodePoints(text: string): [ScriptDoubt, number][] {
  const nfkc = text.normalize("NFKC");
  const found: [ScriptDoubt, string][] = [
    ...matchesOf(NON_ASCII_DIGIT, nfkc).map((m): [ScriptDoubt, string] => ["non-ascii-digits", m[0]]),
    ...(LOOKALIKE_SCRIPT_LETTER.test(nfkc) ? mixedScriptLetters(nfkc) : []).map((ch): [ScriptDoubt, string] => ["mixed-script", ch]),
    ...matchesOf(MARK_AFTER, nfkc).map((m): [ScriptDoubt, string] => ["combining-mark", m[1] ?? ""]),
    ...matchesOf(FOREIGN_LETTER, skeleton(text)).map((m): [ScriptDoubt, string] => ["foreign-letter", m[0]]),
  ];
  return found.map(([doubt, ch]) => [doubt, ch.codePointAt(0) ?? 0]);
}

/** The letters of a look-alike script other than Latin in every word with letters of two such scripts. */
function mixedScriptLetters(nfkc: string): string[] {
  return matchesOf(SCRIPT_WORD, nfkc)
    .filter((m) => CONFUSABLE_SCRIPTS.filter((script) => script.test(m[0])).length > 1)
    .flatMap((m) => matchesOf(LOOKALIKE_SCRIPT_LETTER, m[0]).map((letter) => letter[0]));
}

const NONE = (): readonly string[] => [];

/** Per `doubt code point`, how often the texts hold it. */
function codePointCounts(texts: readonly ScanText[], skipped: (field: string) => readonly string[] = NONE): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { field, text } of texts) {
    for (const [doubt, codePoint] of scriptCodePoints(scanned(text))) {
      if (skipped(field).includes(doubt)) continue;
      const key = `${doubt} ${String(codePoint)}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

const siteOf = (key: string, place: DoubtPlace): ScriptSite => {
  const [doubt, codePoint] = key.split(" ");
  return { doubt: doubt as ScriptDoubt, codePoint: Number(codePoint), place };
};

/**
 * S's script sites. Without N every occurrence counts as S. With N, a doubt of `NEAR_DOUBTS` counts only what N holds;
 * any other doubt reads all of S, so its occurrences in S count as N as far as N holds them too and as S beyond that
 * (N is cut from S, but a meeting's N may hold segments S does not, which raise nothing).
 */
function sourceScriptSites(texts: readonly ScanText[], near: readonly ScanText[] | undefined): ScriptSite[] {
  const inS = codePointCounts(texts);
  if (near === undefined) return [...inS.keys()].map((key) => siteOf(key, "S"));
  const inN = codePointCounts(near);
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

const raisesDigitRun = (text: string): boolean => hasDigitRun(skeleton(scanned(text)));

function windowOf(source: SourceFacts, external: boolean): SourceWindow {
  if (!external || source.texts.length === 0) return "not-read";
  if (source.near === undefined) return "no-window";
  return source.texts.some((t) => t.field === "excerpt" && !/\r?\n/u.test(t.text)) ? "one-line" : "window";
}

/**
 * The sites of the text doubts of `request` against its source, read as `classifyFacts` reads them: every P field (the
 * stored link without the doubts it skips), and for an external sender S without its speaker labels, `NEAR_DOUBTS` from
 * N where there is one. `external` is the sender of the classification the sites explain.
 */
export function doubtSites(request: ProposalRequest, source: SourceFacts, external: boolean): DoubtSites {
  const storedLink = request.source.link !== null && request.source.link === source.link;
  const skipped = (field: string): readonly string[] => (storedLink && field === "link" ? SOURCE_LINK_SKIPPED_DOUBTS : []);
  const pTexts = proposalTexts(request);
  const sTexts = source.texts.filter((t) => t.field !== SPEAKER_LABEL);
  const script = [...codePointCounts(pTexts, skipped).keys()].map((key) => siteOf(key, "P"));
  if (external) script.push(...sourceScriptSites(sTexts, source.near));
  const window = windowOf(source, external);
  const digit: DigitSite[] = [];
  if (pTexts.some((t) => !skipped(t.field).includes("digit-run") && raisesDigitRun(t.text))) digit.push({ place: "P", window });
  if (external && source.near?.some((t) => raisesDigitRun(t.text)) === true) digit.push({ place: "N", window });
  if (external && source.near === undefined && sTexts.some((t) => raisesDigitRun(t.text))) digit.push({ place: "S", window });
  return { script, digit };
}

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

const hex = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * The keys one proposal counts under, each once: `<doubt>|U+XXXX|<script>|<source kind>|<place>`, a code point beyond
 * `MAX_SITE_CODE_POINTS` of the page (`named`, kept by the caller) as `<doubt>|other|<source kind>|<place>`, and
 * `digit-run|<source kind>|<place>|<window>`. Only the doubts the counted classification raises.
 */
export function siteKeys(sites: DoubtSites, kind: string, raised: ReadonlySet<string>, named: Set<number>): string[] {
  const keys = new Set<string>();
  for (const site of sites.script) {
    if (!raised.has(site.doubt)) continue;
    if (!named.has(site.codePoint) && named.size < MAX_SITE_CODE_POINTS) named.add(site.codePoint);
    const point = named.has(site.codePoint) ? `${hex(site.codePoint)}|${scriptOf(site.codePoint)}` : "other";
    keys.add(`${site.doubt}|${point}|${kind}|${site.place}`);
  }
  if (raised.has("digit-run")) for (const site of sites.digit) keys.add(`digit-run|${kind}|${site.place}|${site.window}`);
  return [...keys];
}
