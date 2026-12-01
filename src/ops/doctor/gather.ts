import { isAbsolute, join, resolve } from "node:path";
import { socketPathTooLong, type RawEnv } from "../../config/env.js";
import { missingFeederSecrets } from "../../config/feeders.js";
import { EvalStatusAnswer } from "../cli-eval.js";
import { checkMemory, ExtractionStatuses, type MemoryFacts } from "./memory-checks.js";
import { modelDirOf, parseConfig, type Config } from "../../config/file.js";
import { modelDirPermissionProblem } from "../../config/startup.js";
import { checkUrl, CliFile, cliConfigPath, loadSource, type Credential } from "../cli-credentials.js";
import { CommandError, isRecord } from "../cli-io.js";
import { checkOpsSocket } from "../cli-ops-client.js";
import { FeedersStatus, GrantList, NotionVerification, OpsStatus, type Finding, type GrantOut } from "../schemas.js";
import { checkAgentGrants, checkMcpReleaseGrants, GRANTS_UNKNOWN_SHAPE } from "./grant-checks.js";
import type { z } from "zod";
import { detectAtRest } from "./at-rest.js";
import { checkAutoSample, checkDiscardPolicies, checkInternalParticipants, checkOperatorMailboxes, checkProposalExpiry, checkRejudge, checkSampleBrake, checkSampleJudge } from "./approval-checks.js";
import { checkFeeders } from "./feeder-checks.js";
import {
  checkAtRest,
  checkConfigFile,
  checkDataDir,
  checkDataFiles,
  checkDiskSpace,
  checkStaleTemp,
  fail,
  NO_HOST,
  skip,
  type FileFacts,
  type Parsed,
  type TempEntry,
} from "./checks.js";
import {
  checkApiCredentials,
  checkBackupAge,
  checkOpsListener,
  checkOpsToken,
  checkRestoreProbe,
  checkVersion,
  type ApiAnswer,
  type ApiSource,
  type BackupItem,
  type OpsAnswer,
  shownCode,
} from "./service-checks.js";
import { mountedDirsRequired } from "../../config/env.js";
import { keyDirOverlap } from "../../config/startup.js";
import { describeIdentity, Undecryptable } from "../../keys/age.js";
import { INSTANCE_KEY, KeyDirectory } from "../../keys/directory.js";
import {
  checkAgeCli,
  checkBackupEncrypted,
  checkKeyDirectory,
  checkRedactionBackup,
  checkRedactionComplete,
  checkRedactionJournal,
  checkRedactionPurge,
  checkScopeKeys,
  checkSecureDelete,
  type BackupFile,
  type IdentityState,
  type RedactionScope,
  type ScopeKeyFact,
} from "./checks-redaction.js";
import { MODELS } from "../../search/semantic/models.js";
import { checkStageBModel, checkStageCBudget, type SemanticStage } from "./stage-checks.js";
import { IMAGE_SSH_KEYGEN } from "../../sealed/ssh-signature.js";
import { ChainAnswer } from "../cli-sealed.js";
import { KeyholderList } from "../cli-keyholder.js";
import { checkKeyholderChannel, type ChannelListFetch } from "./channel-checks.js";
import { checkSealedIntegrityReport } from "./integrity-checks.js";
import { checkSealedManifest, MANIFEST_UNKNOWN_SHAPE, ManifestAnswer, type ManifestFetch } from "./manifest-checks.js";
import { readIntegrityReport, type ReportRead } from "../../sealed/integrity-report.js";
import { checkSealedRecipients, HOLDERS_UNKNOWN_SHAPE, UNKNOWN_SHAPE, type ChainFetch, type HoldersFetch, type SealedScopeChain } from "./sealed-checks.js";
import type { DoctorSystem } from "./system.js";
import { checkSealedVerification, VERIFICATION_UNKNOWN_SHAPE, VerificationAnswer, type VerificationFetch } from "./verify-checks.js";

/**
 * The calls doctor makes to the service, wired by the command table through the CLI's route table
 * (cli-routes.ts): each returns the parsed JSON answer or throws `CommandError` with the server's code.
 */
