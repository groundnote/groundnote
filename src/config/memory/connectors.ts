import { z } from "zod";

/**
 * Key `connectors` of `groundnote.json` (docs/memory.md §7). Secrets are read from the environment
 * only: a config names a variable, and that name must start with `GROUNDNOTE_CONNECTOR_`, so a config
 * file cannot hand a secret of the service itself to a foreign system.
 */

const ConnectorId = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const ScopeKey = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const EnvName = z.string().regex(/^GROUNDNOTE_CONNECTOR_[A-Z0-9_]{1,64}$/);
const ExternalId = z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/);
const EntityTarget = z.string().regex(/^entity\/[a-z][a-z0-9-]{1,39}-e\d{4,}$/);
/** A place in Notion by its id, or `workspace`: everything the integration was shared with. */
const NotionRoot = z.string().regex(/^(?:workspace|(?:data_source|page):[0-9A-Za-z-]{8,64})$/);
/** Where an agent fetches the live state. Optional: tool names of a foreign MCP are not ours to guess. */
const LiveMcp = z
  .object({
    server: ExternalId.meta({ description: "Name of the MCP server the agent uses for this system." }),
    tool: ExternalId.meta({ description: "Tool on that server that reads one item." }),
    ref_arg: ExternalId.meta({ description: "Argument of that tool that takes the foreign id." }),
  })
  .strict();

const IngestNotion = z
  .object({
    id: ConnectorId.meta({ description: "Unique id of the connector." }),
    kind: z.literal("ingest").meta({ description: "Reads pages into the scope as sources." }),
    system: z.literal("notion").meta({ description: "Notion, over an internal connection of your own workspace." }),
    scope: ScopeKey.meta({ description: "Configured scope the connector belongs to." }),
    roots: z.array(NotionRoot).min(1).max(100).meta({
      description: "Pages and data sources read (`page:<id>`, `data_source:<id>`), or `workspace` alone for everything shared with the connection.",
    }),
    /**
     * Whether pages of this connector go to the extractor (D407). `off` by default: a page is found and
     * quoted from its passages (D403, D404), and extraction would only restate it.
     */
    extract: z
      .enum(["all", "off"], {
        error: (issue) =>
          typeof issue.input === "boolean"
            ? `extract takes "all" or "off" since D407 (was a boolean): true is now "all", false "off"`
            : undefined,
      })
      .default("off")
      .meta({ description: "`all` sends every new page version to the extractor; `off` only finds and quotes pages from their passages (D407)." }),
    poll_minutes: z.number().int().min(5).max(1440).default(60).meta({ description: "Minutes between two reconciliation runs over the roots." }),
    token_env: EnvName.meta({ description: "Name of the environment variable holding the connection's token; one token per connector." }),
    webhook_secret_env: EnvName.optional().meta({
      description: "Name of the environment variable holding the webhook's `verification_token`; without it the connector only polls.",
    }),
    mcp: LiveMcp.nullable().default(null).meta({ description: "Where an agent reads the live state over a foreign MCP server; `null`: no hint." }),
  })
  .strict();

const LinkClickup = z
  .object({
    id: ConnectorId.meta({ description: "Unique id of the connector." }),
    kind: z.literal("link").meta({ description: "Recognises foreign ids on entities and points agents at the live state; never calls the system." }),
    system: z.literal("clickup").meta({ description: "ClickUp tasks." }),
    scope: ScopeKey.meta({ description: "Configured scope the connector belongs to." }),
    workspace: ExternalId.meta({ description: "Id of the ClickUp workspace this connector stands for; recorded only, not checked or read." }),
    mcp: LiveMcp.nullable().default(null).meta({ description: "Where an agent reads the live state over a foreign MCP server; `null`: no hint." }),
  })
  .strict();

const LinkHubspot = z
  .object({
    id: ConnectorId.meta({ description: "Unique id of the connector." }),
    kind: z.literal("link").meta({ description: "Recognises foreign ids on entities and points agents at the live state; never calls the system." }),
    system: z.literal("hubspot").meta({ description: "HubSpot records." }),
    scope: ScopeKey.meta({ description: "Configured scope the connector belongs to." }),
    portal: ExternalId.meta({ description: "HubSpot portal id; links of another portal are not this connector's." }),
    mcp: LiveMcp.nullable().default(null).meta({ description: "Where an agent reads the live state over a foreign MCP server; `null`: no hint." }),
  })
  .strict();

/** What a task can carry beyond its name and due date; the values are custom field ids. */
export const HANDOFF_FIELDS = ["debtor", "ref"] as const;
const HandoffField = z.enum(HANDOFF_FIELDS);
/** The commitment state a foreign status stands for; anything unmapped changes nothing. */
const MappedState = z.enum(["open", "done", "dropped"]);

