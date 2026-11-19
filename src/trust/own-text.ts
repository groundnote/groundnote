/**
 * The operator's own text of a sent mail (architecture.md §17.3, condition 5): the lines before the first reply or
 * forward marker. A customer's words quoted below such a marker are not the operator's statement, so a quote found
 * only there does not carry the ground `operator-self`. A quote without a marker the list knows stays residual R2
 * (§17.9 S2): the cut errs towards keeping text out, never towards taking more in.
 */

/** A line that alone starts quoted or forwarded text. */
const MARKER_LINES: readonly RegExp[] = [
  /^\s*>/,
  /^\s*-{2,}\s*(?:original message|ursprüngliche nachricht)\s*-{2,}\s*$/i,
  /^\s*(?:from|von)\s*:/i,
  /^\s*-{2,}\s*(?:forwarded message|weitergeleitete nachricht)\s*-{2,}\s*$/i,
  /^\s*(?:begin forwarded message|anfang der weitergeleiteten nachricht)\s*:\s*$/i,
];

/**
 * `On … wrote:` and `Am … schrieb …:`, which a client may wrap onto a second line. Read with string steps, not one
 * pattern: a pattern with two open spans takes quadratic time on a long line (V7b security review, S4).
 */
function isAttribution(text: string): boolean {
  const line = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!line.endsWith(":")) return false;
  const body = line.slice(0, -1).trimEnd();
  if (body.startsWith("on ")) return body.length > "on  wrote".length && body.endsWith(" wrote");
  return body.startsWith("am ") && body.indexOf(" schrieb", 2) > 2;
}

function startsQuote(lines: readonly string[], i: number): boolean {
  const line = lines[i] ?? "";
  if (MARKER_LINES.some((marker) => marker.test(line))) return true;
  if (isAttribution(line)) return true;
  const next = lines[i + 1];
  return next !== undefined && /^\s*(?:on|am)\s/i.test(line) && isAttribution(`${line} ${next}`);
}

/** The text before the first marker line; the whole text when there is none. */
export function ownText(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  const cut = lines.findIndex((_, i) => startsQuote(lines, i));
  return cut === -1 ? text : lines.slice(0, cut).join("\n");
}
