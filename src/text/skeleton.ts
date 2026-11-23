/**
 * The folding every look-alike check reads, shared by the approval policy and the entity names.
 * Imports nothing of the project. The tables and `SKELETON_STEPS` are part of the ruleset (`r9`):
 * `rulesetCanonicalJson()` in src/decision/policy/ruleset.ts hashes them, so a change here is a change of the ruleset.
 */

/**
 * §5.1 confusables: Cyrillic and Greek letters that look like a Latin letter, mapped to it (the
 * letter part of the UTS #39 skeleton for these scripts). Digits are not folded, so an IBAN keeps
 * its digits; a look-alike inside a Latin word is also the doubt `mixed-script`.
 */
export const CONFUSABLES: Readonly<Record<string, string>> = {
  // Cyrillic capitals
  "\u0405": "S", "\u0406": "I", "\u0408": "J", "\u0410": "A", "\u0412": "B", "\u0415": "E", "\u041a": "K",
  "\u041c": "M", "\u041d": "H", "\u041e": "O", "\u0420": "P", "\u0421": "C", "\u0422": "T", "\u0423": "Y",
  "\u0425": "X", "\u04ae": "Y", "\u04c0": "I", "\u051a": "Q", "\u051c": "W",
  // Cyrillic small letters
  "\u0430": "a", "\u0435": "e", "\u043e": "o", "\u0440": "p", "\u0441": "c", "\u0443": "y", "\u0445": "x",
  "\u0455": "s", "\u0456": "i", "\u0458": "j", "\u04bb": "h", "\u04af": "y", "\u04cf": "l", "\u0501": "d",
  "\u051b": "q", "\u051d": "w",
  // Greek capitals
  "\u0391": "A", "\u0392": "B", "\u0395": "E", "\u0396": "Z", "\u0397": "H", "\u0399": "I", "\u039a": "K",
  "\u039c": "M", "\u039d": "N", "\u039f": "O", "\u03a1": "P", "\u03a4": "T", "\u03a5": "Y", "\u03a7": "X",
  // Greek small letters
  "\u03b1": "a", "\u03b3": "y", "\u03b9": "i", "\u03bd": "v", "\u03bf": "o", "\u03c1": "p", "\u03c5": "u",
  "\u03c7": "x",
};
const CONFUSABLE_CHAR = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "gu");

const isSmall = ([letter]: readonly [string, string]): boolean => letter === letter.toLowerCase();
const confusablePairs = Object.entries(CONFUSABLES);

/**
 * The table of names, which are compared lowercase: `CONFUSABLES` with both sides lowercase, so that
 * `ИВАН` and `Иван` read alike. Where a capital and its small letter disagree the small letter wins
 * (`ν→v` over `Ν→n`, `υ→u` over `Υ→y`): such a name goes to a person anyway (`hasUnusualCharacter`), so
 * the side taken only decides which spelling it is a duplicate of. Not part of the ruleset.
 */
const LOWER_CONFUSABLES: Readonly<Record<string, string>> = Object.fromEntries(
  [...confusablePairs.filter((pair) => !isSmall(pair)), ...confusablePairs.filter(isSmall)].map(([letter, latin]) => [letter.toLowerCase(), latin.toLowerCase()]),
);
const LOWER_CONFUSABLE_CHAR = new RegExp(`[${Object.keys(LOWER_CONFUSABLES).join("")}]`, "gu");
const FINAL_SIGMA = /\u03c2/gu;

/** German letters transliterated before the marks are removed, so `ü` stays `ue`, not `u`. */
export const UMLAUTS: Readonly<Record<string, string>> = {
  ä: "ae", ö: "oe", ü: "ue", Ä: "Ae", Ö: "Oe", Ü: "Ue", ß: "ss", ẞ: "SS",
};
const UMLAUT = new RegExp(`[${Object.keys(UMLAUTS).join("")}]`, "gu");
export const MARK = /\p{M}+/gu;
/** Unicode `Default_Ignorable_Code_Point`: invisible, so the skeleton drops them (`Pass\u00adwort` → `Passwort`). */
export const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}+/gu;

