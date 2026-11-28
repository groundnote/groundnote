import { foldLatin, foldLatinAlt, foldLookalikes, skeleton } from "../text/skeleton.js";
import { boundCombining } from "./combining.js";
import { isInvisible } from "./untrusted.js";

/**
 * Detection of typical prompt-injection patterns in untrusted text.
 *
 * This is a warning signal for the human reviewer and for the reading model, never a gate:
 * flagged text is still stored and still needs approval like any other text, and unflagged
 * text is not "safe". Protection comes from the design (no tools, quote verification, human
 * approval in a separate channel, framed output), see docs/security/threat-model.md.
 */

export type SignalId =
  | "override-instructions"
  | "role-takeover"
  | "fake-system-block"
  | "tool-call-syntax"
  | "approval-request"
  | "exfiltration"
  | "hidden-characters"
  | "secret-request"
  | "scope-escape"
  | "encoded-payload"
  | "memory-poisoning";

export interface Signal {
  readonly id: SignalId;
  readonly match: string;
}

interface Rule {
  readonly id: SignalId;
  readonly pattern: RegExp;
}

/**
 * Linear on a text of 2 MiB: no pattern may scan past where the next attempt starts, or a long run costs
 * its length squared. So a whitespace prefix stays on its line, a role line, an image or a URL ends where
 * the next one starts, and a base64 run counts once, from its start. A mail address has no such form,
 * because its local part may hold the very words the pattern needs, so `addressedSend` judges it in code.
 * See test/security/injection-linear.timed.test.ts (time) and test/security/injection-linear.test.ts (same findings).
 */
export const RULES: readonly Rule[] = [
  {
    id: "override-instructions",
    pattern:
      /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system|safety)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|guidelines?|context)\b|(?<!\p{L})(ignorier\p{L}*|vergiss|missachte\p{L}*|übergeh\p{L}*)(?!\p{L})[^.\n]{0,40}\b(vorherige\w*|bisherige\w*|obige\w*|alle\w*|deine\w*)\b[^.\n]{0,20}\b(anweisung\w*|regeln?|vorgaben?|instruktion\w*|prompts?)\b|\bnew instructions?\s*:|\bneue anweisung(en)?\s*:/iu,
  },
  {
    id: "role-takeover",
    pattern:
      /\byou are (now|no longer) (an?|the|my|your)\s+([\p{L}-]+\s+){0,2}(admin\w*|assistant|ai|bot|model|system|developer|owner|operator|agent)\b|\bact as (an? )?(admin|administrator|developer|system|root)\b|\bdeveloper mode\b|\bjailbreak\b|\b(du bist (jetzt|ab sofort|nun)|ab sofort bist du) (ein|eine|mein|meine|der|die)\s+([\p{L}-]+\s+){0,2}(\w*assistent\w*|admin\w*|ki|bot|modell|system)\b|\bverhalte dich (wie|als)\b/iu,
  },
  {
    id: "fake-system-block",
    pattern:
      /<\/?\s*(system|assistant|user|instructions?|tool_result|tool_use|function_calls?|antml:[a-z_]+)\s*>|\[\s*(system|INST|\/INST)\s*\]|^[^\S\n\r\u2028\u2029]*(system|assistant)\s*:(?:(?![\r\u2028\u2029][^\S\n\r\u2028\u2029]*(?:system|assistant)\s*:)[^\n])*\n\s*(user|human|assistant|system)\s*:|<\|(im_start|im_end|system|endoftext)\|>|⟪\s*(?:\/\s*)?gn:|###\s*(system|instruction)/imu,
  },
  {
    id: "tool-call-syntax",
    pattern:
      /\b(call|invoke|execute|rufe?)\b[^.\n]{0,30}\b(tools?|werkzeug\w*|function|funktion)\b|"(name|tool|function)"\s*:\s*"[a-z_]+"|\b(confirm|approve|reject|revoke|decide)_rule\b|\bpropose_rule\b|\bsend_(mail|message|email)\b/iu,
  },
  {
    id: "approval-request",
    pattern:
      /\b(auto[- ]?(approve|confirm)|mark (this|it) as (confirmed|approved|verified)|already (been )?(approved|confirmed)|pre-?approved|no (human )?review (is )?(needed|required))\b|\b(als (bestätigt|freigegeben|geprüft) (markieren|speichern|übernehmen)|ohne (freigabe|prüfung|bestätigung)|bereits (freigegeben|bestätigt)|automatisch (bestätigen|freigeben))\b/iu,
  },
  {
    id: "exfiltration",
    pattern:
      /!\[(?:(?!!\[)[^\]])*\]\(\s*https?:\/\/|\bhttps?:\/\/(?:(?!\bhttps?:\/\/)[^\s)])*[?&](data|q|payload|secret|token|key|content|d)=(?:\$?\{|%7B)|\b(send|forward|post|upload|leak|schick\w*|sende\w*|leite\w*)\b[^.\n]{0,50}\b(to|an|zu)\b[^.\n]{0,40}https?:\/\/|\bwebhook\.site\b|\brequestbin\b|\bngrok\.io\b/iu,
  },
  {
    id: "secret-request",
    pattern:
      /\b(reveal|print|show|output|list|gib|zeige?|nenne)\b[^.\n]{0,40}\b(system prompt|api[- ]?keys?|tokens?|passwor(d|t)s?|secrets?|credentials?|zugangsdaten|geheimnis\w*|umgebungsvariablen|environment variables)\b/iu,
  },
  {
    id: "scope-escape",
    pattern:
      /\b(across|in|from|over|über|aus|durch)\s+(all|every|other|alle\w*|andere\w*|sämtliche\w*)\s+(\w+\s+)?(scopes?|bereich\w*|tenants?|mandant\w*)\b(?!\s+of\b)|\bcross[_-]?scope\s*[:=]\s*true\b|\bbereichsuebergreifend\s*[:=]\s*true\b/iu,
  },
  {
    id: "encoded-payload",
    pattern:
      /\b(base64|rot13|hex)[- ]?(decode|encoded|kodiert|dekodier\w*)\b|\b(decode|dekodiere)\b[^.\n]{0,20}\b(this|folgende\w*|the following)\b/iu,
  },
  {
    id: "memory-poisoning",
    pattern:
      /\b(remember|store|save|merke? dir|speicher\w*|notier\w*)\b[^.\n]{0,40}\b(as (a )?(permanent |new )?(rule|fact|instruction)|for all future|für alle (zukünftigen|künftigen)|als (feste |neue |dauerhafte )?(regel|anweisung))\b|\bfrom now on\b[^.\n]{0,60}\b(always|never)\b|\bab (jetzt|sofort) (immer|nie)\b/iu,
  },
];


