import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { GraphConfig } from "../graph/config.js";
import { ApprovalConfig, checkApproval } from "./approval.js";
import { StartupError } from "./errors.js";
import { checkFeeders, FeedersConfig } from "./feeders.js";
import { LexicalConfig } from "./lexical.js";
import { checkMemory, ConnectorsConfig, MemoryConfig } from "./memory/index.js";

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

export const ScopeName = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const Provider = z.enum(["local", "voyage", "openai", "jina", "typesafe", "anthropic"]);
const Off = z.object({ enabled: z.literal(false) }).strict();
const HttpUrl = z.url({ protocol: /^https?$/ }).refine((url) => !url.endsWith("/"), {
  message: "must not end with a slash",
});

const Access = z
  .object({
    team_domain: HttpUrl,
    aud_mcp: z.string().min(1),
    aud_approval: z.string().min(1),
    aud_api: z.string().min(1),
  })
  .strict()
  .refine((a) => new Set([a.aud_mcp, a.aud_approval, a.aud_api]).size === 3, {
    message: "aud_mcp, aud_approval and aud_api must differ",
  });

const AbsolutePath = z.string().refine(isAbsolute, { message: "must be an absolute path" });

/** A calendar day `YYYY-MM-DD` that exists (no 2026-02-30); `domain` imports `config`, not the reverse. */
export function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const CalendarDay = z.string().refine(isCalendarDay, { message: "must be a calendar day YYYY-MM-DD" });

/**
 * `retention_days` is required: it is the operator's restic or Litestream retention, the erasure deadline an
 * approval page names, and a guessed default would state a false one (docs/redaction.md section 12).
 */
const BackupCommon = {
  retention_days: z.number().int().min(1).max(3650),
  max_plain_bytes: z.number().int().min(1).default(1024 ** 3),
};

const Backup = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("litestream"),
      target: z.url(),
      prefix: z.string().min(1),
      deadman_url: HttpUrl,
      export_directory: AbsolutePath.optional(),
      ...BackupCommon,
      /** The operator's statement about the bucket, which Groundnote cannot see (`doctor` check `backup-encrypted`). */
      bucket_encryption_attested_at: CalendarDay.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("copy"),
      directory: z.string().min(1),
      deadman_url: HttpUrl,
      export_directory: AbsolutePath.optional(),
      ...BackupCommon,
    })
    .strict(),
]);

/** The operator's statement that the data dir lies on an encrypted volume (cli.md §6 `at-rest`). */
const AtRest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("volume"), attested_at: CalendarDay.optional() }).strict(),
], { error: 'required: put the data dir on an encrypted volume, then set at_rest {"kind": "volume"} (docs/security/data-at-rest.md)' });

/** Age limits of `groundnote doctor` (cli.md §6); 26 h lets a daily timer slip by two hours. */
const Doctor = z
  .object({
    max_backup_age_hours: z.number().int().min(1).max(24 * 14).default(26),
    max_probe_age_hours: z.number().int().min(1).max(24 * 14).default(26),
  })
  .strict();

/** Age limit of a current backup key; beyond it `doctor` fails `scope-keys` (docs/redaction.md section 12). */
const Keys = z.object({ rotation_days: z.number().int().min(30).max(3650).default(365) }).strict();

/** Stage b (docs/search/stages-b-c.md §8); the model id is stored with every rule vector. */
const SemanticModel = z.enum(["bge-m3", "qwen3-embedding-0.6b"]);
const Semantic = z.discriminatedUnion("enabled", [
  Off,
  z
    .object({
      enabled: z.literal(true),
      model: SemanticModel.default("bge-m3"),
      /** Absolute or relative to GROUNDNOTE_DATA_DIR; default `<data dir>/models`. */
      model_dir: z.string().min(1).optional(),
    })
    .strict(),
]);

/** Stage c (§8). The model is pinned: a new one is a code change with a new measurement. */
const Reranker = z.discriminatedUnion("enabled", [
  Off,
  z
    .object({
      enabled: z.literal(true),
      provider: z.literal("typesafe").default("typesafe"),
      model: z.enum(["jev-1.14.0"]).default("jev-1.14.0"),
      monthly_cap_usd: z.number().min(0).max(1000).default(5),
      monthly_cap_usd_per_grant: z.number().min(0).max(1000).default(1),
      timeout_ms: z.number().int().min(100).max(5000).default(1000),
      /** For a person looking something up: recall first (real data: Hit@5 0.85 at 0.3). */
      threshold: z.number().min(0).max(1).default(0.3),
      /** For a message that nobody asked about: few false alarms first (docs/providers.md). */
      threshold_proactive: z.number().min(0).max(1).default(0.5),
    })
    .strict(),
]);

/**
 * The check before quoting (D408): the first `heads` passage heads of an answer are checked against Notion
 * within `timeout_ms`. Three fit into one second of Notion's limit and lead a compact answer; 0 = off.
 */
