import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/connection.js";
import { chmodSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import { createAdaptorServer, type ServerType } from "@hono/node-server";
import Database from "better-sqlite3";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { grantExpired, logAccess, personStillDecides, type Caller } from "../auth/scope-check.js";
import { attest, type AttestContext } from "../decision/attest.js";
import { weeklyList } from "../trust/weekly.js";
import { ApprovalRejudgeRequest, ApprovalRerunRequest, BrakeReleaseRequest, TrustRerunRequest, type ApprovalRejudgeAnswer, type ApprovalRerunAnswer, type TrustRerunAnswer } from "../trust/rerun-schemas.js";
import { lastRejudgeRun } from "../domain/quote-rejudge.js";
import { sampleFacts, type BrakeReleaser, type ReleaseOutcome } from "../trust/sample.js";
import type { SampleJudgeStatus } from "../contracts/sample-judge.js";
import type { DraftOutcome, PolicyOutcome, PolicyPerson, PreviewOutcome } from "../trust/discard.js";
import { discardPolicies } from "../trust/discard.js";
import { DiscardApplyRequest, DiscardAttestRequest, DiscardFilter, DiscardRevokeRequest, type DiscardApplyAnswer, type DiscardPolicyState } from "../trust/discard-schemas.js";
import { DISCARD_DAILY_LIMIT, discardRejectionsToday, rejectedBehindFallen, standingDiscardsByDay, standingPolicies, StandingAttestRequest, StandingRevokeRequest, StandingSampleRequest, type StandingDiscardList, type StandingSamplePage, type StandingDiscardState, type StandingHit } from "../trust/standing-discard.js";
import { ruleRef, scopeOfRuleId } from "../domain/ids.js";
import { RuleId } from "../domain/schemas.js";
import type { LexicalOptions } from "../search/lexical/options.js";
import type { AuthMode } from "../config/env.js";
import { StartupError } from "../config/errors.js";
import { ScopeName, type Config } from "../config/file.js";
import { capIssues } from "../domain/schemas.js";
import { storagePragmasOf, tryCompact } from "../db/connection.js";
import { AGENT_MAX_DAYS, bearerIdentity, type BackupRun, type Grant, type NewGrant, type OpsStore } from "../db/ops-store.js";
import { ScopeLockedError, ScopeNotCreatedError, type ScopeStore } from "../db/scope-store.js";
import { BackupRefused } from "../backup/directory.js";
import { RestoreRefused } from "../backup/restore.js";
import type { BackupJob, BackupLock } from "../backup/lock.js";
import type { VerifyReport } from "../backup/verify.js";
import { keyIdOf } from "../keys/age.js";
import { INSTANCE_KEY, type KeyDirectory } from "../keys/directory.js";
import type { Logger } from "../log.js";
import { BackfillAnswer, BackfillRequest, ExtractionStatus } from "../extraction/ops-schemas.js";
import { EvalCheckAnswer, EvalRunAnswer, EvalStatusAnswer, EvalUseAnswer } from "./cli-eval.js";
import { redactionFacts } from "../redaction/residue.js";
import type { ProbeAnswer, RunAnswer } from "../backup/schemas.js";
import { LoginStarted, LoginState, NotionVerification, RefreshAnswer, type BackupRunOut, type FeedersStatus, type GrantOut, type KeyDiscarded, type KeyList, type KeyOut, type KeyRegistered, type OpsStatus, type StandingDiscards } from "./schemas.js";
import { spentByAgentsThisMonthUsd, spentPerGrantThisMonthUsd, spentThisMonthUsd } from "../search/rerank/budget.js";
import type { VectorIndexer } from "../search/semantic/indexer.js";
import type { KeyholderChannelView } from "../sealed/channel.js";
import { registerKeyholders } from "./keyholder-app.js";
import { registerSealed, type SealedOps } from "./sealed-app.js";

/** Stage b's index for the ops routes; null when `search.semantic` is off. */
export interface VectorIndexOps {
  model: string;
  /** Scopes where stage b may run (`local` allowed), in config order. */
  scopes: readonly string[];
  /** The embedder loaded; false while loading or after a failed load. */
  available: () => boolean;
  indexer: VectorIndexer;
}

/** The feeder worker as the ops routes see it (docs/feeders.md §16.1). */
export interface FeederOps {
  /** The phase 1 feeders; `/ops/feeders` adds the memory runners from {@link MemoryOps.runners}. */
  status(): Omit<FeedersStatus, "runners">;
  refresh(scope: string, sourceId: string): Promise<{ kind: "not-found" } | { kind: "not-refreshable" } | { kind: "answer"; answer: RefreshAnswer }>;
}

/** The memory phase over the ops socket (docs/memory/extraction.md, docs/memory/quality.md); built by `src/memory/ops.ts`. */
export interface MemoryOps {
  extractionStatus(scope: string): ExtractionStatus;
  /** `expired` also queues the jobs of the current profile that ended as `failed(lease-expired)`; `cut` the versions read in part (D438). */
  extractionBackfill(scope: string, requeue: BackfillRequest): BackfillAnswer;
  /** null when the service has no `GROUNDNOTE_EVAL_DIR`; a request never names a directory. */
  evalRun(scope: string | undefined): Promise<EvalRunAnswer | null>;
  /** The use watch (eval/nutzen/SCHNITT.md §4); null without `GROUNDNOTE_EVAL_DIR`. */
  evalUse(scope: string | undefined): Promise<EvalUseAnswer | null>;
  evalStatus(): EvalStatusAnswer;
  evalCheck(scope: string, fingerprint: string): EvalCheckAnswer;
  /** `status()` of every memory runner, for `/ops/feeders` and `doctor`. */
  runners(): FeedersStatus["runners"];
  notionVerification(): NotionVerification;
  /** The device-code sign-in of a `graph-delegated` feeder; undefined for any other id (docs/m365.md). */
  login(feederId: string): { start(): Promise<{ ok: true; started: LoginStarted } | { ok: false; code: string }>; poll(loginId: string): Promise<LoginState> } | undefined;
}

export interface OpsDeps {
  /** Shared with the public app: a redaction takes it too (docs/redaction.md 5.5). */
  lock: BackupLock;
  token: string;
  /** `GROUNDNOTE_AUTH_MODE` of the service: `POST /ops/grants` refuses `agent-bearer` in `cloudflare-access` (§5.4), `GET /ops/status` reports it as `auth_mode`. */
  authMode: AuthMode;
  ops: OpsStore;
  scopes: ScopeStore;
  log: Logger;
  /** `groundnote backup verify`: the named scopes, already known to exist. */
  verify: (scopes: readonly string[]) => Promise<VerifyReport>;
  /** Proposals the next expiry tick would expire in an open scope (D393), `null` when nothing expires. */
  expiring?: (db: Db) => number | null;
  /** Open proposals a call's bound holds in an open scope (`heldByBound`, P-10702): handed in, since src/decision/policy/** stays out of this file (AT2c). */
  heldByBound: (db: Db) => number;
  /** Configured scope names, in config order. */
  configured: readonly string[];
  /** `POST /ops/backup/run` (11.1); may throw `BackupRefused`. */
  run: () => Promise<RunAnswer>;
  /** `POST /ops/backup/probe` (11.2) for the named scopes, already known to exist; may throw `BackupRefused`. */
  probe: (scopes: readonly string[]) => Promise<ProbeAnswer>;
  /** The service's own facts for `GET /ops/status`. */
  facts: {
    instance: string;
    version: string;
    startedAt: string;
    /** Instance zone: the month of the stage c spending (docs/search/stages-b-c.md §6.2). */
    zone: string;
    /** Real path of the data dir. */
    dataDir: string;
    backup: Config["backup"];
  };
  now: () => Date;
  /** Stage b's index for `/ops/vector-index`; null when `search.semantic` is off. */
  vectorIndex: VectorIndexOps | null;
  /** `GROUNDNOTE_KEY_DIR`, read only: the CLI writes the identity files (docs/redaction.md section 9). */
  keyDir: KeyDirectory;
  feeders: FeederOps;
  memory: MemoryOps;
  /** The `sealed` block (architecture.md §16.3); null when it is absent. */
  sealed: SealedOps | null;
  /** The key-holder channel for `keyholder list` (16.14 4d-1); absent where the service runs none. */
  channel?: KeyholderChannelView | undefined;
  /** What `attest()` needs beyond the scope (architecture.md §17.6, `POST /ops/rules/:scope/:id/attest`). */
  trust: {
    lexical: LexicalOptions;
    approval: AttestContext["structure"]["approval"];
    publicUrl: string;
    /** `access.agent_emails` in `cloudflare-access` mode (`agentApplicationEmails`), empty otherwise. */
    agentApplicationEmails: ReadonlySet<string>;
    /** The trust follow-up of one open scope (architecture.md §17.5, `POST /ops/trust/:scope/rerun`). */
    rerun: (db: Db, scope: string, after: number) => TrustRerunAnswer;
    /** The approval rerun of one open scope (approval-modes.md §2, third exception, `POST /ops/approval/:scope/rerun`). */
    approvalRerun: (db: Db, scope: string, request: { after: number; dryRun: boolean }) => ApprovalRerunAnswer;
    /** The approval rejudge of one open scope (D470, `POST /ops/approval/:scope/rejudge`): the quote judge asked again. */
    approvalRejudge: (db: Db, scope: string, request: { after: number; dryRun: boolean }) => Promise<ApprovalRejudgeAnswer>;
    /** A person's release of the sample brake of one open scope (D458, `POST /ops/approval/:scope/brake/release`). */
    releaseBrake: (db: Db, releaser: BrakeReleaser, request: { reason: string; now: Date }) => ReleaseOutcome;
    /** `access.agent_emails` of the file (`agentEmailsOf`): their decisions are no verdict on the weekly sample (D458). */
    agentEmails: ReadonlySet<string>;
    /** The external sample judge of one scope (D490): its switch, and what it has left, for `GET /ops/approval/:scope/sample/judge` and `doctor`. */
    sampleJudge: { enabled: (scope: string) => boolean; status: (db: Db, scope: string) => SampleJudgeStatus };
    /** The discard policy of one open scope (approval-modes.md §17, D465): `src/decision/discard-attest.ts` and `discard-apply.ts`. */
    discard: DiscardOps;
    /** The standing discard policy of one open scope (approval-modes.md §17.8, D480): `src/decision/standing-discard.ts`. */
    standing: StandingOps;
  };
}

/** A writer's answer; the type is restated here so the ops app never imports the writer (AT2c). */
type StandingPolicyOutcome = { ok: true; policy: StandingDiscardState } | { ok: false; error: { status: 400 | 403 | 404 | 409; code: string } };

/** The person's writers of the standing discard policy behind `/ops/approval/:scope/standing-discard` (D480, S6). */
export interface StandingOps {
  /** The one entry every person channel calls (`attestStandingDiscard`), with the right to decide read at the call (P-10574). */
  attest: (db: Db, scope: string, person: PolicyPerson, request: { scope: string; hits: readonly StandingHit[] }) => StandingPolicyOutcome;
  /** `scope` drops the page's dry run of the scope, as an attestation does (D498). */
  revoke: (db: Db, scope: string, person: PolicyPerson, id: number) => StandingPolicyOutcome;
  /** One page of the proposals an attestation of one hit would discard now, drawn over the dry run (E-083, A-9955); stores nothing. */
  sample: (db: Db, scope: string, request: StandingSampleRequest) => StandingSamplePage;
}

/** The writers and readers of the discard policy behind `/ops/approval/:scope/discard-policies` (D465). */
export interface DiscardOps {
  draft: (db: Db, scope: string, filter: DiscardFilter) => DraftOutcome;
  /** A draft withdrawn before anyone attested it (#432 R3), by the ops socket. */
  withdraw: (db: Db, id: number) => PolicyOutcome;
  preview: (db: Db, scope: string, id: number) => PreviewOutcome;
  /** The one entry every person channel calls (`attestDiscardPolicy`). */
  attest: (db: Db, scope: string, person: PolicyPerson, request: { id: number; policySha256: string; dryRunCount: number; matchSha256: string }) => PolicyOutcome;
  revoke: (db: Db, person: PolicyPerson, id: number) => PolicyOutcome;
  apply: (db: Db, scope: string, request: { after: number; dryRun: boolean; policy?: number }) => DiscardApplyAnswer;
}


const BODY_LIMIT = 256 * 1024;
const Reseeded = z.object({ scope: ScopeName }).strict();

const Scopes = z.array(ScopeName).min(1);
const Label = z.string().min(1).max(200).optional();
const ServiceRights = z.array(z.enum(["read", "propose", "extract", "handoff", "sealed-write", "sealed-release", "judge"])).min(1);

const CreateScope = z.object({ name: ScopeName }).strict();
const VerifyBackup = z.object({ scope: ScopeName.optional() }).strict();
const ProbeBackup = VerifyBackup;
const RunBackup = z.object({}).strict();
const GrantsQuery = z.object({ scope: ScopeName.optional(), all: z.enum(["true", "false"]).optional() }).strict();
const CreateGrant = z.union([
  z
    .object({
      kind: z.literal("person"),
      email: z.email(),
      scopes: Scopes,
      rights: z.array(z.enum(["read", "propose", "decide", "redact", "sealed-write", "sealed-release", "sealed-release-mcp"])).min(1),
      label: Label,
    })
    .strict(),
  z
    .object({ kind: z.literal("service"), auth: z.literal("bearer"), scopes: Scopes, rights: ServiceRights, label: Label })
    .strict(),
  z
    .object({
      kind: z.literal("service"),
      auth: z.literal("access-service"),
      common_name: z.string().min(1).max(200),
      scopes: Scopes,
      rights: ServiceRights,
      label: Label,
    })
    .strict(),
  // No `rights`: an agent always holds exactly ["read"], so a body naming rights fails `.strict()` (§5.4).
  z
    .object({ kind: z.literal("agent"), auth: z.literal("agent-bearer"), scopes: Scopes, label: Label, expires_in_days: z.number().int().min(1).max(AGENT_MAX_DAYS) })
    .strict(),
  z
    .object({
      kind: z.literal("agent"),
      auth: z.literal("access-agent"),
      common_name: z.string().min(1).max(200),
      scopes: Scopes,
      label: Label,
      expires_in_days: z.number().int().min(1).max(AGENT_MAX_DAYS),
    })
    .strict(),
]);

const KeyOwner = z.union([ScopeName, z.literal(INSTANCE_KEY)]);
const KeyId = z.string().regex(/^k[0-9a-f]{12}$/);
/** X25519 only, as the key table: the bech32 data of its one length holds no `1`, which every other kind has after its name. */
const Recipient = z.string().regex(/^age1[02-9ac-hj-np-z]{58}$/, { error: "must be an X25519 recipient" });
const RegisterKey = z.object({ scope: KeyOwner, key_id: KeyId, recipient: Recipient, rotate: z.boolean().optional() }).strict();
const DiscardKey = z.object({ scope: KeyOwner, key_id: KeyId }).strict();
const KeysQuery = z.object({ scope: KeyOwner.optional() }).strict();

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function fail(status: number, error: string, extra: object = {}): Response {
  return Response.json({ error, ...capIssues(extra) }, { status });
}

async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false };
    throw error;
  }
}

