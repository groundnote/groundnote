import { checkAccess, logAccess, type Caller, type Operation } from "../auth/scope-check.js";
import type { Config } from "../config/file.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { Logger } from "../log.js";
import type { Actor, GraphWriteDeps } from "./deps.js";
import { GraphError } from "./errors.js";

/** What MCP tools and HTTP routes hand the graph layer; the same for both channels. */
export interface GraphAccessDeps {
  config: Config;
  scopes: ScopeStore;
  log: Logger;
  now: () => Date;
}

export interface GraphCall<T> {
  operation: Operation;
  /** The scope the call works in: named in the input or taken from the entity id. */
  scope: string;
  run: (deps: GraphWriteDeps) => T;
  /** Refs for `search_log` (the entity or link the answer is about). */
  refs: (result: T) => readonly string[];
  /** The HTTP status the call answers with, also logged as its outcome. */
  status: (result: T) => number;
  /** Whether the call stored something; then the scope's version count is raised. */
  wrote?: (result: T) => boolean;
}

/**
 * Scope check (architecture.md §5.2, steps 2–5), the graph function and one `search_log` row in
 * one transaction. A refusal is logged with its status and rethrown, so MCP and HTTP map it.
 */
export function callGraph<T>(caller: Caller, channel: Actor["channel"], deps: GraphAccessDeps, call: GraphCall<T>): T {
  const access = checkAccess(caller, { operation: call.operation, scopes: [call.scope], crossScope: false }, deps);
  const db = access.dbs.get(call.scope);
  if (db === undefined) throw new Error("checked scope has no handle");
  const at = deps.now();
  const graphDeps: GraphWriteDeps = {
    db,
    scope: call.scope,
    allowedScopes: new Set(caller.grant.scopes),
    graph: deps.config.graph,
    zone: deps.config.zone,
    publicUrl: deps.config.public_url,
    now: at,
    actor: { grantId: caller.grant.id, channel, canRead: caller.grant.rights.includes("read") },
  };
  const log = (outcome: number, refs: readonly string[]): void => {
    logAccess([db], { caller, operation: call.operation, outcome, crossScope: false, refs, at });
  };
  let result: T;
  try {
    result = db.transaction(() => {
      const value = call.run(graphDeps);
      log(call.status(value), call.refs(value));
      return value;
    })();
  } catch (error) {
    if (error instanceof GraphError) {
      log(error.status, []);
      deps.log.info("graph-refused", { grant: caller.grant.id, scope: call.scope, operation: call.operation, code: error.code });
    }
    throw error;
  }
  if (call.wrote?.(result) === true) deps.scopes.recordWrite(call.scope);
  return result;
}
