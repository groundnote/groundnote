import { encryptToRecipients } from "../../src/keys/age.js";
import { BackupLock } from "../../src/backup/lock.js";
import type { RunAnswer } from "../../src/backup/schemas.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { RawEnv } from "../../src/config/env.js";
import type { Config } from "../../src/config/file.js";
import { loadStartup } from "../../src/config/startup.js";
import { FeederCounters } from "../../src/feeders/ops-tables.js";
import type { FetchLike } from "../../src/feeders/provider-http.js";
import { feederWorker, type FeederWorker } from "../../src/feeders/worker.js";
import { OpsStore } from "../../src/db/ops-store.js";
import { ScopeStore } from "../../src/db/scope-store.js";
import { createApp, type App } from "../../src/http/app.js";
import { jsonLogger } from "../../src/log.js";
import { INSTANCE_KEY } from "../../src/keys/directory.js";
import { createOpsApp, startOpsListener, type OpsListener } from "../../src/ops/app.js";
import { heldByBound } from "../../src/decision/policy/duplicate-original.js";
import { spawnRunner } from "../../src/backup/runner.js";
import { probeBackups } from "../../src/backup/probe.js";
import { runBackup } from "../../src/backup/run.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { verifyBackups } from "../../src/backup/verify.js";
import { validConfig } from "../support/config.js";
import { NOW, tempDir } from "../support/db.js";
import { getSocket, postSocket } from "../support/ops.js";
import { keyDirectory, registerKeys } from "../support/keys.js";
import { testMemory } from "../http/fixture.js";
import type { MemoryRuntime } from "../../src/memory/runtime.js";
import type { JevAsker, JevClient } from "../../src/search/rerank/jev-client.js";
import { RerankStage } from "../../src/search/rerank/stage-c.js";

/** Stage c of a stack with an asker: no search reranks, the client only answers that it failed. */
const NO_SCORE: JevClient = { score: () => Promise.resolve({ ok: false, reason: "network", status: null, usage: { calls: 0, unmeteredCalls: 0, inputTokens: 0, outputTokens: 0 } }) };
import { randomSecret } from "../support/secrets.js";
import { NO_STAGES } from "../../src/search/search.js";
import { memoryOps } from "../../src/memory/ops.js";
import { rerunApproval } from "../../src/decision/policy/approval-rerun.js";
import { releaseBrake } from "../../src/decision/policy/sample.js";
import { agentEmailsOf } from "../../src/config/file.js";
import { rerunTrust } from "../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { searchSettings } from "../../src/domain/rules.js";
import { StandingJobs } from "../../src/approval/standing-jobs.js";
import { discardOps, rejudgeOps, sampleJudgeOps, standingDryRun, standingOps } from "../../src/main.js";
import type { ExtractionModel } from "../../src/contracts/extraction.js";

export const PUBLIC_URL = "https://groundnote.example.org";
export const TEAM_DOMAIN = "https://example.cloudflareaccess.com";
export const AUD = { mcp: "aud-mcp", approval: "aud-approval", api: "aud-api" } as const;
export const SYNONYMS = ["schwarz", "tiefschwarz", "RAL 9005"];

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
type Mode = "cloudflare-access" | "dev-token";

export interface Stack {
  app: App;
  env: RawEnv;
  config: Config;
  dataDir: string;
  /** The feeder worker the ops listener also uses, for the tests that drive `tick()` themselves. */
  feeders: FeederWorker;
  /** POST to the ops listener on its Unix socket with the ops token, as `groundnote` CLI does. */
  ops(path: string, body: unknown): Promise<Response>;
  /** GET on the ops listener with the ops token. */
  opsGet(path: string): Promise<Response>;
  /** An Access JWT for `email`, signed by the key behind the local JWKS unless `key` is given. */
  sign(email: string, aud: string, key?: SigningKey): Promise<string>;
  /** The memory runtime of the stack, for the tests that drive `kick()` or `tick()` themselves. */
  memory: MemoryRuntime;
  close(): Promise<void>;
}

