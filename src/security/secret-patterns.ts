import { joinSpacedLetters } from "../text/scan.js";

/*
 * The patterns of the credential scan (docs/approval-modes.md §5.2), read by `secrets.ts`. They stay part of the ruleset:
 * `src/decision/policy/ruleset.ts` hashes them, so a change here needs a new ruleset as before.
 */

export type SecretPatternId =
  | "sec-pem"
  | "sec-aws"
  | "sec-github"
  | "sec-groundnote"
  | "sec-slack"
  | "sec-stripe"
  | "sec-google"
  | "sec-ai-key"
  | "sec-jwt"
  | "sec-url-credentials"
  | "sec-assignment";

/**
 * The key formats of §5.2 that are plain patterns, in table order. Each starts at a fixed literal
 * and has no requirement after an unbounded run, so it scans in linear time. `sec-jwt`,
 * `sec-url-credentials` and `sec-assignment` are the anchored scans below.
 */
export const SECRET_PATTERNS: readonly { id: SecretPatternId; pattern: RegExp }[] = [
  { id: "sec-pem", pattern: /-----BEGIN [A-Z0-9 ]+-----/ },
  { id: "sec-aws", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: "sec-github", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  { id: "sec-groundnote", pattern: /\bgna?_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/ },
  { id: "sec-slack", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { id: "sec-stripe", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { id: "sec-google", pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
  { id: "sec-ai-key", pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/ },
];

/**
 * `sec-jwt` (`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`) read over the runs of
 * `JWT_RUN`: three runs joined by single dots, the first holding `eyJ` at a word boundary, the
 * second starting with it, each with `JWT_PART_MIN` characters after `eyJ` (the third in full).
 * As a regex it backtracks quadratically on `eyJ-eyJ-…`; over the runs it is linear.
 */
export const JWT_RUN = /[A-Za-z0-9_-]+/g;
export const JWT_PREFIX = "eyJ";
export const JWT_PART_MIN = 8;

/**
 * `sec-url-credentials` (`[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@`, case-insensitive) anchored at
 * each `://`: the run of `URL_SCHEME_CHAR` right before it holds a letter, and `URL_USERINFO`
 * matches right after it. The runs of two `://` never overlap, so the scan is linear.
 */
export const URL_NEEDLE = "://";
export const URL_SCHEME_CHAR = /[a-z0-9+.-]/i;
export const URL_SCHEME_LETTER = /[a-z]/i;
export const URL_USERINFO = /[^/\s:@]+:[^/\s@]+@/y;

/**
 * `sec-assignment` (§5.2, r7), read per non-empty segment: the skeleton split at line breaks and
 * sentence ends (`SECRET_SEGMENT_END`). A segment names a credential (a strong keyword) when its
 * keyword form (lowercase, `SPACED_LETTERS` joined) holds a `SECRET_SHORT` word, or, with dashes
 * between two letters removed (`Pass-wort`, `WLAN-Passwort` → `wlanpasswort`), a `SECRET_STEM`
 * anywhere in a word (`Router Passwords`, `Kennwort-WLAN`, `Adminpwd`) or a one-edit typo of a
 * `SECRET_TYPO_STEMS` word. No operator is needed: such a segment with any value-like token is a
 * secret, and one without also reads the next non-empty segment. Weak keywords
 * (`SECRET_KEY_WORD`) count only with a value after them in the same segment.
 */
export const SECRET_SEGMENT_END = /[\n\r\u2028\u2029]+|(?<![.!?;])[.!?;]+(?=\s|$)/u;
export const SECRET_STEM =
  /passw|kennwort|kennwoert|kennw(?!\p{L})|pwd|zugangsdat|credential|secret|(?:access|auth|bearer|zugangs|api|admin|refresh|session)[\s_]?tokens?|\p{L}tokens?(?!\p{L})|passcode|passphrase|geheimzahl|geheimnummer|(?:tuer|tor|zugangs|alarm|tresor|safe|sicherheits|wlan|wifi|zahlen)code|(?:api|access|private)[\s_]?key|(?:zugangs|sicherheits|netzwerk|wlan|wifi|api|lizenz)schluessel/u;
/**
 * Short keywords, as a word or a dash-separated part of one (`PIN-Code`, `TAN-Nummer`, `TAN12345678`).
 * r13: `pass` in the middle of a dash compound, with a letter and a dash on both sides (`Benefits-Pass-Konten`),
 * names what the compound ends in, often a product, and counts only as a weak keyword (`SECRET_KEY_WORD`): an
 * invoice number in the sentence of such a compound once rejected a whole extraction job as a secret. At the
 * start or end of a compound (`Pass-Code`, `WLAN-Pass`, `Router-Pass`), and in the middle before a credential
 * ending (`WLAN-Pass-Schlüssel`, `Router-Pass-Daten`, `Admin-Pass-Hash`, `WLAN-Pass-Key`), it stays strong;
 * `-Wort`, `-Phrase` and `-Code` need no ending here, `SECRET_STEM` reads them joined (`passw`, `passphrase`,
 * `passcode`). The lookarounds
 * stand after the literal, so they run only where `pass` matched.
 */
export const SECRET_SHORT =
  /(?<!\p{L})(?:pin|tan|otp|pw|pass(?:(?![\p{Pd}\u2212]+\p{L})|(?<!\p{L}[\p{Pd}\u2212]+pass)|(?=[\p{Pd}\u2212]+(?:schluessel|daten|hash|key))))s?(?!\p{L})/u;
export const INTRA_WORD_DASH = /(?<=\p{L})[\p{Pd}\u2212]+(?=\p{L})/gu;
/**
 * r7 weak keywords: bare whole words (or dash-separated parts) that name a credential only with a
 * value-like token after them in the same segment (`Der Schlüssel fürs WLAN: …`, `Wifi key is …`,
 * `Der Code ist 4711`): `key(s)`, `schluessel(n)`, `token(s)`, and `code(s)` before `:`, `=` or a
 * verbal operator. They read the next segment only when theirs ends in a label
 * (`SECRET_LABEL_END`: `Token:` and the value on the next line), so `Key points. Revenue 2026 …`
 * is no secret; without a value they are none either (`token` alone is `access-kw`). Compounds
 * such as `Zugangstoken`, `Accesstoken`, `Admin-Token` are strong (`SECRET_STEM`). r13: `pass` in the
 * middle of a dash compound (`Benefits-Pass-Konten`, see `SECRET_SHORT`).
 */
export const SECRET_KEY_WORD =
  /(?<!\p{L})(?:keys?|schluessel(?:n)?|tokens?)(?!\p{L})|(?<!\p{L})codes?(?=\s*[:=]|\s+(?:ist|lautet|is|sind)(?!\p{L}))|pass(?<=\p{L}[\p{Pd}\u2212]+pass)(?=[\p{Pd}\u2212]+\p{L})/u;
/**
 * r5: one-edit typos (`Paswort`, `Pasword`, `Kenwort`) of `SECRET_TYPO_STEMS` inside a word;
 * substitutions only for `SECRET_TYPO_SUBSTITUTE`, so `Kennwert` is no `Kennwort`.
 */
export const SECRET_LABEL_END = /(?:[:=>\u2192\u21d2\u2236]|(?<!\p{L})(?:ist|is|lautet|lauten|sind|are))$/iu;
export const SECRET_TYPO_STEMS = ["passwort", "password", "kennwort"] as const;
export const SECRET_TYPO_SUBSTITUTE = ["passwort", "password"] as const;
export const LETTER_RUN = /\p{L}{5,}/gu;

/** Whether `a` becomes `b` by one deletion, insertion, adjacent swap or (with `substitute`) replacement. */
function oneEdit(a: string, b: string, substitute: boolean): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i += 1;
  if (short.length < long.length) return short.slice(i) === long.slice(i + 1);
  if (substitute && short.slice(i + 1) === long.slice(i + 1)) return true;
  return short[i] === long[i + 1] && short[i + 1] === long[i] && short.slice(i + 2) === long.slice(i + 2);
}

/**
 * A window of a word within one edit of a typo stem. One edit touches at most two neighbouring
 * letters, so a window keeps the stem's first three letters at its start or its last three at its
 * end; only the windows at an occurrence of those three letters are compared: linear.
 */
function hasStemTypo(form: string): boolean {
  for (const [word] of form.matchAll(LETTER_RUN)) {
    for (const stem of SECRET_TYPO_STEMS) {
      const substitute = (SECRET_TYPO_SUBSTITUTE as readonly string[]).includes(stem);
      const head = stem.slice(0, 3);
      const tail = stem.slice(-3);
      const sizes = [stem.length - 1, stem.length, stem.length + 1];
      const fits = (at: number, size: number): boolean =>
        at >= 0 && at + size <= word.length && oneEdit(word.slice(at, at + size), stem, substitute);
      for (let p = word.indexOf(head); p >= 0; p = word.indexOf(head, p + 1)) {
        if (sizes.some((size) => fits(p, size))) return true;
      }
      for (let p = word.indexOf(tail); p >= 0; p = word.indexOf(tail, p + 1)) {
        if (sizes.some((size) => fits(p + 3 - size, size))) return true;
      }
    }
  }
  return false;
}

/** The keyword form of a skeleton text and where the value of its first `SECRET_KEY_WORD` may start (-1 without one). */
export function keyWordEnd(shaped: string): { form: string; end: number } {
  const form = keywordForm(shaped);
  const match = SECRET_KEY_WORD.exec(form);
  return { form, end: match === null ? -1 : match.index + match[0].length };
}
/**
 * A token (a run of non-space characters, cut of what is neither letter nor digit at both ends)
 * is value-like with at least `SECRET_VALUE_MIN` characters and a digit (`4711`, `4-stellig`,
 * `Gx7!k2pQ`), or letters with one of `SECRET_VALUE_SYMBOL` inside, or with
 * `SECRET_VALUE_JOINS_MIN` dots or dashes between letters (`Sonne.Mond-Stern`,
 * `correct-horse-battery-staple`; one alone is `E-Mail`), when it names no credential itself
 * (`ab#cd`, but not `Login/Passwort`).
 */
export const SECRET_VALUE_MIN = 4;
export const SECRET_VALUE_SYMBOL = /[!@#$%^&*_+=?/\\|~<>{}[\]()§]/u;
export const SECRET_VALUE_JOIN = /(?<=[\p{L}\p{N}])[.\p{Pd}\u2212](?=[\p{L}\p{N}])/gu;
export const SECRET_VALUE_JOINS_MIN = 2;
/** The candidate tokens of a segment: runs of non-space characters. */
export const SECRET_VALUE_TOKEN = /\S+/u;
/**
 * An operator glued to a token (`passwort:abc!def`, `pwd=Sonne#Mond`): the parts around it are tried as values too.
 * An arrow starts only at the first dash of a run: a plain `-+>` retried the whole run from every dash, quadratic in
 * a run without `>` (199 000 dashes took a minute, R4).
 */
export const SECRET_ATTACHED_OPERATOR = /[:=\u2192\u21d2\u2236]+|(?<!-)-+>/u;
/** What `trimmed` keeps at a token's ends; a digit and a letter of the value checks. */
export const SECRET_WORD_CHAR = /[\p{L}\p{N}]/u;
export const SECRET_VALUE_DIGIT = /[0-9]/;
export const SECRET_VALUE_LETTER = /\p{L}/u;

/** The keyword form of one segment: lowercase, single letters joined, for `SECRET_SHORT`. */
function keywordForm(segment: string): string {
  return joinSpacedLetters(segment.toLowerCase());
}

/** Whether a skeleton text names a credential (§5.2 step 1). */
export function namesCredential(shaped: string): boolean {
  const form = keywordForm(shaped);
  if (SECRET_SHORT.test(form)) return true;
  const joined = form.replace(INTRA_WORD_DASH, "");
  return SECRET_STEM.test(joined) || hasStemTypo(joined);
}
