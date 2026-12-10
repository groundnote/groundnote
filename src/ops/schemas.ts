import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { REJUDGE_HALTS } from "../domain/quote-rejudge.js";
import { RuleRef } from "../domain/schemas.js";
import { SOURCE_CHANGES } from "../domain/source-schemas.js";
import { SampleJudgeStatus } from "../contracts/sample-judge.js";
import { STANDING_DAYS, STANDING_HITS } from "../trust/standing-discard.js";

/** Answer schemas of the ops socket (architecture section 11); the CLI and `doctor` parse with these. */

const Discarded = z.partialRecord(z.enum(STANDING_HITS), z.number().int().positive());

/** `standing_discards` of a scope in `OpsStatus` (docs/approval-modes.md §17.8, D480): read only, nothing in it writes. */
export const StandingDiscards = z
  .object({
    policies: z.array(
      z
        .object({
          id: z.number().int().positive(),
          state: z.enum(["active", "revoked"]),
          hits: z.array(z.enum(STANDING_HITS)).min(1),
          /** Per hit, the proposals it rejected so far. */
          discarded: Discarded,
          /** The last seven days of the instance zone, oldest first, today last; per hit its rejections that day. */
          by_day: z.array(z.object({ day: z.iso.date(), discarded: Discarded }).strict()).length(STANDING_DAYS),
          /** For an active policy, whether its attesting person still decides in the scope; null once revoked. */
          attester_active: z.boolean().nullable(),
          /** Why an active policy discards nothing now, as the writer checks it: its attester, then the shared daily limit. */
          halted: z.enum(["attester-inactive", "daily-limit"]).nullable(),
        })
        .strict(),
    ),
    /** Proposals rejected behind an original that no longer stands (`fallenOriginals`). */
    behind_fallen: z.number().int().min(0),
    /** Open proposals whose pair key more rows share than a call reads (`heldByBound`, P-10702). */
    held_by_bound: z.number().int().min(0),
  })
  .strict();
export type StandingDiscards = z.infer<typeof StandingDiscards>;

const Instant = z.iso.datetime();

export const BackupRunOut = z.object({
  seq: z.number().int(),
  kind: z.enum(["run", "probe"]),
  started_at: Instant,
  finished_at: Instant,
  ok: z.boolean(),
});
export type BackupRunOut = z.infer<typeof BackupRunOut>;

/** One scope's tombstones as the service sees them: refs and counts, never content (docs/redaction.md section 11). */
export const RedactionFacts = z.object({
  tombstones: z.number().int(),
  journal_only: z.array(z.string()),
  file_only: z.array(z.string()),
  states: z.record(z.enum(["journaled", "pending", "litestream", "purged"]), z.number().int()),
  oldest_open_at: Instant.nullable(),
  oldest_foreign_scrub_at: Instant.nullable(),
  /** Files in the scope's export folder with the prefix of an archive and another ending: a purge leaves them. */
  export_strays: z.number().int(),
  residue: z.array(z.object({ target: z.string(), where: z.string() })),
  fts_secure_delete_missing: z.array(z.string()),
});
export type RedactionFacts = z.infer<typeof RedactionFacts>;

