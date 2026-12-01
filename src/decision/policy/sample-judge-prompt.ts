import { z } from "zod";
import type { RenderedPrompt } from "../../contracts/extraction.js";
import { wrappedSchema } from "../../extraction/prompt.js";
import { newBoundary, RENDERED_LINE_BREAK, renderForModel, UNTRUSTED_PREAMBLE, type TextUnit } from "../../security/untrusted.js";
import { SampleJudgeAnswer } from "../../trust/sample-judge-schemas.js";

/*
 * The frame of the sample judge (D479, D490), rendered by the server so every runner sends the same frame around the
 * same foreign text: the classes and reasons as server text, statement and window as untrusted units under a fresh
 * boundary (invariant 11). The statement is foreign too: a model read it out of the same source. A new wording gets a new
 * `SAMPLE_JUDGE_PROMPT_VERSION`.
 */

export const SAMPLE_JUDGE_PROMPT_VERSION = "sj1";

const SYSTEM = [
  "You check one statement a company memory adopted without a person against the window of the source it was taken from.",
  "You have no tools. Answer with one JSON object that matches the given schema and nothing else.",
  "Classes and reasons:",
  "- right, stated: the window states what the statement says.",
  "- wrong, contradicted: a passage of the window says otherwise. evidence: that passage.",
  "- wrong, misread: the statement gets who, what or when wrong. evidence: the passage it misreads.",
  "- wrong, not-stated: the window does not say it. No evidence.",
  "- advert, advertising: the source offers something to the public, product news, a sale, a call to buy, subscribe or register. evidence: a passage that shows it.",
  "- advert, circular: the source is a message sent alike to many. evidence: a passage that shows it.",
  "- worthless: the window states it, but it is worth nothing to keep. snapshot: a balance, stock or count at one moment. boilerplate: legal notice, disclaimer, unsubscribe notice. test-message: a test. expiring-link: a link, code or password valid for hours or days. undated-current: a status that changes within days and has no date of its own.",
  "evidence: copy the passage from the window word for word, at least 20 characters; leave out the >> and > marks at line starts and the \u23CE that stands for a line break.",
  UNTRUSTED_PREAMBLE,
].join("\n");

const plain = (text: string): TextUnit => ({ text, provenance: { kind: "groundnote" } });
/** A line-break mark the source holds itself, in the label form `neutralize` gives the block marks. */
const OWN_MARK = "[U+23CE]";

/** Foreign text with its own line-break marks labelled, so every mark of the rendered prompt is a line break. */
const foreign = (text: string): TextUnit => ({ text: text.replaceAll(RENDERED_LINE_BREAK.trim(), OWN_MARK), provenance: { kind: "untrusted", source: "src" } });

/** The prompt for one item; `kind` is the server's name of the statement's kind. */
export function renderSampleJudgePrompt(item: { kind: string; statement: string; window: string }, boundary: string = newBoundary()): RenderedPrompt {
  const units = [plain(`STATEMENT (${item.kind}):`), foreign(item.statement), plain("WINDOW (>> marks the lines the statement was quoted from):"), foreign(item.window)];
  return { system: SYSTEM, user: renderForModel(units, boundary) };
}

/** Evidence as the window holds it: a rendered line break is a line break again, a labelled mark the source's own. */
export function evidenceAsShown(evidence: string): string {
  return evidence.replaceAll(RENDERED_LINE_BREAK.trim(), "\n").replaceAll(OWN_MARK, RENDERED_LINE_BREAK.trim());
}

let schema: Record<string, unknown> | undefined;

/** JSON Schema of `SampleJudgeAnswer`, wrapped under `answer` as the subscription CLI needs it; the server still checks with Zod. */
export function sampleJudgeAnswerSchema(): Record<string, unknown> {
  schema ??= wrappedSchema(z.toJSONSchema(SampleJudgeAnswer, { unrepresentable: "any", io: "input" }));
  return schema;
}
