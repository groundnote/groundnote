import { skeleton } from "../text/skeleton.js";
import { matchesOf, SCAN_MAX_CHARS, stickyAt } from "../text/scan.js";
import {
  JWT_PART_MIN,
  JWT_PREFIX,
  JWT_RUN,
  SECRET_ATTACHED_OPERATOR,
  SECRET_LABEL_END,
  SECRET_PATTERNS,
  SECRET_SEGMENT_END,
  SECRET_VALUE_JOIN,
  SECRET_VALUE_JOINS_MIN,
  SECRET_VALUE_MIN,
  SECRET_VALUE_DIGIT,
  SECRET_VALUE_LETTER,
  SECRET_VALUE_SYMBOL,
  SECRET_VALUE_TOKEN,
  SECRET_WORD_CHAR,
  URL_NEEDLE,
  URL_SCHEME_CHAR,
  URL_SCHEME_LETTER,
  URL_USERINFO,
  keyWordEnd,
  namesCredential,
  type SecretPatternId,
} from "./secret-patterns.js";

const isWordChar = (ch: string): boolean => SECRET_WORD_CHAR.test(ch);

/** A token cut of what is neither letter nor digit at both ends; a loop, so a long punctuation run stays linear. */
function trimmed(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && !isWordChar(token.charAt(start))) start += 1;
  while (end > start && !isWordChar(token.charAt(end - 1))) end -= 1;
  return token.slice(start, end);
}

/** §5.2 value-like token (see secret-patterns.ts). */
function isValue(raw: string): boolean {
  const token = trimmed(raw);
  if (token.length < SECRET_VALUE_MIN) return false;
  if (SECRET_VALUE_DIGIT.test(token)) return true;
  if (!SECRET_VALUE_LETTER.test(token)) return false;
  const symbol = SECRET_VALUE_SYMBOL.test(token) || matchesOf(SECRET_VALUE_JOIN, token).length >= SECRET_VALUE_JOINS_MIN;
  return symbol && !namesCredential(token);
}

/** A token, or a part of it around a glued operator (`passwort:abc!def` → `abc!def`), that is value-like. */
const tokenHoldsValue = (token: string): boolean => isValue(token) || token.split(SECRET_ATTACHED_OPERATOR).some(isValue);

const hasValue = (segment: string): boolean => matchesOf(SECRET_VALUE_TOKEN, segment).some((m) => tokenHoldsValue(m[0]));

/** The first `eyJ` of a run at a word boundary (run start, or after `-`, the only non-word run character). */
function jwtStart(text: string, start: number, end: number): number {
  for (let p = text.indexOf(JWT_PREFIX, start); p >= 0 && p < end; p = text.indexOf(JWT_PREFIX, p + 1)) {
    if (p === start || text[p - 1] === "-") return p;
  }
  return -1;
}

/** `sec-jwt` over the runs of `JWT_RUN` (see secret-patterns.ts), linear in the text. */
function hasJwt(text: string): boolean {
  if (!text.includes(JWT_PREFIX)) return false;
  const runs = matchesOf(JWT_RUN, text).map((m) => ({ start: m.index, end: m.index + m[0].length }));
  for (let k = 0; k + 2 < runs.length; k += 1) {
    const [a, b, c] = [runs[k], runs[k + 1], runs[k + 2]];
    if (a === undefined || b === undefined || c === undefined) break;
    if (text[a.end] !== "." || b.start !== a.end + 1 || text[b.end] !== "." || c.start !== b.end + 1) continue;
    if (!text.startsWith(JWT_PREFIX, b.start) || b.end - b.start - JWT_PREFIX.length < JWT_PART_MIN) continue;
    if (c.end - c.start < JWT_PART_MIN) continue;
    const p = jwtStart(text, a.start, a.end);
    if (p >= 0 && a.end - p - JWT_PREFIX.length >= JWT_PART_MIN) return true;
  }
  return false;
}

/** `sec-url-credentials` anchored at each `://` (see secret-patterns.ts), linear in the text. */
function hasUrlCredentials(text: string): boolean {
  for (let i = text.indexOf(URL_NEEDLE); i >= 0; i = text.indexOf(URL_NEEDLE, i + 1)) {
    let letter = false;
    for (let j = i - 1; j >= 0 && URL_SCHEME_CHAR.test(text.charAt(j)); j -= 1) {
      if (URL_SCHEME_LETTER.test(text.charAt(j))) letter = true;
    }
    if (letter && stickyAt(URL_USERINFO, text, i + URL_NEEDLE.length) !== null) return true;
  }
  return false;
}

/**
 * `sec-assignment` (§5.2, r5): a segment that names a credential and holds a value-like token, or a
 * weak `SECRET_KEY_WORD` with a value-like token after it in the same segment, or in the next one
 * when its segment ends in a label; a strong keyword
 * without a value also reads the next non-empty segment, on the same line or the next (`Hier das neue WLAN-Passwort. Es lautet …`,
 * `Kennw. für das Büro-WLAN: …`). A keyword without a value is the class `access`, a mandatory
 * exception (D91). Each segment is read at most twice: linear.
 */
function hasAssignment(text: string): boolean {
  const segments = text.split(SECRET_SEGMENT_END).filter((segment) => segment.trim() !== "");
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? "";
    const named = namesCredential(segment);
    const key = keyWordEnd(segment);
    if (!named && key.end < 0) continue;
    const next = segments[i + 1];
    if (key.end >= 0) {
      if (hasValue(key.form.slice(key.end))) return true;
      if (next !== undefined && SECRET_LABEL_END.test(segment.trimEnd()) && hasValue(next)) return true;
    }
    if (!named) continue;
    if (hasValue(segment)) return true;
    if (next !== undefined && hasValue(next)) return true;
  }
  return false;
}

/**
 * §5.2 over the proposal texts (P), each cut at `SCAN_MAX_CHARS` and read as the skeleton of §5.1
 * (fullwidth `ＡＫＩＡ…` reads as `AKIA…`, a Cyrillic `р` as `p`): the pattern ids found, in table order, each once. Only ids leave
 * this function, never a part of the value.
 */
export function findSecrets(texts: readonly string[]): SecretPatternId[] {
  const scanned = texts.map((t) => skeleton(t.slice(0, SCAN_MAX_CHARS)));
  const found: SecretPatternId[] = SECRET_PATTERNS.filter((p) => scanned.some((t) => p.pattern.test(t))).map((p) => p.id);
  if (scanned.some(hasJwt)) found.push("sec-jwt");
  if (scanned.some(hasUrlCredentials)) found.push("sec-url-credentials");
  if (scanned.some(hasAssignment)) found.push("sec-assignment");
  return found;
}
