import {
  COUNTRY_DIGITS_MIN,
  COUNTRY_WINDOW,
  DIGIT_ALNUM_RUN,
  DIGIT_COMPOUNDS,
  DIGIT_LOOKALIKES,
  DIGIT_RUN,
  DIGIT_WINDOW,
  DIGIT_WINDOW_MIN,
  DIGIT_WORDS,
  DIGIT_WORDS_MIN,
  IBAN_COUNTRIES,
  RUN_COUNTRY,
  STANDALONE_COUNTRY,
  joinSpacedLetters,
  matchesOf,
} from "./ruleset.js";

const digitWords = [...Object.entries(DIGIT_WORDS), ...Object.entries(DIGIT_COMPOUNDS)].sort(([a], [b]) => b.length - a.length);
const LOOKALIKE = new RegExp(`[${Object.keys(DIGIT_LOOKALIKES).join("")}]`, "g");
const countries = new Set<string>(IBAN_COUNTRIES);

/**
 * The digits of a letter run made only of `DIGIT_WORDS` and `DIGIT_COMPOUNDS` (`achtneun` → `89`,
 * `neunundachtzig` → `89`), else null. The longest word that fits is taken at each position, from a
 * fixed table: linear in the run.
 */
function digitsOf(run: string): string | null {
  let digits = "";
  for (let at = 0; at < run.length; ) {
    const word = digitWords.find(([w]) => run.startsWith(w, at));
    if (word === undefined) return null;
    digits += word[1];
    at += word[0].length;
  }
  return digits;
}

const isDigit = (code: number): boolean => code >= 48 && code <= 57;
const isLetter = (code: number): boolean => code >= 97 && code <= 122;

/**
 * The rule of §5.3b that makes a text raise `digit-run` (D474): `run10` ten digits in a row, `window16` sixteen digits in
 * 120 characters, `country` a country code with two digits and twelve digits in its window, `words` six digit words.
 * Names of the rerun's counter, not of the ruleset.
 */
export const DIGIT_RUN_TRIGGERS = ["run10", "window16", "country", "words"] as const;
export type DigitRunTrigger = (typeof DIGIT_RUN_TRIGGERS)[number];

/**
 * How a text is read: `first` stops at the first trigger (the classification asks only whether one fires), `candidate`
 * reads it under the r18 candidate of D474, which is measured and never applied.
 */
interface DigitReading {
  first: boolean;
  candidate: boolean;
}

/**
 * The r18 candidate's first part (D474), masked before the stream is built: a date `TT.MM.(19|20)JJ` or `JJJJ-MM-TT`
 * with day 1–31 and month 1–12 (no calendar check: `31.02.2026` counts), each with an optional time `hh:mm` right after
 * it, or a time `hh:mm` alone, hour 0–23, minute 0–59. Not part of `r17` and not hashed: nothing in the classification
 * reads it.
 */
export const CANDIDATE_DATE_TIME =
  /(?<![\p{L}\p{N}.])(?:(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:19|20)\d\d|(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?:,?[ T](?:[01]?\d|2[0-3]):[0-5]\d)?(?![\p{L}\p{N}:])|(?<![\p{L}\p{N}:.])(?:[01]?\d|2[0-3]):[0-5]\d(?![\p{L}\p{N}:])/gu;

/**
 * The window rules over the stream: `DIGIT_WINDOW_MIN` digits in any window, or a country code with two digits after it
 * and `COUNTRY_DIGITS_MIN` digits in its window; prefix sums over the digit positions keep it linear. `wordStarts`, set
 * under the candidate only, is where a letter word of the stream starts: a lower-case country code found in the stream
 * then counts only there, so only as a whole word of two letters before the digits.
 */
function windowTriggers(stream: string, countryMarks: readonly number[], wordStarts: ReadonlySet<number> | null, first: boolean): DigitRunTrigger[] {
  const found: DigitRunTrigger[] = [];
  const count = new Uint32Array(stream.length + 1);
  for (let i = 0; i < stream.length; i += 1) count[i + 1] = (count[i] ?? 0) + (isDigit(stream.charCodeAt(i)) ? 1 : 0);
  for (let i = 0; i < stream.length; i += 1) {
    if ((count[Math.min(stream.length, i + DIGIT_WINDOW)] ?? 0) - (count[i] ?? 0) < DIGIT_WINDOW_MIN) continue;
    found.push("window16");
    if (first) return found;
    break;
  }
  for (const at of countryMarks) {
    if ((count[Math.min(stream.length, at + COUNTRY_WINDOW)] ?? 0) - (count[at] ?? 0) >= COUNTRY_DIGITS_MIN) return [...found, "country"];
  }
  for (let i = 0; i + 3 < stream.length; i += 1) {
    if (!isLetter(stream.charCodeAt(i)) || !isLetter(stream.charCodeAt(i + 1))) continue;
    if (!isDigit(stream.charCodeAt(i + 2)) || !isDigit(stream.charCodeAt(i + 3))) continue;
    if (!countries.has(stream.slice(i, i + 2))) continue;
    if (wordStarts !== null && !wordStarts.has(i)) continue;
    const end = Math.min(stream.length, i + 2 + COUNTRY_WINDOW);
    if ((count[end] ?? 0) - (count[i + 2] ?? 0) >= COUNTRY_DIGITS_MIN) return [...found, "country"];
  }
  return found;
}

/** A run of `DIGIT_ALNUM_RUN` cut into its digit runs and letter runs, in one loop. */
function digitAndLetterParts(run: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 1; i <= run.length; i += 1) {
    if (i === run.length || isDigit(run.charCodeAt(i)) !== isDigit(run.charCodeAt(i - 1))) {
      out.push(run.slice(start, i));
      start = i;
    }
  }
  return out;
}

