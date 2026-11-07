import { REDACTED_TEXT } from "../../src/db/redaction-columns.js";
import { embeddingText, textSha256 } from "../../src/search/semantic/text.js";

export { FAKE_SPEC, FakeEmbedder, fakeHandle } from "../search/semantic/fake-embedder.js";

/** The hash a pass would compute for a redacted rule's marker text. */
export const MARKER_TEXT_HASH = textSha256(embeddingText({ statement: REDACTED_TEXT, keywords: "[]", relations: "[]", reading: null, source_id: "manual:marker", said_at: "2026-03-12T09:00:00Z" }));