export interface DoctorRemote {
  /** `GET /ops/status` over the ops socket; called only after the socket check and with a token set. */
  opsStatus(): Promise<unknown>;
  /** `GET /ops/feeders` over the ops socket; called only after `opsStatus` answered. */
  feedersStatus(): Promise<unknown>;
  /** `GET /ops/extraction/:scope` over the ops socket, per created scope. */
  extractionStatus(scope: string): Promise<unknown>;
  /** `GET /ops/eval/status` over the ops socket. */
  evalStatus(): Promise<unknown>;
  /** `GET /ops/notion/verification` over the ops socket; the token stays in the answer, never in a finding. */
  notionVerification(): Promise<unknown>;
  /** `GET /ops/sealed/:scope/chain` over the ops socket, per scope of `sealed.scopes`. */
  sealedChain(scope: string): Promise<unknown>;
  /** `GET /ops/sealed/:scope/verification` over the ops socket, per scope of `sealed.scopes`. */
  sealedVerification(scope: string): Promise<unknown>;
  /** `GET /ops/keyholders` over the ops socket, once with the sealed block. */
  keyholders(): Promise<unknown>;
  /** `GET /ops/sealed/manifest` over the ops socket, once while `sealed.channel` is set. */
  sealedManifest(): Promise<unknown>;
  /** `GET /ops/grants` (active grants) over the ops socket; called only after `opsStatus` answered. */
  grants(): Promise<unknown>;
  /** `GET /health` at the credential's url. */
  health(credential: Credential): Promise<unknown>;
  /** `GET /v1/status` with the api credential. */
  apiStatus(credential: Credential): Promise<unknown>;
}

export interface GatherIo {
  env: RawEnv;
  cwd: string;
  home: string;
  now: Date;
  cliVersion: string;
  remote: DoctorRemote;
  system: DoctorSystem;
}

const MAX_WALK_DEPTH = 6;
const DEFAULT_MAX_HOURS = 26;
const DEFAULT_ROTATION_DAYS = 365;
const OPS_TOKEN_MIN = 32;

function readConfig(sys: DoctorSystem, path: string): { parsed: Parsed; config: Config | undefined } {
  const text = sys.readText(path);
  if (text === null) return { parsed: { ok: false, message: "cannot be read" }, config: undefined };
  try {
    return { parsed: { ok: true }, config: parseConfig(JSON.parse(text)) };
  } catch (error) {
    return { parsed: { ok: false, message: error instanceof SyntaxError ? "not valid JSON" : error instanceof Error ? error.message : "invalid" }, config: undefined };
  }
}

function readCliJson(sys: DoctorSystem, path: string): { parsed: Parsed; ambiguous: boolean } {
  const text = sys.readText(path);
  if (text === null) return { parsed: { ok: false, message: "cannot be read" }, ambiguous: false };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { parsed: { ok: false, message: "not valid JSON" }, ambiguous: false };
  }
  const result = CliFile.safeParse(json);
  if (!result.success) return { parsed: { ok: false, message: "needs url and one of token, api_access_jwt, access_jwt in their shapes, and no other key" }, ambiguous: false };
  return { parsed: { ok: true }, ambiguous: result.data.token !== undefined && result.data.api_access_jwt !== undefined };
}

/** Every entry below `dir` (not `dir` itself); symlinks are reported, never followed. */
function walk(sys: DoctorSystem, dir: string, depth = 0): FileFacts[] {
  if (depth > MAX_WALK_DEPTH) return [];
  return (sys.readdir(dir) ?? []).flatMap((name) => {
    const facts = sys.lstat(join(dir, name));
    if (facts === null) return [];
    return facts.kind === "dir" ? [facts, ...walk(sys, facts.path, depth + 1)] : [facts];
  });
}

function tempEntries(sys: DoctorSystem, where: TempEntry["where"], dirs: readonly string[]): TempEntry[] {
  return dirs.flatMap((dir) =>
    (sys.readdir(dir) ?? []).flatMap((name) => {
      const facts = sys.lstat(join(dir, name));
      return facts === null ? [] : [{ where, path: facts.path, name, mtimeMs: facts.mtimeMs }];
    }),
  );
}

const subdirs = (sys: DoctorSystem, dir: string): string[] => [dir, ...(sys.readdir(dir) ?? []).map((n) => join(dir, n)).filter((p) => sys.lstat(p)?.kind === "dir")];