/**
 * §5.3b `digit-run` over a skeleton text (see ruleset.ts): the stream of letter and digit runs, digit words read as
 * digits, every other character dropped. One pass to build, one to check. Answers the triggers that fire in the order
 * the rules are read, only the first where `reading.first`.
 */
function digitRunReading(shaped: string, reading: DigitReading): DigitRunTrigger[] {
  const text = reading.candidate ? shaped.replace(CANDIDATE_DATE_TIME, " ") : shaped;
  const parts: string[] = [];
  const countryMarks: number[] = [];
  const wordStarts = reading.candidate ? new Set<number>() : null;
  let length = 0;
  let words = 0;
  let wordRun = false;
  const push = (part: string): void => {
    parts.push(part);
    length += part.length;
  };
  for (const [run] of matchesOf(DIGIT_ALNUM_RUN, joinSpacedLetters(text))) {
    if (STANDALONE_COUNTRY.test(run) && countries.has(run.toLowerCase())) countryMarks.push(length);
    const lower = run.toLowerCase();
    // Only a real country code stays letters; any other prefix ("lO01") is read as look-alike digits.
    const head = RUN_COUNTRY.test(lower) && countries.has(lower.slice(0, 2)) ? lower.slice(0, 2) : "";
    if (head !== "") countryMarks.push(length);
    const rest = lower.slice(head.length);
    const read = head + (/[0-9]/.test(rest) ? rest.replace(LOOKALIKE, (ch) => DIGIT_LOOKALIKES[ch] ?? ch) : rest);
    for (const token of digitAndLetterParts(read)) {
      if (isDigit(token.charCodeAt(0))) {
        push(token);
        continue;
      }
      const digits = digitsOf(token);
      if (digits === null) {
        words = 0;
        wordStarts?.add(length);
        push(token);
        continue;
      }
      words += digits.length;
      if (words >= DIGIT_WORDS_MIN) {
        if (reading.first) return ["words"];
        wordRun = true;
      }
      push(digits);
    }
  }
  const stream = parts.join("");
  const found: DigitRunTrigger[] = wordRun ? ["words"] : [];
  if (DIGIT_RUN.test(stream)) {
    if (reading.first) return ["run10"];
    found.push("run10");
  }
  return [...found, ...windowTriggers(stream, countryMarks, wordStarts, reading.first)];
}

/** §5.3b `digit-run` over a skeleton text, as `r17` reads it. */
export function hasDigitRun(shaped: string): boolean {
  return digitRunReading(shaped, { first: true, candidate: false }).length > 0;
}

/** Every trigger that makes a skeleton text raise `digit-run` under `r17` (D474); empty exactly where `hasDigitRun` is false. */
export function digitRunTriggers(shaped: string): DigitRunTrigger[] {
  return digitRunReading(shaped, { first: false, candidate: false });
}

/**
 * Whether a skeleton text would still raise `digit-run` under the r18 candidate of D474: dates and times masked
 * before the stream, a lower-case country code found in the stream only as a whole word of two letters. Measured by the
 * approval rerun, never applied: the classification reads `hasDigitRun`.
 */
export function hasCandidateDigitRun(shaped: string): boolean {
  return digitRunReading(shaped, { first: true, candidate: true }).length > 0;
}
