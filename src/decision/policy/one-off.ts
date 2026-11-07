import { ONE_OFF_ANCHORS, ONE_OFF_BOUNDARY, ONE_OFF_BOUNDARY_WINDOW, ONE_OFF_KINDS, ONE_OFF_SPAN_AFTER, skeleton } from "./ruleset.js";

const KINDS: ReadonlySet<string> = new Set(ONE_OFF_KINDS);
/** Characters allowed between the span word and the second anchor: "bis zum 31.12.", "to the 3rd of …". */
const SPAN_GAP = 6;

/**
 * The first near time anchor in the statement of a rule or note that does not merely bound its validity
 * (practice test 2, Q6), as `<anchor id>`; `null` when there is none. "Diese Woche die Haken nachbestellen"
 * is one; "Ab 1.12. gilt der neue Preis" and "vom 1.12. bis 31.12." are not: two anchors joined by a span
 * word (`bis`, `to`, `–` …) are a validity, and neither counts. It reads the skeleton, as every scan does
 * (§5.1), so a look-alike letter hides no anchor; the skeleton keeps case, which tells `morgen` from `Morgen`.
 * Each pattern runs once and the hits are judged in text order over fixed windows, so the check stays linear.
 */
export function oneOffAnchor(kind: string, statement: string): string | null {
  if (!KINDS.has(kind)) return null;
  const text = skeleton(statement);
  const hits = ONE_OFF_ANCHORS.flatMap(({ id, pattern }) => [...text.matchAll(pattern)].map((hit) => ({ id, at: hit.index, end: hit.index + hit[0].length })));
  hits.sort((a, b) => a.at - b.at);
  let spanEnd = -1;
  for (const [i, { id, at, end }] of hits.entries()) {
    if (i === spanEnd) continue;
    // A span needs its second anchor right after the span word: "morgen bis 12 Uhr" or "tomorrow to Anna" is none.
    const word = ONE_OFF_SPAN_AFTER.exec(text.slice(end, end + ONE_OFF_BOUNDARY_WINDOW));
    const next = hits[i + 1];
    if (word !== null && next !== undefined && next.at - end <= word[0].length + SPAN_GAP) {
      spanEnd = i + 1;
      continue;
    }
    const before = text.slice(Math.max(0, at - ONE_OFF_BOUNDARY_WINDOW), at);
    if (!ONE_OFF_BOUNDARY.test(before)) return id;
  }
  return null;
}
