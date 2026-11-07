import { createHash } from "node:crypto";
import { z } from "zod";
import { StoredReading } from "../../contracts/kinds.js";

const Keywords = z.array(z.string());
/** The kind prefix of a source id (`mail:<…>` gives `mail`); the rest of the id never enters the text. */
const SOURCE_KIND = /^([a-z]+):/;
const Relations = z.array(z.object({ kind: z.string(), name: z.string() }));

/** The stored columns of a rule version that go into its embedding (JSON as stored). */
export interface EmbeddingSource {
  statement: string;
  keywords: string;
  relations: string;
  /** `StoredReading` as stored; NULL for an entry without reading fields and after a rule redaction. */
  reading: string | null;
  source_id: string;
  said_at: string;
}

/** Context, questions and applies_when of a stored reading, each null where nobody supplied it. */
function readingParts(reading: string | null): { context: string | null; questions: string[]; appliesWhen: string | null } {
  if (reading === null) return { context: null, questions: [], appliesWhen: null };
  const r = StoredReading.parse(JSON.parse(reading));
  return {
    context: r.context?.value ?? null,
    questions: r.questions?.value.map((q) => q.text) ?? [],
    appliesWhen: r.applies_when?.value ?? null,
  };
}

/**
 * The reading fields as one text for the `reading` column of stage a (docs/memory.md, "Reading
 * fields"); empty without them. Paraphrase like the statement, so a rule redaction clears it.
 */
export function readingText(reading: string | null): string {
  const parts = readingParts(reading);
  return [parts.context, ...parts.questions, parts.appliesWhen].filter((t) => t !== null).join(" ");
}

/**
 * The deterministic part of the context (docs/memory.md, "Reading fields"): the source kind (the
 * prefix of `source_id`, never the id itself) and the month of `said_at`. Built here and never
 * stored, so it cannot drift from the version it describes. The month is the UTC month of the
 * stored instant: the embedding path has no instance zone, and a day off at a month's edge only
 * blurs a hint, it hides nothing.
 */
function sourceContext(version: EmbeddingSource): string {
  // Matched here instead of parsing `SourceKind`: contracts/output.ts would pull the connector and
  // identity contracts into the closure of the redaction replay CLI (test/arch AT6).
  const kind = SOURCE_KIND.exec(version.source_id)?.[1];
  if (kind === undefined) throw new Error("source id without a kind prefix");
  return `${kind}, ${version.said_at.slice(0, 7)}`;
}

/**
 * Statement, keywords and relations of a version, then its reading fields and the source kind and
 * month (docs/search/stages-b-c.md §5.3). Quote, speaker and source link stay out: they are source
 * text, often personal data, so a source redaction never has to touch a vector. The reading fields
 * are paraphrase like the statement and go with it on a rule redaction.
 */
export function embeddingText(version: EmbeddingSource): string {
  const keywords = Keywords.parse(JSON.parse(version.keywords)).join(", ");
  const relations = Relations.parse(JSON.parse(version.relations))
    .map((r) => `${r.kind} ${r.name}`)
    .join(", ");
  const reading = readingParts(version.reading);
  const lines = [version.statement, keywords, relations];
  if (reading.context !== null) lines.push(reading.context);
  if (reading.questions.length > 0) lines.push(reading.questions.join(" / "));
  if (reading.appliesWhen !== null) lines.push(reading.appliesWhen);
  lines.push(sourceContext(version));
  return lines.join("\n");
}

/** Hash stored with a rule vector: a vector whose hash differs from the current text is stale. */
export function textSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
