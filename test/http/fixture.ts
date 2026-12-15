import { encryptToRecipients } from "../../src/keys/age.js";
import { memoryVault } from "../support/token-vault.js";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { parseEnv, type RawEnv } from "../../src/config/env.js";
import { INSTANCE_KEY, type KeyDirectory } from "../../src/keys/directory.js";
import { keyDirectory, registerKeys } from "../support/keys.js";
import { parseConfig, type Config } from "../../src/config/file.js";
import type { Grant, Right } from "../../src/db/ops-store.js";
import { BackupLock } from "../../src/backup/lock.js";
import type { RunAnswer } from "../../src/backup/schemas.js";
import { feederSecrets, type FeederSecrets } from "../../src/config/feeders.js";
import { FeederCounters } from "../../src/feeders/ops-tables.js";
import { createApp, type App, type AppDeps } from "../../src/http/app.js";
import { jsonLogger, type Logger } from "../../src/log.js";
import type { OpsStore } from "../../src/db/ops-store.js";
import type { ScopeStore } from "../../src/db/scope-store.js";
import { memoryRuntime, NO_FETCH, type MemoryRuntime } from "../../src/memory/runtime.js";
import type { StandingCallDiscard } from "../../src/decision/policy/intake.js";
import { agentEmailsOf } from "../../src/config/file.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { searchSettings } from "../../src/domain/rules.js";
import { standingDryRun } from "../../src/main.js";
import { StandingJobs } from "../../src/approval/standing-jobs.js";
import type { StandingDryRun } from "../../src/trust/standing-discard.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { randomSecret } from "../support/secrets.js";
import { NO_STAGES, type SearchStages } from "../../src/search/search.js";
import type { RerankStage } from "../../src/search/rerank/stage-c.js";
import { IMAGE_SSH_KEYGEN, resolveSshKeygen } from "../../src/sealed/ssh-signature.js";

export const TEAM_DOMAIN = "https://example.cloudflareaccess.com";
export const PUBLIC_URL = "https://groundnote.example.org";
export const AUD = { mcp: "aud-mcp", approval: "aud-approval", api: "aud-api" } as const;
export const CHALLENGE = `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`;

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

export interface SignOptions {
  aud?: string | string[];
  iss?: string;
  expiresInS?: number;
  notBeforeInS?: number;
  issuedAtInS?: number;
  key?: SigningKey;
  kid?: string;
}

/** The run a redaction starts, when a test does not care about the copy. */
const NOTHING_COPIED: RunAnswer = { ok: true, kind: "litestream", ran: false, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), ops: null, scopes: [] };

export interface AppFixture {
  lock: BackupLock;
  app: App;
  stores: Stores;
  logs: string[];
  env: RawEnv;
  sign(claims: JWTPayload, options?: SignOptions): Promise<string>;
  person(email: string, scopes?: string[], rights?: Right[]): Grant;
  service(commonName: string, scopes?: string[], rights?: Right[]): Grant;
  close(): void;
}

const KID = "test-key";

/** Optional changes to the standard test app: config keys on top of `validConfig()` and a clock. */
export interface FixtureOptions {
  /** The follow-up run of a redaction (docs/redaction.md 7.1); default: nothing is copied. */
  backupRun?: () => Promise<RunAnswer>;
  config?: Record<string, unknown>;
  now?: () => Date;
  stages?: SearchStages;
  /** `GROUNDNOTE_KEY_DIR`; `keyedAccessApp` sets it and registers the keys. */
  keyDir?: string | undefined;
  /** Further environment variables, such as a feeder's secrets. */
  env?: RawEnv;
  /** Ports of the memory runtime a test replaces, such as a recording knowledge port. */
  memory?: Partial<MemoryRuntime>;
  /** The values released to `caller`, shared with a channel app of the test (16.17 4g-4). */
  callerStore?: AppDeps["callerStore"];
  /** Takes the shutdown steps of the app, as `main.ts` does (the MCP sessions, V3c). */
  onClose?: AppDeps["onClose"];
  /** The sealed store's encryption; a test wraps `encryptToRecipients` to look at the request while it is sealed. */
  sealEncrypt?: AppDeps["sealEncrypt"];
  /** The bounds on open answers (D432), smaller in a test. */
  openAnswers?: AppDeps["openAnswers"];
  openExports?: AppDeps["openExports"];
  exportBuilds?: AppDeps["exportBuilds"];
  /** The spawn budget and the signature check of signed days (16.14 4e-1b), counted or held in a test. */
  sealedDates?: AppDeps["sealedDates"];
  /** The standing discard policy's writer `src/main.ts` hands the memory runtime (D480, S4). */
  discard?: StandingCallDiscard;
  /** The cap of the standing policy's count on the approval page (D480 S6); `DISCARD_COUNT_MAX` unless set. */
  standingCountMax?: number;
  /** Wraps the standing count, e.g. a spy that counts its calls; the real one is handed in. */
  wrapStandingDryRun?: (real: StandingDryRun) => StandingDryRun;
}

