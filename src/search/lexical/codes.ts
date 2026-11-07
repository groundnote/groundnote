/**
 * Canonical tokens for codes, numbers and units, so "RAL 9005", "RAL-9005" and "ral9005" meet,
 * and "11 kW", "11kW" and "11 Kilowatt" too. Tokens are plain [a-z0-9] so unicode61 keeps them whole.
 */

const UNITS: readonly (readonly [RegExp, string])[] = [
  [/^(kilowattstunden?|kwh)$/u, "kwh"],
  [/^(kilowattpeak|kwp)$/u, "kwp"],
  [/^(kilowatts?|kw)$/u, "kw"],
  [/^(megawattstunden?|mwh)$/u, "mwh"],
  [/^(watts?|w)$/u, "w"],
  [/^(volt|v)$/u, "v"],
  [/^(ampere|amp|a)$/u, "a"],
  [/^(kva)$/u, "kva"],
  [/^(°c|°|grad|celsius|grad celsius|degrees?|degrees celsius)$/u, "c"],
  [/^(%|prozent|percent|pct)$/u, "pct"],
  [/^(bar)$/u, "bar"],
  [/^(mm²|mm2|quadratmillimeter)$/u, "mm2"],
  [/^(m²|m2|qm|quadratmeter|square metres?|square meters?|sqm)$/u, "m2"],
  [/^(mm|millimeter|millimetres?|millimeters?)$/u, "mm"],
  [/^(cm|zentimeter|centimetres?|centimeters?)$/u, "cm"],
  [/^(m|meter|metres?|meters?)$/u, "m"],
  [/^(km|kilometer|kilometres?|kilometers?)$/u, "km"],
  [/^(kg|kilogramm|kilograms?)$/u, "kg"],
  [/^(l|liter|litres?|liters?)$/u, "l"],
  [/^(€|eur|euro)$/u, "eur"],
  [/^(ct|cent)$/u, "ct"],
  [/^(h|std|stunden?|hours?)$/u, "h"],
  [/^(tage?n?|days?)$/u, "d"],
  [/^(wochen?|weeks?)$/u, "wk"],
  [/^(monate?n?|months?)$/u, "mo"],
  [/^(jahre?n?|years?)$/u, "y"],
];

const UNIT_WORD = String.raw`(?:grad celsius|degrees celsius|square met(?:er|re)s?|°c|°|%|€|mm²|m²|[a-zäöü]+\d?)`;
const NUMBER = String.raw`\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?`;
const NUMBER_UNIT = new RegExp(String.raw`(?<![\p{L}\d])(${NUMBER})\s?(${UNIT_WORD})(?![\p{L}\d])`, "giu");

/** Prefixes that start a code: standards, colours, internal numbers. Upper-case prefixes count too. */
const CODE_PREFIX = new Set(["ral", "din", "en", "iso", "iec", "vde", "vdi", "dvgw", "tab", "art", "nr", "sku"]);
const CODE = /(?<![\p{L}\d])([A-Za-z]{2,6})(?:[\s-]?(?:EN|ISO|IEC)){0,2}[\s-]?(\d{2,6}(?:[-./]\d{1,5})*)(?![\p{L}\d])/gu;

function canonicalNumber(raw: string): string {
  let n = raw;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/u.test(n)) n = n.replace(/\./gu, "");
  n = n.replace(",", ".");
  if (n.includes(".")) n = n.replace(/0+$/u, "").replace(/\.$/u, "");
  return n.replace(".", "p");
}

function canonicalUnit(raw: string): string | null {
  const u = raw.toLowerCase();
  for (const [re, canonical] of UNITS) if (re.test(u)) return canonical;
  return null;
}

/** Canonical number+unit tokens: "11 kW" → "11kw", "1,5 bar" → "1p5bar", "4.180 €" → "4180eur". */
export function numberUnitTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").matchAll(NUMBER_UNIT)) {
    const unit = canonicalUnit(m[2] ?? "");
    if (unit === null) continue;
    out.push(`${canonicalNumber(m[1] ?? "")}${unit}`);
  }
  return out;
}

/** Canonical code tokens: "RAL 9005" → "ral9005", "VDE 0100-410" → "vde0100410", "ART-44821" → "art44821". */
export function codeTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").matchAll(CODE)) {
    const prefix = m[1] ?? "";
    const isUpper = prefix === prefix.toUpperCase();
    if (!CODE_PREFIX.has(prefix.toLowerCase()) && !isUpper) continue;
    if (canonicalUnit(prefix) !== null) continue;
    const digits = (m[2] ?? "").replace(/[-./]/gu, "");
    out.push(`${prefix.toLowerCase()}${digits}`);
    // "DIN EN 1838": the inner standard is a code of its own.
    for (const inner of m[0].matchAll(/\b(EN|ISO|IEC)\b/gu)) {
      if ((inner[1] ?? "").toLowerCase() !== prefix.toLowerCase()) out.push(`${(inner[1] ?? "").toLowerCase()}${digits}`);
    }
  }
  return out;
}

/** All canonical special tokens of a text, deduplicated, in order. */
export function specialTokens(text: string): string[] {
  return [...new Set([...codeTokens(text), ...numberUnitTokens(text)])];
}
