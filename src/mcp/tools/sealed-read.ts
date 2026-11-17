import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { checkAccess, logAccess } from "../../auth/scope-check.js";
import type { SealedConfig } from "../../config/sealed.js";
import { ScopeName } from "../../config/scope-name.js";
import { MCP_ANSWER_MAX_CHARS } from "../../contracts/output.js";
import type { Db } from "../../db/connection.js";
import { largestFitting } from "../../search/compact.js";
import { listSealed, SubjectFilter, type SealedList } from "../../sealed/list.js";
import { resolveSealed } from "../../sealed/meta.js";
import { SEALED_REF } from "../../sealed/ref.js";
import { OPERATION_STATUS } from "../../sealed/refusals.js";
import { SealedKind, Sid } from "../../sealed/statements.js";
import type { ToolContext } from "../context.js";
import { runTool, tooLarge, ToolError } from "../result.js";
import { resultChars } from "./entity-knowledge.js";

/**
 * The MCP read tools of the sealed store (architecture.md §16.15 5c): `sealed_list` and `sealed_resolve` answer through
 * `listSealed` and `resolveSealed`, the functions of `GET /v1/sealed` and `GET /v1/sealed/resolve`, so the model sees what
 * `read` sees there and nothing more. Order as every MCP tool, a deviation from the routes: the input, `sealed-off`, the
 * scope check (the right, an agent grant, the grant's scope, `scope-locked`), `sealed-scope-off`, then existence. The
 * scope of `sealed_resolve` is the one its ref names (S1). The access line carries the outcome and no ref.
 */

/** The sentence on the days (4e-4), in both descriptions and once in the text of an answer that holds a day. */
export const DAYS_SENTENCE =
  "The days valid_until and document_date are stated by the host and checked only by `groundnote sealed dates` on a machine with a pin.";

const ListInput = z
  .object({
    scope: ScopeName,
    subject: SubjectFilter.optional().describe("entity/<id>, <system>:<key> or unresolved"),
    kind: SealedKind.optional(),
    after: Sid.optional().describe("the next of the page before"),
  })
  .strict();

/** The ref is read by the tool, not by the schema, so a ref out of form answers the route's `ref-invalid`. */
const ResolveInput = z.object({ ref: z.string().max(256).describe("groundnote:sealed/<scope>/<sid>, optionally with @<n>") }).strict();

function sealedOn(ctx: ToolContext): SealedConfig {
  const sealed = ctx.config.sealed;
  if (sealed === undefined) throw new ToolError("sealed-off");
  return sealed;
}

/** The right, the grant's scope and `scope-locked` (5.2), then the scope's sealed state; existence only after both. */
function sealedScope(ctx: ToolContext, sealed: SealedConfig, operation: "list_sealed" | "resolve_sealed", scope: string): Db {
  const db = checkAccess(ctx.caller, { operation, scopes: [scope], crossScope: false }, ctx).dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  if (!Object.hasOwn(sealed.scopes, scope)) throw new ToolError("sealed-scope-off");
  return db;
}

function logged(ctx: ToolContext, db: Db, operation: "list_sealed" | "resolve_sealed", outcome: number): void {
  logAccess([db], { caller: ctx.caller, operation, outcome, crossScope: false, refs: [], at: ctx.now() });
}

/** The sid of a versioned ref the store wrote. */
function sidOf(ref: string): string {
  const sid = SEALED_REF.exec(ref)?.[2];
  if (sid === undefined) throw new Error("sealed: a listed ref without sid");
  return sid;
}

/**
 * The page within `MCP_ANSWER_MAX_CHARS` (P2), counted with the sentence on the days its text may end with: the most items
 * of the page that fit, `next` then the sid of the last one kept, so `after` goes on without a gap; null when not even
 * one item fits. The route answers the whole page of 50.
 */
function fittedPage(page: SealedList): SealedList | null {
  if (page.items.length === 0) return page;
  const render = (keep: number): SealedList => {
    const last = page.items[keep - 1];
    return keep === page.items.length || last === undefined ? page : { ...page, items: page.items.slice(0, keep), next: sidOf(last.ref) };
  };
  const fits = (value: SealedList): boolean => resultChars(value) + DAYS_SENTENCE.length + 2 <= MCP_ANSWER_MAX_CHARS;
  const fitted = largestFitting(1, page.items.length, render, fits);
  return fitted.fits ? fitted.value : null;
}

function list(ctx: ToolContext, input: z.infer<typeof ListInput>): Readonly<Record<string, unknown>> {
  const sealed = sealedOn(ctx);
  const { scope, ...query } = input;
  const db = sealedScope(ctx, sealed, "list_sealed", scope);
  const page = fittedPage(listSealed(db, scope, query)) ?? tooLarge();
  logged(ctx, db, "list_sealed", 200);
  return page;
}

function resolve(ctx: ToolContext, ref: string): Readonly<Record<string, unknown>> {
  const match = SEALED_REF.exec(ref);
  if (match?.[1] === undefined || match[2] === undefined) throw new ToolError("ref-invalid");
  const [, scope, sid, n] = match;
  const sealed = sealedOn(ctx);
  const db = sealedScope(ctx, sealed, "resolve_sealed", scope);
  const meta = resolveSealed(db, scope, sid, n === undefined ? undefined : Number(n));
  logged(ctx, db, "resolve_sealed", typeof meta === "string" ? OPERATION_STATUS[meta] : 200);
  if (typeof meta === "string") throw new ToolError(meta);
  return meta;
}

/** Whether a metadata object of the answer names a day. */
function holdsDay(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsDay);
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (typeof record.valid_until === "string" || typeof record.document_date === "string") || holdsDay(record.items);
}

/** The text of an answer with a day says once that the days are the host's word. */
function withDays(result: CallToolResult): CallToolResult {
  const [first, ...rest] = result.content;
  if (result.isError === true || first?.type !== "text" || !holdsDay(result.structuredContent)) return result;
  return { ...result, content: [{ ...first, text: `${first.text}\n\n${DAYS_SENTENCE}` }, ...rest] };
}

const READ = { readOnlyHint: true, openWorldHint: false };
const NO_VALUE = "No answer holds a value, a label or a name; a value is released only under an operation a person signed.";

export function registerSealedRead(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "sealed_list",
    {
      title: "List sealed values",
      description:
        "List the sealed values of a scope as metadata, 50 per page by sid: per entry its kind, subject, status, origin, versions and days. " +
        "subject filters by entity, external key or unresolved; for an entity the entries of entities merged into it are listed too and merged_from names their ids. " +
        `${NO_VALUE} ${DAYS_SENTENCE}`,
      inputSchema: ListInput,
      annotations: READ,
    },
    (input) => withDays(runTool(ctx.log, "sealed_list", () => list(ctx, input))),
  );
  server.registerTool(
    "sealed_resolve",
    {
      title: "Resolve a sealed ref",
      description:
        "Read the metadata of one sealed ref; a ref without @<n> stands for the last confirmed version and is sealed-pending while none is confirmed. " +
        `${NO_VALUE} ${DAYS_SENTENCE}`,
      inputSchema: ResolveInput,
      annotations: READ,
    },
    ({ ref }) => withDays(runTool(ctx.log, "sealed_resolve", () => resolve(ctx, ref))),
  );
}