async function askOps(io: GatherIo, token: "missing" | "short" | "set", socketPath: string): Promise<{ answer: OpsAnswer; status: OpsStatus | undefined }> {
  let socket;
  try {
    socket = checkOpsSocket(socketPath);
  } catch (error) {
    return { answer: { kind: "untrusted", message: error instanceof Error ? error.message : "socket check failed" }, status: undefined };
  }
  if (!socket.ok) return { answer: socket.code === "ops-unreachable" ? { kind: "unreachable", message: socket.message } : { kind: "untrusted", message: socket.message }, status: undefined };
  if (token !== "set") return { answer: { kind: "not-sent" }, status: undefined };
  try {
    const parsed = OpsStatus.safeParse(await io.remote.opsStatus());
    return parsed.success ? { answer: { kind: "status" }, status: parsed.data } : { answer: { kind: "invalid", message: "unknown status shape" }, status: undefined };
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    if (error.code === "unauthorized") return { answer: { kind: "rejected" }, status: undefined };
    if (error.code === "ops-unreachable") return { answer: { kind: "unreachable", message: error.message }, status: undefined };
    if (error.code === "ops-socket-untrusted") return { answer: { kind: "untrusted", message: error.message }, status: undefined };
    return { answer: { kind: "invalid", message: shownCode(error.code) }, status: undefined };
  }
}

function backupItems(io: GatherIo, dataDir: string, config: Config | undefined, status: OpsStatus | undefined): BackupItem[] {
  const configured = config?.backup.kind === "copy" ? resolve(io.cwd, config.backup.directory) : null;
  const directory = status?.backup.directory ?? configured;
  const mtime = (file: string): number | null => (directory === null ? null : (io.system.lstat(join(directory, file))?.mtimeMs ?? null));
  const ops: BackupItem = { name: "ops.sqlite", recordedAt: status === undefined ? undefined : status.backup.ops_backup_at, copyMtimeMs: mtime("ops.sqlite.age") };
  const scopes = status !== undefined
    ? status.scopes.filter((s) => s.created).map((s): BackupItem => ({ name: s.scope, recordedAt: s.last_backup_at, copyMtimeMs: mtime(join("scopes", `${s.scope}.sqlite.age`)) }))
    : (config?.scopes ?? [])
        .filter((s) => io.system.lstat(join(dataDir, "scopes", `${s.name}.sqlite`)) !== null)
        .map((s): BackupItem => ({ name: s.name, recordedAt: undefined, copyMtimeMs: mtime(join("scopes", `${s.name}.sqlite.age`)) }));
  return [ops, ...scopes];
}

/** `stage-b-model` on the host: every file of the configured model hashed under `<model_dir>/<repo>/`. */
function stageBModel(io: GatherIo, host: boolean, dataDir: string, config: Config | undefined, owner: number): Finding {
  if (config === undefined) return skip("stage-b-model", "groundnote.json unreadable (see config-file)");
  const { semantic } = config.search;
  if (!semantic.enabled) return checkStageBModel({ semantic: { enabled: false }, files: null, expected: {} });
  if (!host) return skip("stage-b-model", "not on the service host: the model files are local to it");
  const spec = MODELS[semantic.model];
  // The service's own start check (threat model F2): doctor never reports ok for a directory the service refuses.
  const checked = modelDirPermissionProblem(config, dataDir, owner);
  if (checked.problem !== null) {
    return fail("stage-b-model", `${checked.problem.reason}: ${checked.problem.detail}`, "make the model directory and every file in it this user's own, not group- or world-writable and free of symlinks");
  }
  const stage: SemanticStage = { enabled: true, model: semantic.model, model_dir: modelDirOf(config, dataDir) };
  const repoDir = join(checked.dir, spec.repo);
  const expected = Object.fromEntries(spec.files.map((f) => [f.path, f.sha256]));
  if (io.system.lstat(repoDir)?.kind !== "dir") return checkStageBModel({ semantic: stage, files: null, expected });
  const regular = (path: string): string | null => (io.system.lstat(path)?.kind === "file" ? io.system.sha256(path) : null);
  const files = spec.files.map((f) => ({ name: f.path, sha256: regular(join(repoDir, f.path)) }));
  return checkStageBModel({ semantic: stage, files, expected });
}

