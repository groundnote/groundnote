import { IBAN_BBAN_MAX, IBAN_BBAN_MIN, IBAN_COUNTRIES, IBAN_GROUP, IBAN_HEAD, IBAN_RUN } from "./ruleset.js";

const countries = new Set<string>(IBAN_COUNTRIES);
/** r7: a join starts only at an `IBAN_HEAD` whose letters are a country code of the IBAN registry. */
const ibanHead = (head: string): boolean => IBAN_HEAD.test(head) && countries.has(head.slice(0, 2).toLowerCase());

/** ISO 13616 / ISO 7064 check: move the first four characters to the end, letters to 10–35, mod 97 = 1. */
export function ibanValid(compact: string): boolean {
  const upper = compact.toUpperCase();
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]+$/.test(upper)) return false;
  let rest = 0;
  for (const ch of upper.slice(4) + upper.slice(0, 4)) {
    const digits = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest === 1;
}

const MIN = 4 + IBAN_BBAN_MIN;
const MAX = 4 + IBAN_BBAN_MAX;
const fits = (length: number): boolean => length >= MIN && length <= MAX;

/** One more character of the ISO 7064 remainder: a letter counts as its two digits 10–35. */
function foldMod97(rest: number, code: number): number {
  const upper = code >= 97 ? code - 32 : code;
  return upper >= 65 ? (rest * 100 + upper - 55) % 97 : (rest * 10 + upper - 48) % 97;
}

/**
 * `pay-iban` when the runs joined from one run on (see ruleset.ts), cut after any run, pass the
 * check digits; `pay-iban-shape` when a join only has the shape: one unbroken run, or groups of
 * `IBAN_GROUP` with a last group of at most `IBAN_GROUP` (§5.3). A join stops at `MAX` characters
 * whatever the gaps between its runs (each run holds at least one), and the remainder grows by
 * character, so every start reads at most `MAX` characters: linear time. Same check as `ibanValid` on the joined text.
 */
export function ibanPatterns(text: string): ("pay-iban" | "pay-iban-shape")[] {
  const starts: number[] = [];
  const ends: number[] = [];
  const run = new RegExp(IBAN_RUN.source, IBAN_RUN.flags);
  for (let m = run.exec(text); m !== null; m = run.exec(text)) {
    starts.push(m.index);
    ends.push(m.index + m[0].length);
  }
  let shape = false;
  for (let k = 0; k < starts.length; k += 1) {
    let head = "";
    let count = 0;
    let bban = 0;
    let grouped = true;
    for (let j = k; j < starts.length; j += 1) {
      const start = starts[j] ?? 0;
      const end = ends[j] ?? 0;
      if (count + end - start > MAX) break;
      for (let i = start; i < end; i += 1) {
        if (count < 4) head += text.charAt(i);
        else bban = foldMod97(bban, text.charCodeAt(i));
        count += 1;
      }
      if (count >= 4 && count - (end - start) < 4 && !ibanHead(head)) break;
      if (fits(count)) {
        let rest = bban;
        for (let i = 0; i < 4; i += 1) rest = foldMod97(rest, head.charCodeAt(i));
        if (rest === 1) return ["pay-iban"];
        if (j === k || (grouped && end - start <= IBAN_GROUP)) shape = true;
      }
      grouped &&= end - start === IBAN_GROUP;
    }
  }
  return shape ? ["pay-iban-shape"] : [];
}