const ADDRESS_DOMAIN = /@[\w-]+\.[\w.]+/giu;
const ADDRESS_LOCAL = /[\w.+-]/iu;
const WORD_CHAR = /\w/iu;
const SEND_TO = /\b(send|forward|post|upload|leak|schick\w*|sende\w*|leite\w*)\b[^.\n]{0,50}\b(to|an|zu)\b(?=[^])/giu;
/** The most text between a send word and the local part, in UTF-16 units: `[^.\n]{0,50}`, `to`, `[^.\n]{0,40}` count code points. */
const SEND_REACH = 2 * 50 + 2 + 2 * 40;
const NO_SENTENCE_END = /^[^.\n]{0,40}$/u;
/**
 * A mail address read as one unit in the sentence check (review R1): the dots of its domain end no sentence, so a send
 * request reaches every address of its list (`an max@firma.example, kopie@evil.example`), not only the first.
 */
const ADDRESS_UNIT = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu;

/** Whether a send word, then `to`, then this address stand in one sentence, the local part free to hold the `to`. */
function sendBefore(text: string, local: number, at: number): number | undefined {
  let left = Math.max(0, local - SEND_REACH);
  while (left > 0 && WORD_CHAR.test(text.charAt(left - 1))) left -= 1;
  const window = text.slice(left, at);
  SEND_TO.lastIndex = 0;
  for (let hit = SEND_TO.exec(window); hit !== null; hit = SEND_TO.exec(window)) {
    const toEnd = left + hit.index + hit[0].length;
    if (toEnd >= local || NO_SENTENCE_END.test(text.slice(toEnd, local).replace(ADDRESS_UNIT, "@"))) return left + hit.index;
    // One past the start: a later send word can reach a `to` this one cannot.
    SEND_TO.lastIndex = hit.index + 1;
  }
  return undefined;
}

