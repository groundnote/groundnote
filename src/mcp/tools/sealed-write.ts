import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import { checkAccess, logAccess, type Access } from "../../auth/scope-check.js";
import type { SealedConfig } from "../../config/sealed.js";
import { ScopeName } from "../../config/scope-name.js";
import type { Db } from "../../db/connection.js";
import { sealedMeta, type SealedMeta } from "../../sealed/meta.js";
import { DraftRequest, draftOperation } from "../../sealed/operations.js";
import { answeredOperationCode, answeredSealCode, OPERATION_STATUS, SEAL_STATUS } from "../../sealed/refusals.js";
import type { SealedOperation } from "../../sealed/statements.js";
import { commitSeal, prepareSeal, sealSerialized, SealValueRequest, type SealCode, type SealContext } from "../../sealed/store.js";
import type { ToolContext } from "../context.js";
import { runToolAsync, runTool, ToolError } from "../result.js";

/**
 * The MCP drafting tools of the sealed store (architecture.md §16.15 5d): `sealed_create` seals one value through the
 * host path of `POST /v1/sealed`, `sealed_operation_propose` drafts through `draftOperation` as `POST
 * /v1/sealed/operations` does. Order as every MCP tool: the input, `sealed-off`, the scope check, `sealed-scope-off`,
 * then the codes of the store and of the draft. No answer, log line or error holds the value or a label.
 */

const ProposeInput = DraftRequest.extend({ scope: ScopeName }).strict();

/** The checked scope's handle, after the right, the grant's scope and `scope-locked` (5.2). */
function scopeDb(access: Access, scope: string): Db {
  const db = access.dbs.get(scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  return db;
}

function sealedOn(ctx: ToolContext): SealedConfig {
  const sealed = ctx.config.sealed;
  if (sealed === undefined) throw new ToolError("sealed-off");
  return sealed;
}

/**
 * Seals the value `pending` with origin `agent` whatever the grant's kind (16.15 5d: a model typed it, and an MCP
 * identity is never a person in the sense of 16.6). A refusal is logged with its status and no ref.
 */
async function sealValue(ctx: ToolContext, input: z.infer<typeof SealValueRequest>): Promise<SealedMeta> {
  const sealed = sealedOn(ctx);
  const { caller } = ctx;
  const db = scopeDb(checkAccess(caller, { operation: "seal", scopes: [input.scope], crossScope: false }, ctx), input.scope);
  const scopeTier = Object.hasOwn(sealed.scopes, input.scope) ? sealed.scopes[input.scope]?.tier : undefined;
  if (scopeTier === undefined) throw new ToolError("sealed-scope-off");
  const sctx: SealContext = { scope: input.scope, scopeTier, config: sealed };
  const canRead = caller.grant.rights.includes("read");
  const refused = (code: SealCode, at: Date): { ok: false; code: SealCode } => {
    const answered = answeredSealCode(code, canRead);
    logAccess([db], { caller, operation: "seal", outcome: SEAL_STATUS[answered], crossScope: false, refs: [], at });
    return { ok: false, code: answered };
  };
  const outcome = await sealSerialized(input.scope, async () => {
    const prepared = await prepareSeal(
      db,
      sctx,
      {
        kind: input.kind, subject: input.subject, content: { form: "value", value: input.value },
        ...(input.valid_until === undefined ? {} : { validUntil: input.valid_until }), origin: "agent", createdBy: caller.grant.id,
      },
      { encrypt: ctx.sealEncrypt },
    );
    if (!prepared.ok) return db.transaction(() => refused(prepared.code, ctx.now()))();
    const at = ctx.now();
    return db.transaction(() => {
      const committed = commitSeal(db, sctx, prepared.prepared, at);
      if (!committed.ok) return refused(committed.code, at);
      logAccess([db], { caller, operation: "seal", outcome: 201, crossScope: false, refs: [committed.sealed.ref.slice("groundnote:".length)], at });
      const meta = sealedMeta(db, input.scope, committed.sealed.entryId, 1);
      if (meta === undefined) throw new Error("sealed version without meta after its commit");
      return { ok: true as const, meta };
    })();
  });
  if (!outcome.ok) throw new ToolError(outcome.code);
  ctx.scopes.recordWrite(input.scope);
  return outcome.meta;
}

/** The refs of the MCP view (S2): kind and subject only for `read`, never `subject_label`, `sealed_label` or `named`. */
function refsView(canRead: boolean, statement: SealedOperation): unknown[] {
  return statement.refs.map((entry) => (canRead ? { ref: entry.ref, kind: entry.kind, subject: entry.subject } : { ref: entry.ref }));
}

/** Drafts as `POST /v1/sealed/operations` and answers `{op, scope, refs, not_after, created_at}`; the access line has no ref. */
function proposeOperation(ctx: ToolContext, input: z.infer<typeof ProposeInput>): Readonly<Record<string, unknown>> {
  const sealed = sealedOn(ctx);
  const keygen = ctx.sshKeygen;
  if (keygen === null) throw new ToolError("sealed-off");
  const { caller } = ctx;
  const { scope, ...request } = input;
  const db = scopeDb(checkAccess(caller, { operation: "draft_operation", scopes: [scope], crossScope: false }, ctx), scope);
  if (!Object.hasOwn(sealed.scopes, scope)) throw new ToolError("sealed-scope-off");
  const drafted = db.transaction(() => draftOperation(db, { keygen, instance: ctx.config.instance, scope, config: sealed }, request, caller.grant.id, ctx.now()))();
  const canRead = caller.grant.rights.includes("read");
  const logged = (outcome: number): void => {
    logAccess([db], { caller, operation: "draft_operation", outcome, crossScope: false, refs: [], at: ctx.now() });
  };
  if (!drafted.ok) {
    const answered = answeredOperationCode(drafted.code, canRead);
    logged(OPERATION_STATUS[answered]);
    throw new ToolError(answered);
  }
  logged(201);
  const { statement } = drafted;
  return { op: drafted.op, scope, refs: refsView(canRead, statement), not_after: statement.not_after, created_at: statement.created_at };
}

export function registerSealedWrite(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "sealed_create",
    {
      title: "Seal a value",
      description:
        "Seal one value, such as a tax id, for a subject in a scope; the answer is its metadata and never the value. " +
        "The version is stored pending with origin agent: it is not confirmed and nothing is released from it until a person confirms it. " +
        "A valid_until day is stated by the host and checked only by `groundnote sealed dates` on a machine with a pin. " +
        "A document is never sealed through MCP: a person seals it from its own file with `groundnote sealed create --file` or `POST /v1/sealed`. " +
        "Client blobs and signed days are not taken here. Never repeat the value in a reply, a proposal, a mail draft or a memory. " +
        "The subject must hold no secret: it is stored in plain text and comes back with the ref.",
      inputSchema: SealValueRequest,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) => runToolAsync(ctx.log, "sealed_create", async () => ({ ...(await sealValue(ctx, input)) })),
  );
  server.registerTool(
    "sealed_operation_propose",
    {
      title: "Propose a sealed operation",
      description:
        "Draft an operation that would let the named requesters release the referenced sealed values into the named sinks, for a configured purpose, at most max_releases times until not_after. " +
        "A draft has no effect until a person signs it with `groundnote sealed op sign`. " +
        "Kind and subject of each ref come from the host; the answer holds no label and no value.",
      inputSchema: ProposeInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) => runTool(ctx.log, "sealed_operation_propose", () => proposeOperation(ctx, input)),
  );
}