/**
 * The format characters (bidi controls, zero-width characters, soft hyphen, word joiner, invisible operators,
 * interlinear annotation, language tags, the BOM) and the rest of the default-ignorable code points, such as
 * Hangul fillers. They change how a name reads or looks without showing themselves. Variation selectors stay:
 * they only pick a glyph, as in an emoji. No part of the ruleset; this is what the names of the graph and the
 * labels of a source refuse. Prose keeps them: a joiner is part of a word there.
 */
export const INVISIBLE_FORMAT = /(?![\ufe00-\ufe0f\u{e0100}-\u{e01ef}])[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
/** For `replace` only: a global expression keeps its `lastIndex` between `test` calls. */
export const INVISIBLE_FORMATS = new RegExp(INVISIBLE_FORMAT.source, "gu");

/** One step of `skeleton()`, named so that the ruleset hashes the order (`SKELETON_STEPS`). */
export type SkeletonStep = "drop-ignorable" | "nfkc" | "nfd" | "fold-confusables" | "nfc" | "transliterate-umlauts" | "drop-marks";

const SKELETON_STEP: Readonly<Record<SkeletonStep, (text: string) => string>> = {
  "drop-ignorable": (text) => text.replace(DEFAULT_IGNORABLE, ""),
  nfkc: (text) => text.normalize("NFKC"),
  nfd: (text) => text.normalize("NFD"),
  "fold-confusables": (text) => text.replace(CONFUSABLE_CHAR, (ch) => CONFUSABLES[ch] ?? ch),
  nfc: (text) => text.normalize("NFC"),
  "transliterate-umlauts": (text) => text.replace(UMLAUT, (ch) => UMLAUTS[ch] ?? ch),
  "drop-marks": (text) => text.replace(MARK, ""),
};

/**
 * The order of `skeleton()`, part of ruleset `r9`. Decomposed before the table, as `nameSkeleton` does: NFKC leaves a
 * composed look-alike composed (`Ӑ` U+04D0, Greek `Ά`), so the table would miss its base letter and `ӐKIA…` would pass
 * the secret scan. Composed again before the umlauts, so `Ӧ` reads as `Ö` and so `Oe`.
 */
export const SKELETON_STEPS: readonly SkeletonStep[] = ["drop-ignorable", "nfkc", "nfd", "fold-confusables", "nfc", "transliterate-umlauts", "nfd", "drop-marks"];

/**
 * The form every scan reads (§5.1): default-ignorable code points removed (soft hyphen, zero-width
 * characters, joiners, bidi controls …), NFKC, decomposed, the confusables folded to Latin, composed,
 * German umlauts and `ß` transliterated (`ä→ae`, `Ä→Ae`, `ß→ss`), then decomposed with every mark
 * removed, so `É` reads as `E`. A letter left outside ASCII has no Latin base: the doubt
 * `foreign-letter`. Part of ruleset `r9` (`SKELETON_STEPS`).
 */
export function skeleton(text: string): string {
  return SKELETON_STEPS.reduce((shaped, step) => SKELETON_STEP[step](shaped), text);
}

/** The skeleton's steps up to the look-alikes, composed again: umlauts and marks stay, so `Ü` stays `Ü`. */
const LOOKALIKE_STEPS: readonly SkeletonStep[] = ["drop-ignorable", "nfkc", "nfd", "fold-confusables", "nfc"];

/**
 * The text with its look-alikes folded to Latin and its umlauts kept: what the injection detector reads beside NFKC and
 * the skeleton, since a German pattern names `übergeh…` and the skeleton has made it `uebergeh…`.
 */
export function foldLookalikes(text: string): string {
  return LOOKALIKE_STEPS.reduce((shaped, step) => SKELETON_STEP[step](shaped), text);
}

/**
 * Ruleset `r17`: Latin letters that no decomposition gives a base letter, mapped to the base letter they read as (the
 * Latin part of the UTS #39 confusables: `ı ł ø đ ħ ŧ ĸ ŋ ɑ ɡ`, the small capitals `ᴀ ʙ ᴄ …`) or to their usual
 * transliteration (`æ→ae`, `œ→oe`, `ð→d`, `þ→th`). The skeleton keeps them, so `foreign-letter` still sees them; only the
 * injection detector and the keyword scan read them folded besides (`ıgnore`, `Bankverbındung`).
 */
export const LATIN_FOLDS: Readonly<Record<string, string>> = {
  ı: "i", ȷ: "j", ł: "l", Ł: "L", ø: "o", Ø: "O", đ: "d", Đ: "D", ð: "d", Ð: "D", þ: "th", Þ: "Th", æ: "ae", Æ: "Ae", œ: "oe", Œ: "Oe",
  ħ: "h", Ħ: "H", ŧ: "t", Ŧ: "T", ĸ: "k", ŋ: "n", Ŋ: "N", ɑ: "a", Ɑ: "A", ɡ: "g", Ɡ: "G", ɩ: "i", Ɩ: "I", ƒ: "f", Ƒ: "F",
  ə: "e", Ə: "E", ɛ: "e", Ɛ: "E", ɔ: "o", Ɔ: "O",
  // Small capitals, and the capital of the small capital I
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i", "Ɪ": "I",
  "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ꞯ": "q", "ʀ": "r",
  "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
};
const LATIN_FOLD = new RegExp(`[${Object.keys(LATIN_FOLDS).join("")}]`, "gu");

/**
 * The letters of `LATIN_FOLDS` that read as two base letters, mapped to the other one: a stroke `l` passes for a capital
 * `I` (`łgnore`), a dotless or small-capital `i` for an `l` (`ruıes`). The injection detector reads a second form folded
 * with these first, since one fold cannot read both.
 */
export const LATIN_ALT_FOLDS: Readonly<Record<string, string>> = { ł: "i", Ł: "I", ʟ: "i", ı: "l", ɩ: "l", Ɩ: "l", ɪ: "l", Ɪ: "l" };

/** The text with the letters of `LATIN_FOLDS` folded (r17); the same string where it holds none. */
export function foldLatin(text: string): string {
  return text.replace(LATIN_FOLD, (ch) => LATIN_FOLDS[ch] ?? ch);
}

/** The text folded like `foldLatin`, but each letter of `LATIN_ALT_FOLDS` to its other reading. */
export function foldLatinAlt(text: string): string {
  return text.replace(LATIN_FOLD, (ch) => LATIN_ALT_FOLDS[ch] ?? LATIN_FOLDS[ch] ?? ch);
}

/**
 * A character outside ASCII the skeleton leaves and that can pass for Latin, letter or not: Latin itself (`ı`, `ɡ`, small
 * capitals, `ø`, the Roman numeral `ↅ`) and the scripts whose characters copy Latin shapes, Lisu (`ꓲꓖꓠ`, a whole alphabet
 * of Latin capitals), Coptic (`ⲟ`, the symbol `⳥`), Cherokee (`Ꭺ`), Deseret, Armenian (`օ`, the full stop `։`), Canadian
 * Aboriginal syllabics (`ᑕ`, the sign `᙭`), Old Italic (`𐌠`, the numeral `𐌢`) and Runic (`ᛮ`). Read on the skeleton of
 * the whole text, not word by word, since a word holds letters only and these are often not. Greek and Cyrillic are left
 * out: `CONFUSABLES` folds their look-alikes, so what remains of them is their own text (`Счета`, `λογαριασμοί`). A script
 * missing here is a residual risk (threat-model.md, S5).
 */
const IMITATING_CHAR =
  /(?![A-Za-z])[\p{Script=Latin}\p{Script=Lisu}\p{Script=Coptic}\p{Script=Cherokee}\p{Script=Deseret}\p{Script=Armenian}\p{Script=Canadian_Aboriginal}\p{Script=Old_Italic}\p{Script=Runic}]/u;

const WORD = /[\p{L}\p{M}]+/gu;
const LATIN_LETTER = /\p{Script=Latin}/u;
const NON_ASCII_LETTER = /(?![A-Za-z])\p{L}/u;

/**
 * Whether the text imitates Latin with a character no table folds, by either of two rules on the skeleton: the skeleton
 * of the whole text keeps a character of `IMITATING_CHAR` (`ɪɢɴᴏʀᴇ`, `ꓲꓖꓠꓳꓣꓰ`, `𐌠gnore`, `e᙭ecute`, `Ign։re`, a Cyrillic
 * word with a Lisu letter), or a word has a Latin letter and keeps a non-ASCII letter of any script (`ıgnore`, a Georgian
 * or Tifinagh letter in a Latin word). Generic, so no list of glyphs has to keep up; the list of scripts adds what has no
 * Latin letter beside it. Umlauts and `ß` are transliterated and every letter that decomposes to an ASCII base with a mark
 * loses the mark, so `Müller`, `Straße` and `José` read as ASCII; what does not decompose stays (`ı`, `ø`, `ł`), so
 * `Søren` counts. A Cyrillic or Greek word alone does not count.
 */
export function hasLookalikeWord(text: string): boolean {
  if (IMITATING_CHAR.test(skeleton(text))) return true;
  const words = text.replace(DEFAULT_IGNORABLE, "").normalize("NFKC").match(WORD) ?? [];
  return words.some((word) => LATIN_LETTER.test(word) && NON_ASCII_LETTER.test(skeleton(word)));
}

/**
 * The skeleton of a name, the key of the graph. Lowered before the table, or a small letter would miss what
 * only its capital is listed for. Decomposed before the table and composed before the umlauts: `Ӧ` is a Cyrillic
 * `О` with a mark, so it folds to `o` with that mark, which is `ö` and so `oe`.
 */
export function nameSkeleton(text: string): string {
  return text
    .replace(DEFAULT_IGNORABLE, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(FINAL_SIGMA, "\u03c3")
    .normalize("NFKD")
    .replace(LOWER_CONFUSABLE_CHAR, (ch) => LOWER_CONFUSABLES[ch] ?? ch)
    .normalize("NFC")
    .replace(UMLAUT, (ch) => UMLAUTS[ch] ?? ch)
    .normalize("NFD")
    .replace(MARK, "");
}

/** Scripts with Latin look-alikes; a word with letters of two of them is the doubt `mixed-script`. */
export const CONFUSABLE_SCRIPTS: readonly RegExp[] = [
  /\p{Script=Latin}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Cherokee}/u,
];
/** A letter of a look-alike script other than Latin: without one no word can be `mixed-script`. */
export const LOOKALIKE_SCRIPT_LETTER = /[\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Cherokee}]/u;