export const OpsStatus = z.object({
  service: z.literal("groundnote"),
  instance: ScopeName,
  version: z.string(),
  started_at: Instant,
  now: Instant,
  data_dir: z.string(),
  backup: z.object({
    kind: z.enum(["copy", "litestream"]),
    directory: z.string().nullable(),
    export_directory: z.string().nullable(),
    running: z.enum(["run", "probe", "verify", "redact", "eval"]).nullable(),
    ops_backup_at: Instant.nullable(),
    last_run: BackupRunOut.nullable(),
    last_probe: BackupRunOut.nullable(),
  }),
  scopes: z.array(
    z.object({
      scope: ScopeName,
      created: z.boolean(),
      locked: z.boolean(),
      lock_reason: z.string().nullable(),
      version_count: z.number().int().nullable(),
      last_backup_at: Instant.nullable(),
      verified_at: Instant.nullable(),
      verify_ok: z.boolean().nullable(),
      probed_at: Instant.nullable(),
      probe_ok: z.boolean().nullable(),
      exported_at: Instant.nullable(),
      export_sha256: z.string().nullable(),
      /** Newest tombstone of the scope in the journal (docs/redaction.md 7.1); absent from a service before redaction. */
      newest_redaction_at: Instant.nullable().optional(),
      /** The key the newest passed verify or probe decrypted with (`restore-probe`); absent from a service before R5. */
      proven_key_id: z.string().nullable().optional(),
      /** Only for a created, unlocked scope, computed after its open, so the replay has run (docs/redaction.md section 11). */
      redaction: RedactionFacts.optional(),
      /** Proposals the next expiry tick would expire (D393), `null` when nothing expires; absent from a service before P3 or for a locked scope. */
      proposals_expiring: z.number().int().min(0).nullable().optional(),
      /** The weekly sample (D458): items open longer than 14 days and the brake; absent from a service before it or for a locked scope. */
      auto_sample: z
        .object({
          open_overdue: z.number().int().min(0),
          brake: z.object({ engaged: z.boolean(), judged: z.number().int().min(0), wrong: z.number().int().min(0) }).strict(),
        })
        .strict()
        .optional(),
      /** The external sample judge (D490): only for a created, unlocked scope whose switch is on; absent otherwise and from a service before it. */
      sample_judge: SampleJudgeStatus.optional(),
      /** The discard policies (D465): state and rejections so far; absent from a service before them or for a locked scope. */
      discard_policies: z
        .array(z.object({ id: z.number().int().positive(), state: z.enum(["draft", "withdrawn", "active", "revoked"]), applied: z.number().int().min(0), attester_active: z.boolean().nullable() }).strict())
        .optional(),
      /** The standing discard policies (D480, S5): per policy its rejections and the last seven zone days; absent from a service before them or for a locked scope. */
      standing_discards: StandingDiscards.optional(),
      /** The newest finished approval rejudge run (D470), null before the first; absent from a service before it or for a locked scope. */
      rejudge: z
        .object({
          finished_at: Instant,
          examined: z.number().int().min(0),
          judged: z.number().int().min(0),
          supported: z.number().int().min(0),
          halted: z.enum(REJUDGE_HALTS).nullable(),
        })
        .strict()
        .nullable()
        .optional(),
    }),
  ),
  /** Stage c spending this calendar month in the instance zone (`spentThisMonthUsd`); absent from a service before stage c. */
  usage: z
    .object({
      reranker_month_usd: z.number(),
      reranker_month_usd_by_grant: z.array(z.object({ grant_id: z.string(), usd: z.number() })),
      /** All agent grants together (`spentByAgentsThisMonthUsd`, D435), a sum without grant ids; absent from a service before it. */
      reranker_month_usd_agents: z.number().optional(),
    })
    .optional(),
  /** `GROUNDNOTE_AUTH_MODE` of the service, for doctor's `agent-grants` (cli.env need not carry it); absent from a service before G5. */
  auth_mode: z.enum(["cloudflare-access", "dev-token"]).optional(),
  /** Live pragmas of the service's handles; absent from a service before R6. */
  storage: z.object({ handles: z.array(z.object({ file: z.string(), secure_delete: z.number().int(), temp_store: z.number().int() })) }).optional(),
  /** Public facts of every registered key, never an identity; absent from a service before R6. */
  keys: z
    .array(
      z.object({
        scope: z.string(),
        key_id: z.string(),
        recipient: z.string(),
        created_at: Instant,
        rotated_at: Instant.nullable(),
        discarded_at: Instant.nullable(),
        rotation_requested: z.boolean(),
      }),
    )
    .optional(),
});
export type OpsStatus = z.infer<typeof OpsStatus>;

export const GrantOut = z.object({
  id: z.string(),
  kind: z.enum(["person", "service", "agent"]),
  auth: z.enum(["email", "access-service", "bearer", "access-agent", "agent-bearer"]),
  identity: z.string().nullable(),
  fingerprint: z.string().nullable(),
  scopes: z.array(ScopeName),
  rights: z.array(z.enum(["read", "propose", "decide", "redact", "extract", "handoff", "sealed-write", "sealed-release", "sealed-release-mcp", "judge"])),
  label: z.string().nullable(),
  active: z.boolean(),
  created_at: Instant,
  disabled_at: Instant.nullable(),
  /** Set for an agent grant only (§5.4); `expired` is `grantExpired` of the auth path at the clock of the ops listener. */
  expires_at: Instant.nullable(),
  expired: z.boolean(),
});
export type GrantOut = z.infer<typeof GrantOut>;

