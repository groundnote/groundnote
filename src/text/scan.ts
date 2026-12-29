/*
 * How the scans of foreign text read it: the policy's ruleset (`src/decision/policy/ruleset.ts`, which re-exports and hashes
 * what is a table here) and the credential scan (`src/security/secrets.ts`). A leaf.
 */

/** A combining mark NFKC left on a letter or digit: the doubt `combining-mark` (§5.1). */
export const COMBINING_MARK = /[\p{L}\p{N}]\p{M}/u;

/**
 * A decimal digit that is not ASCII after NFKC (Arabic-Indic, Devanagari …): the shape patterns
 * only read ASCII digits, so such a text is the doubt `non-ascii-digits` (§5.1).
 */
export const NON_ASCII_DIGIT = /(?![0-9])\p{Nd}/u;

/** Every scanned text is cut here; a longer one adds the doubt `scan-truncated` (§5.1). */
export const SCAN_MAX_CHARS = 200_000;

const stickyCopies = new WeakMap<RegExp, RegExp>();

/**
 * The match of `pattern` exactly at `at`, or null. Runs on a private sticky copy (made once per
 * pattern), so the shared pattern's `lastIndex` stays untouched; matching is synchronous, so the
 * copy's `lastIndex` is never shared between two scans.
 */
export function stickyAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  let sticky = stickyCopies.get(pattern);
  if (sticky === undefined) {
    sticky = new RegExp(pattern.source, pattern.flags.includes("y") ? pattern.flags : `${pattern.flags}y`);
    stickyCopies.set(pattern, sticky);
  }
  sticky.lastIndex = at;
  return sticky.exec(text);
}

/** Every match of `pattern` in `text`, without touching the shared pattern's `lastIndex`. */
export function matchesOf(pattern: RegExp, text: string): RegExpExecArray[] {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  return [...text.matchAll(global)];
}

/**
 * Three or more single letters separated by horizontal space (`P a s s w o r t`, `n u l l`): the
 * shared reading of §5.2 and §5.3b joins them into one word.
 */
export const SPACED_LETTERS = /(?<![\p{L}\p{N}])\p{L}(?:[^\S\n\r]+\p{L}){2,}(?![\p{L}\p{N}])/gu;
export const SPACE_RUN = /[^\S\n\r]+/gu;

/** `text` with every run of `SPACED_LETTERS` joined into one word. */
export function joinSpacedLetters(text: string): string {
  return text.replace(SPACED_LETTERS, (run) => run.replace(SPACE_RUN, ""));
}
