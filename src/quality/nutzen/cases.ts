import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ScopeName } from "../../config/scope-name.js";
import { MIN_QUOTE_CHARS, normalizeQuote } from "../../domain/quote-check.js";
import { Instant } from "../../domain/schemas.js";
import { charCount } from "../../search/terms.js";

/**
 * The cases of the use watch (eval/nutzen/SCHNITT.md §1): one file per scope at `<evalDir>/nutzen/<scope>/cases.json`,
 * with the operator, never in a repository. Both stages read it with this loader.
 */

/** Own prefix: `gq-` belongs to the quality set; `gu-example-` and `gu-fixture-` are never real. */
export const UseCaseId = z.string().regex(/^gu-[a-z0-9][a-z0-9-]{3,63}$/);

/** A statement the agent should meet: matched by quote and source, never by entry ref (re-extraction renumbers). */
export const ExpectedStatement = z
  .object({
    /** The core sentence as a person would cite it; at least {@link MIN_QUOTE_CHARS} after `normalizeQuote`. */
    quote: z
      .string()
      .min(MIN_QUOTE_CHARS)
      .max(2000)
      .refine((quote) => charCount(normalizeQuote(quote)) >= MIN_QUOTE_CHARS, { message: "too short after normalisation" }),
    source: z
      .object({
        /** `source.id` of the scope file: `jamie:<id>`, `mail:<message-id>`, `chat:<id>`; stable across re-extraction. */
        id: z.string().regex(/^(jamie|mail|chat):\S{1,500}$/),
        /** For the operator reading the file; never matched (a title is neither unique nor stable). */
        title: z.string().max(300).optional(),
      })
      .strict(),
  })
  .strict();
export type ExpectedStatement = z.infer<typeof ExpectedStatement>;

export const UseCase = z
  .object({
    id: UseCaseId,
    /** question: an agent asks; mail: an agent searches for an incoming mail. */
    art: z.enum(["question", "mail"]),
    /** question: the question as asked; mail: subject, blank line, body, as the agent passes it. */
    text: z.string().min(1).max(20_000),
    /** Empty: nothing on record answers it, a negative case. */
    expected: z.array(ExpectedStatement).max(20),
    /** The moment the case is asked (UTC); default `frozen_at` of the copy (stage 1) or now (stage 2). */
    at: Instant.optional(),
  })
  .strict();
export type UseCase = z.infer<typeof UseCase>;

export const UseCaseFile = z
  .object({ version: z.literal(1), scope: ScopeName, cases: z.array(UseCase).min(1).max(500) })
  .strict()
  .refine((f) => new Set(f.cases.map((c) => c.id)).size === f.cases.length, { message: "a case id is used twice", path: ["cases"] });
export type UseCaseFile = z.infer<typeof UseCaseFile>;

/** Names a file and a path into it, never a value: the message may reach a log. */
export class UseSetError extends Error {
  constructor(
    readonly code: "use-set-invalid" | "use-dir-unsafe",
    message: string,
  ) {
    super(message);
    this.name = "UseSetError";
  }
}

export const USE_DIR = "nutzen";
/** 500 cases of a few kilobytes fit many times; a larger file is refused before it is read into memory. */
export const MAX_CASE_FILE_BYTES = 4 * 1024 * 1024;
export const CASES_FILE = "cases.json";

export interface LoadedUseCases {
  file: UseCaseFile;
  /** SHA-256 of the file's bytes: a baseline holds only for the cases it was taken with. */
  sha256: string;
}

export function useDirOf(evalDir: string): string {
  return join(evalDir, USE_DIR);
}

function ownedBy(stat: Stats): boolean {
  return stat.uid === process.getuid?.();
}

/** A real directory of this user, mode 700. `name` is what the message calls it. */
export function checkPrivateDir(path: string, name: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isDirectory() !== true) throw new UseSetError("use-dir-unsafe", `${name} is missing or not a directory`);
  if ((stat.mode & 0o777) !== 0o700) throw new UseSetError("use-dir-unsafe", `${name} must be mode 700`);
  if (!ownedBy(stat)) throw new UseSetError("use-dir-unsafe", `${name} belongs to another user`);
}

/** A regular file of this user, mode 600. */
export function checkPrivateFile(path: string, name: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() !== true) throw new UseSetError("use-dir-unsafe", `${name} is missing or not a regular file`);
  if ((stat.mode & 0o777) !== 0o600) throw new UseSetError("use-dir-unsafe", `${name} must be mode 600`);
  if (!ownedBy(stat)) throw new UseSetError("use-dir-unsafe", `${name} belongs to another user`);
}

/** Scope directories below `<evalDir>/nutzen` that hold a case file, sorted. */
export function useScopes(evalDir: string): string[] {
  const dir = useDirOf(evalDir);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && ScopeName.safeParse(entry.name).success)
    .filter((entry) => lstatSync(join(dir, entry.name, CASES_FILE), { throwIfNoEntry: false }) !== undefined)
    .map((entry) => entry.name)
    .sort();
}

/**
 * Loads `<evalDir>/nutzen/<scope>/cases.json` after the checks of §1: every directory 700 and the file 600, all of
 * this user; the scope in the file equals its directory.
 */
export function loadUseCases(evalDir: string, scope: string): LoadedUseCases {
  const name = `${USE_DIR}/${scope}/${CASES_FILE}`;
  checkPrivateDir(evalDir, "the eval directory");
  checkPrivateDir(useDirOf(evalDir), `${USE_DIR}/`);
  checkPrivateDir(join(useDirOf(evalDir), scope), `${USE_DIR}/${scope}/`);
  const path = join(useDirOf(evalDir), scope, CASES_FILE);
  checkPrivateFile(path, name);
  if (statSync(path).size > MAX_CASE_FILE_BYTES) throw new UseSetError("use-set-invalid", `${name} is larger than ${String(MAX_CASE_FILE_BYTES / 1024 / 1024)} MiB`);
  const bytes = readFileSync(path);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new UseSetError("use-set-invalid", `${name} is no JSON`);
  }
  const parsed = UseCaseFile.safeParse(raw);
  if (!parsed.success) {
    const paths = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))].slice(0, 5);
    throw new UseSetError("use-set-invalid", `${name}: ${paths.join(", ")}`);
  }
  if (parsed.data.scope !== scope) throw new UseSetError("use-set-invalid", `${name}: scope`);
  return { file: parsed.data, sha256: createHash("sha256").update(bytes).digest("hex") };
}