export const GrantList = z.object({ grants: z.array(GrantOut) });
export type GrantList = z.infer<typeof GrantList>;


/** `POST /ops/backup/reseeded`: how many tombstones left the state `litestream`. */
export const ReseededOut = z.object({ scope: ScopeName, purged: z.number().int() });
export type ReseededOut = z.infer<typeof ReseededOut>;

/** `GET /ops/keys`: ids, recipients, times and whether the identity file exists; never an identity. */
export const KeyOut = z.object({
  scope: z.string(),
  key_id: z.string(),
  recipient: z.string(),
  current: z.boolean(),
  created_at: Instant,
  rotated_at: Instant.nullable(),
  discarded_at: Instant.nullable(),
  identity_present: z.boolean(),
});
export type KeyOut = z.infer<typeof KeyOut>;

export const KeyList = z.object({ keys: z.array(KeyOut) });
export type KeyList = z.infer<typeof KeyList>;

export const KeyRegistered = z.object({ scope: z.string(), key_id: z.string(), recipient: z.string(), rotated: z.string().nullable() });
export type KeyRegistered = z.infer<typeof KeyRegistered>;

export const KeyDiscarded = z.object({ scope: z.string(), key_id: z.string(), rotated_at: Instant, discarded_at: Instant });
export type KeyDiscarded = z.infer<typeof KeyDiscarded>;

/** Stable ids of `groundnote doctor` (cli.md §6); `/v1/status` reports a subset (D99). */
export const CHECK_IDS = [
  "config-file",
  "data-dir",
  "data-files",
  "stale-temp",
  "disk-space",
  "at-rest",
  "ops-socket",
  "ops-token",
  "backup-age",
  "restore-probe",
  "api-credentials",
  "version",
  "stage-b-model",
  "stage-c-budget",
  "secure-delete",
  "redaction-journal",
  "redaction-purge",
  "redaction-complete",
  "redaction-backup",
  "key-dir",
  "scope-keys",
  "backup-encrypted",
  "age-cli",
  "feeders-secrets",
  "feeders-auth",
  "feeders-subscriptions",
  "feeders-unrouted",
  "feeders-failed",
  "feeders-silent",
  "feeders-proxy",
  "feeders-delegated",
  "approval-participants",
  "operator-mailboxes",
  "approval-expiry",
  "approval-sample",
  "approval-sample-judge",
  "approval-brake",
  "approval-discard",
  "approval-rejudge",
  "memory-runners",
  "extraction-overdue",
  "extraction-failed",
  "extraction-token-limit",
  "extraction-estimate-exhausted",
  "extraction-job-limit",
  "extraction-cap",
  "extraction-batch",
  "quality",
  "notion-verification",
  "sealed-recipients",
  "sealed-channel",
  "sealed-holder-same-machine",
  "sealed-holder-duplicate",
  "sealed-holder-verify-off",
  "sealed-holder-integrity",
  "sealed-holder-release",
  "sealed-holder-release-unreported",
  "sealed-holder-busy",
  "sealed-unverified",
  "sealed-verify-failed",
  "sealed-blob-partly-readable",
  "sealed-dates-unbound",
  "sealed-integrity-report",
  "sealed-manifest",
  "agent-grants",
  "sealed-release-mcp",
] as const;
export const CheckId = z.enum(CHECK_IDS);
export type CheckId = z.infer<typeof CheckId>;

export const FindingStatus = z.enum(["ok", "warn", "fail", "skip"]);
export type FindingStatus = z.infer<typeof FindingStatus>;

/** One doctor finding; `message` may name local paths, never a token; `remedy` is set for warn and fail. */
export const Finding = z.object({ id: CheckId, status: FindingStatus, message: z.string(), remedy: z.string().nullable() });
export type Finding = z.infer<typeof Finding>;

export const DoctorReport = z.object({ ok: z.boolean(), at: Instant, cli_version: z.string(), checks: z.array(Finding) });
export type DoctorReport = z.infer<typeof DoctorReport>;