/** Decision 1 of 2026-11-06: adapted through config only (list, field map, assignees, status feedback). */
const HandoffClickup = z
  .object({
    id: ConnectorId.meta({ description: "Unique id of the connector." }),
    kind: z.literal("handoff").meta({ description: "Hands confirmed open commitments with a due date over as tasks." }),
    system: z.literal("clickup").meta({ description: "ClickUp tasks." }),
    scope: ScopeKey.meta({ description: "Configured scope the connector belongs to." }),
    list: ExternalId.meta({ description: "Id of the ClickUp list the tasks are created in." }),
    /** A token sees the whole workspace (docs/memory.md §11). */
    space: ExternalId.meta({ description: "Id of the space the list must lie in; checked before every write." }),
    list_name: z.string().min(1).max(200).meta({ description: "Name the list must have; checked before every write." }),
    key_field: ExternalId.meta({ description: "Id of the custom field that holds Groundnote's key, so a retry finds the task instead of creating a second." }),
    token_env: EnvName.meta({ description: "Name of the environment variable holding the ClickUp token." }),
    fields: z.partialRecord(HandoffField, ExternalId).default({}).meta({
      description: "Custom field ids for what a task carries beyond name and due date: `debtor`, `ref`.",
    }),
    assignees: z.record(EntityTarget, ExternalId).default({}).meta({
      description: "ClickUp user id per entity (`entity/<scope>-e<n>`) that a task of that debtor is assigned to.",
    }),
    status_feedback: z.boolean().default(true).meta({
      description: "`true` takes status and due date changes from ClickUp back by webhook; needs `webhook_secret_env`.",
    }),
    status_map: z.record(z.string().min(1).max(100), MappedState).default({}).meta({
      description: "Commitment state (`open`, `done`, `dropped`) per ClickUp status name; an unmapped status changes nothing.",
    }),
    webhook_secret_env: EnvName.optional().meta({
      description: "Name of the environment variable holding the webhook's `X-Signature` secret; required with `status_feedback`.",
    }),
  })
  .strict();

export const ConnectorConfig = z.discriminatedUnion("kind", [
  IngestNotion,
  z.discriminatedUnion("system", [LinkClickup, LinkHubspot]),
  HandoffClickup,
]);
export type ConnectorConfig = z.infer<typeof ConnectorConfig>;
export type IngestConnectorConfig = Extract<ConnectorConfig, { kind: "ingest" }>;
export type LinkConnectorConfig = Extract<ConnectorConfig, { kind: "link" }>;
export type HandoffConnectorConfig = Extract<ConnectorConfig, { kind: "handoff" }>;

export const ConnectorsConfig = z.array(ConnectorConfig).max(100);
export type ConnectorsConfig = z.infer<typeof ConnectorsConfig>;

/** A root by the id it names: Notion takes an id with or without dashes and in either case. */
function rootKey(root: string): string {
  return root === "workspace" ? root : root.slice(root.indexOf(":") + 1).replaceAll("-", "").toLowerCase();
}

/**
 * Scope binding (D401): a token and a root belong to one ingest connector, so one internal connection
 * serves one scope and the boundary lies in this config, not in Notion's share dialog. Nested roots
 * cannot be seen here and stay with D323 at run time.
 */
function checkBinding(connectors: ConnectorsConfig, ctx: z.RefinementCtx): void {
  /** Variable name → whether an ingest connector named it; ClickUp handoffs of several scopes may share theirs. */
  const named = new Map<string, boolean>();
  const roots = new Set<string>();
  connectors.forEach((connector, i) => {
    const path = ["connectors", i];
    const ingest = connector.kind === "ingest";
    const claim = (name: string | undefined, field: string, message: string): void => {
      if (name === undefined) return;
      const earlier = named.get(name);
      if (earlier !== undefined && (earlier || ingest)) ctx.addIssue({ code: "custom", path: [...path, field], message });
      named.set(name, (earlier ?? false) || ingest);
    };
    if ("token_env" in connector) claim(connector.token_env, "token_env", "connector-token-shared");
    if ("webhook_secret_env" in connector) claim(connector.webhook_secret_env, "webhook_secret_env", "connector-webhook-secret-shared");
    if (connector.kind !== "ingest") return;
    if (connector.roots.includes("workspace") && connector.roots.length > 1) {
      ctx.addIssue({ code: "custom", path: [...path, "roots"], message: "connector-workspace-not-alone" });
    }
    const own = new Set<string>();
    for (const root of connector.roots) {
      const key = rootKey(root);
      if (own.has(key)) ctx.addIssue({ code: "custom", path: [...path, "roots"], message: "connector-root-duplicate" });
      // `workspace` names what one token was shared with, not a place: the token checks bind it.
      else if (key !== "workspace" && roots.has(key)) ctx.addIssue({ code: "custom", path: [...path, "roots"], message: "connector-root-shared" });
      own.add(key);
    }
    own.forEach((key) => roots.add(key));
  });
}

/** The rules that need the configured scope list; runs as `superRefine` on the whole config. */
export function checkConnectors(
  connectors: ConnectorsConfig,
  scopes: readonly { name: string }[],
  ctx: z.RefinementCtx,
): void {
  const known = new Set(scopes.map((s) => s.name));
  const ids = new Set<string>();
  const handoffScopes = new Set<string>();
  const links = new Set<string>();
  checkBinding(connectors, ctx);
  connectors.forEach((connector, i) => {
    const path = ["connectors", i];
    if (ids.has(connector.id)) ctx.addIssue({ code: "custom", path: [...path, "id"], message: "connector-id-duplicate" });
    ids.add(connector.id);
    if (!known.has(connector.scope)) ctx.addIssue({ code: "custom", path: [...path, "scope"], message: "connector-scope-unknown" });
    if (connector.kind === "link") {
      const key = `${connector.scope} ${connector.system}`;
      if (links.has(key)) ctx.addIssue({ code: "custom", path, message: "connector-link-duplicate" });
      links.add(key);
    }
    if (connector.kind !== "handoff") return;
    if (handoffScopes.has(connector.scope)) ctx.addIssue({ code: "custom", path, message: "connector-handoff-duplicate" });
    handoffScopes.add(connector.scope);
    if (connector.status_feedback && connector.webhook_secret_env === undefined) {
      ctx.addIssue({ code: "custom", path: [...path, "webhook_secret_env"], message: "connector-webhook-secret-missing" });
    }
  });
}
