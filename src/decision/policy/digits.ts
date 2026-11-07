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
 * `DIGIT_WINDOW_MIN` digits in any window, or a country code with two digits after it and
 * `COUNTRY_DIGITS_MIN` digits in its window; prefix sums over the digit positions keep it linear.
 */
function hasDigitsInWindow(stream: string, countryMarks: readonly number[]): boolean {
  const count = new Uint32Array(stream.length + 1);
  for (let i = 0; i < stream.length; i += 1) count[i + 1] = (count[i] ?? 0) + (isDigit(stream.charCodeAt(i)) ? 1 : 0);
  for (let i = 0; i < stream.length; i += 1) {
    if ((count[Math.min(stream.length, i + DIGIT_WINDOW)] ?? 0) - (count[i] ?? 0) >= DIGIT_WINDOW_MIN) return true;
  }
  for (const at of countryMarks) {
    if ((count[Math.min(stream.length, at + COUNTRY_WINDOW)] ?? 0) - (count[at] ?? 0) >= COUNTRY_DIGITS_MIN) return true;
  }
  for (let i = 0; i + 3 < stream.length; i += 1) {
    if (!isLetter(stream.charCodeAt(i)) || !isLetter(stream.charCodeAt(i + 1))) continue;
    if (!isDigit(stream.charCodeAt(i + 2)) || !isDigit(stream.charCodeAt(i + 3))) continue;
    if (!countries.has(stream.slice(i, i + 2))) continue;
    const end = Math.min(stream.length, i + 2 + COUNTRY_WINDOW);
    if ((count[end] ?? 0) - (count[i + 2] ?? 0) >= COUNTRY_DIGITS_MIN) return true;
  }
  return false;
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
 * §5.3b `digit-run` over a skeleton text (see ruleset.ts): the stream of letter and digit runs,
 * digit words read as digits, every other character dropped. One pass to build, one to check.
 */
export function hasDigitRun(shaped: string): boolean {
  const parts: string[] = [];
  const countryMarks: number[] = [];
  let length = 0;
  let words = 0;
  const push = (part: string): void => {
    parts.push(part);
    length += part.length;
  };
  for (const [run] of matchesOf(DIGIT_ALNUM_RUN, joinSpacedLetters(shaped))) {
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
        push(token);
        continue;
      }
      words += digits.length;
      if (words >= DIGIT_WORDS_MIN) return true;
      push(digits);
    }
  }
  const stream = parts.join("");
  return DIGIT_RUN.test(stream) || hasDigitsInWindow(stream, countryMarks);
}
