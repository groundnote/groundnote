import type { RedactedAs } from "../domain/schemas.js";

/** Graph errors: the `ErrorBody` with `error`, `remedy` and `next` (docs/graph.md §8, D60). */

export interface Next {
  tool: string;
  why: string;
}

export interface PathItem {
  id: string;
  name: string;
  type: string;
}

/** One place in a path; a redacted entity keeps its place without its name (docs/redaction.md 5.6). */
export type PathStep = PathItem | RedactedAs<keyof PathItem>;

export interface Candidate {
  id: string;
  name: string;
  type: string;
  status: "active" | "unconfirmed" | "archived";
  aliases: string[];
  path: string[];
  score: number;
  match: "exact" | "alias" | "tokens" | "typo" | "initials" | "subset" | "similar";
  /** Names of entities a person merged into this one; present only when the match came through one of them. */
  merged_from?: string[];
}

export const GRAPH_ERROR_STATUS = {
  "validation-failed": 400,
  "depth-limit": 400,
  "reason-missing": 400,
  "scope-not-allowed": 403,
  "not-found": 404,
  "duplicate-candidate": 409,
  cycle: 409,
  "has-children": 409,
  "parent-unconfirmed": 409,
  "version-outdated": 409,
  "already-decided": 409,
  redacted: 409,
  "scope-mismatch": 422,
  "parent-archived": 422,
  "reference-unknown": 422,
} as const;

export type GraphErrorCode = keyof typeof GRAPH_ERROR_STATUS;

export interface GraphErrorBody {
  error: GraphErrorCode;
  remedy: string;
  next: Next[];
  message?: string;
  candidates?: Candidate[];
  paths?: { entity: PathStep[]; target: PathStep[] };
  limit?: number;
}

/** An expected refusal of a graph operation; MCP turns it into `isError`, HTTP into its status. */
export class GraphError extends Error {
  readonly status: (typeof GRAPH_ERROR_STATUS)[GraphErrorCode];

  constructor(readonly body: GraphErrorBody) {
    super(body.error);
    this.name = "GraphError";
    this.status = GRAPH_ERROR_STATUS[body.error];
  }

  get code(): GraphErrorCode {
    return this.body.error;
  }
}

export const REMEDY = {
  duplicateMove: "An entity with this name exists under that parent: see candidates and their paths. Choose another parent.",
  duplicateUnseenMove: "An entity with this name exists under that parent, but this grant may not read it. Choose another parent.",
  cycleUnseen: (target: string, entity: string): string => `${target} lies inside the subtree of ${entity}. Choose a parent outside that subtree.`,
  unchanged: "The entity is already in this state. Do not repeat the call.",
  duplicateUnseen: "An entity like this exists, but this grant may not read it, so the answer names none. Only if the person confirms this one is different, repeat the call with force: true and their reason. A literal duplicate under the same parent cannot be forced.",
  duplicate:
    "An entity like this exists: see candidates and their paths. Use one of them. Only if the person confirms the new one is different, call entity_create again with force: true and their reason. A literal duplicate under the same parent cannot be forced.",
  cycle: (target: string, entity: string): string =>
    `${target} lies inside the subtree of ${entity} (both paths are in paths). Choose a parent outside that subtree, or move ${target} out first.`,
  scopeMismatch: (scope: string): string =>
    `Entities and links stay inside one scope. Use an entity of scope ${scope} (entity_resolve with scope ${scope}), or do the work in the other scope.`,
  treeDepth: "Ask for depth ≤ 3 and call entity_tree again with id = a node whose hidden_children > 0.",
  maxDepth: (limit: number): string =>
    `The tree may have at most ${String(limit)} levels. Attach it higher or flatten a level.`,
  parentArchived: "Pick an active parent; archived entities take no new children.",
  referenceUnknown: (ref: string, scope: string): string =>
    `${ref} does not exist in scope ${scope}. Resolve it with entity_resolve; sources must be stored by a feeder first (POST /v1/sources).`,
  archived: (ref: string, scope: string): string =>
    `${ref} is archived in scope ${scope}; archived entities take no changes and no links. Resolve the current entity with entity_resolve.`,
  reasonMissing: "Give a reason in one sentence: why the new entity differs / why this is undone.",
  notFound: "Call entity_resolve with the name to find the current id.",
  scopeNotAllowed: "Use a scope your access allows (tool scopes lists them).",
  validation: "Correct the input as described in message and call again.",
  redacted: "This item was deleted permanently by a person; only a tombstone is left. It takes no new versions, reviews or links. Do not retry; tell the person.",
} as const;
