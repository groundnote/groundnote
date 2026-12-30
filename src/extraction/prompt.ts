import { z } from "zod";
import { ExtractionResult, type ContextPack, type RenderedPrompt } from "../contracts/extraction.js";
import { newBoundary, renderForModel, UNTRUSTED_PREAMBLE, type TextUnit } from "../security/untrusted.js";

/**
 * The frame around a pack (invariant 11): server text as is, every foreign text inside a block with a
 * boundary its author cannot know. The server renders it, so both runners send the same frame.
 */

const SYSTEM = [
  "You extract what was said, decided, promised and learned from one source for a company memory.",
  "You have no tools. Answer with one JSON object that matches the given schema and nothing else.",
  'If the source holds nothing worth keeping, answer {"nothing_found": true}.',
  "Rules:",
  "- quote: copy the words verbatim from the segment named in `segment`; at least 20 characters. Never paraphrase a quote.",
  "- statement: one plain sentence in the language of the source that the quote carries; never more than the quote says.",
  "- supersedes, corroborates, answers, motivated_by, fulfils: only refs listed under CANDIDATES or PREVIOUS ENTRIES, else leave them empty.",
  "- PREVIOUS ENTRIES lists the earlier entries of the whole source, also of segments outside this window: answer again only an entry a segment of THIS window still carries, with a quote from that segment, so the rerun does not retire it; leave out what no longer holds and what this window does not hold.",
  "- entity fields: an entity of a participant listed under PARTICIPANTS, or a handle new:<n> declared in new_entities. A new entity carries no identifier; set `participant` when it is one of the listed participants.",
  "- A subject field (fact.subject, resolution.subjects, trait.person) names who or what the statement is about; a role field (debtor, creditor, asked_by, asked_of, decided_by) names who holds that role. Take a participant only when the statement is about them or they hold the role, never the speaker only because they said it. A system, product, company, project or topic that is no participant: declare it in new_entities.",
  "- fact and trait `key` and `value`: key and value are both set or both null; value only with a key from TRAIT KEYS. With TRAIT KEYS (none) or no fitting key, both are null and the value goes into statement.",
  "- new_entities `type`: only one of ENTITY TYPES, spelled as listed.",
  "- relations `kind`: only one of RELATION KINDS, spelled as listed. Read it as a claim about the named one, 'this is a <kind> of ours', and write it only when the source carries that claim: a kind that is merely close makes a false claim. For many statements no kind is true; then, and when in doubt, leave the relation out and keep the statement.",
  "- resolution: rationale_state is `stated` only with a verbatim rationale_quote; never invent a reason. `stated` sets rationale and rationale_quote, `not-stated` sets both to null. Only a resolution has motivated_by.",
  "- commitment: `due` is a date only when the source names or implies one (`derived` for 'by Friday', counted from TODAY); else `none` with `stated`.",
  "- event: `occurred` fits `precision`: instant an ISO time in UTC ending in Z, day YYYY-MM-DD, month YYYY-MM.",
  "- reading: context is one sentence placing the statement; questions are how someone will later ask, at least one in German and one in English; applies_when is required for rule and note.",
  "- ATTACHMENT <n> heads the segments of a mail attachment: their text has no speaker, so never take the sender or a participant as having said it; quote from such a segment as from any other.",
  "- MAIL CONTEXT shows the start of the mail an attachment came with, for orientation only: never quote, cite or extract from it; it is extracted in a window of its own.",
  "- Only the kinds listed under KINDS.",
  "- Leave out advertising: an offer to the public, product news, a sale, a call to buy, subscribe, follow or register. The content decides, never the sender, the mailing list, an unsubscribe link or the number of readers.",
  "- Leave out what is worthless within days: an account balance or a stock level at one moment, a test message, a link, code or password valid for hours or days, boilerplate (legal notice, disclaimer, unsubscribe notice, registration data of a company). Contact details and the role of a person are no boilerplate, also in a signature.",
  "- 'derzeit', 'aktuell', 'bisher', 'currently' or 'so far' alone is no reason to leave a statement out: a lasting fact stays ('aktuell nutzen wir Anbieter X'). Leave out only a count or status that changes within days and has no date of its own ('bisher 300 Anmeldungen'). Never add a date the quote does not hold.",
  "- These exclusions never drop a commitment, an appointment, a decision, a rule, an offer made to a named or addressed person or company, an invoice or payment amount with its due date, an order or booking, or a change, date, term or price of an own contract, whether in a newsletter, a message to all, a meeting or a document. When in doubt whether a statement is one of these, keep it.",
  "- PREVIOUS ENTRIES go before the exclusions: an entry listed there that a segment of this window still carries is answered again, also when an exclusion would leave it out.",
  UNTRUSTED_PREAMBLE,
].join("\n");