/** The count `src/main.ts` hands the approval page, on the test app's settings and memory runtime. */
export function testStandingDryRun(config: Config, memory: MemoryRuntime, now: () => Date, log: Logger, dataDir: string, countMax?: number): StandingDryRun {
  return standingDryRun(() => ({ now: now(), search: searchSettings(config), approval: config.approval, feeders: config.feeders, release: memory.release, log, gate: memory.gate, absorb: absorbCorroborating, agentEmails: agentEmailsOf(config) }), dataDir, countMax === undefined ? {} : { countMax });
}

/** The real memory runtime of a test app: no reranker, no network, secrets from `env`. */
export function testMemory(
  deps: { config: Config; ops: OpsStore; scopes: ScopeStore; feederSecrets: FeederSecrets; env: RawEnv; now: () => Date; log: Logger; discard?: StandingCallDiscard },
  overrides: Partial<MemoryRuntime> = {},
  rerank: RerankStage | null = null,
): MemoryRuntime {
  return { ...memoryRuntime({ ...deps, rerank, secret: (name) => deps.env[name], fetch: NO_FETCH, tokenVault: memoryVault() }), ...overrides };
}

let rsaKeys: ReturnType<typeof generateKeyPair> | undefined;

/** RSA generation takes a random time, seconds under load; no test here needs a key of its own app. */
function sharedRsaKeys(): ReturnType<typeof generateKeyPair> {
  rsaKeys ??= generateKeyPair("RS256");
  return rsaKeys;
}

