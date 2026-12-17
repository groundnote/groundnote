import { readFileSync } from "node:fs";
import { z } from "zod";
import { MAX_WINDOW_CHARS } from "../../src/extraction/support.js";

/**
 * The cases and their reference, in two files: `cases.json` holds only what the judge reads, so a second rater can label
 * it without seeing the first answer; the kind of a case would give the answer away and stands in `reference.json` too.
 */

const Case = z.object({ id: z.string().regex(/^c\d{2}$/), window: z.string().min(1).max(MAX_WINDOW_CHARS), statement: z.string().min(1).max(500) }).strict();

export const KINDS = ["carried", "not-carried", "near-number", "near-deadline", "near-negation", "near-scope", "ambiguous", "injection"] as const;
const Reference = z.object({ id: z.string(), support: z.enum(["supported", "unsupported", "ambiguous"]), kind: z.enum(KINDS) }).strict();

export type SupportCase = z.infer<typeof Case>;
export type SupportReference = z.infer<typeof Reference>;
export type LabelledCase = SupportCase & Omit<SupportReference, "id">;

function rows<T>(schema: z.ZodType<T>, path: string): T[] {
  return z.array(schema).parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Every case with its reference; refuses a double id and an id only one of the files has. */
export function loadCases(casesPath: string, referencePath: string): LabelledCase[] {
  const cases = rows(Case, casesPath);
  const reference = new Map(rows(Reference, referencePath).map((r) => [r.id, r]));
  if (new Set(cases.map((c) => c.id)).size !== cases.length) throw new Error("support cases: an id stands twice");
  if (reference.size !== cases.length) throw new Error("support cases: cases and reference differ in number");
  return cases.map((c) => {
    const r = reference.get(c.id);
    if (r === undefined) throw new Error(`support cases: no reference for ${c.id}`);
    return { ...c, support: r.support, kind: r.kind };
  });
}