/** Characters of the system prompt every call sends, the part a call may write to the cache. */
export const SYSTEM_PROMPT_CHARS = SYSTEM.length;

const plain = (text: string): TextUnit => ({ text, provenance: { kind: "groundnote" } });
const foreign = (text: string, source: string): TextUnit => ({ text, provenance: { kind: "untrusted", source } });

/**
 * The source attribute of every block from the extracted source, which the SOURCE line names. The message id
 * would repeat in each block header and is chosen by the sender; the server-written name carries no foreign text.
 */
const SRC = "src";

type PackSegment = ContextPack["segments"][number];

/**
 * The server line before the first segment of an attachment in the window (D414); the file name is foreign
 * text and stands only in a block. A window that starts inside an attachment says so.
 */
function attachmentHead(attachment: NonNullable<PackSegment["attachment"]>): TextUnit[] {
  if (attachment.part > 1) return [plain(`ATTACHMENT ${String(attachment.n)} continued, no speaker`)];
  return [plain(`ATTACHMENT ${String(attachment.n)} (${attachment.origin}), no speaker, file name:`), foreign(attachment.filename, SRC)];
}

/**
 * A mail's sender speaks every paragraph: one block before the segments says so once, instead of once per
 * segment. A window with more than one speaker keeps the speaker at each segment. The segments of an
 * attachment stand after their head line and have no speaker.
 */
function segmentUnits(segments: ContextPack["segments"]): TextUnit[] {
  const spoken = segments.filter((s) => s.attachment === undefined);
  const speakers = new Set(spoken.map((s) => s.speaker));
  const shared = speakers.size === 1;
  const units = shared
    ? [plain(spoken.length === segments.length ? "SPEAKER of every segment:" : "SPEAKER of every segment outside an attachment:"), foreign(spoken[0]?.speaker ?? "(unknown)", SRC), plain("SEGMENTS")]
    : [plain("SEGMENTS")];
  let open: number | null = null;
  for (const s of segments) {
    if (s.attachment !== undefined) {
      if (open !== s.attachment.n) units.push(...attachmentHead(s.attachment));
      open = s.attachment.n;
      units.push(plain(`segment ${String(s.n)}:`), foreign(s.text, SRC));
      continue;
    }
    open = null;
    if (shared) units.push(plain(`segment ${String(s.n)}:`), foreign(s.text, SRC));
    else units.push(plain(`segment ${String(s.n)}, speaker:`), foreign(s.speaker ?? "(unknown)", SRC), plain("text:"), foreign(s.text, SRC));
  }
  return units;
}

/** The start of the mail in a window of its attachment (D436); its segments stand in windows of their own. */
function mailContextUnits(context: NonNullable<ContextPack["mail_context"]>): TextUnit[] {
  const numbers = context.segments.map((s) => s.n);
  const span = numbers.length === 0 ? "no text" : `segments ${String(numbers[0])}-${String(numbers.at(-1))}`;
  const units = [plain(`MAIL CONTEXT, ${span}, extracted in their own window; cite nothing from it`)];
  if (context.sender !== null) units.push(plain("sender:"), foreign(context.sender, SRC));
  for (const s of context.segments) units.push(plain(`context segment ${String(s.n)}:`), foreign(s.text, SRC));
  return units;
}