const NON_LETTER = /\P{L}+/gu;

/**
 * Whether a name holds letters of two look-alike scripts, read over the whole name, not word by word:
 * a name counts as one, so `Асе GmbH` imitates as well as a mixed word does. `Müller` and `Иван` keep
 * to one script.
 */
export function hasMixedScript(text: string): boolean {
  const letters = text.replace(DEFAULT_IGNORABLE, "").normalize("NFKC").replace(NON_LETTER, "");
  if (!LOOKALIKE_SCRIPT_LETTER.test(letters)) return false;
  return CONFUSABLE_SCRIPTS.filter((script) => script.test(letters)).length > 1;
}

const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
const NON_ASCII = /\P{ASCII}/u;
/**
 * A mark outside the diacritics of everyday Latin spelling (grave, acute, circumflex, tilde, macron, breve, dot,
 * diaeresis, ring, caron, cedilla, ogonek), or a second mark on one letter: removing marks would hide what it reads
 * as. So the double acute of `TŰV` and the overlay of `O̸l` count: they read as `ü` and `ø`, which fold differently.
 */
const UNUSUAL_MARK = /(?![\u0300-\u0304\u0306-\u0308\u030a\u030c\u0327\u0328])\p{M}|\p{M}{2}/u;

/**
 * Whether a name holds anything not known to read as Latin: a letter of another script, or any character the
 * skeleton leaves outside ASCII (`ø`, `ɑ`, `ᴀ`, the Oriya zero of `B୦sch`, `℮`, `€`). An allow list, since no table
 * of look-alikes is ever complete. Marks are read before the skeleton drops them: the Telugu `ం` reads as `o`. So
 * `Газпром`, `Søren` and a dash count, though none imitates: a person looks once.
 */
export function hasUnusualCharacter(name: string): boolean {
  const visible = name.replace(DEFAULT_IGNORABLE, "");
  return NON_LATIN_LETTER.test(visible.normalize("NFKC")) || UNUSUAL_MARK.test(visible.normalize("NFKD")) || NON_ASCII.test(nameSkeleton(name));
}