const KID = "e2e-key";

/**
 * The wiring of `startService` (config file, data dir, ops listener on `<data dir>/ops.sock`) with two test
 * seams: a local JWKS instead of `<team_domain>/cdn-cgi/access/certs`, and `app.request` instead of
 * the public listener.
 */
export interface StackOptions {
  /** Configured scope names; default `["acme"]`. */
  scopes?: readonly string[];
  /** Config keys on top of the e2e config file, for example `graph` or `limits`. */
  config?: Record<string, unknown>;
  /** The service's clock; default the fixed `NOW`. */
  now?: () => Date;
  /** The worker's fetch for the provider; default a fetch that refuses every call. */
  feederFetch?: FetchLike;
  /** Environment on top of the stack's, for the secrets of a configured feeder. */
  env?: RawEnv;
  /** JEV's answers to the questions of this phase; with it stage c exists and meters them like the service. */
  asker?: JevAsker;
  /** The nightly probe model; none ends every scope incomplete. */
  probe?: ExtractionModel;
}

export async function startStack(mode: Mode, options: StackOptions = {}): Promise<Stack> {
  const dir = tempDir("groundnote-e2e-");
  const base = validConfig();
  const configFile = {
    ...base,
    scopes: (options.scopes ?? ["acme"]).map((name) => ({ name, providers_allowed: ["local"] })),
    search: { ...(base.search as object), synonyms: [SYNONYMS] },
    ...options.config,
  };
  const configPath = join(dir, "groundnote.json");
  writeFileSync(configPath, JSON.stringify(configFile));

  const keyDir = keyDirectory();
  const common: RawEnv = {
    ...options.env,
    GROUNDNOTE_CONFIG: configPath,
    GROUNDNOTE_DATA_DIR: join(dir, "data"),
    GROUNDNOTE_OPS_TOKEN: randomSecret(),
    GROUNDNOTE_SESSION_SECRET: randomSecret(),
    GROUNDNOTE_KEY_DIR: keyDir.root,
  };
  const env: RawEnv =
    mode === "cloudflare-access"
      ? { ...common, GROUNDNOTE_AUTH_MODE: "cloudflare-access" }
      : {
          ...common,
          GROUNDNOTE_AUTH_MODE: "dev-token",
          GROUNDNOTE_DEV_MCP_TOKEN: randomSecret(),
          GROUNDNOTE_DEV_APPROVAL_TOKEN: randomSecret(),
          GROUNDNOTE_DEV_IDENTITY: "dev@example.org",
        };
  const startup = loadStartup(env);

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" };
  const keys = mode === "cloudflare-access" ? createLocalJWKSet({ keys: [jwk] }) : undefined;

  const now = options.now ?? ((): Date => NOW);
  const log = jsonLogger(() => undefined, now);
  const ops = OpsStore.open(startup.env.dataDir, now);
  const scopes = new ScopeStore({
    dataDir: startup.env.dataDir,
    scopes: startup.config.scopes.map((s) => s.name),
    ops,
    now,
    log,
  });
  await registerKeys(keyDir, ops, [INSTANCE_KEY, ...startup.config.scopes.map((s) => s.name)]);
  const lock = new BackupLock();
  const run = (): Promise<RunAnswer> =>
    runBackup({ dataDir: startup.env.dataDir, backup: startup.config.backup, configured: startup.config.scopes.map((s) => s.name), scopes, ops, snapshot: vacuumInto, now, keyDir });
  const feederCounters = new FeederCounters(now, log);
  const rerank =
    options.asker === undefined
      ? null
      : new RerankStage({ reranker: startup.config.search.reranker, scopes: startup.config.scopes, client: NO_SCORE, asker: options.asker, ops, zone: startup.config.zone, now, log });
  const memory = testMemory({ config: startup.config, ops, scopes, feederSecrets: startup.feederSecrets, env, now, log }, {}, rerank);
  const feeders = feederWorker({ ops: ops.db, scopes, config: startup.config, secrets: startup.feederSecrets, counters: feederCounters, fetch: options.feederFetch ?? (() => Promise.reject(new Error("the e2e stack has no provider"))), now, log, listener: memory.listener, release: memory.release });
  const standingJobs = new StandingJobs(standingDryRun(() => ({ now: now(), search: searchSettings(startup.config), approval: startup.config.approval, feeders: startup.config.feeders, release: memory.release, log, gate: memory.gate, absorb: absorbCorroborating, agentEmails: agentEmailsOf(startup.config) }), startup.env.dataDir), { now, log });
  const app = createApp({ sealEncrypt: encryptToRecipients, env: startup.env, config: startup.config, ops, scopes, log, now, keys, version: "0.0.0-e2e", stages: NO_STAGES, backup: { lock, run }, feederSecrets: startup.feederSecrets, feederCounters, memory, sshKeygen: null, standingJobs });
  const listener: OpsListener = await startOpsListener(createOpsApp({
      heldByBound: (db) => heldByBound(db, startup.config.zone, now()),
      token: startup.env.opsToken,
      authMode: startup.env.authMode,
      lock,
      ops,
      scopes,
      log,
      configured: startup.config.scopes.map((s) => s.name),
      vectorIndex: null,
      sealed: null,
      trust: {
        lexical: DEFAULT_OPTIONS,
        approval: startup.config.approval,
        publicUrl: startup.config.public_url,
        agentApplicationEmails: new Set(),
        rerun: (db, scope, after) =>
          rerunTrust(db, scope, { now: now(), search: searchSettings(startup.config), approval: startup.config.approval, feeders: startup.config.feeders, release: memory.release, log, gate: memory.gate, absorb: absorbCorroborating, agentEmails: agentEmailsOf(startup.config) }, after),
        approvalRerun: (db, scope, request) =>
          rerunApproval(
            db,
            scope,
            { now: now(), search: searchSettings(startup.config), approval: startup.config.approval, feeders: startup.config.feeders, release: memory.release, log, gate: memory.gate, absorb: absorbCorroborating, agentEmails: agentEmailsOf(startup.config) },
            { ...request, startedBy: "ops" },
          ),
        approvalRejudge: rejudgeOps(startup.config, memory, ops, now),
        releaseBrake,
        agentEmails: agentEmailsOf(startup.config),
        sampleJudge: sampleJudgeOps(startup.config, now),
        discard: discardOps({
          follow: () => ({ now: now(), search: searchSettings(startup.config), approval: startup.config.approval, feeders: startup.config.feeders, release: memory.release, log, gate: memory.gate, absorb: absorbCorroborating, agentEmails: agentEmailsOf(startup.config) }),
          lexical: DEFAULT_OPTIONS,
          approval: startup.config.approval,
          ops,
          agentEmails: agentEmailsOf(startup.config),
        }),
        standing: standingOps({
          follow: () => ({ now: now(), search: searchSettings(startup.config), approval: startup.config.approval, feeders: startup.config.feeders, release: memory.release, log, gate: memory.gate, absorb: absorbCorroborating, agentEmails: agentEmailsOf(startup.config) }),
          lexical: DEFAULT_OPTIONS,
          approval: startup.config.approval,
          ops,
          agentEmails: agentEmailsOf(startup.config),
        }, (scope) => {
          standingJobs.forget(scope);
        }),
      },
    keyDir,
      feeders,
      memory: memoryOps({ config: startup.config, ops: ops.db, scopes, stages: NO_STAGES, extraction: memory.extractionSettings, evalDir: startup.env.evalDir, dataDir: startup.env.dataDir, snapshot: vacuumInto, runners: memory.runners, logins: memory.logins, connectorEnv: memory.connectorEnv, probe: options.probe ?? null, now, log }),
      verify: (names) =>
        verifyBackups(
          { dataDir: startup.env.dataDir, zone: startup.config.zone, backup: startup.config.backup, scopes, ops, runner: spawnRunner, snapshot: vacuumInto, now, lexical: DEFAULT_OPTIONS, keyDir },
          names,
        ),
      run: () =>
        runBackup({ dataDir: startup.env.dataDir, backup: startup.config.backup, configured: startup.config.scopes.map((s) => s.name), scopes, ops, snapshot: vacuumInto, now, keyDir }),
      probe: (names) =>
        probeBackups(
          { dataDir: startup.env.dataDir, zone: startup.config.zone, backup: startup.config.backup, scopes, ops, runner: spawnRunner, snapshot: vacuumInto, now, lexical: DEFAULT_OPTIONS, keyDir },
          names,
        ),
      facts: { instance: startup.config.instance, version: "0.0.0-e2e", startedAt: NOW.toISOString(), zone: startup.config.zone, dataDir: startup.env.dataDir, backup: startup.config.backup },
      now,
    }), startup.env.opsSocket);

  return {
    app,
    env,
    config: startup.config,
    dataDir: startup.env.dataDir,
    feeders,
    memory,
    ops: (path, body) => postSocket(listener.path, path, startup.env.opsToken, body),
    opsGet: (path) => getSocket(listener.path, path, startup.env.opsToken),
    sign: (email, aud, key = privateKey) => {
      const nowS = Math.floor(now().getTime() / 1000);
      return new SignJWT({ email })
        .setProtectedHeader({ alg: "RS256", kid: KID })
        .setIssuer(TEAM_DOMAIN)
        .setAudience(aud)
        .setIssuedAt(nowS)
        .setExpirationTime(nowS + 300)
        .sign(key);
    },
    close: async () => {
      await listener.close();
      await standingJobs.stop();
      scopes.close();
      ops.close();
    },
  };
}