function runOut(run: BackupRun | undefined): BackupRunOut | null {
  if (run === undefined) return null;
  return { seq: run.seq, kind: run.kind, started_at: run.startedAt, finished_at: run.finishedAt, ok: run.ok };
}

/**
 * A bearer grant shows a fingerprint of its stored hash, never the hash or a token (cli.md §5); `expired` is the
 * rule of the auth path at the clock of the ops listener (§5.4), so the list never calls a grant usable that `/mcp` refuses.
 */
export function grantOut(grant: Grant, now: Date): GrantOut {
  const bearer = grant.auth === "bearer" || grant.auth === "agent-bearer";
  return {
    id: grant.id,
    kind: grant.kind,
    auth: grant.auth,
    identity: bearer ? null : grant.identity,
    fingerprint: bearer ? `sha256:${grant.identity.slice(0, 12)}` : null,
    scopes: grant.scopes,
    rights: grant.rights,
    label: grant.label,
    active: grant.active,
    created_at: grant.createdAt,
    disabled_at: grant.disabledAt,
    expires_at: grant.expiresAt,
    expired: grantExpired(grant, now),
  };
}

/** `gn_` + 32 random bytes as base64url (43 characters). */
export function newServiceToken(): string {
  return `gn_${randomBytes(32).toString("base64url")}`;
}

