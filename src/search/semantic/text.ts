import { createHash } from "node:crypto";
import { z } from "zod";

const Keywords = z.array(z.string());
const Relations = z.array(z.object({ kind: z.string(), name: z.string() }));

/** The stored columns of a rule version that go into its embedding (JSON arrays as stored). */
export interface EmbeddingSource {
  statement: string;
  keywords: string;
  relations: string;
}

/**
 * Statement, keywords and relations of a version (docs/search/stages-b-c.md §5.3). Quote, speaker
 * and source link stay out: they are source text, often personal data, so a source redaction never
 * has to touch a vector.
 */
export function embeddingText(version: EmbeddingSource): string {
  const keywords = Keywords.parse(JSON.parse(version.keywords)).join(", ");
  const relations = Relations.parse(JSON.parse(version.relations))
    .map((r) => `${r.kind} ${r.name}`)
    .join(", ");
  return `${version.statement}\n${keywords}\n${relations}`;
}

/** Hash stored with a rule vector: a vector whose hash differs from the current text is stale. */
export function textSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