export async function otherKey(): Promise<SigningKey> {
  return (await generateKeyPair("RS256")).privateKey;
}

export async function mcpClient(app: App, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
    fetch: async (url, init) => app.request(url, init),
    requestInit: { headers },
  });
  const client = new Client({ name: "groundnote-e2e", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
}

export function structured(result: CallToolResult): Record<string, unknown> {
  if (result.structuredContent === undefined) throw new Error(`tool result without structuredContent: ${JSON.stringify(result)}`);
  return result.structuredContent;
}

export async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

function decode(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}

function attribute(tag: string, name: string): string | undefined {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? undefined : decode(value);
}

export interface PageForm {
  action: string;
  fields: [string, string][];
}

/** The fields a browser would send for the approval page's form that carries `decision`. */
export function decisionForm(page: string, decision: string): PageForm {
  for (const form of page.matchAll(/<form method="post" action="([^"]+)">([\s\S]*?)<\/form>/g)) {
    const inner = form[2] ?? "";
    if (!inner.includes(`name="decision" value="${decision}"`)) continue;
    const fields: [string, string][] = [];
    for (const input of inner.matchAll(/<input[^>]*>/g)) {
      const name = attribute(input[0], "name");
      if (name !== undefined) fields.push([name, attribute(input[0], "value") ?? ""]);
    }
    for (const area of inner.matchAll(/<textarea([^>]*)>([\s\S]*?)<\/textarea>/g)) {
      const name = attribute(area[1] ?? "", "name");
      if (name !== undefined) fields.push([name, decode(area[2] ?? "")]);
    }
    for (const select of inner.matchAll(/<select([^>]*)>([\s\S]*?)<\/select>/g)) {
      const name = attribute(select[1] ?? "", "name");
      const chosen = /<option value="([^"]*)" selected>/.exec(select[2] ?? "")?.[1];
      if (name !== undefined && chosen !== undefined) fields.push([name, decode(chosen)]);
    }
    return { action: decode(form[1] ?? ""), fields };
  }
  throw new Error(`the page has no ${decision} form`);
}
