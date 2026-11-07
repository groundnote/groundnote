import { tokenize } from "./terms.js";

/**
 * A variant as an FTS5 prefix phrase `"<tokens>"*`. Only letter/digit tokens reach the phrase and
 * any `"` is doubled, so operators (`NEAR`, `AND`, `*`, `:`, parentheses) in user text are inert.
 */
export function prefixPhrase(variant: string): string | null {
  const tokens = tokenize(variant);
  if (tokens.length === 0) return null;
  return `"${tokens.join(" ").replaceAll('"', '""')}"*`;
}

/** All variants joined with `OR`; null when nothing searchable is left (section 7.3). */
export function buildMatch(variants: readonly string[]): string | null {
  const phrases = new Set<string>();
  for (const variant of variants) {
    const quoted = prefixPhrase(variant);
    if (quoted !== null) phrases.add(quoted);
  }
  return phrases.size === 0 ? null : [...phrases].join(" OR ");
}
