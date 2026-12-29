import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { GraphConfig } from "../graph/config.js";
import { ApprovalConfig, checkApproval } from "./approval.js";
import { CHANNELS } from "./channels.js";
import { checkDelegate, DelegateConfig } from "./delegate.js";
import { StartupError } from "./errors.js";
import { checkFeeders, FeedersConfig } from "./feeders.js";
import { LexicalConfig } from "./lexical.js";
import { checkMemory, ConnectorsConfig, MemoryConfig } from "./memory/index.js";
import { ScopeName } from "./scope-name.js";
import { checkSealed, SealedConfig } from "./sealed.js";

export { ScopeName };

export function isIanaZone(zone: string): boolean {
  if (!/^[A-Za-z]/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

const Provider = z.enum(["local", "voyage", "openai", "jina", "typesafe", "anthropic"]);
const Off = z.object({ enabled: z.literal(false).meta({ description: "`false` switches this search stage off." }) }).strict();
const HttpUrl = z.url({ protocol: /^https?$/ }).refine((url) => !url.endsWith("/"), {
  error: "must not end with a slash",
});

/** Matched against the lowercased printable-ASCII identity of a JWT; an address that cannot match is refused. */
const AgentEmail = z
  .string()
  .regex(/^[\x21-\x7e]+$/, "must be printable ASCII")
  .regex(/^[^@]+@[^@]+$/, "must be an e-mail address")
  .refine((email) => email === email.toLowerCase(), { error: "must be lowercase" });

const Access = z
  .object({
    team_domain: HttpUrl.meta({ description: "Your Cloudflare Access team URL; its JWKS and issuer verify the `Cf-Access-Jwt-Assertion` header." }),
    aud_mcp: z.string().min(1).meta({ description: "Audience tag of the Access application in front of `/mcp`." }),
    aud_approval: z.string().min(1).meta({ description: "Audience tag of the Access application in front of `/approval`; must differ from every other `aud_*`." }),
    aud_api: z.string().min(1).meta({ description: "Audience tag of the Access application in front of the rest of `/v1`; must differ from every other `aud_*`." }),
    aud_mcp_agent: z.string().min(1).optional().meta({
      description: "Audience tag of a second Access application in front of `/mcp`, for agents only: a JWT with it is accepted only for an e-mail in `agent_emails` or for a Cloudflare service token with an agent grant (D433), never for anyone else's grant. Needs `agent_emails`; must differ from the other three.",
    }),
    agent_emails: z.array(AgentEmail).min(1).max(20).refine((emails) => new Set(emails).size === emails.length, {
      error: "must not repeat an address",
    }).optional().meta({
      description: "The only e-mails a JWT with `aud_mcp_agent` may carry; lowercase. Each still needs its own person grant. Needs `aud_mcp_agent`.",
    }),
    delegate: DelegateConfig.optional().meta({
      description: "A front end of your own that may read open asks and answer them for the person signed in there, with one signed proof per request; without it no proof is accepted.",
    }),
  })
  .strict()
  .refine((a) => new Set([a.aud_mcp, a.aud_approval, a.aud_api]).size === 3, {
    error: "aud_mcp, aud_approval and aud_api must differ",
  })
  .refine((a) => (a.aud_mcp_agent === undefined) === (a.agent_emails === undefined), {
    error: "aud_mcp_agent and agent_emails go together",
  })
  .refine((a) => a.aud_mcp_agent === undefined || ![a.aud_mcp, a.aud_approval, a.aud_api].includes(a.aud_mcp_agent), {
    error: "aud_mcp_agent must differ from aud_mcp, aud_approval and aud_api",
  });

const AbsolutePath = z.string().refine(isAbsolute, { error: "must be an absolute path" });

/** A calendar day `YYYY-MM-DD` that exists (no 2026-02-30); `domain` imports `config`, not the reverse. */
export function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const CalendarDay = z.string().refine(isCalendarDay, { error: "must be a calendar day YYYY-MM-DD" });

/**
 * `retention_days` is required: it is the operator's restic or Litestream retention, the erasure deadline an
 * approval page names, and a guessed default would state a false one (docs/redaction.md section 12).
 */
const BackupCommon = {
  retention_days: z.number().int().min(1).max(3650).meta({
    description: "Days your restic or Litestream keeps old backups; approval pages name it as the erasure deadline, so it has no default.",
  }),
  max_plain_bytes: z.number().int().min(1).default(1024 ** 3).meta({ description: "Largest unencrypted size in bytes of one backup or export file; a larger one fails the run." }),
};

const Backup = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("litestream").meta({ description: "Continuous replication with Litestream to S3-compatible storage." }),
      target: z.url().meta({ description: "URL of the S3-compatible bucket your Litestream setup replicates to. Groundnote does not read it; it must match the replica in Litestream's own config (`LITESTREAM_CONFIG` or `/etc/litestream.yml`)." }),
      prefix: z.string().min(1).meta({ description: "Path prefix inside the bucket under which the replicas of this instance lie. Groundnote does not read it; it must match the replica in Litestream's own config (`LITESTREAM_CONFIG` or `/etc/litestream.yml`)." }),
      deadman_url: HttpUrl.meta({ description: "URL that `groundnote backup nightly` pings after a successful run, for your dead-man switch." }),
      export_directory: AbsolutePath.optional().meta({ description: "Absolute directory for the nightly encrypted export archives; without it no export is written." }),
      ...BackupCommon,
      bucket_encryption_attested_at: CalendarDay.optional().meta({
        description: "Day you last checked that the bucket encrypts at rest, which Groundnote cannot see (`doctor` check `backup-encrypted`); format `YYYY-MM-DD`.",
      }),
    })
    .strict(),
  z
    .object({
      kind: z.literal("copy").meta({ description: "Consistent copies encrypted with `age` to each scope key, into a directory that restic or similar picks up." }),
      directory: z.string().min(1).meta({ description: "Directory the encrypted copies are written to; must lie outside the data and key directories." }),
      deadman_url: HttpUrl.meta({ description: "URL that `groundnote backup nightly` pings after a successful run, for your dead-man switch." }),
      export_directory: AbsolutePath.optional().meta({ description: "Absolute directory for the nightly encrypted export archives; without it no export is written." }),
      ...BackupCommon,
    })
    .strict(),
]);