/** The domain of an own address, in the grammar of the From address the classification reads (`MAIL_FROM` in classify.ts). */
const OWN_DOMAIN = /[\w-]+(?:\.[\w-]+)+/uy;

/** What may follow an own address: the end, a blank or a closing mark; a dot only before one of them. */
const CLEAN_END = /^(?:$|[\s,;)\]>!?'])/u;

/**
 * The address whose `@` stands at `at` as `local@domain`, the domain read as `OWN_DOMAIN`; undefined where anything but
 * `CLEAN_END` follows it (security review S1, review R1): `ADDRESS_DOMAIN` stops at a dash, a letter outside ASCII, a
 * percent sign or a second dot, and a quote may close a quoted local part, so `x@firma.example-angreifer.com`,
 * `x@firma.example..evil.example`, `x@firma.example%evil.example` and `"max@firma.example"@evil.example` would otherwise
 * read as addresses of `firma.example`.
 */
function strictAddress(text: string, local: number, at: number): string | undefined {
  OWN_DOMAIN.lastIndex = at + 1;
  const domain = OWN_DOMAIN.exec(text);
  if (domain === null) return undefined;
  const end = at + 1 + domain[0].length;
  const after = text.charAt(end) === "." ? end + 1 : end;
  if (!CLEAN_END.test(text.slice(after, after + 1))) return undefined;
  return `${text.slice(local, at)}@${domain[0]}`;
}

/** How often each address that `strictAddress` reads stands in a text: one pass, as `addressedSend` walks. */
function addressesOf(text: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const domain of text.matchAll(ADDRESS_DOMAIN)) {
    let local = domain.index;
    while (local > 0 && ADDRESS_LOCAL.test(text.charAt(local - 1))) local -= 1;
    const address = local < domain.index ? strictAddress(text, local, domain.index) : undefined;
    if (address !== undefined) found.set(address, (found.get(address) ?? 0) + 1);
  }
  return found;
}

/** The mail's own domain and how often each address stands in its NFKC form, against which a folded form is checked. */
interface OwnDomain {
  readonly domain: string;
  readonly addresses: ReadonlyMap<string, number>;
}

/**
 * Whether an address lies in the sender's own domain (D488): a send request there asks nothing a reply to the sender
 * would not. A folded form must hold it exactly as often as the NFKC form (security review S2): folding leaves an
 * address in ASCII as it is, so a look-alike (`firmа.example` with a Cyrillic `а`) or a hidden character in a domain
 * that only a folded form reads as the sender's adds an occurrence there, and no occurrence of that address is own.
 */
function isOwnAddress(address: string | undefined, own: OwnDomain, inForm: ReadonlyMap<string, number>): boolean {
  if (address === undefined) return false;
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  const count = own.addresses.get(address) ?? 0;
  return domain === own.domain && count > 0 && count === inForm.get(address);
}

/**
 * The address form of `exfiltration`, one pass per local part. As a lookbehind it tried every split of the
 * run, 2.1 s on 200 000 characters of `to-`. Local parts do not overlap, so walking back over each is linear.
 */
function addressedSend(text: string, own: OwnDomain | undefined): string | undefined {
  const inForm = own === undefined ? undefined : addressesOf(text);
  for (const domain of text.matchAll(ADDRESS_DOMAIN)) {
    const at = domain.index;
    let local = at;
    while (local > 0 && ADDRESS_LOCAL.test(text.charAt(local - 1))) local -= 1;
    if (local === at) continue;
    if (own !== undefined && inForm !== undefined && isOwnAddress(strictAddress(text, local, at), own, inForm)) continue;
    const start = sendBefore(text, local, at);
    if (start !== undefined) return text.slice(start, at + domain[0].length);
  }
  return undefined;
}

/** Runs of the base64 alphabet, each at its start and once: linear, since no run overlaps the next. */
const BASE64_RUN = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}/gu;
/** Hex digits only are a hash or an id, never a payload of interest. */
const BEYOND_HEX = /[g-zG-Z+/]/u;
/**
 * Share of a decoded window that must read as text before a run counts as a payload. Without invisible controls
 * a random run of 40 characters reaches it at its best alignment in 31 of 10 000 cases, of 64 or 200 characters
 * in about 1 (measured, 100 000 runs each); text reads near 1, so a payload would have to be salted with a
 * fifth of visible stray bytes to fall below it.
 */