function jwtExp(jwt: string): number | null {
  try {
    const payload: unknown = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
    return isRecord(payload) && typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

const REJECTED: Readonly<Record<string, number>> = { unauthorized: 401, forbidden: 403, "channel-not-allowed": 403, "scope-not-allowed": 403 };

async function ask(call: () => Promise<unknown>): Promise<{ answer: ApiAnswer; body: unknown }> {
  try {
    const body = await call();
    return { answer: { kind: "ok", ...(isRecord(body) && typeof body.service === "string" ? { service: body.service } : {}) }, body };
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    const status = REJECTED[error.code];
    return { answer: status === undefined ? { kind: "error", code: error.code } : { kind: "rejected", status }, body: undefined };
  }
}

async function askFeeders(io: GatherIo, asked: boolean): Promise<FeedersStatus | null> {
  if (!asked) return null;
  try {
    const parsed = FeedersStatus.safeParse(await io.remote.feedersStatus());
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof CommandError) return null;
    throw error;
  }
}

/** One parsed ops answer; a refused call or an unknown shape reads as not answered. */
async function askParsed<T>(call: () => Promise<unknown>, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(await call());
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof CommandError) return null;
    throw error;
  }
}

async function memoryFacts(io: GatherIo, status: OpsStatus | undefined, feeders: FeedersStatus | null): Promise<MemoryFacts> {
  if (status === undefined) return { asked: false, runners: null, extraction: null, quality: null, verification: null, now: io.now };
  const created = status.scopes.filter((s) => s.created).map((s) => s.scope);
  const extraction = await askParsed(async () => Promise.all(created.map((scope) => io.remote.extractionStatus(scope))), ExtractionStatuses);
  return {
    asked: true,
    runners: feeders?.runners ?? [],
    extraction,
    quality: await askParsed(() => io.remote.evalStatus(), EvalStatusAnswer),
    verification: await askParsed(() => io.remote.notionVerification(), NotionVerification),
    now: io.now,
  };
}

async function apiFindings(io: GatherIo): Promise<{ finding: Finding; version: string | null }> {
  let file;
  try {
    file = loadSource({ env: io.env, home: io.home });
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    const source: ApiSource = { kind: "invalid", code: error.code, message: error.message };
    return { finding: checkApiCredentials({ now: io.now, source, health: { kind: "not-sent" }, status: { kind: "not-sent" } }), version: null };
  }
  const none: ApiAnswer = { kind: "not-sent" };
  if (file === undefined) return { finding: checkApiCredentials({ now: io.now, source: { kind: "none" }, health: none, status: none }), version: null };
  const url = checkUrl(file.url);
  const hasApi = file.token !== undefined || file.api_access_jwt !== undefined;
  const ambiguous = file.token !== undefined && file.api_access_jwt !== undefined;
  const origin = URL.canParse(file.url) ? new URL(file.url).origin : "the configured url";
  const exp = file.access_jwt === undefined ? undefined : jwtExp(file.access_jwt);
  const source: ApiSource = { kind: "ok", origin, urlOk: url !== undefined, ambiguous, hasApi, accessJwtExp: exp };
  if (url === undefined || ambiguous) return { finding: checkApiCredentials({ now: io.now, source, health: none, status: none }), version: null };
  const secret = file.token ?? file.api_access_jwt ?? file.access_jwt ?? "";
  const credential: Credential = { url, kind: file.token === undefined ? "access" : "bearer", secret };
  const health = await ask(() => io.remote.health(credential));
  const status = hasApi && health.answer.kind === "ok" ? (await ask(() => io.remote.apiStatus(credential))).answer : none;
  const version = isRecord(health.body) && typeof health.body.version === "string" ? health.body.version : null;
  return { finding: checkApiCredentials({ now: io.now, source, health: health.answer, status }), version };
}

const OWNER_TEXT = /^@?[a-z0-9-]{1,64}$/;
const KEY_ID_TEXT = /^k[0-9a-f]{12}$/;
const HEAD_BYTES = 256;
const AGE_PROGRAMS = ["age", "rage"];

/** What the identity file of a registered key says. The identity itself goes no further than `describeIdentity`. */
async function identityState(sys: DoctorSystem, keys: KeyDirectory, key: NonNullable<OpsStatus["keys"]>[number]): Promise<IdentityState> {
  if (keys.root === undefined) return "no-key-dir";
  // The path is built from what the service sent: anything but the two shapes reads no file.
  if (!OWNER_TEXT.test(key.scope) || !KEY_ID_TEXT.test(key.key_id)) return "missing";
  const path = join(keys.directoryOf(key.scope), `${key.key_id}.key`);
  if (sys.lstat(path)?.kind !== "file") return "missing";
  const text = sys.readText(path);
  if (text === null) return "unparsable";
  try {
    const { recipient } = await describeIdentity(text.trim());
    return recipient === key.recipient ? "ok" : "mismatched";
  } catch (error) {
    if (error instanceof Undecryptable) return "unparsable";
    throw error;
  }
}