/** The operator's statement that the data dir lies on an encrypted volume (cli.md §6 `at-rest`). */
const AtRest = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("volume").meta({ description: "The data directory lies on an encrypted volume; the only kind accepted." }),
      attested_at: CalendarDay.optional().meta({ description: "Day you last checked the encrypted volume, where `groundnote doctor` cannot see it; format `YYYY-MM-DD`." }),
    })
    .strict(),
], { error: 'required: put the data dir on an encrypted volume, then set at_rest {"kind": "volume"} (docs/security/data-at-rest.md)' });

/** Age limits of `groundnote doctor` (cli.md §6); 26 h lets a daily timer slip by two hours. */
const Doctor = z
  .object({
    max_backup_age_hours: z.number().int().min(1).max(24 * 14).default(26).meta({ description: "Hours after which `groundnote doctor` reports the newest backup as too old." }),
    max_probe_age_hours: z.number().int().min(1).max(24 * 14).default(26).meta({ description: "Hours after which `groundnote doctor` reports the newest restore probe of a scope as too old." }),
  })
  .strict();

/** Age limit of a current backup key; beyond it `doctor` fails `scope-keys` (docs/redaction.md section 12). */
const Keys = z
  .object({
    rotation_days: z.number().int().min(30).max(3650).default(365).meta({ description: "Age in days from which `groundnote doctor` fails a current backup key (`scope-keys`)." }),
  })
  .strict();

/** Default of `search.semantic.model`, also the model `groundnote model fetch` takes while stage b is off. */
export const DEFAULT_SEMANTIC_MODEL = "granite-embedding-311m-multilingual-r2";

/** Models of Chinese origin, removed without transition (docs/abweichungen.md D443); refused with the replacement named. */
const REMOVED_SEMANTIC_MODELS: ReadonlySet<unknown> = new Set(["bge-m3", "qwen3-embedding-0.6b"]);

/** Stage b (docs/search/stages-b-c.md §8); the model id is stored with every rule vector. */
const SemanticModel = z.enum([DEFAULT_SEMANTIC_MODEL, "granite-embedding-97m-multilingual-r2"], {
  error: (issue) =>
    REMOVED_SEMANTIC_MODELS.has(issue.input)
      ? `"${String(issue.input)}" is no longer supported (model of Chinese origin); use "${DEFAULT_SEMANTIC_MODEL}"`
      : undefined,
});
const Semantic = z.discriminatedUnion("enabled", [
  Off,
  z
    .object({
      enabled: z.literal(true).meta({ description: "`true` switches stage b on for every scope whose `providers_allowed` names `local`." }),
      model: SemanticModel.default(DEFAULT_SEMANTIC_MODEL).meta({ description: "Local embedding model of stage b; fetch it with `groundnote model fetch`." }),
      model_dir: z.string().min(1).optional().meta({
        description: "Directory of the model files, absolute or relative to `GROUNDNOTE_DATA_DIR`; default `<data dir>/models`.",
      }),
    })
    .strict(),
]);