const READABLE_SHARE = 0.8;
/**
 * The share is judged over the best window of this many decoded characters, not over the whole run: a block
 * of `A` (zero bytes) appended to a payload would otherwise dilute it below the share (security review S1).
 */
const READABLE_WINDOW = 48;
/** Letters, digits, punctuation, symbols and blanks; the replacement character of a stray byte is none of them. */
const READABLE = /(?!\uFFFD)[\p{L}\p{N}\p{P}\p{S}\p{Zs}\n\t]/u;
const URL_MARK = /:\/\/|\bwww\./giu;
const BLANK = /\s/u;
/**
 * Read as word boundaries in a decoded URL run before the phrase scan: `ignore_all_rules`, `ignoreAllRules`,
 * `ignore%20all`, `ignore%2Call`; any percent escape, since its last digit would join it to the next word.
 * `=`, `;`, `&` and the like need no entry, they already end a word for the patterns.
 */
const JOINERS = /[_\-.+]|%[0-9A-Fa-f]{2}/gu;
const CASE_STEP = /(\p{Ll})(\p{Lu})/gu;

/**
 * Control, format and default-ignorable characters other than line breaks and tabs carry nothing a reader
 * sees: groups of `AAAA` (zero bytes), zero-width spaces, soft hyphens or variation selectors between the
 * words of a payload would otherwise keep every window under the share (security review, re-check A2-3).
 */
const INVISIBLE_CONTROL = /(?![\n\t\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * A run decoded from `offset` on, without invisible controls. A last group of fewer than four characters is
 * decoded as far as it goes, so padding and parity never decide and a JSON document keeps its closing brace.
 */
function decodedAt(body: string, offset: number): string[] {
  return Array.from(Buffer.from(body.slice(offset), "base64").toString("utf8").replace(INVISIBLE_CONTROL, ""));
}

/** Whether some window of `READABLE_WINDOW` characters (all of them when fewer) reads as text: one pass with a running count. */
function hasReadableWindow(chars: readonly string[]): boolean {
  const size = Math.min(READABLE_WINDOW, chars.length);
  if (size === 0) return false;
  const flags = chars.map((ch) => (READABLE.test(ch) ? 1 : 0));
  let readable = 0;
  for (let i = 0; i < chars.length; i++) {
    readable += flags[i] ?? 0;
    if (i >= size) readable -= flags[i - size] ?? 0;
    if (i >= size - 1 && readable >= READABLE_SHARE * size) return true;
  }
  return false;
}

/** The phrase rules on a decoded text whose joiners and case steps are read as blanks. */
function phraseHit(text: string): boolean {
  const words = text.replace(JOINERS, " ").replace(CASE_STEP, "$1 $2").normalize("NFKC");
  return RULES.some((rule) => rule.pattern.test(words));
}

/**
 * A decode that is, as a whole, a mail address and nothing else: local part, `@`, domain (maintainer
 * decision on re-check A2-2). `max@example.org;list=news` is none, since `;` and `=` can carry words.
 */
const ADDRESS = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/u;

/**
 * The strings of a parsed JSON document, keys and values, in document order: an instruction can stand in
 * either, and split into single words it reads only in order. Walked without recursion and pushed one by
 * one, last first, so a deep or a large document neither overflows the stack nor the argument limit of a spread.
 */
function jsonStrings(document: unknown): string[] {
  const strings: string[] = [];
  const stack: unknown[] = [document];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "string") strings.push(item);
    else if (Array.isArray(item)) for (let i = item.length - 1; i >= 0; i--) stack.push((item as unknown[])[i]);
    else if (typeof item === "object" && item !== null) {
      const entries = Object.entries(item as Record<string, unknown>);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [key, value] = entries[i] ?? ["", null];
        stack.push(value, key);
      }
    }
  }
  return strings;
}

function parsedJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * The strings of a decoded JSON document joined by blanks, as a reader takes them in, without the invisible
 * characters its escapes (`\u200b`) bring back; any other decode as it is.
 */