async function keyFacts(sys: DoctorSystem, root: string | undefined, status: OpsStatus): Promise<ScopeKeyFact[] | undefined> {
  if (status.keys === undefined) return undefined;
  const keys = new KeyDirectory(root);
  return Promise.all(
    status.keys.map(async (key): Promise<ScopeKeyFact> => ({
      scope: key.scope,
      keyId: key.key_id,
      createdAt: key.created_at,
      rotatedAt: key.rotated_at,
      discardedAt: key.discarded_at,
      rotationRequested: key.rotation_requested,
      identity: await identityState(sys, keys, key),
    })),
  );
}

function backupFiles(sys: DoctorSystem, where: BackupFile["where"], dir: string | undefined): BackupFile[] {
  if (dir === undefined) return [];
  return walk(sys, dir).map((facts) => ({ ...facts, where, head: facts.kind === "file" ? sys.readHead(facts.path, HEAD_BYTES) : null }));
}

/** The checks of slice R6 (docs/redaction.md section 11): from `GET /ops/status`, identity files and copy headers. */
async function redactionFindings(io: GatherIo, host: boolean, dataDir: string, config: Config | undefined, status: OpsStatus | undefined): Promise<Finding[]> {
  const sys = io.system;
  const scopes: RedactionScope[] | null =
    status?.scopes.filter((s) => s.created || s.locked).map((s) => ({ scope: s.scope, lockReason: s.lock_reason, redaction: s.redaction })) ?? null;
  const facts = { host, scopes };
  const kind = config?.backup.kind ?? status?.backup.kind;
  const rawKeyDir = io.env.GROUNDNOTE_KEY_DIR === "" ? undefined : io.env.GROUNDNOTE_KEY_DIR;
  const keyRoot = rawKeyDir !== undefined && isAbsolute(rawKeyDir) ? rawKeyDir : undefined;
  const configured = config?.backup.kind === "copy" ? resolve(io.cwd, config.backup.directory) : undefined;
  const backupDir = configured ?? status?.backup.directory ?? undefined;
  const exportDir = config?.backup.export_directory === undefined ? status?.backup.export_directory ?? undefined : resolve(io.cwd, config.backup.export_directory);
  const others = [dataDir, ...(backupDir === undefined ? [] : [backupDir]), ...(exportDir === undefined ? [] : [exportDir])];
  const rootDevice = mountedDirsRequired(io.env) ? sys.devices("/")?.dev : undefined;
  const unmounted = (path: string): boolean => rootDevice !== undefined && sys.devices(path)?.dev === rootDevice;
  const owners = status === undefined ? null : [INSTANCE_KEY, ...status.scopes.filter((s) => s.created).map((s) => s.scope)];
  return [
    checkSecureDelete({ ...facts, handles: status === undefined ? null : status.storage?.handles }),
    checkRedactionJournal(facts),
    checkRedactionPurge({
      ...facts,
      now: io.now,
      exportAway: exportDir !== undefined && (sys.lstat(exportDir) === null || unmounted(exportDir)) ? exportDir : undefined,
    }),
    checkRedactionComplete(facts),
    checkRedactionBackup({
      host,
      now: io.now,
      kind,
      scopes: status?.scopes.filter((s) => s.created).map((s) => ({ scope: s.scope, newestRedactionAt: s.newest_redaction_at, lastBackupAt: s.last_backup_at })) ?? null,
    }),
    checkKeyDirectory({
      host,
      euid: sys.euid,
      value: rawKeyDir,
      stat: keyRoot === undefined ? null : sys.lstat(keyRoot),
      entries: keyRoot === undefined ? [] : walk(sys, keyRoot),
      overlap: keyRoot === undefined ? null : keyDirOverlap(keyRoot, others),
      unmounted: keyRoot !== undefined && unmounted(keyRoot),
    }),
    checkScopeKeys({
      host,
      now: io.now,
      rotationDays: config?.keys.rotation_days ?? DEFAULT_ROTATION_DAYS,
      retentionDays: config?.backup.retention_days ?? null,
      owners,
      keys: status === undefined ? null : await keyFacts(sys, keyRoot, status),
    }),
    host && config === undefined
      ? skip("backup-encrypted", "groundnote.json unreadable (see config-file)")
      : checkBackupEncrypted({
          host,
          kind: config?.backup.kind ?? "copy",
          bucketAttestedAt: config?.backup.kind === "litestream" ? (config.backup.bucket_encryption_attested_at ?? null) : null,
          directory: backupDir === undefined ? null : { path: backupDir, stat: sys.lstat(backupDir) },
          unmounted: [...(backupDir === undefined ? [] : [backupDir]), ...(exportDir === undefined ? [] : [exportDir])].filter(unmounted),
          files: [...backupFiles(sys, "backup", backupDir), ...backupFiles(sys, "export", exportDir)],
        }),
    host && kind === undefined
      ? skip("age-cli", "groundnote.json unreadable and the service did not answer (see config-file)")
      : checkAgeCli({ host, kind: kind ?? "copy", found: AGE_PROGRAMS.filter((name) => sys.onPath(name, io.env.PATH)) }),
  ];
}