/** Stage c (§8). The model is pinned: a new one is a code change with a new measurement. */
const Reranker = z.discriminatedUnion("enabled", [
  Off,
  z
    .object({
      enabled: z.literal(true).meta({
        description: "`true` switches stage c on for scopes with `reranker: true` and `typesafe` in `providers_allowed`; needs `TYPESAFE_API_KEY`.",
      }),
      provider: z.literal("typesafe").default("typesafe").meta({ description: "Reranking service of stage c; only `typesafe` is supported." }),
      model: z.enum(["jev-1.14.0"]).default("jev-1.14.0").meta({ description: "Pinned reranker model; a new model is a code change with a new measurement." }),
      monthly_cap_usd: z.number().min(0).max(1000).default(5).meta({ description: "Monthly spending cap in USD for stage c over the whole instance; once reached, searches skip stage c." }),
      monthly_cap_usd_per_grant: z.number().min(0).max(1000).default(1).meta({ description: "Monthly spending cap in USD for stage c per grant; once reached, that grant's searches skip stage c." }),
      monthly_cap_usd_agents: z.number().min(0).max(1000).default(1).meta({ description: "Monthly spending cap in USD for stage c over all agent grants together; once reached, agent searches skip stage c." }),
      timeout_ms: z.number().int().min(100).max(5000).default(1000).meta({ description: "Time in milliseconds stage c may take before a search answers without it." }),
      /** Real data: Hit@5 0.85 at 0.3. */
      threshold: z.number().min(0).max(1).default(0.3).meta({ description: "Relevance score a hit must reach for a person looking something up; tuned for recall." }),
      threshold_proactive: z.number().min(0).max(1).default(0.5).meta({
        description: "Relevance score a hit must reach for a message nobody asked about; tuned for few false alarms (docs/providers.md).",
      }),
    })
    .strict(),
]);

/**
 * The check before quoting (D408): the first `heads` passage heads of an answer are checked against Notion
 * within `timeout_ms`. Three fit into one second of Notion's limit and lead a compact answer; 0 = off.
 */
const PassageCheck = z
  .object({
    heads: z.number().int().min(0).max(10).default(3).meta({ description: "Number of leading passage heads of an answer checked against Notion before quoting; `0` switches the check off." }),
    timeout_ms: z.number().int().min(200).max(5000).default(1000).meta({ description: "Time in milliseconds the check before quoting may take; heads not checked in time stay `unchecked`." }),
  })
  .strict();

const PerMinute = (fallback: number, description: string) => z.number().int().min(1).max(100_000).default(fallback).meta({ description });

/** The largest event body, the Jamie path's (docs/feeders.md §8). */
export const EVENT_BODY_MAX_BYTES = 10 * 1024 * 1024;