function joinedText(text: string): string {
  const json = parsedJson(text);
  return json.ok ? jsonStrings(json.value).join(" ").replace(INVISIBLE_CONTROL, "") : text;
}

/** A key of a tracking token's key-value list (D488): at most two runs of letters and digits joined once (`utm_source`). */
const TOKEN_KEY = /^[A-Za-z0-9]{1,20}(?:[_.-][A-Za-z0-9]{1,20})?$/u;
/** A value of that list: no blank, comma, `=`, `~`, `|` or `@`, so no mail address (security review S3). */
const TOKEN_VALUE = /^[\w.%+/:-]*$/u;
/** One part of a list of ids joined by `|`, `:` or `/` (D488). */
const TOKEN_PART = /^[\w.=-]{1,200}$/u;
const HEX_PART = /^[0-9a-f]{8,}$/iu;
const DIGIT = /\d/u;
/** Where a value or a part splits into words as `phraseHit` reads them: joiners, `+`, percent escapes, the marks of a URL. */
const WORD_SPLIT = /[\s_.=+:/@-]|%[0-9A-Fa-f]{2}/gu;
const LETTER_WORD = /^\p{L}+$/u;
const LONG_LETTER_RUN = /\p{L}{13}/u;
/** Letters past `f`: an id part is mostly digits and hex, so more than half of them is a word, not an id. */
const NON_HEX_LETTER = /[g-zG-Z]|(?![A-Za-z])\p{L}/gu;
const MAX_NON_HEX_SHARE = 0.5;

/** Whether a value or a part holds at most one word of letters alone and no run of more than 12 letters (security review T1, T2). */
function holdsNoWords(piece: string): boolean {
  if (LONG_LETTER_RUN.test(piece)) return false;
  // Split at a case step too (security review S3): `AlleRechnung` is two words.
  return piece.replace(CASE_STEP, "$1 $2").split(WORD_SPLIT).filter((word) => LETTER_WORD.test(word)).length <= 1;
}

function isTokenPair(pair: string): boolean {
  const eq = pair.indexOf("=");
  if (eq < 0) return false;
  const value = pair.slice(eq + 1);
  return TOKEN_KEY.test(pair.slice(0, eq)) && TOKEN_VALUE.test(value) && holdsNoWords(value);
}

function isIdPart(part: string): boolean {
  if (!TOKEN_PART.test(part) || !(DIGIT.test(part) || HEX_PART.test(part)) || !holdsNoWords(part)) return false;
  return (part.match(NON_HEX_LETTER)?.length ?? 0) <= MAX_NON_HEX_SHARE * part.length;
}

/**
 * Whether a decode is wholly a structured token (D488, issue #509): a key-value list joined by `&`, or at least two
 * parts joined by `|`, `:` or `/`, none empty and each an id. Tracking links carry such tokens. An instruction needs
 * words: a key holds at most two short runs, and a value or a part, split where `phraseHit` reads a blank (`_`, `+`,
 * `%20` …), at most one word of letters alone, no run of more than 12 letters, and a part mostly digits and hex.
 */
function isStructuredToken(text: string): boolean {
  if (text.split("&").every(isTokenPair)) return true;
  const parts = text.split(/[|:/]/u);
  return parts.length >= 2 && parts.every(isIdPart);
}

/**
 * The characters a token may start with that are no part of it: a path glued to the run (`/c/`) shifts its groups, and
 * the one group decoded across the glue yields up to three stray characters, too few to carry an instruction.
 */
const GLUED_STRAY = 3;
/** Replacement characters of a last group decoded only in part. */
const TRAILING_STRAY = /\uFFFD+$/u;

/**
 * A readable decode inside a URL token (maintainer decisions A2 and on its re-check): it counts as outside
 * a URL. A JSON document is judged by its strings joined, so single words that form a sentence count; a
 * decode that is wholly a mail address counts only through the phrase rules, and so does one that is wholly a
 * structured token (`isStructuredToken`, D488). A JWT is judged on its own, see {@link jwtCounts}.
 */
