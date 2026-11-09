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
const LiveMcp = z.object({ server: ExternalId, tool: ExternalId, ref_arg: ExternalId }).strict();

const IngestNotion = z
  .object({
    id: ConnectorId,
    kind: z.literal("ingest"),
    system: z.literal("notion"),
    scope: ScopeKey,
    roots: z.array(NotionRoot).min(1).max(100),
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
      .default("off"),
    poll_minutes: z.number().int().min(5).max(1440).default(60),
    token_env: EnvName,
    /** The `verification_token` of the webhook; without it the connector only polls. */
    webhook_secret_env: EnvName.optional(),
    mcp: LiveMcp.nullable().default(null),
  })
  .strict();

const LinkClickup = z
  .object({
    id: ConnectorId,
    kind: z.literal("link"),
    system: z.literal("clickup"),
    scope: ScopeKey,
    workspace: ExternalId,
    mcp: LiveMcp.nullable().default(null),
  })
  .strict();

const LinkHubspot = z
  .object({
    id: ConnectorId,
    kind: z.literal("link"),
    system: z.literal("hubspot"),
    scope: ScopeKey,
    portal: ExternalId,
    mcp: LiveMcp.nullable().default(null),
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
    id: ConnectorId,
    kind: z.literal("handoff"),
    system: z.literal("clickup"),
    scope: ScopeKey,
    list: ExternalId,
    /** Compared with the list before every write: a token sees the whole workspace (docs/memory.md §11). */
    space: ExternalId,
    list_name: z.string().min(1).max(200),
    key_field: ExternalId,
    token_env: EnvName,
    fields: z.partialRecord(HandoffField, ExternalId).default({}),
    assignees: z.record(EntityTarget, ExternalId).default({}),
    status_feedback: z.boolean().default(true),
    status_map: z.record(z.string().min(1).max(100), MappedState).default({}),
    /** `X-Signature` secret; required once `status_feedback` is on, checked by `checkConnectors`. */
    webhook_secret_env: EnvName.optional(),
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