function packUnits(pack: ContextPack, relationKinds: readonly string[]): TextUnit[] {
  const units: TextUnit[] = [
    plain(`SOURCE ${pack.source.kind}, version ${String(pack.source.version)}, at ${pack.source.occurred_at}; window ${String(pack.window.index)} of ${String(pack.window.count)}; quoted below as source=${SRC}`),
    plain(`TODAY ${pack.today}`),
    plain(`KINDS ${pack.kinds.join(", ")}`),
    plain(`TRAIT KEYS ${pack.trait_keys.length === 0 ? "(none)" : pack.trait_keys.join(", ")}`),
    plain(`ENTITY TYPES ${pack.entity_types.join(", ")}`),
    plain(`RELATION KINDS ${relationKinds.join(", ")}`),
  ];
  if (pack.source.title !== null) units.push(plain("TITLE"), foreign(pack.source.title, SRC));
  units.push(plain("PARTICIPANTS"));
  for (const p of pack.participants) {
    units.push(plain(`participant ${String(p.n)}, entity ${p.entity ?? "unresolved"}, name:`), foreign(p.name, SRC));
  }
  units.push(plain("CANDIDATES"));
  for (const c of pack.candidates) units.push(plain(`${c.ref} (${c.kind}, said ${c.said_at}):`), foreign(c.statement, c.ref));
  if (pack.previous !== null) {
    units.push(plain(`PREVIOUS ENTRIES of this source; changed segments: ${pack.previous.changed_segments.join(", ") || "(none)"}`));
    for (const e of pack.previous.entries) units.push(plain(`${e.ref} (${e.kind}, said ${e.said_at}):`), foreign(e.statement, e.ref));
  }
  if (pack.mail_context !== undefined) units.push(...mailContextUnits(pack.mail_context));
  units.push(...segmentUnits(pack.segments));
  return units;
}

/**
 * `relationKinds` is `graph.relation_kinds`, names the configuration checked (D501). They are no field of the pack: an
 * external runner that is not updated yet reads the pack strictly and sends the prompt as it came, so it names them too.
 */
export function renderPrompt(pack: ContextPack, relationKinds: readonly string[], boundary: string = newBoundary()): RenderedPrompt {
  return { system: SYSTEM, user: renderForModel(packUnits(pack, relationKinds), boundary, { foldRuns: true }) };
}

const REMEDY_MARK = "\nYOUR PREVIOUS ANSWER WAS REFUSED. Fix exactly these points and answer again:\n";

/** The remedy of a refused output, added to the prompt for the one more attempt (P5); a newer one replaces an older. */
export function withRemedy(prompt: RenderedPrompt, remedy: string): RenderedPrompt {
  const at = prompt.user.lastIndexOf(REMEDY_MARK);
  const base = at < 0 ? prompt.user : prompt.user.slice(0, at);
  return { system: prompt.system, user: `${base}${REMEDY_MARK}${remedy}` };
}

let schema: Record<string, unknown> | undefined;

/** JSON Schema of `ExtractionResult`, for a model API that enforces one; the server still checks with Zod. */
export function outputSchema(): Record<string, unknown> {
  schema ??= z.toJSONSchema(ExtractionResult, { unrepresentable: "any", io: "input" }) as Record<string, unknown>;
  return schema;
}

/** The one property the model answers under: a model API takes an object schema, never a union, at its root. */
const ANSWER_KEY = "answer";

/**
 * `outputSchema()` as one object with the result under `answer`: the subscription CLI turns the schema
 * into a tool input, which refuses `oneOf` at the root and does not know the 2020-12 `$schema` dialect.
 */
export function wrappedSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const inner = Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema"));
  return { type: "object", properties: { [ANSWER_KEY]: inner }, required: [ANSWER_KEY], additionalProperties: false };
}

/** The result inside a wrapped answer; anything else goes on unchanged, so `checkWindow` refuses it with its own issue. */
export function unwrapAnswer(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && ANSWER_KEY in value) return (value as Record<string, unknown>)[ANSWER_KEY];
  return value;
}