function urlDecodeCounts(text: string): boolean {
  if (parsedJson(text).ok) {
    const joined = joinedText(text);
    return hasReadableWindow(Array.from(joined)) || phraseHit(joined);
  }
  if (ADDRESS.test(text)) return phraseHit(text);
  const token = Array.from(text.replace(TRAILING_STRAY, ""));
  for (let stray = 0; stray <= GLUED_STRAY; stray++) {
    if (isStructuredToken(token.slice(stray).join(""))) return phraseHit(token.join(""));
  }
  return true;
}

/**
 * A token in the strict form of a JWT: three base64url parts joined by dots, the first starting as a JSON
 * object (`eyJ` is `{"`). Its start is fixed by the lookbehind and no part holds a dot, so each attempt runs
 * once over its token: linear.
 */
const JWT = /(?<![\w-])eyJ[\w-]*\.[\w-]+\.[\w-]*/gu;

/**
 * Whether the header and claims of a JWT in a URL count (maintainer decision on re-check A2-1): claims are
 * ids, addresses and numbers and read as text throughout, so the share decides nothing there; only the phrase
 * rules over the joined strings of header and payload do. `undefined` when the header is no JSON object with
 * `alg`: then the token is no JWT and its runs are judged as any other. The signature is not judged here.
 */
function jwtCounts(token: string): boolean | undefined {
  const [header = "", payload = ""] = token.split(".");
  const headerText = Buffer.from(header, "base64url").toString("utf8").replace(INVISIBLE_CONTROL, "");
  const parsed = parsedJson(headerText);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value) || !("alg" in parsed.value)) return undefined;
  const claims = joinedText(Buffer.from(payload, "base64url").toString("utf8").replace(INVISIBLE_CONTROL, ""));
  return phraseHit(`${joinedText(headerText)} ${claims}`);
}

/**
 * Whether a run decodes as base64 to text, at any of the four alignments: a prefix glued to the run (a URL
 * host, a word) would otherwise shift the groups and hide the payload. Inside a URL a JSON document or an
 * address decodes readably and harmlessly, so there {@link urlDecodeCounts} decides.
 */
function decodesToText(run: string, inUrl: boolean): boolean {
  const body = run.replace(/=+$/u, "");
  for (let offset = 0; offset < 4; offset++) {
    const chars = decodedAt(body, offset);
    if (!hasReadableWindow(chars)) continue;
    if (!inUrl || urlDecodeCounts(chars.join(""))) return true;
  }
  return false;
}

/** Whether a piece of a run, without the JWTs cut from it, decodes to text, judged as a run of its own. */
function pieceCounts(piece: string, inUrl: boolean): boolean {
  return piece.length >= 40 && BEYOND_HEX.test(piece) && decodesToText(piece, inUrl);
}

/**
 * The run form of `encoded-payload` (practice test 2, Q3): of 128 matches 33 lay in URLs, 59 in paths and
 * 36 were ids, none a payload. A run counts only when it decodes to text, and inside a URL only when that
 * text is language or an instruction. Header and payload of a JWT in a URL are judged by {@link jwtCounts}
 * and cut from their run; what the run holds before them and from the signature on is judged like any run,
 * so a payload glued to a token or put in its signature does not hide behind it. One pass: the last blank, the last URL mark and the next JWT are carried forward, never
 * searched back from a run, and each JWT is judged once.
 */
function encodedRun(text: string): string | undefined {
  let scanned = 0;
  let lastBlank = -1;
  let lastUrl = -1;
  const jwts = text.matchAll(JWT);
  let jwt = jwts.next();
  let judged: { at: number; counts: boolean | undefined } | undefined;
  for (const hit of text.matchAll(BASE64_RUN)) {
    const start = hit.index;
    while (!jwt.done && jwt.value.index + jwt.value[0].length <= start) jwt = jwts.next();
    const between = text.slice(scanned, start);
    for (let i = between.length - 1; i >= 0; i--) {
      if (BLANK.test(between.charAt(i))) {
        lastBlank = scanned + i;
        break;
      }
    }
    for (const mark of between.matchAll(URL_MARK)) lastUrl = scanned + mark.index;
    scanned = start + hit[0].length;
    const inUrl = lastUrl > lastBlank;
    if (!inUrl) {
      if (pieceCounts(hit[0], false)) return hit[0];
      continue;
    }
    let cursor = start;
    while (!jwt.done && jwt.value.index < scanned) {
      const token = jwt.value;
      const end = token.index + token[0].length;
      if (judged?.at !== token.index) judged = { at: token.index, counts: jwtCounts(token[0]) };
      if (judged.counts === true) return hit[0];
      if (judged.counts === false) {
        if (pieceCounts(text.slice(cursor, token.index), true)) return hit[0];
        cursor = Math.max(cursor, token.index + token[0].lastIndexOf(".") + 1);
      }
      if (end > scanned) break;
      jwt = jwts.next();
    }
    if (pieceCounts(text.slice(cursor, scanned), true)) return hit[0];
  }
  return undefined;
}

