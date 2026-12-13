import { BackupLock } from "../../src/backup/lock.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { request } from "node:http";
import { join } from "node:path";
import { probeBackups } from "../../src/backup/probe.js";
import { runBackup } from "../../src/backup/run.js";
import type { Runner } from "../../src/backup/runner.js";
import { vacuumInto } from "../../src/backup/snapshot.js";
import { verifyBackups } from "../../src/backup/verify.js";
import type { Hono } from "hono";
import type { Config } from "../../src/config/file.js";
import { jsonLogger } from "../../src/log.js";
import { KeyDirectory } from "../../src/keys/directory.js";
import { createOpsApp, type FeederOps, type MemoryOps, type OpsDeps, type VectorIndexOps } from "../../src/ops/app.js";
import { heldByBound } from "../../src/decision/policy/duplicate-original.js";
import type { SealedOps } from "../../src/ops/sealed-app.js";
import type { KeyholderChannelView } from "../../src/sealed/channel.js";
import { openStores, tempDir, type Stores } from "./db.js";
import { randomSecret } from "./secrets.js";
import { releaseBrake } from "../../src/decision/policy/sample.js";
import { judgeStatus } from "../../src/decision/policy/sample-judge.js";
import { parseConfig } from "../../src/config/file.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { searchSettings } from "../../src/domain/rules.js";
import { discardOps, standingOps } from "../../src/main.js";
import { validConfig } from "./config.js";

export interface OpsFixture {
  app: Hono;
  token: string;
  stores: Stores;
  logs: string[];
  post(path: string, body?: unknown, token?: string | null): Promise<Response>;
  get(path: string, token?: string | null): Promise<Response>;
}

export interface OpsFixtureOptions {
  stores?: Stores;
  backup?: Config["backup"];
  runner?: Runner;
  run?: OpsDeps["run"];
  probe?: OpsDeps["probe"];
  vectorIndex?: VectorIndexOps | null;
  keyDir?: KeyDirectory;
  now?: () => Date;
  feeders?: FeederOps;
  memory?: MemoryOps;
  sealed?: SealedOps | null;
  /** The key-holder channel `keyholder list` shows; none unless set. */
  channel?: KeyholderChannelView;
  /** Defaults to `dev-token`. */
  authMode?: OpsDeps["authMode"];
  /** `access.agent_emails` for `rule attest`; none unless set. */
  agentApplicationEmails?: ReadonlySet<string>;
  /** `access.agent_emails` of the file (`trust.agentEmails`) apart from the applications'; `agentApplicationEmails` unless set. */
  agentEmails?: ReadonlySet<string>;
  /** The trust follow-up behind `POST /ops/trust/:scope/rerun`; by default a scope without a ground. */
  rerun?: OpsDeps["trust"]["rerun"];
  /** The approval rerun behind `POST /ops/approval/:scope/rerun`; by default a manual scope with nothing open. */
  approvalRerun?: OpsDeps["trust"]["approvalRerun"];
  /** The approval rejudge behind `POST /ops/approval/:scope/rejudge`; by default nothing held, no judge. */
  approvalRejudge?: OpsDeps["trust"]["approvalRejudge"];
  /** The release of the sample brake behind `POST /ops/approval/:scope/brake/release`; by default the real writer. */
  releaseBrake?: OpsDeps["trust"]["releaseBrake"];
  sampleJudge?: OpsDeps["trust"]["sampleJudge"];
  /** The discard policy behind `/ops/approval/:scope/discard-policies`; by default the real writers without an approval block. */
  discard?: OpsDeps["trust"]["discard"];
  /** The standing discard policy behind `/ops/approval/:scope/standing-discard`; by default the real writers. */
  standing?: OpsDeps["trust"]["standing"];
}

const NO_FEEDERS: FeederOps = {
  status: () => ({ feeders: [] }),
  refresh: () => Promise.resolve({ kind: "not-refreshable" }),
};

const unwired = (): never => {
  throw new Error("the memory ops are not wired in this fixture");
};
const NO_MEMORY: MemoryOps = { extractionStatus: unwired, extractionBackfill: unwired, evalRun: unwired, evalUse: unwired, evalStatus: unwired, evalCheck: unwired, runners: () => [], notionVerification: () => ({ connectors: [] }), login: () => undefined };

export const FIXTURE_NOW = new Date("2026-11-05T12:00:00.000Z");