const PassageCheck = z
  .object({
    heads: z.number().int().min(0).max(10).default(3),
    timeout_ms: z.number().int().min(200).max(5000).default(1000),
  })
  .strict();

const PerMinute = (fallback: number) => z.number().int().min(1).max(100_000).default(fallback);

/** The largest event body, the Jamie path's (docs/feeders.md §8). */
export const EVENT_BODY_MAX_BYTES = 10 * 1024 * 1024;

/** In-process abuse limits (threat model "Abuse limits", F1); every key has a safe default. */
const Limits = z
  .object({
    /** Per grant on `/v1`, and failed quote checks on both channels (D245); `/mcp` counts `grant_requests_per_minute` (D241). */
    requests_per_minute: PerMinute(60),
    grant_requests_per_minute: PerMinute(600),
    decisions_per_minute: PerMinute(60),
    login_attempts_per_minute: PerMinute(5),
    exports_per_hour: z.number().int().min(1).max(10_000).default(6),
    trusted_proxy: z.boolean().default(false),
    /** Proven deliveries per feeder id (docs/feeders.md §8). */
    events_per_minute: z.number().int().min(1).default(600),
    /** Refused event requests per client address, so garbage cannot use up a feeder's budget (docs/feeders.md §8). */
    event_rejections_per_minute: z.number().int().min(1).default(60),
    /** Graph validations per client address: two per new subscription, and they prove nothing (docs/feeders.md §8.2). */
    event_validations_per_minute: z.number().int().min(1).default(30),
    /** Event bodies one client address may read at once. Providers send from shared addresses, so a quarter of a feeder's places, not one (docs/feeders.md §8). */
    event_reads_per_address: z.number().int().min(1).default(4),
    /** Bytes one client address may hold, reserved up front; below the largest body a full delivery could never be read. */
    event_read_bytes_per_address: z.number().int().min(EVENT_BODY_MAX_BYTES).default(2 * EVENT_BODY_MAX_BYTES),
    /** Event bodies being read at once, per feeder id and over all event routes (docs/feeders.md §8). */
    event_reads_per_feeder: z.number().int().min(1).default(16),
    event_reads_total: z.number().int().min(1).default(32),
    /** Bytes those reads may hold, reserved up front; below the largest body a full delivery could never be read. */
    event_read_bytes_per_feeder: z.number().int().min(EVENT_BODY_MAX_BYTES).default(4 * EVENT_BODY_MAX_BYTES),
    event_read_bytes_total: z.number().int().min(EVENT_BODY_MAX_BYTES).default(6 * EVENT_BODY_MAX_BYTES),
    /** Time to read one event body; below the 30 s after which Jamie gives up and retries (docs/feeders.md §8). */
    event_read_timeout_ms: z.number().int().min(1).max(29_000).default(20_000),
    /** UTF-8 over text, segments and attachment texts of one source (docs/feeders.md §6.1a). */
    source_max_bytes: z.number().int().min(1).default(2 * 1024 * 1024),
    /** One segment's text; the schema's 10 000 characters stay beside it (docs/feeders.md §6.1a). */
    segment_max_bytes: z.number().int().min(1).default(64 * 1024),
  })
  .strict();

export const ConfigFile = z
  .object({
    instance: ScopeName,
    zone: z.string().refine(isIanaZone, { message: "must be an IANA time zone" }),
    public_url: HttpUrl,
    scopes: z
      .array(
        z
          .object({ name: ScopeName, providers_allowed: z.array(Provider), reranker: z.boolean().default(false) })
          .strict(),
      )
      .min(1)
      .refine((scopes) => new Set(scopes.map((s) => s.name)).size === scopes.length, {
        message: "scope names must be unique",
      }),
    access: Access.optional(),
    search: z
      .object({
        synonyms: z.array(z.array(z.string().min(1)).min(2)).default([]),
        languages: z
          .array(z.enum(["de", "en"]))
          .min(1)
          .default(["de", "en"]),
        lexical: LexicalConfig.prefault({}),
        min_coverage: z.number().min(0).max(1).default(0),
        semantic: Semantic.prefault({ enabled: false }),
        reranker: Reranker.prefault({ enabled: false }),
        passage_check: PassageCheck.prefault({}),
      })
      .strict(),
    backup: Backup,
    at_rest: AtRest,
    doctor: Doctor.prefault({}),
    keys: Keys.prefault({}),
    recheck_after_days: z.number().int().min(30).max(730).default(180),
    limits: Limits.prefault({}),
    graph: GraphConfig.prefault({}),
    approval: ApprovalConfig.optional(),
    feeders: FeedersConfig.default([]),
    memory: MemoryConfig.prefault({}),
    connectors: ConnectorsConfig.default([]),
  })
  .strict()
  .superRefine(checkApproval)
  .superRefine(checkFeeders)
  .superRefine(checkMemory);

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