/** `sealed-recipients`: the chain of every scope of `sealed.scopes`, asked only after `opsStatus` answered. */
async function sealedChains(io: GatherIo, config: Config | undefined, status: OpsStatus | undefined): Promise<SealedScopeChain[] | null> {
  if (status === undefined || config?.sealed === undefined) return null;
  return Promise.all(Object.entries(config.sealed.scopes).map(async ([scope, { tier }]) => ({ scope, tier, chain: await askChain(io, scope) })));
}

/** One scope's chain, or the code of the refusal, so the finding can name the fix that fits it. */
async function askChain(io: GatherIo, scope: string): Promise<ChainFetch> {
  try {
    const parsed = ChainAnswer.safeParse(await io.remote.sealedChain(scope));
    return parsed.success ? { ok: true, answer: parsed.data } : { ok: false, code: UNKNOWN_SHAPE };
  } catch (error) {
    if (error instanceof CommandError) return { ok: false, code: error.code };
    throw error;
  }
}

/** The registered key holders with what the channel saw, asked only when the chains were; else the code of the refusal. */
async function askHolders(io: GatherIo, chains: SealedScopeChain[] | null): Promise<ChannelListFetch> {
  if (chains === null) return null;
  try {
    const parsed = KeyholderList.safeParse(await io.remote.keyholders());
    return parsed.success ? { ok: true, list: parsed.data } : { ok: false, code: HOLDERS_UNKNOWN_SHAPE };
  } catch (error) {
    if (error instanceof CommandError) return { ok: false, code: error.code };
    throw error;
  }
}

/** The newest integrity manifest, asked only when the chains were and `sealed.channel` is set; else the code of the refusal. */
async function askManifest(io: GatherIo, config: Config | undefined, chains: SealedScopeChain[] | null): Promise<ManifestFetch | null> {
  if (chains === null || config?.sealed?.channel === undefined) return null;
  try {
    const parsed = ManifestAnswer.safeParse(await io.remote.sealedManifest());
    return parsed.success ? { ok: true, answer: parsed.data } : { ok: false, code: MANIFEST_UNKNOWN_SHAPE };
  } catch (error) {
    if (error instanceof CommandError) return { ok: false, code: error.code };
    throw error;
  }
}

function holdersOf(list: ChannelListFetch): HoldersFetch | null {
  if (!list?.ok) return list;
  return { ok: true, holders: list.list.holders };
}