/** `gna_` + 32 random bytes as base64url (43 characters), disjoint from `gn_` by its third character (§5.4). */
export function newAgentToken(): string {
  return `gna_${randomBytes(32).toString("base64url")}`;
}

/** Run, probe and verify share one in-process lock (section 11); a second call is `409 backup-running`. */
async function exclusive(lock: BackupLock, job: BackupJob, work: () => Promise<Response>): Promise<Response> {
  const release = lock.tryAcquire(job);
  if (release === null) return fail(409, "backup-running", { running: lock.running() });
  try {
    return await work();
  } catch (error) {
    if (error instanceof BackupRefused || error instanceof RestoreRefused) return fail(409, error.code, { message: error.message });
    throw error;
  } finally {
    release();
  }
}

/** A configured directory as the backup run would use it: its real path, or absolute against the service's cwd while it does not exist. */
function resolvedDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** `GET /ops/status`: the service's facts, the backup state and every configured scope. */
function registerStatus(app: Hono, deps: OpsDeps, lock: BackupLock): void {
  /** Runs the open check (4.3) of a scope the service knows, so `locked` is what a request would meet. */
  function lockReason(scope: string, known: boolean): string | null {
    if (!known) return null;
    try {
      deps.scopes.open(scope);
    } catch (error) {
      if (!(error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError || error instanceof Database.SqliteError)) throw error;
    }
    return deps.scopes.lockReason(scope) ?? null;
  }

  /** After `lockReason`: the open has run, so the replay has too. A locked or missing scope reports no facts. */
  function redactionOf(scope: string, created: boolean, reason: string | null): OpsStatus["scopes"][number]["redaction"] {
    return created && reason === null ? redactionFacts(deps.ops, scope, deps.scopes.open(scope), deps.facts.backup) : undefined;
  }

  /** The newest finished rejudge run of an open scope (D470), for doctor's `approval-rejudge`; null before the first. */
  function rejudgeFacts(db: Db): Exclude<OpsStatus["scopes"][number]["rejudge"], undefined> {
    const run = lastRejudgeRun(db);
    return run === null ? null : { finished_at: run.finishedAt, examined: run.examined, judged: run.judged, supported: run.supported, halted: run.halted };
  }

  function status(): OpsStatus {
    const { backup } = deps.facts;
    const scopes = deps.configured.map((scope) => {
      const state = deps.ops.getBackupState(scope);
      const created = deps.scopes.exists(scope);
      const reason = lockReason(scope, created || state !== undefined);
      return {
        scope,
        created,
        locked: reason !== null,
        lock_reason: reason,
        version_count: state?.versionCount ?? null,
        last_backup_at: state?.lastBackupAt ?? null,
        verified_at: state?.verifiedAt ?? null,
        verify_ok: state?.verifyOk ?? null,
        probed_at: state?.probedAt ?? null,
        probe_ok: state?.probeOk ?? null,
        exported_at: state?.exportedAt ?? null,
        export_sha256: state?.exportSha256 ?? null,
        newest_redaction_at: deps.ops.newestRedactionAt(scope),
        proven_key_id: deps.ops.provenKey(scope)?.keyId ?? null,
        redaction: redactionOf(scope, created, reason),
        ...(deps.expiring === undefined || !created || reason !== null ? {} : { proposals_expiring: deps.expiring(deps.scopes.open(scope)) }),
        ...(!created || reason !== null ? {} : { auto_sample: sampleFacts(deps.scopes.open(scope), deps.now(), deps.trust.agentEmails) }),
        ...(!created || reason !== null ? {} : { discard_policies: discardFacts(deps, scope) }),
        ...(!created || reason !== null ? {} : { standing_discards: standingFacts(deps, scope) }),
        ...(!created || reason !== null ? {} : { rejudge: rejudgeFacts(deps.scopes.open(scope)) }),
        ...(!created || reason !== null || !deps.trust.sampleJudge.enabled(scope) ? {} : { sample_judge: deps.trust.sampleJudge.status(deps.scopes.open(scope), scope) }),
      };
    });
    return {
      service: "groundnote",
      instance: deps.facts.instance,
      version: deps.facts.version,
      started_at: deps.facts.startedAt,
      now: deps.now().toISOString(),
      data_dir: deps.facts.dataDir,
      backup: {
        kind: backup.kind,
        directory: backup.kind === "copy" ? resolvedDirectory(backup.directory) : null,
        export_directory: backup.export_directory === undefined ? null : resolvedDirectory(backup.export_directory),
        running: lock.running(),
        ops_backup_at: deps.ops.opsBackupAt(),
        last_run: runOut(deps.ops.lastBackupRun("run")),
        last_probe: runOut(deps.ops.lastBackupRun("probe")),
      },
      scopes,
      auth_mode: deps.authMode,
      usage: {
        reranker_month_usd: spentThisMonthUsd(deps.ops, deps.now(), deps.facts.zone),
        reranker_month_usd_by_grant: spentPerGrantThisMonthUsd(deps.ops, deps.now(), deps.facts.zone),
        reranker_month_usd_agents: spentByAgentsThisMonthUsd(deps.ops, deps.now(), deps.facts.zone),
      },
      storage: { handles: [{ file: "ops.sqlite", ...storagePragmasOf(deps.ops.db) }, ...deps.scopes.storagePragmas()] },
      keys: deps.ops.listKeys(undefined).map((key) => ({
        scope: key.scope,
        key_id: key.keyId,
        recipient: key.recipient,
        created_at: key.createdAt,
        rotated_at: key.rotatedAt,
        discarded_at: key.discardedAt,
        rotation_requested: key.rotatedAt === null && deps.ops.rotationRequestedSince(key.scope, key.createdAt),
      })),
    };
  }

  app.get("/ops/status", (c) => c.json(status(), 200));
}

/** `POST /ops/scopes`. */
function registerScopes(app: Hono, deps: OpsDeps): void {
  app.post("/ops/scopes", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? CreateScope.safeParse(body.value) : undefined;
    if (!parsed?.success) {
      return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    }
    const name = parsed.data.name;
    const result = deps.scopes.create(name);
    if (result === "not-configured") return fail(400, "scope-not-configured");
    if (result === "exists") return fail(409, "scope-exists");
    deps.log.info("scope-created", { scope: name });
    return c.json({ scope: name }, 201);
  });
}

/** The row of a validated `POST /ops/grants` body; a bearer token is made here and leaves only in the 201 answer. */
function newGrantOf(input: z.infer<typeof CreateGrant>): { grant: NewGrant; token?: string } {
  const label = input.label ?? null;
  const { scopes } = input;
  if (input.kind === "person") {
    return { grant: { kind: "person", auth: "email", identity: input.email.toLowerCase(), scopes, rights: input.rights, label } };
  }
  if (input.kind === "service") {
    if (input.auth === "access-service") {
      return { grant: { kind: "service", auth: "access-service", identity: input.common_name, scopes, rights: input.rights, label } };
    }
    const token = newServiceToken();
    return { grant: { kind: "service", auth: "bearer", identity: bearerIdentity(token), scopes, rights: input.rights, label }, token };
  }
  const expiresInDays = input.expires_in_days;
  if (input.auth === "access-agent") {
    return { grant: { kind: "agent", auth: "access-agent", identity: input.common_name, scopes, rights: ["read"], label, expiresInDays } };
  }
  const token = newAgentToken();
  return { grant: { kind: "agent", auth: "agent-bearer", identity: bearerIdentity(token), scopes, rights: ["read"], label, expiresInDays }, token };
}

