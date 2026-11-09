import { z } from "zod";
import { ENTRY_KINDS } from "../config/memory/kinds.js";

/**
 * The output schema the Messages API compiles (`output_config.format`). The API refuses more than 16
 * parameters with a union (`anyOf`, nullable) and, by probe, a grammar that grows with every optional
 * field: `ExtractionResult` has 62 unions, and a flat entry with the `details` fields of every kind as
 * optional fields still failed as "compiled grammar is too large". This form has no optional field
 * and no union at the root: one entry with `kind` as discriminator and `details` as the JSON text of
 * the kind's object. It only shapes what the model writes: `fromApiForm` turns the answer back into
 * the contract's shape without dropping anything, and `checkWindow` still parses it with the full
 * `ExtractionResult`, bounds, refinements and the strict objects included.
 */

const text = z.string();
const nullableText = z.string().nullable();
const refs = z.array(z.string());

/** The fields of `details` per kind, as the model reads them in the schema. */
export const DETAILS_GUIDE = [
  "JSON text of the details object of this entry's kind, every field set, null where the source says nothing; the text null for rule and note.",
  'fact: {"subject": the entity the fact is about, never the speaker only for saying it, "key": key from TRAIT KEYS or null, "value": text or null; key and value are both set or both null}.',
  'resolution: {"subjects": [entity], "decided_by": [entity], "rationale_state": "stated" or "not-stated", "rationale": text or null, "rationale_quote": verbatim text or null, "alternatives": [text]}.',
  'commitment: {"debtor": entity who promised, "creditor": entity promised to, or null, "due": "YYYY-MM-DD" or "none", "due_basis": "stated" or "derived"}.',
  'question: {"asked_by": entity or null, "asked_of": entity or null}.',
  'trait: {"person": entity, "key": key from TRAIT KEYS or null, "value": text or null, "self_stated": true or false; key and value are both set or both null}.',
  'event: {"occurred": date of its precision, "precision": "instant", "day" or "month", "participants": [entity]}.',
  "An entity is entity/<id> from PARTICIPANTS or new:<n> from new_entities.",
].join(" ");

const ApiEntry = z
  .object({
    kind: z.enum(ENTRY_KINDS),
    statement: text,
    segment: z.number().int(),
    quote: text,
    relations: z.array(z.object({ kind: text, name: text, ref: nullableText }).strict()),
    keywords: z.array(text),
    valid_from: nullableText,
    valid_until: nullableText,
    supersedes: nullableText,
    corroborates: refs,
    answers: refs,
    motivated_by: refs,
    fulfils: refs,
    reading: z
      .object({
        context: text,
        questions: z.array(z.object({ lang: z.enum(["de", "en"]), text }).strict()),
        applies_when: nullableText,
      })
      .strict(),
    details: text.describe(DETAILS_GUIDE),
  })
  .strict();

export const ApiResult = z
  .object({
    /** True with both lists empty when the source holds nothing worth keeping. */
    nothing_found: z.boolean(),
    entries: z.array(ApiEntry),
    new_entities: z
      .array(z.object({ handle: text, type: text, name: text, aliases: z.array(text), participant: z.number().int().nullable() }).strict()),
  })
  .strict();

let schema: Record<string, unknown> | undefined;

/** JSON Schema of `ApiResult` without the 2020-12 `$schema` key. */
export function apiFormSchema(): Record<string, unknown> {
  schema ??= Object.fromEntries(Object.entries(z.toJSONSchema(ApiResult, { io: "input" })).filter(([key]) => key !== "$schema"));
  return schema;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** `details` text as JSON; text that is no JSON goes on as text, so the check refuses that entry. */
function detailsOf(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/**
 * An answer in the form of `ApiResult` as `ExtractionResult` reads it: nothing found with both lists
 * empty is `{nothing_found: true}`, and each `details` text is read as JSON. Everything else goes on as
 * it came, so details of the wrong kind, text that is no JSON or a list beside `nothing_found` fail the
 * check and come back with its remedy.
 */
export function fromApiForm(value: unknown): unknown {
  if (!isObject(value)) return value;
  const { entries, new_entities: newEntities } = value;
  if (value.nothing_found === true && Array.isArray(entries) && entries.length === 0 && Array.isArray(newEntities) && newEntities.length === 0) {
    return { nothing_found: true };
  }
  if (!Array.isArray(entries)) return value;
  return { ...value, entries: entries.map((entry: unknown) => (isObject(entry) && "details" in entry ? { ...entry, details: detailsOf(entry.details) } : entry)) };
}
