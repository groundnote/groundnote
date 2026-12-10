import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import type { Caller } from "../auth/scope-check.js";
import type { Config } from "../config/file.js";
import type { OpsStore } from "../db/ops-store.js";
import type { ScopeStore } from "../db/scope-store.js";
import type { Logger } from "../log.js";
import type { KnowledgeReadPort, QualityGatePort } from "../contracts/ports.js";
import type { ReleaseLinks } from "../domain/release-links.js";
import type { CallerSourceDeps } from "../feeders/caller-source.js";
import type { CallerStore } from "../sealed/caller-store.js";
import type { WaitPlaces } from "../sealed/release-requests.js";
import type { SealDeps } from "../sealed/store.js";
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
  /** `encryptToRecipients`, handed in by the composition root as to `POST /v1/sealed`, so no MCP file imports a key (AT1, D422). */
  sealEncrypt: SealDeps["encrypt"];
  /** The checked `ssh-keygen` a draft needs; null without the `sealed` block. */
  sshKeygen: string | null;
  /** The values released to `caller` (4g-4), the store the api route takes from too. */
  callerStore: CallerStore;
  /** The places of waiting release requests, shared with the release routes (16.15 5e). */
  releaseWaits: WaitPlaces;
  /** The e-mails of `access.agent_emails` (D431): such a person never decides, so `rule_attest` refuses it (§17.6 check 1). */
  agentApplicationEmails: ReadonlySet<string>;
  /** The grant as it stands now: `rule_attest` reads it again after the person's answer (S3 of the V3c security review). */
  ops: Pick<OpsStore, "getGrant">;
}

/** The part of `MemoryRuntime` the tools use; typed by ports, so the MCP closure stays inside its cut (AT1). */
export interface McpMemory {
  knowledge: KnowledgeReadPort;
  searchOutput: SearchOutput;
  supportOn(scope: string): boolean;
  /** The intake context of a surface with the gate and the release of waiting links added. */
  gated<C extends object>(context: C): C & { gate: QualityGatePort; release: ReleaseLinks };
  kick(scope: string): Promise<void>;
  /** The ports of the store path `source_store` shares with `POST /v1/sources` (src/feeders/caller-source.ts). */
  listener: CallerSourceDeps["listener"];
  attachmentText: CallerSourceDeps["attachmentText"];
  release: ReleaseLinks;
  standing: CallerSourceDeps["standing"];
}

/** The dependencies of one request, bound to the caller authenticated before the transport. */
export interface ToolContext extends McpDeps {
  caller: Caller;
  /** The HTTP request's signal, aborted when its connection is gone; absent where a tool runs without a request (a harness). */
  signal?: AbortSignal;
  /**
   * In a session (section 9) one server answers many HTTP requests, so `signal` and `caller` cannot name the one a call
   * came in: this gives the signal and the caller of the HTTP request that carried the JSON-RPC request `id`.
   */
  requestOf?: (id: RequestId) => { signal: AbortSignal; caller: Caller } | undefined;
  /** In a session: marks it as asking its person until the returned release, so a new session of the grant never ends it. */
  holdSession?: () => () => void;
}