/** `POST /ops/grants`, `POST /ops/grants/:id/disable`, `GET /ops/grants`. */
function registerGrants(app: Hono, deps: OpsDeps): void {
  app.post("/ops/grants", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? CreateGrant.safeParse(body.value) : undefined;
    if (!parsed?.success) {
      return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    }
    const input = parsed.data;
    // cloudflare-access mode never reads a bearer on `mcp`, so such a grant could never be reached (§5.4).
    if (input.kind === "agent" && input.auth === "agent-bearer" && deps.authMode === "cloudflare-access") {
      return fail(400, "agent-bearer-needs-dev-token");
    }
    if (!input.scopes.every((s) => deps.scopes.exists(s))) return fail(400, "scope-unknown");

    const { grant, token } = newGrantOf(input);
    try {
      const created = deps.ops.createGrant(grant);
      deps.log.info("grant-created", { grant: created.id });
      const expiry = created.expiresAt === null ? {} : { expires_at: created.expiresAt };
      return c.json({ id: created.id, ...(token === undefined ? {} : { token }), ...expiry }, 201);
    } catch (error) {
      if (error instanceof Database.SqliteError && error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        return fail(409, "grant-exists");
      }
      throw error;
    }
  });

  app.post("/ops/grants/:id/disable", (c) => {
    const id = c.req.param("id");
    const grant = deps.ops.disableGrant(id);
    if (grant === undefined) return fail(404, "not-found");
    deps.log.info("grant-disabled", { grant: grant.id });
    return c.json({ id: grant.id, active: grant.active, disabled_at: grant.disabledAt }, 200);
  });

  app.get("/ops/grants", (c) => {
    const parsed = GrantsQuery.safeParse(c.req.query());
    if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
    const grants = deps.ops.listGrants({ scope: parsed.data.scope, all: parsed.data.all === "true" });
    const now = deps.now();
    return c.json({ grants: grants.map((g) => grantOut(g, now)) }, 200);
  });
}

/** `POST /ops/backup/verify`, `/run` and `/probe` (section 11, 11.1, 11.2), under the backup lock. */
function registerBackup(app: Hono, deps: OpsDeps, lock: BackupLock): void {
  app.post("/ops/backup/verify", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? VerifyBackup.safeParse(body.value) : undefined;
    if (!parsed?.success) {
      return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    }
    const named = parsed.data.scope;
    if (named !== undefined && !deps.scopes.exists(named)) return fail(400, "scope-unknown");
    const scopes = named === undefined ? deps.configured.filter((s) => deps.scopes.exists(s)) : [named];
    return exclusive(lock, "verify", async () => {
      const result = await deps.verify(scopes);
      for (const r of result.scopes) {
        deps.log[r.ok ? "info" : "error"]("backup-verified", { scope: r.scope, ok: r.ok, exceptions: r.exceptions.length });
      }
      return c.json(result, 200);
    });
  });

  app.post("/ops/backup/run", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? RunBackup.safeParse(body.value) : undefined;
    if (!parsed?.success) {
      return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    }
    return exclusive(lock, "run", async () => {
      const result = await deps.run();
      deps.log[result.ok ? "info" : "error"]("backup-run", {
        ok: result.ok,
        kind: result.kind,
        failed: [...(result.ops?.ok === false ? ["ops"] : []), ...result.scopes.filter((s) => !s.ok).map((s) => s.scope)].join(" "),
      });
      return c.json(result, 200);
    });
  });

  /** Step 3 of the reseed (docs/redaction.md 4.5): records the operator's statement about the bucket; `busy` means Litestream still reads. */
  app.post("/ops/backup/reseeded", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? Reseeded.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const { scope } = parsed.data;
    if (!deps.scopes.exists(scope)) return fail(400, "scope-unknown");
    return exclusive(lock, "run", () => {
      if (!tryCompact(deps.scopes.open(scope))) return Promise.resolve(fail(409, "litestream-running"));
      const open = deps.ops.openPurges(scope, ["litestream"]);
      deps.ops.setPurgeState(open, "purged");
      deps.log.info("backup-reseeded", { scope, purged: open.length });
      return Promise.resolve(c.json({ scope, purged: open.length }, 200));
    });
  });

  app.post("/ops/backup/probe", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? ProbeBackup.safeParse(body.value) : undefined;
    if (!parsed?.success) {
      return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    }
    const named = parsed.data.scope;
    if (named !== undefined && !deps.scopes.exists(named)) return fail(400, "scope-unknown");
    const scopes = named === undefined ? deps.configured.filter((s) => deps.scopes.exists(s)) : [named];
    return exclusive(lock, "probe", async () => {
      const result = await deps.probe(scopes);
      for (const r of result.scopes) {
        deps.log[r.ok ? "info" : "error"]("backup-probed", { scope: r.scope, ok: r.ok, exported: r.export !== null });
      }
      if (!result.ops.ok) deps.log.error("backup-probed", { scope: "ops", ok: false });
      return c.json(result, 200);
    });
  });
}

/** `POST /ops/keys`, `POST /ops/keys/discard`, `GET /ops/keys` (docs/redaction.md section 9). The service never sees an identity from the outside. */
function registerKeys(app: Hono, deps: OpsDeps): void {
  const knownOwner = (scope: string): boolean => scope === INSTANCE_KEY || deps.scopes.exists(scope);

  /** The service must be able to read the matching identity, or copies to this key could never be restored. */
  async function identityReadable(scope: string, keyId: string, recipient: string): Promise<boolean> {
    const loaded = await deps.keyDir.load(scope);
    return loaded.ok && loaded.identities.some((key) => key.keyId === keyId && key.recipient === recipient) && keyIdOf(recipient) === keyId;
  }

  function keyOut(key: ReturnType<OpsStore["listKeys"]>[number]): KeyOut {
    return {
      scope: key.scope,
      key_id: key.keyId,
      recipient: key.recipient,
      current: key.rotatedAt === null,
      created_at: key.createdAt,
      rotated_at: key.rotatedAt,
      discarded_at: key.discardedAt,
      identity_present: deps.keyDir.present(key.scope, key.keyId),
    };
  }

  app.post("/ops/keys", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? RegisterKey.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const { scope, key_id: keyId, recipient, rotate } = parsed.data;
    if (!knownOwner(scope)) return fail(400, "scope-unknown");
    const current = deps.ops.currentKey(scope);
    if (rotate === true && current === undefined) return fail(409, "key-missing");
    if (rotate !== true && current !== undefined) return fail(409, "key-exists");
    if (!(await identityReadable(scope, keyId, recipient))) return fail(409, "key-unreadable");
    if (deps.ops.getKey(scope, keyId) !== undefined) return fail(409, "key-exists");
    const key = rotate === true ? deps.ops.rotateKey({ scope, keyId, recipient }) : deps.ops.createKey({ scope, keyId, recipient });
    deps.log.info(rotate === true ? "key-rotated" : "key-created", { scope, key_id: key.keyId });
    const answer: KeyRegistered = { scope, key_id: key.keyId, recipient: key.recipient, rotated: rotate === true ? (current?.keyId ?? null) : null };
    return c.json(answer, 201);
  });

  app.get("/ops/keys", (c) => {
    const parsed = KeysQuery.safeParse(c.req.query());
    if (!parsed.success) return fail(400, "validation-failed", { issues: parsed.error.issues });
    if (parsed.data.scope !== undefined && !knownOwner(parsed.data.scope)) return fail(400, "scope-unknown");
    const answer: KeyList = { keys: deps.ops.listKeys(parsed.data.scope).map(keyOut) };
    return c.json(answer, 200);
  });

  app.post("/ops/keys/discard", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? DiscardKey.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const { scope, key_id: keyId } = parsed.data;
    const key = deps.ops.getKey(scope, keyId);
    if (key === undefined) return fail(404, "not-found");
    if (key.rotatedAt === null) return fail(409, "key-is-current");
    if (key.discardedAt === null) {
      const proof = scope === INSTANCE_KEY ? deps.ops.provenInstanceKey() : deps.ops.provenKey(scope);
      // A copy to the current key must have passed a restore after this rotation, or discarding could orphan every backup.
      if (proof?.keyId !== deps.ops.currentKeyId(scope) || proof.at <= key.rotatedAt) return fail(409, "discard-needs-verified-backup");
    }
    const discarded = deps.ops.discardKey(scope, keyId);
    deps.log.info("key-discarded", { scope, key_id: keyId });
    const answer: KeyDiscarded = { scope, key_id: keyId, rotated_at: key.rotatedAt, discarded_at: discarded.discardedAt ?? "" };
    return c.json(answer, 200);
  });
}