/** In-process abuse limits (threat model "Abuse limits", F1); every key has a safe default. */
const Limits = z
  .object({
    /** D245: failed quote checks count in a bucket of this size on both channels; `/mcp` counts `grant_requests_per_minute` (D241). */
    requests_per_minute: PerMinute(60, "Requests per minute per grant on `/v1`; failed quote checks on both channels, and refused proofs of a front end per client address, count in buckets of the same size."),
    grant_requests_per_minute: PerMinute(
      600,
      "Requests per minute per grant on `/mcp`, and proposals per grant over `/v1` and `/mcp` together; handshake and list messages get twice this.",
    ),
    decisions_per_minute: PerMinute(60, "Approval decisions (also in bulk), structure reviews, restores and redactions per minute per grant."),
    login_attempts_per_minute: PerMinute(5, "Login attempts per minute per client address on the approval login."),
    exports_per_hour: z.number().int().min(1).max(10_000).default(6).meta({ description: "Scope exports per hour per grant on `GET /v1/export/:scope`." }),
    trusted_proxy: z.boolean().default(false).meta({
      description: "`true` takes the last `X-Forwarded-For` entry as the client address on the login page, `/v1/events/*` and `/v1/asks`; set it behind a proxy.",
    }),
    events_per_minute: z.number().int().min(1).default(600).meta({ description: "Proven event deliveries per minute per feeder id (docs/feeders.md §8)." }),
    event_rejections_per_minute: z.number().int().min(1).default(60).meta({
      description: "Refused event requests per minute per client address, so garbage cannot use up a feeder's budget.",
    }),
    event_validations_per_minute: z.number().int().min(1).default(30).meta({
      description: "Microsoft Graph subscription validations per minute per client address (two per new subscription).",
    }),
    /** Providers send from shared addresses, so a quarter of a feeder's places, not one (docs/feeders.md §8). */
    event_reads_per_address: z.number().int().min(1).default(4).meta({ description: "Event bodies one client address may read at once." }),
    /** Below the largest body a full delivery could never be read. */
    event_read_bytes_per_address: z.number().int().min(EVENT_BODY_MAX_BYTES).default(2 * EVENT_BODY_MAX_BYTES).meta({
      description: "Bytes the event reads of one client address may hold at once, reserved up front; at least the largest body (10 MiB).",
    }),
    event_reads_per_feeder: z.number().int().min(1).default(16).meta({ description: "Event bodies read at once per feeder id." }),
    event_reads_total: z.number().int().min(1).default(32).meta({ description: "Event bodies read at once over all event routes." }),
    event_read_bytes_per_feeder: z.number().int().min(EVENT_BODY_MAX_BYTES).default(4 * EVENT_BODY_MAX_BYTES).meta({
      description: "Bytes the event reads of one feeder id may hold at once, reserved up front; at least the largest body (10 MiB).",
    }),
    event_read_bytes_total: z.number().int().min(EVENT_BODY_MAX_BYTES).default(6 * EVENT_BODY_MAX_BYTES).meta({
      description: "Bytes all event reads may hold at once, reserved up front; at least the largest body (10 MiB).",
    }),
    event_read_timeout_ms: z.number().int().min(1).max(29_000).default(20_000).meta({
      description: "Time in milliseconds to read one event body; below the 30 s after which Jamie gives up and retries.",
    }),
    source_max_bytes: z.number().int().min(1).default(2 * 1024 * 1024).meta({
      description: "Largest source in UTF-8 bytes over text, segments and attachment texts; a larger one is refused with `source-too-large` (docs/feeders.md §6.1a).",
    }),
    /** The schema's 10 000 characters stay beside it (docs/feeders.md §6.1a). */
    segment_max_bytes: z.number().int().min(1).default(64 * 1024).meta({ description: "Largest text of one segment in UTF-8 bytes." }),
  })
  .strict();

/**
 * `scopes[].search_order` (docs/search/stages-b-c.md §17): stage c runs, filters and judges in both; only the order
 * of the heads it keeps differs. An enum, not a boolean, so a later order that mixes both needs no further key.
 */
export const SearchOrder = z.enum(["reranker", "pool"]);
export type SearchOrder = z.infer<typeof SearchOrder>;

