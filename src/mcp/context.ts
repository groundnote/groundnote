import type { Caller } from "../auth/scope-check.js";
import type { Config } from "../config/file.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { Logger } from "../log.js";
import type { SearchStages } from "../search/search.js";

/** What the MCP layer needs from the app; deliberately without the HTTP module. */
export interface McpDeps {
  config: Config;
  scopes: ScopeStore;
  log: Logger;
  now: () => Date;
  version: string;
  /** Stages b and c of the running service; `NO_STAGES` when none is built. */
  stages: SearchStages;
  /** Failed quote probes per grant, shared with `POST /v1/proposals`. */
  quoteRefusals: { peek(key: string): number; take(key: string): number };
}

/** The dependencies of one request, bound to the caller authenticated before the transport. */
export interface ToolContext extends McpDeps {
  caller: Caller;
}
