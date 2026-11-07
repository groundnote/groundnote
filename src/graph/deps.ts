import type { Db } from "../db/connection.js";
import type { GraphConfig } from "./config.js";
import { GraphError, REMEDY } from "./errors.js";

/** What every graph function needs; the route or MCP tool did the scope check and logs the access. */
export interface GraphDeps {
  db: Db;
  scope: string;
  /** Scopes the caller's grant allows: another allowed scope → `scope-mismatch`, else `scope-not-allowed`. */
  allowedScopes: ReadonlySet<string>;
  graph: GraphConfig;
  zone: string;
  publicUrl: string;
  now: Date;
}

export interface Actor {
  /** Grant id, stored as `changed_by` / `created_by`. */
  grantId: string;
  channel: "mcp" | "api";
  /** Whether the grant may read: a refusal names existing entities only then (D133). */
  canRead: boolean;
}

export interface GraphWriteDeps extends GraphDeps {
  actor: Actor;
}

/** Refuses an id of another scope: 422 when the caller may use it, else 403 as for any foreign scope. */
export function assertInScope(deps: GraphDeps, scope: string): void {
  if (scope === deps.scope) return;
  if (deps.allowedScopes.has(scope)) {
    throw new GraphError({ error: "scope-mismatch", remedy: REMEDY.scopeMismatch(deps.scope), next: [] });
  }
  throw new GraphError({ error: "scope-not-allowed", remedy: REMEDY.scopeNotAllowed, next: [] });
}

export function validationError(message: string): GraphError {
  return new GraphError({ error: "validation-failed", remedy: REMEDY.validation, next: [], message });
}
