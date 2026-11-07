import type { VersionedEntryRef } from "../contracts/output.js";

/** At most this many sentences, and the summary goes when more than this share was struck (docs/memory.md §5). */
export const SUMMARY_MAX_SENTENCES = 8;
export const SUMMARY_MAX_STRUCK = 0.2;

export interface SummarySentence {
  text: string;
  refs: string[];
}

/**
 * Writes the summary of a page from its lines; a model behind it, optional and off by default
 * (`memory.knowledge_page.summary`). It gets only what the page shows.
 */
export interface SummaryWriter {
  write(lines: readonly { ref: string; statement: string }[]): Promise<readonly SummarySentence[]>;
}

type Ref = ReturnType<typeof VersionedEntryRef.parse>;

/**
 * Code strikes every sentence without a ref of the page and every sentence past the eighth, and drops
 * the summary when more than a fifth of what the model wrote was struck. Null: no summary.
 */
export function checkSummary(sentences: readonly SummarySentence[], pageRefs: ReadonlySet<string>): { text: string; refs: Ref[] }[] | null {
  if (sentences.length === 0) return null;
  const kept = sentences.filter((s, i) => i < SUMMARY_MAX_SENTENCES && s.text.trim().length > 0 && s.text.length <= 600 && s.refs.length > 0 && s.refs.every((ref) => pageRefs.has(ref)));
  if (kept.length === 0 || (sentences.length - kept.length) / sentences.length > SUMMARY_MAX_STRUCK) return null;
  return kept.map((s) => ({ text: s.text, refs: [...s.refs] as Ref[] }));
}