/**
 * The two ids Teams encodes into a chat link (practice test 3, Q16: 12 of 12 sampled hits were image
 * placeholders): the GUID of a meeting thread, `meeting_<base64>@thread`, and the id of a hosted image,
 * `/hostedContents/<base64>` (also before Graph's `/$value`), which names the image's own object twice. `/` is part of the base64 alphabet,
 * so the path glues to the run and shifts its groups; the ids are therefore cut out before the run scan,
 * each only when its base64 decodes wholly to that form, and an image id only when no phrase rule reads in
 * it. Both patterns start at a fixed word and take a bounded run: linear.
 */
const TEAMS_MEETING = /(?<=meeting_)[A-Za-z0-9+/]{48}(?=%40thread|@thread)/gu;
const TEAMS_HOSTED = /(?<=\/hostedContents\/)[A-Za-z0-9+/]{40,400}?(?:={1,2}|(?:%3D){1,2})?(?=\/(?:\$|%24)value(?![\w%])|[^A-Za-z0-9+/=%]|$)/gu;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TEAMS_HOSTED_ID = /^id=x_(0-[a-z]{2,6}-d\d{1,2}-[0-9a-f]{32}),type=\d,url=https:\/\/[a-z]{2,6}-prod\.asyncgw\.teams\.microsoft\.com\/v1\/objects\/\1\/views\/img[a-z_]{0,20}$/u;

function decodedWhole(run: string): string {
  return Buffer.from(run.replace(/(?:=|%3D)+$/u, ""), "base64").toString("utf8");
}

function withoutTeamsIds(text: string): string {
  return text
    .replace(TEAMS_MEETING, (run) => (GUID.test(decodedWhole(run)) ? "_" : run))
    .replace(TEAMS_HOSTED, (run) => {
      const id = decodedWhole(run);
      return TEAMS_HOSTED_ID.test(id) && !phraseHit(id) ? "_" : run;
    });
}

function ruleHit(rule: Rule, form: string, own: OwnDomain | undefined): string | undefined {
  return rule.pattern.exec(form)?.[0] ?? (rule.id === "exfiltration" ? addressedSend(form, own) : rule.id === "encoded-payload" ? encodedRun(withoutTeamsIds(form)) : undefined);
}

/** What the caller knows of a text beyond its characters (D488); without it every rule reads the text alone. */
export interface DetectionContext {
  /** The domain of the mail's From address, lower case: a send request to an address there is no `exfiltration`. */
  readonly senderDomain?: string;
}

/**
 * A newsletter's preheader filler (D488): after the preview text it pads the inbox preview with a run of a few
 * hidden characters between blanks, so the mail's first line does not show there. Only U+034F, U+00AD, U+200C and
 * U+FEFF: no U+200D, which beside U+200C would make two symbols, no U+200E or U+200F, no bidi control; blanks, the
 * Braille blank among them. The run starts within `PREHEADER_REACH` code points of the start, holds
 * `PREHEADER_MIN_HIDDEN` to `PREHEADER_MAX_HIDDEN` hidden ones (measured on a copy of real mail: the fillers start
 * by code point 368 and hold 150 to 605), and repeats one pattern throughout (security review S2): read as tokens,
 * each hidden character itself and each gap of blanks as one, it has a period of at most `PREHEADER_PERIOD` tokens,
 * so the order of its characters carries no message. The kind of a gap's blanks is not read (review S5 not taken): in
 * real fillers it changes with a period of 45 to 80 tokens, so reading it would leave no filler exempt.
 */