function registerVectorIndex(app: Hono, deps: OpsDeps): void {
  app.post("/ops/vector-index/:scope/rebuild", (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    const index = deps.vectorIndex;
    if (index === null || !index.available() || !index.scopes.includes(scope.data)) return fail(409, "semantic-unavailable");
    const { queued } = index.indexer.rebuild(scope.data);
    deps.log.info("vector-index-rebuild", { scope: scope.data, queued });
    return c.json({ scope: scope.data, model: index.model, queued }, 202);
  });

  app.get("/ops/vector-index", (c) => {
    const index = deps.vectorIndex;
    if (index === null) return c.json([], 200);
    const rows = index.scopes
      .filter((scope) => deps.scopes.exists(scope))
      .map((scope) => {
        const s = index.indexer.status(scope);
        return { scope, model: index.model, total: s.total, embedded: s.embedded, other_model: s.otherModel, passages: s.passages, running: s.running, last_error: s.lastError };
      });
    return c.json(rows, 200);
  });
}

/** `POST /ops/sources/:scope/:id/refresh`, `GET /ops/feeders`. The log `source-refresh` is written by the store itself. */
function registerFeeders(app: Hono, deps: OpsDeps): void {
  registerMemoryOps(app, deps);

  app.get("/ops/feeders", (c) => c.json({ ...deps.feeders.status(), runners: deps.memory.runners() }, 200));

  app.post("/ops/feeders/:id/login", async (c) => {
    const login = deps.memory.login(c.req.param("id"));
    if (login === undefined) return fail(404, "not-found");
    const started = await login.start();
    if (!started.ok) {
      deps.log.warn("feeder-login-refused", { feeder: c.req.param("id"), code: started.code });
      return fail(502, "upstream-refused", { code: started.code });
    }
    deps.log.info("feeder-login-started", { feeder: c.req.param("id") });
    return c.json(LoginStarted.parse(started.started), 200);
  });

  app.post("/ops/feeders/:id/login/:login", async (c) => {
    const login = deps.memory.login(c.req.param("id"));
    if (login === undefined) return fail(404, "not-found");
    return c.json(LoginState.parse(await login.poll(c.req.param("login"))), 200);
  });

  app.post("/ops/sources/:scope/:id/refresh", async (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    try {
      const outcome = await deps.feeders.refresh(scope.data, c.req.param("id"));
      if (outcome.kind === "not-found") return fail(404, "not-found");
      if (outcome.kind === "not-refreshable") return fail(409, "not-refreshable");
      return c.json(RefreshAnswer.parse(outcome.answer), 200);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
  });
}

const EvalRunBody = z.object({ scope: ScopeName.optional() }).strict();
const EvalCheckBody = z.object({ scope: ScopeName, fingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

function registerMemoryOps(app: Hono, deps: OpsDeps): void {
  const scopeOf = (raw: string): string | null => {
    const scope = ScopeName.safeParse(raw);
    return scope.success && deps.scopes.exists(scope.data) ? scope.data : null;
  };
  app.get("/ops/extraction/:scope", (c) => {
    const scope = scopeOf(c.req.param("scope"));
    if (scope === null) return fail(400, "scope-unknown");
    return c.json(ExtractionStatus.parse(deps.memory.extractionStatus(scope)), 200);
  });
  app.post("/ops/extraction/:scope/backfill", async (c) => {
    const scope = scopeOf(c.req.param("scope"));
    if (scope === null) return fail(400, "scope-unknown");
    const body = await readJson(c);
    const parsed = body.ok ? BackfillRequest.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const expired = parsed.data.expired === true;
    const cut = parsed.data.cut === true;
    const dryRun = parsed.data.dry_run === true;
    const answer = BackfillAnswer.parse(deps.memory.extractionBackfill(scope, { expired, cut, dry_run: dryRun }));
    deps.log.info("extraction-backfill", { scope, created: answer.created, expired, cut, dry_run: dryRun, ...(answer.cut === undefined ? {} : { cut_queued: answer.cut }) });
    return c.json(answer, 200);
  });
  app.post("/ops/eval/run", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? EvalRunBody.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const named = parsed.data.scope;
    if (named !== undefined && !deps.scopes.exists(named)) return fail(400, "scope-unknown");
    return exclusive(deps.lock, "eval", async () => {
      const answer = await deps.memory.evalRun(named);
      if (answer === null) return fail(409, "eval-dir-unset", { message: "set GROUNDNOTE_EVAL_DIR for the service" });
      for (const s of answer.scopes) deps.log[s.outcome === "green" ? "info" : "warn"]("quality-run", { scope: s.scope, outcome: s.outcome, cases: s.cases });
      return c.json(EvalRunAnswer.parse(answer), 200);
    });
  });
  app.post("/ops/eval/nutzen", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? EvalRunBody.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const named = parsed.data.scope;
    if (named !== undefined && !deps.scopes.exists(named)) return fail(400, "scope-unknown");
    return exclusive(deps.lock, "eval", async () => {
      const answer = await deps.memory.evalUse(named);
      if (answer === null) return fail(409, "eval-dir-unset", { message: "set GROUNDNOTE_EVAL_DIR for the service" });
      for (const s of answer.scopes) deps.log[s.error === null ? "info" : "warn"]("use-watch-run", { scope: s.scope, error: s.error, duration_ms: s.reported.duration_ms });
      return c.json(EvalUseAnswer.parse(answer), 200);
    });
  });
  app.get("/ops/notion/verification", (c) => c.json(NotionVerification.parse(deps.memory.notionVerification()), 200));
  app.get("/ops/eval/status", (c) => c.json(EvalStatusAnswer.parse(deps.memory.evalStatus()), 200));
  app.post("/ops/eval/check", async (c) => {
    const body = await readJson(c);
    const parsed = body.ok ? EvalCheckBody.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    if (!deps.scopes.exists(parsed.data.scope)) return fail(400, "scope-unknown");
    return c.json(EvalCheckAnswer.parse(deps.memory.evalCheck(parsed.data.scope, parsed.data.fingerprint)), 200);
  });
}

const AttestBody = z.object({ version: z.number().int().min(1), quote: z.string().min(1).max(2000), as: z.email() }).strict();

/**
 * Check 1 of §17.6 for the CLI: `as` names an active person grant with `decide` and the scope. The ops socket is the
 * operator's root of trust (section 11), so the named grant's e-mail is `decided_by_identity`. An e-mail of
 * `access.agent_emails` is an agent application's (D431): it never decides, here as on `approval` (`identifyCaller`).
 */
function attestingGrant(deps: OpsDeps, email: string, scope: string): { ok: true; grant: Grant } | { ok: false; status: 403; code: "channel-not-allowed" | "scope-not-allowed" } {
  const identity = email.toLowerCase();
  const grant = deps.ops.listGrants().find((g) => g.kind === "person" && g.identity === identity);
  const refused = grant === undefined || grantExpired(grant, deps.now()) || !grant.rights.includes("decide") || deps.trust.agentApplicationEmails.has(identity);
  if (refused) return { ok: false, status: 403, code: "channel-not-allowed" };
  if (!grant.scopes.includes(scope)) return { ok: false, status: 403, code: "scope-not-allowed" };
  return { ok: true, grant };
}

function registerTrust(app: Hono, deps: OpsDeps): void {
  /** Scopes whose approval rejudge runs now (D470): a second call for one of them is `409 rejudge-running`. */
  const rejudging = new Set<string>();

  app.post("/ops/rules/:scope/:id/attest", async (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    const id = RuleId.safeParse(c.req.param("id"));
    if (!id.success || scopeOfRuleId(id.data) !== scope.data) return fail(400, "validation-failed", { message: "invalid rule id" });
    const body = await readJson(c);
    const parsed = body.ok ? AttestBody.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const named = attestingGrant(deps, parsed.data.as, scope.data);
    if (!named.ok) {
      deps.log.warn("attest-refused", { scope: scope.data, rule: id.data, code: named.code });
      return fail(named.status, named.code);
    }
    const grant = named.grant;
    let db: Db;
    try {
      db = deps.scopes.open(scope.data);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
    const now = deps.now();
    const caller: Caller = { channel: "approval", grant, credential: { auth: grant.auth, identity: grant.identity } };
    const context = {
      grantId: grant.id,
      identity: grant.identity,
      now,
      lexical: deps.trust.lexical,
      structure: { approval: deps.trust.approval, scope: scope.data, zone: deps.facts.zone, log: deps.log },
      publicUrl: deps.trust.publicUrl,
    };
    const result = db.transaction(() => {
      const outcome = attest(db, { ruleId: id.data, version: parsed.data.version, quote: parsed.data.quote, via: "cli" }, context);
      const refs = outcome.ok ? outcome.attested.refs : [outcome.error.current ?? ruleRef(id.data, parsed.data.version)];
      logAccess([db], { caller, operation: "attest", outcome: outcome.ok ? 200 : outcome.error.status, crossScope: false, refs, at: now });
      return outcome;
    })();
    if (!result.ok) {
      deps.log.info("attest-refused", { scope: scope.data, rule: id.data, grant: grant.id, code: result.error.code });
      const { status, code, ...extra } = result.error;
      return fail(status, code, extra);
    }
    const { refs, wroteVersions, ...answer } = result.attested;
    if (wroteVersions) deps.scopes.recordWrite(scope.data);
    deps.log.info("attest", { scope: scope.data, ref: answer.ref, grant: grant.id, ask_id: answer.ask_id, refs: refs.length });
    return c.json(answer, 200);
  });

  // The weekly list of one scope for the operator (§17.7, V4); the ops socket is no channel of `search_log`, so it logs nothing there.
  app.get("/ops/trust/weekly", (c) => {
    const scope = ScopeName.safeParse(c.req.query("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    let db: Db;
    try {
      db = deps.scopes.open(scope.data);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
    return c.json(weeklyList([{ scope: scope.data, db }], deps.now(), deps.facts.zone, deps.trust.publicUrl, deps.trust.agentEmails), 200);
  });

  // The trust follow-up of one scope (§17.5, V7c): open proposals a ground now carries are adopted, nothing else changes.
  app.post("/ops/trust/:scope/rerun", async (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    const body = await readJson(c);
    const request = body.ok ? TrustRerunRequest.safeParse(body.value) : undefined;
    if (!request?.success) return fail(400, "validation-failed", { issues: request?.error.issues ?? [] });
    let db: Db;
    try {
      db = deps.scopes.open(scope.data);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
    const answer = deps.trust.rerun(db, scope.data, request.data.after);
    if (answer.adopted.length > 0) deps.scopes.recordWrite(scope.data);
    deps.log.info("trust-rerun", { scope: scope.data, after: request.data.after, examined: answer.examined, adopted: answer.adopted.length, next_after: answer.next_after });
    return c.json(answer, 200);
  });

  // The approval rerun of one scope (approval-modes.md §2, third exception, D455): open proposals that were never decided
  // are classified again and adopted where the scope's current settings say `auto`. A dry run stores and logs nothing.
  app.post("/ops/approval/:scope/rerun", async (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    const body = await readJson(c);
    const request = body.ok ? ApprovalRerunRequest.safeParse(body.value) : undefined;
    if (!request?.success) return fail(400, "validation-failed", { issues: request?.error.issues ?? [] });
    let db: Db;
    try {
      db = deps.scopes.open(scope.data);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
    const answer = deps.trust.approvalRerun(db, scope.data, { after: request.data.after, dryRun: request.data.dry_run });
    if (answer.dry_run) return c.json(answer, 200);
    deps.scopes.recordWrite(scope.data);
    deps.log.info("approval-rerun", { scope: scope.data, run: answer.run, after: request.data.after, examined: answer.examined, adopted: answer.adopted.length, next_after: answer.next_after });
    return c.json(answer, 200);
  });

  // The approval rejudge of one scope (D470, #434 part B): the quote judge asked again for open proposals that carry the
  // kept `quote-support`. One run per scope at a time, since a page awaits the judge and the daily limit counts its calls.
  // A dry run calls no judge and stores nothing; a halt is named in the answer and the log, and doctor shows it.
  app.post("/ops/approval/:scope/rejudge", async (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    const body = await readJson(c);
    const request = body.ok ? ApprovalRejudgeRequest.safeParse(body.value) : undefined;
    if (!request?.success) return fail(400, "validation-failed", { issues: request?.error.issues ?? [] });
    if (rejudging.has(scope.data)) return fail(409, "rejudge-running");
    let db: Db;
    try {
      db = deps.scopes.open(scope.data);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
    rejudging.add(scope.data);
    try {
      const answer = await deps.trust.approvalRejudge(db, scope.data, { after: request.data.after, dryRun: request.data.dry_run });
      if (answer.dry_run) return c.json(answer, 200);
      deps.scopes.recordWrite(scope.data);
      const line = { scope: scope.data, run: answer.run, after: request.data.after, examined: answer.examined, judged: answer.judged, supported: answer.supported.length, halted: answer.halted, next_after: answer.next_after };
      if (answer.halted === null) deps.log.info("approval-rejudge", line);
      else deps.log.warn("approval-rejudge-halted", line);
      return c.json(answer, 200);
    } finally {
      rejudging.delete(scope.data);
    }
  });

  // A person's release of the engaged sample brake (D458): `as` names an active person grant with `decide` and the scope,
  // never an agent application's e-mail, as for an attest; the brake holds until such a release and engages again at the
  // next tripping verdict. `releaseBrake` is the one entry every person channel calls (E-029: the voice path later).
  app.post("/ops/approval/:scope/brake/release", async (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    const body = await readJson(c);
    const parsed = body.ok ? BrakeReleaseRequest.safeParse(body.value) : undefined;
    if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
    const named = attestingGrant(deps, parsed.data.as, scope.data);
    if (!named.ok) {
      deps.log.warn("approval-brake-release-refused", { scope: scope.data, code: named.code });
      return fail(named.status, named.code);
    }
    let db: Db;
    try {
      db = deps.scopes.open(scope.data);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
    const now = deps.now();
    const releaser = { grantId: named.grant.id, identity: named.grant.identity, agentEmails: new Set([...deps.trust.agentEmails, ...deps.trust.agentApplicationEmails]) };
    const outcome = deps.trust.releaseBrake(db, releaser, { reason: parsed.data.reason, now });
    if (!outcome.ok) {
      deps.log.info("approval-brake-release-refused", { scope: scope.data, code: outcome.code });
      return fail(outcome.status, outcome.code);
    }
    deps.scopes.recordWrite(scope.data);
    deps.log.info("approval-brake-release", { scope: scope.data, grant: named.grant.id, judged: outcome.judged, wrong: outcome.wrong });
    return c.json({ scope: scope.data, released_at: outcome.released_at, judged: outcome.judged, wrong: outcome.wrong }, 200);
  });

  // What the external sample judge has left in one scope (D490): a read, the windows are built in a rolled-back transaction.
  app.get("/ops/approval/:scope/sample/judge", (c) => {
    const scope = ScopeName.safeParse(c.req.param("scope"));
    if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
    let db: Db;
    try {
      db = deps.scopes.open(scope.data);
    } catch (error) {
      if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return fail(503, "scope-locked");
      throw error;
    }
    return c.json(deps.trust.sampleJudge.status(db, scope.data), 200);
  });
}

/** Per discard policy of an open scope, for `doctor` (#432 R8): state, rejections, and for an active one whether its attester still decides. */
function discardFacts(deps: OpsDeps, scope: string): { id: number; state: DiscardPolicyState["state"]; applied: number; attester_active: boolean | null }[] {
  const agents = new Set([...deps.trust.agentEmails, ...deps.trust.agentApplicationEmails]);
  return discardPolicies(deps.scopes.open(scope)).map((p) => ({
    id: p.id,
    state: p.state,
    applied: p.applied,
    attester_active:
      p.state !== "active" || p.attested_by === null || p.attested_by_identity === null
        ? null
        : personStillDecides(deps.ops.listGrants(), { id: p.attested_by, identity: p.attested_by_identity }, scope, deps.now(), agents),
  }));
}

/**
 * The standing discard policies of an open scope (D480, S5), for `doctor` and the operator: what each rejected, per day
 * of the instance zone, and why an active one discards nothing now, read in the writer's order (`standing-discard.ts`).
 */
function standingFacts(deps: OpsDeps, scope: string): StandingDiscards {
  const db = deps.scopes.open(scope);
  const { zone } = deps.facts;
  const now = deps.now();
  const agents = new Set([...deps.trust.agentEmails, ...deps.trust.agentApplicationEmails]);
  const byDay = standingDiscardsByDay(db, zone, now);
  const limitReached = discardRejectionsToday(db, zone, now) >= DISCARD_DAILY_LIMIT;
  const policies = standingPolicies(db).map((p) => {
    const active = p.state === "active" ? personStillDecides(deps.ops.listGrants(), { id: p.attested_by, identity: p.attested_by_identity }, scope, now, agents) : null;
    const halted = active === false ? "attester-inactive" : active === true && limitReached ? "daily-limit" : null;
    return { id: p.id, state: p.state, hits: p.hits, discarded: p.discarded, by_day: byDay.get(p.id) ?? [], attester_active: active, halted } as const;
  });
  return { policies, behind_fallen: rejectedBehindFallen(db), held_by_bound: deps.heldByBound(db) };
}

/** The open scope file of a known scope, or the refusal the route answers. */
function openKnown(deps: OpsDeps, name: string | undefined): { ok: true; scope: string; db: Db } | { ok: false; response: Response } {
  const scope = ScopeName.safeParse(name);
  if (!scope.success || !deps.scopes.exists(scope.data)) return { ok: false, response: fail(400, "scope-unknown") };
  try {
    return { ok: true, scope: scope.data, db: deps.scopes.open(scope.data) };
  } catch (error) {
    if (error instanceof ScopeLockedError || error instanceof ScopeNotCreatedError) return { ok: false, response: fail(503, "scope-locked") };
    throw error;
  }
}

const PolicyIdParam = z.string().regex(/^[1-9][0-9]{0,15}$/).transform(Number);

/**
 * The attestation and the revocation of a discard policy (D465): `as` names a person grant with `decide` in the scope,
 * never an agent application's e-mail (as for an attest); the CLI asks for them at a terminal with the typed scope.
 */
async function discardPersonAction(c: Context, deps: OpsDeps, action: "attest" | "revoke"): Promise<Response> {
  const id = PolicyIdParam.safeParse(c.req.param("id"));
  if (!id.success) return fail(400, "validation-failed", { message: "invalid policy id" });
  const body = await readJson(c);
  const attest = action === "attest" && body.ok ? DiscardAttestRequest.safeParse(body.value) : undefined;
  const revoke = action === "revoke" && body.ok ? DiscardRevokeRequest.safeParse(body.value) : undefined;
  const parsed = attest ?? revoke;
  if (!parsed?.success) return fail(400, "validation-failed", { issues: parsed?.error.issues ?? [] });
  const scope = ScopeName.safeParse(c.req.param("scope"));
  if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
  const named = attestingGrant(deps, parsed.data.as, scope.data);
  if (!named.ok) {
    deps.log.warn(`discard-policy-${action}-refused`, { scope: scope.data, policy: id.data, code: named.code });
    return fail(named.status, named.code);
  }
  const opened = openKnown(deps, scope.data);
  if (!opened.ok) return opened.response;
  const person: PolicyPerson = { grantId: named.grant.id, identity: named.grant.identity, agentEmails: new Set([...deps.trust.agentEmails, ...deps.trust.agentApplicationEmails]), via: "cli" };
  const outcome =
    attest?.success === true
      ? deps.trust.discard.attest(opened.db, opened.scope, person, { id: id.data, policySha256: attest.data.policy_sha256, dryRunCount: attest.data.dry_run_count, matchSha256: attest.data.match_sha256 })
      : deps.trust.discard.revoke(opened.db, person, id.data);
  if (!outcome.ok) {
    deps.log.info(`discard-policy-${action}-refused`, { scope: opened.scope, policy: id.data, code: outcome.error.code });
    const { status, code, ...extra } = outcome.error;
    return fail(status, code, extra);
  }
  deps.scopes.recordWrite(opened.scope);
  deps.log.info(`discard-policy-${action}`, { scope: opened.scope, policy: id.data, grant: named.grant.id });
  return c.json(outcome.policy, 200);
}

/**
 * The discard policy the person attests once (approval-modes.md §17, D465, #412). A draft, the list, the preview and the
 * apply need ops access only; a dry run (the preview, `dry_run`) stores and logs nothing.
 */
function registerDiscard(app: Hono, deps: OpsDeps): void {
  const base = "/ops/approval/:scope/discard-policies";
  app.post(base, async (c) => {
    const body = await readJson(c);
    const filter = body.ok ? DiscardFilter.safeParse(body.value) : undefined;
    if (!filter?.success) return fail(400, "validation-failed", { issues: filter?.error.issues ?? [] });
    const opened = openKnown(deps, c.req.param("scope"));
    if (!opened.ok) return opened.response;
    const drafted = deps.trust.discard.draft(opened.db, opened.scope, filter.data);
    if (!drafted.ok) return fail(drafted.error.status, drafted.error.code);
    deps.scopes.recordWrite(opened.scope);
    deps.log.info("discard-policy-drafted", { scope: opened.scope, policy: drafted.policy.id });
    return c.json(drafted.policy, 201);
  });
  app.post(`${base}/:id/withdraw`, (c) => {
    const id = PolicyIdParam.safeParse(c.req.param("id"));
    if (!id.success) return fail(400, "validation-failed", { message: "invalid policy id" });
    const opened = openKnown(deps, c.req.param("scope"));
    if (!opened.ok) return opened.response;
    const outcome = deps.trust.discard.withdraw(opened.db, id.data);
    if (!outcome.ok) return fail(outcome.error.status, outcome.error.code);
    deps.scopes.recordWrite(opened.scope);
    deps.log.info("discard-policy-withdrawn", { scope: opened.scope, policy: id.data });
    return c.json(outcome.policy, 200);
  });
  app.get(base, (c) => {
    const opened = openKnown(deps, c.req.param("scope"));
    if (!opened.ok) return opened.response;
    return c.json({ scope: opened.scope, policies: discardPolicies(opened.db) }, 200);
  });
  app.post(`${base}/apply`, async (c) => {
    const body = await readJson(c);
    const request = body.ok ? DiscardApplyRequest.safeParse(body.value) : undefined;
    if (!request?.success) return fail(400, "validation-failed", { issues: request?.error.issues ?? [] });
    const opened = openKnown(deps, c.req.param("scope"));
    if (!opened.ok) return opened.response;
    const answer = deps.trust.discard.apply(opened.db, opened.scope, { after: request.data.after, dryRun: request.data.dry_run, ...(request.data.policy === undefined ? {} : { policy: request.data.policy }) });
    if (!answer.dry_run && answer.policies.some((p) => p.run !== null)) deps.scopes.recordWrite(opened.scope);
    return c.json(answer, 200);
  });
  app.get(`${base}/:id`, (c) => {
    const id = PolicyIdParam.safeParse(c.req.param("id"));
    if (!id.success) return fail(400, "validation-failed", { message: "invalid policy id" });
    const opened = openKnown(deps, c.req.param("scope"));
    if (!opened.ok) return opened.response;
    const outcome = deps.trust.discard.preview(opened.db, opened.scope, id.data);
    return outcome.ok ? c.json(outcome.preview, 200) : fail(outcome.error.status, outcome.error.code);
  });
  app.post(`${base}/:id/attest`, (c) => discardPersonAction(c, deps, "attest"));
  app.post(`${base}/:id/revoke`, (c) => discardPersonAction(c, deps, "revoke"));
}

type StandingRequest =
  | { ok: true; as: string; policy: number | null; write: (db: Db, scope: string, person: PolicyPerson) => StandingPolicyOutcome }
  | { ok: false; response: Response };

/** The validated body (and for a revocation the policy id) of a standing action, bound to its writer. */
async function standingRequest(c: Context, deps: OpsDeps, action: "attest" | "revoke"): Promise<StandingRequest> {
  const body = await readJson(c);
  const invalid = (issues: unknown[]): StandingRequest => ({ ok: false, response: fail(400, "validation-failed", { issues }) });
  if (action === "attest") {
    const attest = body.ok ? StandingAttestRequest.safeParse(body.value) : undefined;
    if (!attest?.success) return invalid(attest?.error.issues ?? []);
    const { as, scope, hits } = attest.data;
    return { ok: true, as, policy: null, write: (db, on, person) => deps.trust.standing.attest(db, on, person, { scope, hits }) };
  }
  const id = PolicyIdParam.safeParse(c.req.param("id"));
  if (!id.success) return { ok: false, response: fail(400, "validation-failed", { message: "invalid policy id" }) };
  const revoke = body.ok ? StandingRevokeRequest.safeParse(body.value) : undefined;
  if (!revoke?.success) return invalid(revoke?.error.issues ?? []);
  return { ok: true, as: revoke.data.as, policy: id.data, write: (db, scope, person) => deps.trust.standing.revoke(db, scope, person, id.data) };
}

/**
 * The attestation and the revocation of the standing discard policy (D480, S6), refused and logged as the D465 ones:
 * `as` names a person grant with `decide` in the scope; the writer checks the person, the right to decide (P-10574), the
 * typed scope and the hits. The CLI asks for them at a terminal with the scope typed again.
 */
async function standingPersonAction(c: Context, deps: OpsDeps, action: "attest" | "revoke"): Promise<Response> {
  const request = await standingRequest(c, deps, action);
  if (!request.ok) return request.response;
  const { as, policy, write } = request;
  const scope = ScopeName.safeParse(c.req.param("scope"));
  if (!scope.success || !deps.scopes.exists(scope.data)) return fail(400, "scope-unknown");
  const named = attestingGrant(deps, as, scope.data);
  if (!named.ok) {
    deps.log.warn(`standing-discard-${action}-refused`, { scope: scope.data, policy, code: named.code });
    return fail(named.status, named.code);
  }
  const opened = openKnown(deps, scope.data);
  if (!opened.ok) return opened.response;
  const person: PolicyPerson = { grantId: named.grant.id, identity: named.grant.identity, agentEmails: new Set([...deps.trust.agentEmails, ...deps.trust.agentApplicationEmails]), via: "cli" };
  const outcome = write(opened.db, opened.scope, person);
  if (!outcome.ok) {
    deps.log.info(`standing-discard-${action}-refused`, { scope: opened.scope, policy, code: outcome.error.code });
    return fail(outcome.error.status, outcome.error.code);
  }
  deps.scopes.recordWrite(opened.scope);
  deps.log.info(`standing-discard-${action}`, { scope: opened.scope, policy: outcome.policy.id, grant: named.grant.id });
  return c.json(outcome.policy, 200);
}

/** The standing discard policy (approval-modes.md §17.8, D480, S6): the list needs ops access only; attest and revoke a person. */
function registerStanding(app: Hono, deps: OpsDeps): void {
  const base = "/ops/approval/:scope/standing-discard";
  app.get(base, (c) => {
    const opened = openKnown(deps, c.req.param("scope"));
    if (!opened.ok) return opened.response;
    const list: StandingDiscardList = { scope: opened.scope, policies: standingPolicies(opened.db) };
    return c.json(list, 200);
  });
  app.post(`${base}/attest`, (c) => standingPersonAction(c, deps, "attest"));
  app.post(`${base}/:id/revoke`, (c) => standingPersonAction(c, deps, "revoke"));
  // The sample an agent checks before a person attests (E-083): ops access only, it reads and stores nothing. Under an
  // active policy the dry run runs the writer instead of measuring, so the sample is refused there.
  app.post(`${base}/sample`, async (c) => {
    const body = await readJson(c);
    const request = body.ok ? StandingSampleRequest.safeParse(body.value) : undefined;
    if (!request?.success) return fail(400, "validation-failed", { issues: request?.error.issues ?? [] });
    const opened = openKnown(deps, c.req.param("scope"));
    if (!opened.ok) return opened.response;
    if (standingPolicies(opened.db).some((p) => p.state === "active")) return fail(409, "already-active");
    return c.json(deps.trust.standing.sample(opened.db, opened.scope, request.data), 200);
  });
}

export function createOpsApp(deps: OpsDeps): Hono {
  const app = new Hono();
  const expected = digest(deps.token);
  const lock = deps.lock;

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (presented === "" || !timingSafeEqual(digest(presented), expected)) {
      return fail(401, "unauthorized");
    }
    await next();
    return undefined;
  });
  app.use("*", bodyLimit({ maxSize: BODY_LIMIT, onError: () => fail(413, "payload-too-large") }));

  registerStatus(app, deps, lock);
  registerScopes(app, deps);
  registerGrants(app, deps);
  registerBackup(app, deps, lock);
  registerVectorIndex(app, deps);
  registerKeys(app, deps);
  registerFeeders(app, deps);
  registerSealed(app, deps);
  registerKeyholders(app, deps);
  registerTrust(app, deps);
  registerDiscard(app, deps);
  registerStanding(app, deps);

  app.notFound(() => fail(404, "not-found"));
  app.onError((error) => {
    const requestId = randomUUID();
    deps.log.error("ops-internal", { request_id: requestId, name: error.name });
    return fail(500, "internal", { message: `request ${requestId}` });
  });
  return app;
}

export interface OpsListener {
  server: ServerType;
  path: string;
  close(): Promise<void>;
}

function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

/** A socket left behind by a crashed process is removed; a live one or any other file refuses the start. */
async function clearStaleSocket(path: string): Promise<void> {
  let isSocket: boolean;
  try {
    isSocket = lstatSync(path).isSocket();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (!isSocket) throw new StartupError("ops-socket-unavailable", `${path} exists and is not a socket`);
  if (await answers(path)) {
    throw new StartupError("ops-socket-unavailable", `${path} is served by another running process`);
  }
  unlinkSync(path);
}

/**
 * Binds the ops app to a Unix socket, mode 0600 (threat model R7). There is no TCP listener: only
 * the user that owns the data directory can reach ops.
 */
export async function startOpsListener(app: Hono, path: string): Promise<OpsListener> {
  await clearStaleSocket(path);
  const server = createAdaptorServer({ fetch: app.fetch });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const close = (): Promise<void> =>
    new Promise((done, failed) => {
      server.close((error) => {
        if (error === undefined) done();
        else failed(error);
      });
    });
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return { server, path, close };
}
