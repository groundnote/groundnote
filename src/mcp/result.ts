import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import Database from "better-sqlite3";
import { AccessError, type AccessErrorCode } from "../auth/scope-check.js";
import { ScopeLockedError, ScopeNotCreatedError } from "../db/scope-store.js";
import type { ProposalRefusal } from "../domain/proposals.js";
import type { QuoteDiagnosis } from "../domain/quote-check.js";
import { GraphError, REMEDY } from "../graph/errors.js";
import type { Logger } from "../log.js";
import type { DraftCode } from "../sealed/operations.js";
import type { ReleaseAnswer } from "../sealed/refusals.js";
import type { SealCode } from "../sealed/store.js";
import { annotateForeign, renderResultForModel } from "../security/model-output.js";

/** The HTTP error codes (section 6.6) a tool can answer with. */
export type ToolErrorCode =
  | AccessErrorCode
  | ProposalRefusal
  | "reason-missing"
  | "already-decided"
  | "version-outdated"
  | "not-auto-adopted"
  | "superseded"
  | "already-confirmed"
  | "ask-cooling"
  | "ask-limit"
  | "human-confirmation-unavailable"
  | "not-attested"
  | "quote-mismatch"
  | "mandatory-exception"
  | "conflict"
  | "attest-limit"
  | "source-immutable"
  | "proposed-again"
  | "corroborated"
  | "source-version-replaced"
  | "predecessor-not-confirmed"
  | "secret-detected"
  | "not-found"
  | "rate-limited"
  | "scope-locked"
  | "answer-too-large"
  | "sealed-off"
  | "sealed-scope-off"
  | "ref-invalid"
  | SealCode
  | DraftCode
  | ReleaseAnswer["code"]
  | "release-unknown"
  | "release-expired"
  | "release-consumed"
  | "sealed-value-not-text"
  | "source-store-off"
  | "source-control-char"
  | "source-too-large"
  | "mail-no-text"
  | "source-conflict"
  | "internal";

/** Server-made facts an error may carry: the current ref of a 409 and a fixed remedy. */
export interface ToolErrorExtra {
  current?: string;
  remedy?: string;
  message?: string;
  diagnosis?: QuoteDiagnosis;
  /** `ask-limit` (§17.6): which limit, and the seconds to the next zone midnight for `day` (null: only a decision frees it). */
  limit?: "open" | "day" | "scope";
  retry_after_s?: number | null;
  /** `ask-cooling` (§17.6): whole days until the rule may be asked about again. */
  retry_after_days?: number;
  /** A release refusal's closed reason: `cap` of the host, or the key holder's `ReleaseReason` (16.14 4g). */
  reason?: string;
  /** The release a refusal concerns, where the request was stored before it (`sealed-value-not-text`, 16.15 5e). */
  release_id?: string;
  /** Where a person decides what the tool may not (`rule_attest`, §17.6 checks 2 and 6). */
  approval_url?: string;
}

/** An expected tool failure; becomes a result with `isError: true` and the code as `error`. */
export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    readonly extra: ToolErrorExtra = {},
  ) {
    super(code);
    this.name = "ToolError";
  }
}

type Structured = Readonly<Record<string, unknown>>;

/**
 * `structuredContent` with `untrusted` markers and `signals` added, and as text the same result
 * rendered for the model: foreign text only inside untrusted blocks with one boundary (F4).
 */
export function toolResult(value: Structured): CallToolResult {
  const structured = annotateForeign(value);
  return { content: [{ type: "text", text: renderResultForModel(structured).text }], structuredContent: structured };
}

/**
 * Errors carry a closed code and at most a server-made request id, never input text, so their
 * text stays the JSON of section 9.
 */
export function toolError(code: ToolErrorCode, requestId?: string, extra: ToolErrorExtra = {}): CallToolResult {
  const value = requestId === undefined ? { error: code, ...extra } : { error: code, message: `request ${requestId}` };
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: true };
}

/**
 * A graph refusal (docs/graph.md §8): `error`, `remedy`, `next` and candidates or paths. Candidate
 * names and paths are foreign text, so the text is framed like a result, not raw JSON.
 */
export function graphToolError(error: GraphError): CallToolResult {
  return { ...toolResult({ ...error.body }), isError: true };
}

/** Server-written remedies for refusals of the scope check; none names the input or whether it exists. */
const ACCESS_REMEDY: Readonly<Record<AccessError["code"], string>> = {
  unauthorized: "The credential is no longer valid. Reconnect so the person signs in again.",
  "channel-not-allowed": "This access does not allow this tool. Call scopes to see what it allows, or ask a person.",
  "scope-not-allowed": REMEDY.scopeNotAllowed,
  "multiple-scopes-without-flag": "Name exactly one scope.",
  "validation-failed": "Check the arguments against the tool's input schema and call again.",
};

/**
 * A scope-check refusal of a graph tool in the graph envelope (docs/graph.md §8): `error`,
 * `remedy`, `next`. A foreign or unknown scope gives the same body as the graph's own
 * `scope-not-allowed`, so the answer does not reveal whether the scope or the entity exists.
 */
export function graphAccessError(error: AccessError): CallToolResult {
  return { ...toolResult({ error: error.code, remedy: ACCESS_REMEDY[error.code], next: [] }), isError: true };
}

/**
 * Runs a tool body and maps its failures like the HTTP error handler: expected ones to their
 * code, unexpected ones to `internal` with a logged request id and no details.
 */
export function runTool(log: Logger, tool: string, body: () => Structured, kind: "rule" | "graph" = "rule"): CallToolResult {
  try {
    return toolResult(body());
  } catch (error) {
    return toolFailure(log, tool, error, kind);
  }
}

/** {@link runTool} for a body that awaits (search), with the same error mapping. */
export async function runToolAsync(log: Logger, tool: string, body: () => Promise<Structured>, kind: "rule" | "graph" = "rule"): Promise<CallToolResult> {
  try {
    return toolResult(await body());
  } catch (error) {
    return toolFailure(log, tool, error, kind);
  }
}

/**
 * {@link runToolAsync} for a body that builds its own result (the `sealed-value` answer of 16.15 5e, which must not pass
 * `toolResult`), with the same error mapping.
 */
export async function runBuiltTool(log: Logger, tool: string, body: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    return toolFailure(log, tool, error, "rule");
  }
}

function toolFailure(log: Logger, tool: string, error: unknown, kind: "rule" | "graph"): CallToolResult {
  if (error instanceof AccessError && kind === "graph") return graphAccessError(error);
  if (error instanceof ToolError) return toolError(error.code, undefined, error.extra);
  if (error instanceof AccessError) return toolError(error.code);
  if (error instanceof GraphError) return graphToolError(error);
  if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return toolError("scope-locked");
  if (error instanceof Database.SqliteError && error.message === "redacted") {
    return kind === "graph"
      ? graphToolError(new GraphError({ error: "redacted", remedy: REMEDY.redacted, next: [] }))
      : toolError("redacted", undefined, { remedy: REMEDY.redacted });
  }
  const requestId = randomUUID();
  log.error("internal", { request_id: requestId, tool, name: error instanceof Error ? error.name : typeof error });
  return toolError("internal", requestId);
}

/** The answer stays over `MCP_ANSWER_MAX_CHARS` with every list empty: refused, never sent cut short of its cap. */
export function tooLarge(): never {
  throw new ToolError("answer-too-large", { remedy: "ask with a smaller limit or for a narrower entity" });
}