/** Gathers the facts and runs every check of cli.md §6, in table order. */
export async function gatherFindings(io: GatherIo): Promise<Finding[]> {
  const sys = io.system;
  const configPath = resolve(io.cwd, io.env.GROUNDNOTE_CONFIG ?? "./groundnote.json");
  const dataDir = resolve(io.cwd, io.env.GROUNDNOTE_DATA_DIR ?? "./data");
  const configStat = sys.lstat(configPath);
  const dataStat = sys.lstat(dataDir);
  const host = configStat !== null || dataStat !== null;
  const { parsed, config } = configStat === null ? { parsed: { ok: false, message: "missing" } as Parsed, config: undefined } : readConfig(sys, configPath);
  const cliPath = cliConfigPath({ env: io.env, home: io.home });
  const cliStat = sys.lstat(cliPath);
  const cli = cliStat === null ? { parsed: { ok: true } as Parsed, ambiguous: false } : readCliJson(sys, cliPath);

  const hostDir = host && dataStat?.kind === "dir";
  // Root may read everything, so it checks on behalf of the service: the data directory's owner.
  const serviceUid = sys.euid === 0 && hostDir ? dataStat.uid : sys.euid;
  const entries = hostDir ? walk(sys, dataDir) : [];
  const largest = Math.max(0, ...entries.filter((e) => e.kind === "file" && e.path.endsWith(".sqlite")).map((e) => e.size));
  const backupDir = config?.backup.kind === "copy" ? resolve(io.cwd, config.backup.directory) : undefined;
  const exportDir = config?.backup.export_directory === undefined ? undefined : resolve(io.cwd, config.backup.export_directory);
  const temps = [
    ...tempEntries(sys, "data", hostDir ? [dataDir, join(dataDir, "scopes")] : []),
    ...tempEntries(sys, "backup", backupDir === undefined ? [] : [backupDir, join(backupDir, "scopes")]),
    ...tempEntries(sys, "export", exportDir === undefined ? [] : subdirs(sys, exportDir)),
  ];

  const rawToken = io.env.GROUNDNOTE_OPS_TOKEN ?? "";
  const token = rawToken === "" ? "missing" : rawToken.length < OPS_TOKEN_MIN ? "short" : "set";
  const socketPath = join(dataDir, "ops.sock");
  const ops = host ? await askOps(io, token, socketPath) : { answer: { kind: "not-sent" } as OpsAnswer, status: undefined };
  const kind = config?.backup.kind ?? ops.status?.backup.kind;
  const api = await apiFindings(io);
  const noConfig = "groundnote.json unreadable and the service did not answer (see config-file)";
  const configured = host && config !== undefined ? config.feeders : null;
  // The memory runners report through /ops/feeders too: gmail and imap are feeders, notion an ingest connector.
  const runnerConfigured = host && config?.connectors.some((c) => c.kind === "ingest") === true;
  const feederStatus = await askFeeders(io, ((configured?.length ?? 0) > 0 || runnerConfigured) && ops.status !== undefined);
  const missingSecrets = missingFeederSecrets(configured ?? [], io.env);

  return [
    checkConfigFile({ host, euid: sys.euid, config: { stat: configStat, path: configPath, parsed }, cliJson: { stat: cliStat, path: cliPath, parsed: cli.parsed, ambiguous: cli.ambiguous } }),
    checkDataDir({ host, euid: serviceUid, path: dataDir, realPath: sys.realpath(dataDir), stat: dataStat, platform: sys.platform, socketPathTooLong: (path, platform) => socketPathTooLong(path, platform) !== null }),
    checkDataFiles({ host, euid: serviceUid, entries }),
    checkStaleTemp({ host, now: io.now, entries: temps }),
    checkDiskSpace({ host, space: hostDir ? sys.statfs(dataDir) : null, largestSqliteBytes: largest }),
    checkAtRest({ host, now: io.now, detection: host ? detectAtRest(sys, sys.realpath(dataDir) ?? dataDir) : { kind: "undetectable", why: "" }, attestedAt: config?.at_rest.attested_at ?? null }),
    checkOpsListener({ host, socket: socketPath, answer: ops.answer }),
    checkOpsToken({ host, token, answer: ops.answer }),
    host && kind === undefined
      ? skip("backup-age", noConfig)
      : checkBackupAge({ host, now: io.now, kind: kind ?? "copy", maxHours: config?.doctor.max_backup_age_hours ?? DEFAULT_MAX_HOURS, items: backupItems(io, dataDir, config, ops.status) }),
    checkRestoreProbe({
      host,
      now: io.now,
      maxHours: config?.doctor.max_probe_age_hours ?? DEFAULT_MAX_HOURS,
      scopes:
        ops.status?.scopes
          .filter((s) => s.created)
          .map((s) => ({
            scope: s.scope,
            probedAt: s.probed_at,
            probeOk: s.probe_ok,
            provenKeyDiscarded: ops.status?.keys?.some((k) => k.scope === s.scope && k.key_id === s.proven_key_id && k.discarded_at !== null) === true,
          })) ?? null,
    }),
    api.finding,
    checkVersion({ cli: io.cliVersion, service: ops.status?.version ?? api.version }),
    stageBModel(io, host, dataDir, config, serviceUid),
    config === undefined ? skip("stage-c-budget", noConfig) : checkStageCBudget({ reranker: config.search.reranker, scopes: config.scopes, spentUsd: ops.status?.usage?.reranker_month_usd ?? null, grantsUsd: ops.status?.usage?.reranker_month_usd_by_grant ?? [], agentsUsd: ops.status?.usage?.reranker_month_usd_agents ?? null }),
    ...(await redactionFindings(io, host, dataDir, config, ops.status)),
    ...checkFeeders({ configured, missingSecrets, trustedProxy: config?.limits.trusted_proxy ?? false, status: feederStatus, now: io.now }),
    host ? checkInternalParticipants(config) : skip("approval-participants", NO_HOST),
    host ? checkOperatorMailboxes(config) : skip("operator-mailboxes", NO_HOST),
    host ? checkProposalExpiry(ops.status) : skip("approval-expiry", NO_HOST),
    host ? checkAutoSample(ops.status) : skip("approval-sample", NO_HOST),
    host ? checkSampleJudge(ops.status) : skip("approval-sample-judge", NO_HOST),
    host ? checkSampleBrake(ops.status) : skip("approval-brake", NO_HOST),
    host ? checkDiscardPolicies(ops.status) : skip("approval-discard", NO_HOST),
    host ? checkRejudge(ops.status) : skip("approval-rejudge", NO_HOST),
    ...checkMemory(await memoryFacts(io, ops.status, feederStatus)),
    ...(await sealedFindings(io, host, config, ops.status)),
    ...(await grantFindings(io, host, ops.status)),
  ];
}