export const ConfigFile = z
  .object({
    instance: ScopeName.meta({ description: "Name of this instance; lower-case letters, digits and hyphens." }),
    zone: z
      .string()
      .refine(isIanaZone, { error: "must be an IANA time zone" })
      .meta({ description: "IANA time zone of the instance, such as `Europe/Berlin`; days and daily limits are counted in it." }),
    public_url: HttpUrl.meta({ description: "URL under which clients and providers reach the service, without a trailing slash; `https` in `cloudflare-access` mode." }),
    scopes: z
      .array(
        z
          .object({
            name: ScopeName.meta({ description: "Name of the scope; `groundnote scope create <name>` creates its file." }),
            providers_allowed: z.array(Provider).meta({ description: "Providers that may process this scope's data, such as `local` for stage b, `typesafe` for stage c and the extraction provider; empty allows none." }),
            reranker: z.boolean().default(false).meta({ description: "`true` lets stage c run in this scope when `search.reranker` is on and `typesafe` is allowed." }),
            search_order: SearchOrder.default("reranker").meta({
              description:
                "Order of the heads stage c keeps in this scope's searches: `reranker` by its score, before the proposals; `pool` in the order of stages a and b. Stage c filters and judges the same in both. Without `reranker: true` it changes nothing.",
            }),
            accept_mcp_sources: z.boolean().default(false).meta({ description: "`true` lets the MCP tool `source_store` write mail and chat sources into this scope." }),
            connected_externally: z
              .array(z.enum(CHANNELS))
              .default([])
              .meta({
                description:
                  "Channels this scope reads through something outside Groundnote (a connector of the client, an own MCP server, a script); `not_connected` no longer names them. Display only: grants no right.",
              }),
          })
          .strict(),
      )
      .min(1)
      .refine((scopes) => new Set(scopes.map((s) => s.name)).size === scopes.length, {
        error: "scope names must be unique",
      })
      .meta({ description: "The scopes that may exist, each a separate data file; names must be unique." }),
    access: Access.optional().meta({ description: "Cloudflare Access settings; required in `cloudflare-access` mode, unused otherwise." }),
    search: z
      .object({
        synonyms: z
          .array(z.array(z.string().min(1)).min(2))
          .default([])
          .meta({ description: "Extra synonym groups for stage a, each a list of at least two words that find each other." }),
        languages: z
          .array(z.enum(["de", "en"]))
          .min(1)
          .default(["de", "en"])
          .meta({ description: "Languages whose stop words stage a ignores." }),
        lexical: LexicalConfig.prefault({}).meta({ description: "Switches and weights of the lexical stage a; every key falls back to the built-in value." }),
        min_coverage: z
          .number()
          .min(0)
          .max(1)
          .default(0)
          .meta({ description: "Least term coverage a candidate needs to be returned; `0` is off, and where stage c ran in a scope its threshold applies instead." }),
        semantic: Semantic.prefault({ enabled: false }).meta({ description: "Stage b, semantic search with a local embedding model." }),
        reranker: Reranker.prefault({ enabled: false }).meta({ description: "Stage c, reranking by an external service." }),
        passage_check: PassageCheck.prefault({}).meta({ description: "The check before quoting: asks Notion whether the first passage heads changed (D408)." }),
      })
      .strict()
      .meta({ description: "Search settings for all scopes." }),
    backup: Backup.meta({ description: "How backups are made; the service never schedules them, `groundnote backup nightly` runs from an OS timer." }),
    at_rest: AtRest.meta({ description: "Your statement that the data directory is encrypted at rest; required." }),
    doctor: Doctor.prefault({}).meta({ description: "Age limits that `groundnote doctor` checks." }),
    keys: Keys.prefault({}).meta({ description: "Rotation of the backup keys." }),
    recheck_after_days: z
      .number()
      .int()
      .min(30)
      .max(730)
      .default(180)
      .meta({ description: "Days after which a rule is shown with \"still valid?\", unless `memory.kinds.rule.recheck_days` is set." }),
    limits: Limits.prefault({}).meta({ description: "In-process abuse limits (token buckets); every key has a safe default." }),
    graph: GraphConfig.prefault({}).meta({ description: "Entity types, relation kinds and tree depth of the entity graph." }),
    approval: ApprovalConfig.optional().meta({
      description: "Approval modes and their limits; without it every scope runs `manual` and nothing expires.",
    }),
    feeders: FeedersConfig.default([]).meta({ description: "Sources that deliver meetings, mail and documents into scopes; at most 20." }),
    memory: MemoryConfig.prefault({}).meta({ description: "Entry kinds, extraction, budgets and output thresholds of the memory." }),
    connectors: ConnectorsConfig.default([]).meta({ description: "Connections to Notion, ClickUp and HubSpot, each bound to one scope; at most 100." }),
    sealed: SealedConfig.optional().meta({
      description: "Sealed entries: tiers per scope and kinds (architecture.md §16.3); without it nothing is sealed. Keep it absent in production for now.",
    }),
  })
  .strict()
  .superRefine(checkApproval)
  .superRefine(checkFeeders)
  .superRefine(checkMemory)
  .superRefine(checkSealed)
  .superRefine(checkDelegate);

export type Config = z.infer<typeof ConfigFile>;
export type SemanticConfig = Config["search"]["semantic"];
export type RerankerConfig = Config["search"]["reranker"];

/** Directory of the model files: `search.semantic.model_dir` resolved against the data dir, default `<data dir>/models`. */
export function modelDirOf(config: Config, dataDir: string): string {
  const configured = config.search.semantic.enabled ? config.search.semantic.model_dir : undefined;
  return resolve(dataDir, configured ?? "models");
}

/** Scopes where stage c may run: reranker on globally and for the scope, and `typesafe` allowed. */
export function rerankerScopes(config: Config): string[] {
  if (!config.search.reranker.enabled) return [];
  return config.scopes.filter((s) => s.reranker && s.providers_allowed.includes("typesafe")).map((s) => s.name);
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("; ");
}

export function parseConfig(json: unknown): Config {
  const result = ConfigFile.safeParse(json);
  if (!result.success) {
    throw new StartupError("config-invalid", describeIssues(result.error));
  }
  return result.data;
}

export function loadConfigFile(path: string): Config {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    throw new StartupError("config-unreadable", `cannot read ${path}`, { cause: error });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new StartupError("config-invalid", `${path} is not valid JSON`, { cause: error });
  }
  return parseConfig(json);
}

/**
 * `access.agent_emails` as a set (D431): an e-mail of an agent application never decides, so its decision is no person's
 * verdict on the weekly sample (D458). Read from the file, whatever the auth mode, so the sample never counts one.
 */
export function agentEmailsOf(config: Pick<Config, "access">): ReadonlySet<string> {
  return new Set(config.access?.agent_emails ?? []);
}
