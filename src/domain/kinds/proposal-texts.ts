import type { ProposalInput } from "../proposal-schemas.js";
import { detailTexts } from "./details.js";

/** One scanned text and the field it came from (§5.4 `injection` field names). */
export interface ScanText {
  field: string;
  text: string;
}

/**
 * The P texts of §5.1: statement, quote, source link, every keyword, every relation name and ref, speaker. Here, not in
 * the classification, so the look-alike check of the default view (`src/trust/level.ts`) reads the same fields without
 * reaching into the decision path (§17.9 S1).
 */
export function proposalTexts(request: ProposalInput): ScanText[] {
  return [
    { field: "statement", text: request.statement },
    { field: "quote", text: request.source.quote },
    ...(request.source.link === null || request.source.link === undefined ? [] : [{ field: "link", text: request.source.link }]),
    ...request.keywords.map((text) => ({ field: "keywords", text })),
    ...request.relations.flatMap((r) => [r.name, ...(r.ref === null ? [] : [r.ref])].map((text) => ({ field: "relations", text }))),
    ...(request.speaker === null ? [] : [{ field: "speaker", text: request.speaker }]),
    ...detailTexts(request.kind, request.details ?? null),
    ...readingScanTexts(request.reading ?? null),
  ];
}

/** Reading fields pass the same detectors as a statement (docs/memory.md, "Reading fields"). */
function readingScanTexts(reading: ProposalInput["reading"]): ScanText[] {
  if (reading === null || reading === undefined) return [];
  return [
    { field: "reading.context", text: reading.context },
    ...reading.questions.map((q) => ({ field: "reading.questions", text: q.text })),
    ...(reading.applies_when === null ? [] : [{ field: "reading.applies_when", text: reading.applies_when }]),
  ];
}