/**
 * `agent-grants` and `sealed-release-mcp` from one grant list, asked only after `opsStatus` answered; the mode is the
 * service's own `auth_mode`.
 */
async function grantFindings(io: GatherIo, host: boolean, status: OpsStatus | undefined): Promise<Finding[]> {
  const grants = host && status !== undefined ? await askGrants(io) : null;
  return [checkAgentGrants({ host, authMode: status?.auth_mode ?? null, now: io.now, grants }), checkMcpReleaseGrants({ host, grants })];
}

/** The grant list; an answer of another shape is its own code, so it does not read as a service that did not answer. */
async function askGrants(io: GatherIo): Promise<readonly GrantOut[] | typeof GRANTS_UNKNOWN_SHAPE | null> {
  try {
    const parsed = GrantList.safeParse(await io.remote.grants());
    return parsed.success ? parsed.data.grants : GRANTS_UNKNOWN_SHAPE;
  } catch (error) {
    if (error instanceof CommandError) return null;
    throw error;
  }
}

/** One scope's verification report, or the code of the refusal. */
async function askVerification(io: GatherIo, scope: string): Promise<VerificationFetch> {
  try {
    const parsed = VerificationAnswer.safeParse(await io.remote.sealedVerification(scope));
    return parsed.success ? { scope, ok: true, answer: parsed.data } : { scope, ok: false, code: VERIFICATION_UNKNOWN_SHAPE };
  } catch (error) {
    if (error instanceof CommandError) return { scope, ok: false, code: error.code };
    throw error;
  }
}

/**
 * `sealed-recipients`, the three findings of the key-holder channel from one `keyholder list`, the four of verification,
 * `sealed-integrity-report` and `sealed-manifest`, the last two from one read of the report.
 */
async function sealedFindings(io: GatherIo, host: boolean, config: Config | undefined, status: OpsStatus | undefined): Promise<Finding[]> {
  const chains = await sealedChains(io, config, status);
  const list = await askHolders(io, chains);
  const sealedScopes = config?.sealed === undefined ? [] : Object.keys(config.sealed.scopes);
  const verification = chains === null ? null : await Promise.all(sealedScopes.map((scope) => askVerification(io, scope)));
  const manifest = await askManifest(io, config, chains);
  const read = integrityRead(io, host, config);
  return [
    await checkSealedRecipients({ host, config, keygen: IMAGE_SSH_KEYGEN, chains, holders: holdersOf(list) }),
    ...checkKeyholderChannel({ host, config, list }),
    ...checkSealedVerification({ host, now: io.now, sealed: config?.sealed !== undefined, scopes: verification }),
    checkSealedIntegrityReport({ host, config, read }),
    checkSealedManifest({ host, config, chains, manifest, holders: list?.ok === true ? { ok: true, holders: list.list.holders } : list, read }),
  ];
}

/** The report as the service would read it, only on a host whose config opens the channel and names the directory. */
function integrityRead(io: GatherIo, host: boolean, config: Config | undefined): ReportRead | null {
  const dir = config?.sealed?.integrity?.report_dir;
  if (!host || config?.sealed?.channel === undefined || dir === undefined) return null;
  return readIntegrityReport(dir, io.system.integrity, io.now);
}
