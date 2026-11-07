import {
  AMOUNT_MULTIPLIERS,
  AMOUNT_NUMBER,
  AMOUNT_WORDS_GAP,
  CURRENCY_SIGNS,
  CURRENCY_AFTER,
  CURRENCY_BEFORE,
  CURRENCY_WINDOW,
  CURRENCY_WORDS,
  NUMBER_WORD_STEMS,
  NUMBER_WORDS,
  matchesOf,
  normalizeSkeleton,
} from "./ruleset.js";

/**
 * The value of a number of §5.3a: a last `.` or `,` followed by 1–2 digits is the decimal
 * separator, every other separator (also `'` and spaces) a grouping.
 */
export function amountValue(number: string): number {
  const compact = number.replace(/['\u00a0\u202f ]/g, "");
  const last = Math.max(compact.lastIndexOf("."), compact.lastIndexOf(","));
  if (last >= 0 && compact.length - last - 1 <= 2) {
    return Number(`${compact.slice(0, last).replace(/[.,]/g, "")}.${compact.slice(last + 1)}`);
  }
  return Number(compact.replace(/[.,]/g, ""));
}

/** Every amount of §5.3a in `text`: a number, optional multiplier, a currency at most 3 characters away. */
export function amountsIn(text: string): number[] {
  const amounts: number[] = [];
  for (const match of matchesOf(AMOUNT_NUMBER, text)) {
    const start = match.index;
    const end = start + match[0].length;
    const after = text.slice(end, end + CURRENCY_WINDOW);
    const before = text.slice(Math.max(0, start - CURRENCY_WINDOW), start);
    if (!CURRENCY_AFTER.test(after) && !CURRENCY_BEFORE.test(before)) continue;
    const multiplier = match[2] === undefined ? 1 : (AMOUNT_MULTIPLIERS[match[2].toLowerCase()] ?? 1);
    amounts.push(amountValue(match[1] ?? "") * multiplier);
  }
  return amounts;
}

/** `pay-amount` for an amount at or above the threshold, `price-amount` below it (§5.3a). */
export function amountPatterns(text: string, thresholdEur: number): ("pay-amount" | "price-amount")[] {
  const amounts = amountsIn(text);
  const found: ("pay-amount" | "price-amount")[] = [];
  if (amounts.some((a) => a >= thresholdEur)) found.push("pay-amount");
  if (amounts.some((a) => a < thresholdEur)) found.push("price-amount");
  return found;
}

const numberWords = new Set<string>(NUMBER_WORDS);
const currencyWords = new Set<string>(CURRENCY_WORDS);
const isNumberWord = (token: string): boolean => numberWords.has(token) || NUMBER_WORD_STEMS.some((stem) => token.includes(stem));

const currencySign = new RegExp(`[${Object.keys(CURRENCY_SIGNS).map((sign) => `\\${sign}`).join("")}]`, "g");

/**
 * §5.3a `amount-words` over a skeleton text: currency signs to their token, then a number word at
 * most `AMOUNT_WORDS_GAP` tokens before or after a currency word. A fixed window per token: linear.
 */
export function hasAmountInWords(shaped: string): boolean {
  const tokens = normalizeSkeleton(shaped.replace(currencySign, (sign) => ` ${CURRENCY_SIGNS[sign] ?? sign} `)).split(" ");
  const reach = AMOUNT_WORDS_GAP + 1;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!currencyWords.has(tokens[i] ?? "")) continue;
    for (let j = Math.max(0, i - reach); j <= Math.min(tokens.length - 1, i + reach); j += 1) {
      if (j !== i && isNumberWord(tokens[j] ?? "")) return true;
    }
  }
  return false;
}
