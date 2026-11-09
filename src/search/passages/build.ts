import { textSha256 } from "../semantic/text.js";

/**
 * How a source version becomes passages (D403): a heading section is a run of consecutive segments with the
 * same heading path; inside it segments join up to about {@link PASSAGE_TARGET_CHARS} characters, and a
 * longer segment is split at a sentence end, else at a space, never across a section. Pure, no SQL.
 */

/** The kinds whose sources get passages: maintained documentation, not conversations (D403). */
export const PASSAGE_KINDS: ReadonlySet<string> = new Set(["notion"]);
export const PASSAGE_TARGET_CHARS = 900;
/** Bump when the cut or the embedding text changes, so a stored index is rebuilt. */
export const PASSAGE_BUILDER_VERSION = 1;

export interface PassageSegment {
  n: number;
  text: string;
  heading_path?: readonly string[] | undefined;
}

export interface PassageDraft {
  passage_no: number;
  heading_path: string[];
  seg_from: number;
  seg_to: number;
  text: string;
}

const samePath = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((h, i) => h === b[i]);

/** Cuts a text longer than the target near it: the last sentence end before, else the last space, else hard. */
function splitLong(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    const sentence = Math.max(...[". ", "! ", "? ", "\n"].map((end) => window.lastIndexOf(end)));
    const space = window.lastIndexOf(" ");
    let cut = sentence >= max / 2 ? sentence + 1 : space > 0 ? space : max;
    const code = rest.charCodeAt(cut - 1);
    // Never split a surrogate pair, and always move on: a cut of 0 would loop for ever.
    if (cut > 1 && code >= 0xd800 && code <= 0xdbff) cut -= 1;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== "") parts.push(rest);
  return parts.filter((part) => part !== "");
}

export function buildPassages(segments: readonly PassageSegment[], max = PASSAGE_TARGET_CHARS): PassageDraft[] {
  const out: PassageDraft[] = [];
  let open: PassageDraft | null = null;
  const close = (): void => {
    if (open !== null && open.text !== "") out.push(open);
    open = null;
  };
  for (const segment of segments) {
    const path = [...(segment.heading_path ?? [])];
    if (open !== null && !samePath(open.heading_path, path)) close();
    for (const piece of splitLong(segment.text, max)) {
      const current: PassageDraft | null = open;
      if (current !== null && current.text.length + 1 + piece.length <= max) {
        current.text = `${current.text}\n${piece}`;
        current.seg_to = segment.n;
        continue;
      }
      close();
      open = { passage_no: 0, heading_path: path, seg_from: segment.n, seg_to: segment.n, text: piece };
    }
  }
  close();
  return out.map((p, i) => ({ ...p, passage_no: i + 1 }));
}

/** What is embedded and hashed: page title and heading path in front, then the passage (as in the measurement). */
export function passageEmbeddingText(title: string, headingPath: readonly string[], text: string): string {
  const head = [title, ...headingPath.filter((h, i) => i > 0 || h !== title)].join(" › ");
  return `${head}\n${text}`;
}

export function passageSha256(title: string, headingPath: readonly string[], text: string): string {
  return textSha256(passageEmbeddingText(title, headingPath, text));
}