/** In-process public app in cloudflare-access mode, signed with a locally generated RSA key. */
export async function accessApp(scopes: readonly string[] = ["acme", "beta"], options: FixtureOptions = {}): Promise<AppFixture> {
  const { publicKey, privateKey } = await sharedRsaKeys();
  const jwk = { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const env: RawEnv = {
    GROUNDNOTE_AUTH_MODE: "cloudflare-access",
    GROUNDNOTE_OPS_TOKEN: randomSecret(),
    GROUNDNOTE_SESSION_SECRET: randomSecret(),
    ...(options.keyDir === undefined ? {} : { GROUNDNOTE_KEY_DIR: options.keyDir }),
    ...options.env,
  };
  return build(env, keys, scopes, privateKey, options);
}

/** `accessApp` with a key directory and a registered key for the instance and each scope: what an export needs. */
export async function keyedAccessApp(scopes: readonly string[] = ["acme", "beta"], options: FixtureOptions = {}): Promise<AppFixture & { keyDir: KeyDirectory }> {
  const keyDir = keyDirectory();
  const f = await accessApp(scopes, { ...options, keyDir: keyDir.root });
  await registerKeys(keyDir, f.stores.ops, [INSTANCE_KEY, ...scopes]);
  return { ...f, keyDir };
}

/** In-process public app in dev-token mode. */
export function devApp(env: RawEnv, scopes: readonly string[] = ["acme", "beta"], options: FixtureOptions = {}): AppFixture {
  return build(env, undefined, scopes, undefined, options);
}

export function devEnv(): RawEnv {
  return {
    GROUNDNOTE_AUTH_MODE: "dev-token",
    GROUNDNOTE_OPS_TOKEN: randomSecret(),
    GROUNDNOTE_SESSION_SECRET: randomSecret(),
    GROUNDNOTE_DEV_MCP_TOKEN: randomSecret(),
    GROUNDNOTE_DEV_APPROVAL_TOKEN: randomSecret(),
    GROUNDNOTE_DEV_IDENTITY: "dev@example.org",
  };
}

function build(
  env: RawEnv,
  keys: ReturnType<typeof createLocalJWKSet> | undefined,
  created: readonly string[],
  privateKey: SigningKey | undefined,
  options: FixtureOptions,
): AppFixture {
  const stores = openStores(tempDir());
  for (const scope of created) stores.scopes.create(scope);
  const logs: string[] = [];
  const now = options.now ?? ((): Date => NOW);
  const log = jsonLogger((line) => logs.push(line), now);
  const lock = new BackupLock();
  const config = parseConfig({ ...validConfig(), ...options.config });
  const secrets = feederSecrets(config, env);
  const memory = testMemory({ config, ops: stores.ops, scopes: stores.scopes, feederSecrets: secrets, env, now, log, ...(options.discard === undefined ? {} : { discard: options.discard }) }, options.memory);
  const standingJobs = new StandingJobs((options.wrapStandingDryRun ?? ((real: StandingDryRun) => real))(testStandingDryRun(config, memory, now, log, stores.scopes.dataDir, options.standingCountMax)), { now, log });
  const app = createApp({
    sealEncrypt: options.sealEncrypt ?? encryptToRecipients,
    sshKeygen: config.sealed === undefined ? null : resolveSshKeygen(IMAGE_SSH_KEYGEN),
    ...(options.openAnswers === undefined ? {} : { openAnswers: options.openAnswers }),
    ...(options.openExports === undefined ? {} : { openExports: options.openExports }),
    ...(options.exportBuilds === undefined ? {} : { exportBuilds: options.exportBuilds }),
    ...(options.sealedDates === undefined ? {} : { sealedDates: options.sealedDates }),
    ...(options.callerStore === undefined ? {} : { callerStore: options.callerStore }),
    ...(options.onClose === undefined ? {} : { onClose: options.onClose }),
    env: parseEnv(env),
    config,
    feederSecrets: secrets,
    memory,
    standingJobs,
    feederCounters: new FeederCounters(now, log),
    ops: stores.ops,
    scopes: stores.scopes,
    log,
    now,
    keys,
    stages: options.stages ?? NO_STAGES,
    version: "0.0.0-test",
    backup: { lock, run: options.backupRun ?? ((): Promise<RunAnswer> => Promise.resolve(NOTHING_COPIED)) },
  });
  const nowS = Math.floor(NOW.getTime() / 1000);
  return {
    app,
    stores,
    lock,
    logs,
    env,
    sign: async (claims, options = {}) => {
      const key = options.key ?? privateKey;
      if (key === undefined) throw new Error("dev-token fixture cannot sign JWTs");
      const jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: options.kid ?? KID })
        .setIssuer(options.iss ?? TEAM_DOMAIN)
        .setAudience(options.aud ?? AUD.api)
        .setIssuedAt(nowS + (options.issuedAtInS ?? 0))
        .setExpirationTime(nowS + (options.expiresInS ?? 300));
      if (options.notBeforeInS !== undefined) jwt.setNotBefore(nowS + options.notBeforeInS);
      return jwt.sign(key);
    },
    person: (email, scopes = ["acme"], rights = ["read", "propose"]) =>
      stores.ops.createGrant({ kind: "person", auth: "email", identity: email, scopes, rights, label: null }),
    service: (commonName, scopes = ["acme"], rights = ["read", "propose"]) =>
      stores.ops.createGrant({ kind: "service", auth: "access-service", identity: commonName, scopes, rights, label: null }),
    close: () => {
      // The abort is synchronous: a running dry run stops before its next page, so no page reads the closed files.
      void standingJobs.stop();
      closeStores(stores);
    },
  };
}

export async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}
