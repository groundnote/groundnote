import snowball from "snowball-stemmers";
import { fold } from "./text.js";

const german = snowball.newStemmer("german");
const english = snowball.newStemmer("english");

/** Snowball stem of a lower-case word, folded to index form. Digits-only and code tokens stay as they are. */
export function stem(lower: string, language: "de" | "en"): string {
  if (/\d/u.test(lower)) return fold(lower);
  return fold((language === "de" ? german : english).stem(lower));
}

/** Both stems, deduplicated (the language of a rule is not stored, so both are indexed). */
export function stems(lower: string): string[] {
  const de = stem(lower, "de");
  const en = stem(lower, "en");
  return de === en ? [de] : [de, en];
}
