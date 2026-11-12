const ALL_MARKS = /^\p{M}+$/u;
const IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
const MAX_MARK_RUN = 30;
const BASE = 1;
const MARK = 2;
const TRANSPARENT = 3;
/** What each code point is to a run of marks, filled on first sight: normalizing one per position would cost more than the sort. */
const KINDS = new Uint8Array(0x110000);

/**
 * A mark by what NFKD makes of it (`U+FF9E` becomes one only then). A default-ignorable leaves a run
 * open: the scan's skeleton strips it before normalizing, and the marks around it meet.
 */
function kindOf(code: number): number {
  const known = KINDS[code] ?? 0;
  if (known !== 0) return known;
  const char = String.fromCodePoint(code);
  const kind = IGNORABLE.test(char) ? TRANSPARENT : ALL_MARKS.test(char.normalize("NFKD")) ? MARK : BASE;
  KINDS[code] = kind;
  return kind;
}

/**
 * Cuts a run of combining marks to 30, the limit of Unicode's stream-safe format (UAX #15). NFKC sorts
 * such a run in quadratic time, and one stored text of them blocked the event loop for over a minute.
 * A loop, because a regular expression over a run of millions overflows the stack. Only marks go:
 * what a run hides, such as a direction override, must reach the detector. With `marker`, its text for the
 * number of marks a run lost stands where that run ends, for a display that must not differ silently.
 */
export function boundCombining(text: string, marker?: (dropped: number) => string): string {
  const parts: string[] = [];
  let kept = 0;
  let run = 0;
  let dropped = 0;
  const flush = (at: number): void => {
    if (dropped === 0 || marker === undefined) return;
    if (at > kept) parts.push(text.slice(kept, at));
    parts.push(marker(dropped));
    kept = at;
    dropped = 0;
  };
  for (let at = 0; at < text.length; ) {
    const code = text.codePointAt(at) ?? 0;
    const width = code > 0xffff ? 2 : 1;
    const kind = kindOf(code);
    if (kind === BASE) {
      flush(at);
      run = 0;
    }
    if (kind === MARK && ++run > MAX_MARK_RUN) {
      if (at > kept) parts.push(text.slice(kept, at));
      kept = at + width;
      dropped += 1;
    }
    at += width;
  }
  flush(text.length);
  parts.push(text.slice(kept));
  return parts.join("");
}