/** `POST /ops/feeders/:id/login` (docs/m365.md, way 2): what the person types, never the device code. */
export const LoginStarted = z
  .object({ login_id: z.uuid(), user_code: z.string().min(1).max(100), verification_uri: z.url(), mailbox: z.string(), expires_at: Instant, interval_s: z.number().int().positive() })
  .strict();
export type LoginStarted = z.infer<typeof LoginStarted>;

/** `POST /ops/feeders/:id/login/:login`: one poll, at most once per interval upstream. */
export const LoginState = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending"), interval_s: z.number().int().positive() }).strict(),
  z.object({ state: z.literal("done"), mailbox: z.string() }).strict(),
  z.object({ state: z.enum(["declined", "expired", "wrong-account", "unknown-login"]) }).strict(),
  z.object({ state: z.literal("failed"), code: z.string() }).strict(),
]);
export type LoginState = z.infer<typeof LoginState>;

/** The `failing` codes of a `graph-delegated` runner after which only `groundnote feeders login <id>` helps. */
export const DELEGATED_LOGIN_FAILURES: readonly string[] = ["login-required", "token-expired", "token-revoked", "consent-missing", "interaction-required", "token-undecryptable", "wrong-account"];

/** `POST /ops/sources/:scope/:id/refresh` (docs/feeders.md §16.1). */
export const RefreshAnswer = z
  .object({
    source: z.string(),
    version_before: z.number().int(),
    version_after: z.number().int(),
    upstream: z.enum(["ok", "deleted", "unreachable"]),
    changes: z.array(z.enum(SOURCE_CHANGES)),
    rules: z.array(
      z
        .object({
          ref: RuleRef,
          action: z.enum(["none", "terminal", "speaker-updated", "moved-to-review", "reclassified", "adopted", "quote-lost", "speaker-suspect", "discarded"]),
          links: z.array(z.object({ entity: z.string(), action: z.enum(["closed", "opened", "unresolved"]) }).strict()).optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type RefreshAnswer = z.infer<typeof RefreshAnswer>;

/** `GET /ops/feeders` (docs/feeders.md §16.1). */
export const FeedersStatus = z.object({
  feeders: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["jamie", "graph"]),
      scopes: z.array(ScopeName),
      last_event_at: Instant.nullable(),
      silent: z.boolean(),
      jobs: z.record(z.string(), z.number().int()),
      job_codes: z.array(z.object({ state: z.string(), code: z.string(), count: z.number().int() })),
      counters: z.record(z.string(), z.number().int()),
      counters_since: Instant,
      subscriptions: z.array(
        z.object({ mailbox: z.string(), folder: z.string(), expires_at: Instant, renew_at: Instant, state: z.enum(["active", "failing"]), code: z.string().nullable() }),
      ),
      watches: z.object({ due: z.number().int(), finished: z.number().int(), deleted: z.number().int() }),
      unrouted: z.array(z.object({ external_id: z.string().nullable(), reason: z.enum(["no-route", "ambiguous-tags"]), scopes: z.array(ScopeName), since: Instant })),
      route_changed: z.array(z.object({ source_id: z.string(), scope: ScopeName })),
    }),
  ),
  /** The memory runners (gmail, imap, notion; docs/memory/sources.md): ids, counts, codes and times only. */
  runners: z
    .array(
      z.object({
        owner: z.string(),
        kind: z.enum(["gmail", "graph-delegated", "imap", "notion"]),
        scopes: z.array(ScopeName),
        last_success_at: Instant.nullable(),
        failing: z.string().nullable(),
        items: z.object({ present: z.number().int(), gone: z.number().int() }),
        pending: z.number().int(),
        counters: z.record(z.string(), z.number().int()),
      }),
    )
    .default([]),
});
export type FeedersStatus = z.infer<typeof FeedersStatus>;

/** `GET /ops/notion/verification`: the one-time token Notion sent per connector, until a webhook secret is set. */
export const NotionVerification = z
  .object({ connectors: z.array(z.object({ connector: z.string(), token: z.string(), received_at: Instant })) })
  .strict();
export type NotionVerification = z.infer<typeof NotionVerification>;