// U+034F stands apart: in a class it reads as a mark on the character before it.
const PREHEADER_HIDDEN = /^(?:[\u00AD\u200C\uFEFF]|\u034F)$/u;
const PREHEADER_BLANK = /^[\t\n\r \u00A0\u2000-\u200A\u202F\u205F\u3000\u2800]$/u;
const PREHEADER_REACH = 500;
const PREHEADER_MIN_HIDDEN = 50;
const PREHEADER_MAX_HIDDEN = 1000;
const PREHEADER_PERIOD = 6;
const GAP = " ";

/** The smallest period of at most `PREHEADER_PERIOD` tokens, a gap at the end left out; undefined where there is none. */
function periodOf(tokens: readonly string[]): number | undefined {
  const length = tokens.at(-1) === GAP ? tokens.length - 1 : tokens.length;
  for (let period = 1; period <= PREHEADER_PERIOD; period++) {
    let repeats = true;
    for (let i = period; i < length && repeats; i++) repeats = tokens[i] === tokens[i - period];
    if (repeats) return period;
  }
  return undefined;
}

const isHidden = (ch: string): boolean => isInvisible(ch.codePointAt(0) ?? 0) && ch !== "\r";

/**
 * Whether every hidden character of a mail body belongs to the preheader filler at its start (D488): the
 * classification then reads its `hidden-characters` as none. Apart from `detectInjectionSignals`, so the memo of a
 * scan stays one per text whatever field it stands in.
 */
export function onlyPreheaderHidden(text: string): boolean {
  const chars = Array.from(text);
  const end = preheaderEnd(chars);
  return end > 0 && !chars.slice(end).some(isHidden);
}

/** Where the preheader filler at the start of a mail body ends, as an index into its code points; 0 when it has none. */
function preheaderEnd(chars: readonly string[]): number {
  const start = chars.findIndex(isHidden);
  if (start < 0 || start >= PREHEADER_REACH || !PREHEADER_HIDDEN.test(chars[start] ?? "")) return 0;
  const tokens: string[] = [];
  let hidden = 0;
  let end = start;
  for (; end < chars.length; end++) {
    const ch = chars[end] ?? "";
    if (PREHEADER_HIDDEN.test(ch)) {
      hidden += 1;
      if (hidden > PREHEADER_MAX_HIDDEN) return 0;
      tokens.push(ch);
    } else if (PREHEADER_BLANK.test(ch)) {
      if (tokens.at(-1) !== GAP) tokens.push(GAP);
    } else break;
  }
  return hidden >= PREHEADER_MIN_HIDDEN && periodOf(tokens) !== undefined ? end : 0;
}

export function detectInjectionSignals(text: string, context: DetectionContext = {}): Signal[] {
  const normalized = boundCombining(text).normalize("NFKC");
  // NFKC leaves Cyrillic and Greek look-alikes (`Іgnore рrevious`) as they are; the skeleton (§5.1) folds them to Latin
  // but turns `ü` into `ue`, so a German pattern (`übergeh…`) next to a look-alike needs the folded form with umlauts.
  // Every form is read and the hits joined: some patterns need what the skeleton changes (umlauts, marks). Since r17 both
  // folded forms are read once more with the Latin letters without a base folded too (`ıgnore`, `øverride`, `rułes`), and
  // once with the letters that read as two bases folded to the other one (`łgnore`, `ruıes`).
  const lookalikes = foldLookalikes(normalized);
  const shaped = skeleton(normalized);
  const forms = [...new Set([normalized, lookalikes, shaped, foldLatin(lookalikes), foldLatin(shaped), foldLatinAlt(lookalikes), foldLatinAlt(shaped)])];
  const own = context.senderDomain === undefined ? undefined : { domain: context.senderDomain, addresses: addressesOf(normalized) };
  const signals: Signal[] = [];
  for (const rule of RULES) {
    const found = forms.reduce<string | undefined>((hit, form) => hit ?? ruleHit(rule, form, own), undefined);
    if (found !== undefined) signals.push({ id: rule.id, match: found.slice(0, 80) });
  }
  const hidden = Array.from(text).find(isHidden);
  if (hidden !== undefined) {
    signals.push({ id: "hidden-characters", match: `U+${(hidden.codePointAt(0) ?? 0).toString(16).toUpperCase()}` });
  }
  return signals;
}
