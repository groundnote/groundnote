import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Day, ScopeName } from "../domain/schemas.js";
import { ContextPack } from "../contracts/extraction.js";
import { Sighting } from "../contracts/identity.js";
import { EntityRef, EntryKind, EntryRef } from "../contracts/kinds.js";

/**
 * The eval set of docs/memory.md §10: one directory per scope with the operator, mode 700, in no
 * repository. Each suite is one optional file; a file that is missing leaves its metrics unmeasured.
 * The prefix of a case id exists so that a test can search the repository for it.
 */
export const CaseId = z.string().regex(/^gq-[a-z0-9][a-z0-9-]{3,63}$/);

export const SearchCase = z
  .object({
    id: CaseId,
    text: z.string().min(1).max(2000),
    /** Empty: nothing on record answers it, a negative case. */
    relevant: z.array(EntryRef).max(50),
    /** Current entries that must not show. A superseded one is found in the store and counted apart. */
    forbidden: z.array(EntryRef).max(50).default([]),
  })
  .strict();
export type SearchCase = z.infer<typeof SearchCase>;

const ExpectedEntry = z.object({ kind: EntryKind, quote: z.string().min(10).max(2000) }).strict();

/** Source → expected entries per kind. The pack is the case, so a pack builder cannot move the measure. */
export const CaptureCase = z
  .object({
    id: CaseId,
    pack: ContextPack,
    expected: z.array(ExpectedEntry).max(100),
    /** True statements nobody has to expect: they cost no precision and earn no recall. */
    acceptable: z.array(ExpectedEntry).max(100).default([]),
  })
  .strict();
export type CaptureCase = z.infer<typeof CaptureCase>;

/** Identifier or name → entity. `person` groups the cases of one real person for `person_duplicates`. */
export const ResolutionCase = z
  .object({
    id: CaseId,
    person: z.string().regex(/^[a-z0-9-]{1,64}$/),
    sightings: z.array(Sighting).min(1).max(20),
    /** Null: a person the scope does not know yet. */
    entity: EntityRef.nullable(),
    /** The sightings prove the identity, so anything but stage `identifier` is a bug in code. */
    deterministic: z.boolean(),
  })
  .strict()
  .refine((c) => !c.deterministic || c.entity !== null, { message: "a deterministic case names its entity", path: ["entity"] });
export type ResolutionCase = z.infer<typeof ResolutionCase>;

export const PageCase = z.object({ id: CaseId, entity: EntityRef, expected: z.array(EntryRef).min(1).max(200) }).strict();
export type PageCase = z.infer<typeof PageCase>;

/** Days this expectation holds, both inclusive: `open` has no parameter for a past date. */
export const OpenCase = z
  .object({
    id: CaseId,
    from: Day,
    until: Day.nullable(),
    entity: EntityRef.optional(),
    person: EntityRef.optional(),
    commitments: z.array(EntryRef).max(200),
    questions: z.array(EntryRef).max(200),
  })
  .strict();
export type OpenCase = z.infer<typeof OpenCase>;

const file = <T extends z.ZodType>(item: T) => z.object({ version: z.literal(1), cases: z.array(item).max(5000) }).strict();

const SUITES = {
  search: file(SearchCase),
  capture: file(CaptureCase),
  resolution: file(ResolutionCase),
  page: file(PageCase),
  open: file(OpenCase),
} as const;

export interface EvalSet {
  search: readonly SearchCase[];
  capture: readonly CaptureCase[];
  resolution: readonly ResolutionCase[];
  page: readonly PageCase[];
  open: readonly OpenCase[];
}

/** Names a file and a path into it, never a value: the message may reach a log. */
export class EvalSetError extends Error {
  constructor(
    readonly code: "eval-dir-unsafe" | "eval-set-invalid",
    message: string,
  ) {
    super(message);
  }
}

export function evalDirOf(env: { GROUNDNOTE_EVAL_DIR?: string | undefined }): string {
  return env.GROUNDNOTE_EVAL_DIR ?? join(homedir(), ".groundnote-eval");
}

/** The directory of the operator's cases: a real directory of this user that nobody else can read. */
export function checkEvalDir(dir: string): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat?.isDirectory() !== true) throw new EvalSetError("eval-dir-unsafe", "the eval directory is missing or not a directory");
  if ((stat.mode & 0o077) !== 0) throw new EvalSetError("eval-dir-unsafe", "the eval directory must be mode 700");
  if (stat.uid !== process.getuid?.()) throw new EvalSetError("eval-dir-unsafe", "the eval directory belongs to another user");
}

/**
 * Candidate scope directories. `nutzen` (the use watch, eval/nutzen/SCHNITT.md) is listed too, harmlessly: the night
 * keeps configured scopes only and finds no suite file there. So `nutzen` must never become a scope name.
 */
export function evalScopes(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && ScopeName.safeParse(entry.name).success)
    .map((entry) => entry.name)
    .sort();
}

function loadSuite<T>(path: string, name: string, schema: z.ZodType<{ version: 1; cases: T[] }>): T[] {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new EvalSetError("eval-set-invalid", `${name}.json is no JSON`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const paths = parsed.error.issues.slice(0, 5).map((issue) => issue.path.join("."));
    throw new EvalSetError("eval-set-invalid", `${name}.json: ${paths.join(", ")}`);
  }
  return parsed.data.cases;
}

export function caseIds(set: EvalSet): string[] {
  return [...set.search, ...set.capture, ...set.resolution, ...set.page, ...set.open].map((item) => item.id);
}

export function caseCount(set: EvalSet): number {
  return caseIds(set).length;
}

export function loadEvalSet(dir: string, scope: string): EvalSet {
  const root = join(dir, scope);
  const set: EvalSet = {
    search: loadSuite(join(root, "search.json"), "search", SUITES.search),
    capture: loadSuite(join(root, "capture.json"), "capture", SUITES.capture),
    resolution: loadSuite(join(root, "resolution.json"), "resolution", SUITES.resolution),
    page: loadSuite(join(root, "page.json"), "page", SUITES.page),
    open: loadSuite(join(root, "open.json"), "open", SUITES.open),
  };
  const ids = caseIds(set);
  if (new Set(ids).size !== ids.length) throw new EvalSetError("eval-set-invalid", "a case id is used twice");
  if (set.capture.some((item) => item.pack.scope !== scope)) throw new EvalSetError("eval-set-invalid", "capture.json: a pack names another scope");
  return set;
}