export function opsFixture(options: OpsFixtureOptions = {}): OpsFixture {
  const stores = options.stores ?? openStores(tempDir());
  const token = randomSecret();
  const logs: string[] = [];
  const now = options.now ?? ((): Date => FIXTURE_NOW);
  const keyDir = options.keyDir ?? new KeyDirectory(undefined);
  const backup = options.backup ?? { kind: "copy", directory: join(stores.dataDir, "..", "no-copy"), deadman_url: "https://hc.example.org/ping/abc", retention_days: 30, max_plain_bytes: 2 ** 30 };
  const runner = options.runner ?? (() => ({ status: 1, stderr: "litestream is not used by this fixture" }));
  const configured = ["acme", "beta"];
  const base = { dataDir: stores.dataDir, zone: "Europe/Berlin", backup, scopes: stores.scopes, ops: stores.ops, runner, now, lexical: DEFAULT_OPTIONS, keyDir };
  const app = createOpsApp({
    heldByBound: (db) => heldByBound(db, "Europe/Berlin", now()),
    token,
    authMode: options.authMode ?? "dev-token",
    lock: new BackupLock(),
    ops: stores.ops,
    scopes: stores.scopes,
    log: jsonLogger((line) => logs.push(line)),
    configured,
    vectorIndex: options.vectorIndex ?? null,
    keyDir,
    feeders: options.feeders ?? NO_FEEDERS,
    memory: options.memory ?? NO_MEMORY,
    sealed: options.sealed ?? null,
    channel: options.channel,
    trust: {
      lexical: DEFAULT_OPTIONS,
      approval: undefined,
      publicUrl: "https://groundnote.example.org",
      agentApplicationEmails: options.agentApplicationEmails ?? new Set(),
      rerun: options.rerun ?? ((_, scope) => ({ scope, grounds: [], examined: 0, adopted: [], held: {}, next_after: null })),
      approvalRerun:
        options.approvalRerun ??
        ((_, scope, request) => ({ scope, mode: "manual", run: request.dryRun ? null : 1, dry_run: request.dryRun, examined: 0, adopted: [], adopted_by: {}, held: {}, held_exceptions: {}, held_without_exception: 0, held_patterns: {}, held_doubt_sites: {}, held_exception_sets: {}, held_digit_runs: { by_trigger: {}, by_field: {} }, digit_run_shadow: { would_free: 0, would_leave_no_exception: 0 }, held_duplicates: { same: { confirmed: 0, open: 0 }, similar: { confirmed: 0, open: 0 }, excluded: {}, truncated: 0, volume: { first: 0, any: 0, excluded: {} }, union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 } }, discarded: {}, would_discard: {}, would_discard_unattested: {}, discard_held: {}, next_after: null })),
      approvalRejudge:
        options.approvalRejudge ??
        ((_, scope, request) =>
          Promise.resolve({
            scope,
            run: request.dryRun ? null : 1,
            dry_run: request.dryRun,
            examined: 0,
            skipped_not_extraction: 0,
            left_selection: 0,
            judged: 0,
            supported: [],
            held: {},
            windows: { context: 0, quote: 0, attachment: 0 },
            estimate: { calls: 0, input_tokens: 0, usd: 0 },
            judged_today: 0,
            daily_limit: 500,
            budget_share: 0,
            halted: null,
            skipped: 0,
            next_after: null,
          })),
      releaseBrake: options.releaseBrake ?? releaseBrake,
      agentEmails: options.agentEmails ?? options.agentApplicationEmails ?? new Set(),
      sampleJudge: options.sampleJudge ?? { enabled: () => false, status: (db, scope) => judgeStatus(db, scope, { enabled: () => false, model: null, agentEmails: new Set(), now }) },
      discard:
        options.discard ??
        discardOps({
          follow: () => ({ now: now(), search: searchSettings(parseConfig(validConfig())), approval: undefined, feeders: [], release: undefined, log: jsonLogger((line) => logs.push(line)), absorb: absorbCorroborating, agentEmails: new Set() }),
          lexical: DEFAULT_OPTIONS,
          approval: undefined,
          ops: stores.ops,
          agentEmails: options.agentApplicationEmails ?? new Set(),
        }),
      // The ops fixture has no approval page, so no dry run of it to drop.
      standing: options.standing ?? standingOps({
          follow: () => ({ now: now(), search: searchSettings(parseConfig(validConfig())), approval: undefined, feeders: [], release: undefined, log: jsonLogger((line) => logs.push(line)), absorb: absorbCorroborating, agentEmails: new Set() }),
          lexical: DEFAULT_OPTIONS,
          approval: undefined,
          ops: stores.ops,
          agentEmails: options.agentApplicationEmails ?? new Set(),
        }, () => undefined),
    },
    verify: (scopes) => verifyBackups({ ...base, snapshot: vacuumInto }, scopes),
    run: options.run ?? (() => runBackup({ ...base, configured, snapshot: vacuumInto })),
    probe: options.probe ?? ((scopes) => probeBackups({ ...base, snapshot: vacuumInto }, scopes)),
    facts: { instance: "example", version: "0.0.0-test", startedAt: "2026-11-05T11:00:00.000Z", zone: "Europe/Berlin", dataDir: stores.dataDir, backup },
    now,
  });
  const auth = (bearer: string | null): Record<string, string> => (bearer === null ? {} : { authorization: `Bearer ${bearer}` });
  return {
    app,
    token,
    stores,
    logs,
    get: (path, bearer = token) => Promise.resolve(app.request(path, { method: "GET", headers: auth(bearer) })),
    post: (path, body = {}, bearer = token) =>
      Promise.resolve(
        app.request(path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
          },
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      ),
  };
}

/** POSTs JSON with a bearer to an ops listener on a Unix socket, the way the CLI does. */
export function postSocket(socketPath: string, path: string, token: string, body: unknown): Promise<Response> {
  return onSocket(socketPath, path, "POST", token, JSON.stringify(body));
}

export function getSocket(socketPath: string, path: string, token: string): Promise<Response> {
  return onSocket(socketPath, path, "GET", token, undefined);
}

function onSocket(socketPath: string, path: string, method: string, token: string, body: string | undefined): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0 }));
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
