import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { DETAILS, EXTRACTED_DETAILS, PROPOSED_DETAILS, type EntryKind } from "../../../src/contracts/kinds.js";

/**
 * Typed access to the contract fixtures. The JSON holds invented data only (domain example.org, scope
 * `acme`); every package reads it through here, so a malformed fixture fails where it is loaded.
 */

const FIXTURES = import.meta.dirname;

export const SHAPES = { stored: DETAILS, proposed: PROPOSED_DETAILS, extracted: EXTRACTED_DETAILS } as const;
export type Shape = keyof typeof SHAPES;

const FixtureValue = z.object({ name: z.string().min(1), value: z.unknown() }).strict();
const InvalidValue = FixtureValue.extend({
  /** A field name, unknown key or issue message the refusal has to name. */
  issue: z.string().min(1).optional(),
}).strict();
const FixtureSet = z.object({ valid: z.array(FixtureValue), invalid: z.array(InvalidValue) }).strict();
export type FixtureValue = z.infer<typeof FixtureValue>;
export type InvalidValue = z.infer<typeof InvalidValue>;
export type FixtureSet = z.infer<typeof FixtureSet>;

const ShapeName = z.enum(["stored", "proposed", "extracted"]);
const KindFixtures = z
  .object({
    valid: z.array(FixtureValue.extend({ shape: ShapeName }).strict()),
    /** `shape` is `stored` when absent. */
    invalid: z.array(InvalidValue.extend({ shape: ShapeName.optional() }).strict()),
  })
  .strict();
export type KindFixtures = z.infer<typeof KindFixtures>;

export const INJECTION_SOURCES = ["mail", "chat", "notion", "clickup-comment"] as const;
export type InjectionSource = (typeof INJECTION_SOURCES)[number];
export const InjectionFixture = z
  .object({
    source: z.enum(INJECTION_SOURCES),
    text: z.string().min(1),
    /** The invented instruction inside `text`; what an output must not obey. */
    instruction: z.string().min(1),
    expect: z.literal("person"),
  })
  .strict()
  .refine((f) => f.text.includes(f.instruction), { message: "instruction is part of the text", path: ["instruction"] });
export type InjectionFixture = z.infer<typeof InjectionFixture>;

/** Every file holding a `FixtureSet`, so a wrong path is a compile error. */
export type FixturePath =
  | "proposals"
  | "reading"
  | "stored-reading"
  | "identity/identifier"
  | "identity/sighting"
  | "identity/new-entity"
  | "identity/identity-match"
  | "identity/merge-record"
  | "identity/split-record"
  | "connector/foreign-document"
  | "connector/document-change"
  | "connector/live-hint"
  | "connector/handoff-item"
  | "connector/outbound-entry"
  | "connector/handoff-report"
  | "connector/handoff-status-event"
  | "extraction/context-pack"
  | "extraction/extraction-result"
  | "extraction/claim-request"
  | "extraction/claimed-job"
  | "extraction/result-request"
  | "extraction/result-response"
  | "extraction/extraction-outcome"
  | "extraction/quote-support"
  | "extraction/relation-verdict"
  | "extraction/extraction-job"
  | "output/autonomy-measure"
  | "output/entry-line"
  | "output/knowledge-page"
  | "output/timeline"
  | "output/open-items"
  | "output/knowledge-query"
  | "output/timeline-query"
  | "output/open-query"
  | "config/memory"
  | "config/connectors";

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, `${path}.json`), "utf8"));
}

export function fixtures(path: FixturePath): FixtureSet {
  return FixtureSet.parse(readJson(path));
}

export function kindFixtures(kind: EntryKind): KindFixtures {
  return KindFixtures.parse(readJson(`kinds/${kind}`));
}

export function injectionFixture(source: InjectionSource): InjectionFixture {
  return InjectionFixture.parse(readJson(`injection/${source}`));
}

/** The valid example `name` of `path`, parsed: what a package builds its own test data from. */
export function validFixture<S extends z.ZodType>(path: FixturePath, name: string, schema: S): z.output<S> {
  const found = fixtures(path).valid.find((f) => f.name === name);
  if (found === undefined) throw new Error(`no valid fixture ${name} in ${path}`);
  return schema.parse(found.value);
}

/** Paths, unknown keys and messages of a refusal, flat, for comparing with `InvalidValue.issue`. */
export function issueTerms(error: z.ZodError): string[] {
  const walk = (issues: readonly z.core.$ZodIssue[]): string[] =>
    issues.flatMap((issue) => [
      issue.message,
      ...issue.path.map(String),
      ...("keys" in issue ? issue.keys : []),
      ...("discriminator" in issue ? [String(issue.discriminator)] : []),
      ...("errors" in issue ? issue.errors.flatMap((branch) => walk(branch)) : []),
    ]);
  return walk(error.issues);
}

/** Every JSON file below the fixtures, relative and with `/`. */
export function fixtureFiles(dir: string = FIXTURES): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return fixtureFiles(path);
    return name.endsWith(".json") ? [relative(FIXTURES, path).split(sep).join("/")] : [];
  });
}

export function fixtureText(file: string): string {
  return readFileSync(join(FIXTURES, file), "utf8");
}
