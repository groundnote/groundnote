import type { Caller } from "../auth/scope-check.js";
import type { Config } from "../config/file.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { Logger } from "../log.js";
import type { KnowledgeReadPort, QualityGatePort } from "../contracts/ports.js";
import type { ReleaseLinks } from "../domain/release-links.js";
import type { SearchOutput, SearchStages } from "../search/search.js";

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
  /** What the MCP layer takes of the memory runtime (src/memory/runtime.ts), by its ports only. */
  memory: McpMemory;
}

/** The part of `MemoryRuntime` the tools use; typed by ports, so the MCP closure stays inside its cut (AT1). */
export interface McpMemory {
  knowledge: KnowledgeReadPort;
  searchOutput: SearchOutput;
  supportOn(scope: string): boolean;
  /** The intake context of a surface with the gate and the release of waiting links added. */
  gated<C extends object>(context: C): C & { gate: QualityGatePort; release: ReleaseLinks };
  kick(scope: string): Promise<void>;
}

/** The dependencies of one request, bound to the caller authenticated before the transport. */
export interface ToolContext extends McpDeps {
  caller: Caller;
}
