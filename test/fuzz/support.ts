import { encryptToRecipients } from "../../src/keys/age.js";
import { mkdirSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { expect } from "vitest";
import { parseEnv } from "../../src/config/env.js";
import { parseConfig } from "../../src/config/file.js";
import { bearerIdentity } from "../../src/db/ops-store.js";
import { ErrorBody } from "../../src/domain/schemas.js";
import { BackupLock } from "../../src/backup/lock.js";
import { createApp, type App } from "../../src/http/app.js";
import { jsonLogger } from "../../src/log.js";
import { newServiceToken } from "../../src/ops/app.js";
import { StandingJobs } from "../../src/approval/standing-jobs.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { cpuClock } from "../support/work-counters.js";
import { devEnv, testMemory, testStandingDryRun } from "../http/fixture.js";
import { NO_STAGES } from "../../src/search/search.js";
import { FeederCounters } from "../../src/feeders/ops-tables.js";

/** Error codes per HTTP status, exactly as in section 6.6 of docs/architecture.md. */
export const DOCUMENTED_CODES: Readonly<Record<number, readonly string[]>> = {
  400: ["validation-failed", "source-immutable", "reason-missing", "multiple-scopes-without-flag"],
  401: ["unauthorized"],
  403: ["scope-not-allowed", "channel-not-allowed", "csrf-failed"],
  404: ["not-found"],
  409: ["version-outdated", "already-decided", "predecessor-not-confirmed", "source-conflict"],
  413: ["payload-too-large"],
  422: ["quote-not-found", "source-unknown", "reference-unknown", "source-control-char", "source-too-large", "source-rule-limit"],
  429: ["rate-limited"],
  503: ["scope-locked"],
};

/** Every request must answer within this budget of CPU time (task F6); a hang fails the test's timeout. */
export const REQUEST_BUDGET_MS = 2000;

export interface FuzzApp {
  app: App;
  stores: Stores;
  /** Parent of the data dir; nothing may ever be created here besides `data/`. */
  root: string;
  dataDir: string;
  /** Service bearer with rights read+propose on `acme` only. */
  token: string;
  secrets: string[];
  logs: string[];
  close(): void;
}

/** Dev-token app on `<root>/data` with created scopes `acme` and `beta`, configured `acme`, `beta`. */
export function fuzzApp(): FuzzApp {
  const root = tempDir("groundnote-fuzz-");
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  const stores = openStores(dataDir);
  stores.scopes.create("acme");
  stores.scopes.create("beta");
  const env = devEnv();
  const logs: string[] = [];
  const now = (): Date => NOW;
  const log = jsonLogger((line) => logs.push(line), now);
  // The fuzzers send thousands of requests from one grant on a frozen clock; the limits have their own tests.
  const config = parseConfig({ ...validConfig(), limits: { requests_per_minute: 100_000, decisions_per_minute: 100_000, login_attempts_per_minute: 100_000 } });
  const memory = testMemory({ config, ops: stores.ops, scopes: stores.scopes, feederSecrets: new Map(), env, now, log });
  const standingJobs = new StandingJobs(testStandingDryRun(config, memory, now, log, stores.scopes.dataDir), { now, log });
  const app = createApp({
    sealEncrypt: encryptToRecipients,
    sshKeygen: null,
    env: parseEnv(env),
    config,
    memory,
    standingJobs,
    ops: stores.ops,
    scopes: stores.scopes,
    log,
    now,
    stages: NO_STAGES,
    keys: undefined,
    feederSecrets: new Map(),
    feederCounters: new FeederCounters(now, log),
    version: "0.0.0-test",
    backup: { lock: new BackupLock(), run: () => Promise.reject(new Error("the fuzzers cannot reach a redaction")) },
  });
  const token = newServiceToken();
  stores.ops.createGrant({
    kind: "service",
    auth: "bearer",
    identity: bearerIdentity(token),
    scopes: ["acme"],
    rights: ["read", "propose"],
    label: null,
  });
  const secrets = [token, ...Object.values(env).filter((v): v is string => typeof v === "string" && v.length >= 16)];
  return { app, stores, root, dataDir, token, secrets, logs, close: () => { void standingJobs.stop(); closeStores(stores); } };
}

export interface Sent {
  response: Response;
  text: string;
  cpuMs: number;
}

export async function send(app: App, path: string, init: RequestInit = {}): Promise<Sent> {
  const elapsed = cpuClock();
  const response = await app.request(path, init);
  const text = await response.text();
  return { response, text, cpuMs: elapsed() };
}

const LEAK_PATTERNS: readonly RegExp[] = [
  /\n\s+at\s/, // stack frame
  /\bat\s+\S+\s+\(.*:\d+:\d+\)/,
  /file:\/\//,
  /\.(?:ts|js|mjs):\d+/,
  /node_modules/,
  /SqliteError|SQLITE_/,
  /\b(?:SELECT|INSERT|UPDATE)\b.*\b(?:FROM|INTO|SET)\b/,
  /ZodError|TypeError|RangeError|ReferenceError/,
];

/** No secret, data path, stack trace or source text in a response body or header. */
export function expectNoLeak(sent: Sent, fixture: Pick<FuzzApp, "secrets" | "root">): void {
  const headers = [...sent.response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  for (const surface of [sent.text, headers]) {
    for (const secret of fixture.secrets) expect(surface).not.toContain(secret);
    expect(surface).not.toContain(fixture.root);
    for (const pattern of LEAK_PATTERNS) expect(surface).not.toMatch(pattern);
  }
}

/** The request kept to its CPU budget (task F6): asked only in `*.timed.test.ts`, which run on their own. */
export function expectWithinBudget(sent: Sent): void {
  expect(sent.cpuMs).toBeLessThan(REQUEST_BUDGET_MS);
}

/**
 * The response contract of section 6.6: never 500, an error is an `ErrorBody` whose code belongs to
 * its status, success only where `successes` allows it, and nothing leaks. The budget is
 * {@link expectWithinBudget}, apart, because it times the request.
 */
export function expectContract(
  sent: Sent,
  fixture: Pick<FuzzApp, "secrets" | "root"> & Partial<Pick<FuzzApp, "logs">>,
  successes: readonly number[] = [],
  extra: readonly { status: number; code: string }[] = [],
): void {
  const { status } = sent.response;
  expect(status, fixture.logs?.filter((line) => line.includes('"level":"error"')).at(-1)).not.toBe(500);
  expectNoLeak(sent, fixture);
  if (successes.includes(status)) return;
  if ((sent.response.headers.get("content-type") ?? "").startsWith("text/html")) {
    // Approval pages (section 10) answer browsers with HTML, also for errors; they must carry the
    // page CSP and stay within the statuses a browser flow uses.
    expect([200, 302, 303, 400, 401, 403, 404, 405, 409, 413, 429]).toContain(status);
    expect(sent.response.headers.get("content-security-policy") ?? "").toContain("frame-ancestors 'none'");
    return;
  }
  const parsed = ErrorBody.strict().safeParse(JSON.parse(sent.text));
  expect(parsed.success, sent.text.slice(0, 300)).toBe(true);
  if (!parsed.success) return;
  const allowed = [
    ...(DOCUMENTED_CODES[status] ?? []),
    ...extra.filter((e) => e.status === status).map((e) => e.code),
  ];
  expect(allowed, `status ${String(status)} body ${sent.text.slice(0, 200)}`).toContain(parsed.data.error);
  if (status === 401) expect(sent.response.headers.get("www-authenticate")).toMatch(/^Bearer resource_metadata="/);
}

/** All files below `dir`, relative to it. */
export function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

/** Only the ops file and the created scope files (plus SQLite sidecars) may exist below `root`. */
export function expectNoStrayFiles(fixture: FuzzApp): void {
  const files = listFiles(fixture.root);
  expect(files).toContain("data/scopes/acme.sqlite");
  for (const file of files) {
    expect(file).toMatch(/^data\/(?:ops\.sqlite|scopes\/(?:acme|beta)\.sqlite)(?:-wal|-shm|-journal)?$/);
  }
}

export function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra };
}

export function sourceCount(fixture: FuzzApp, scope: string): number {
  const row = fixture.stores.scopes.open(scope).prepare("SELECT count(*) AS n FROM source").get() as { n: number };
  return row.n;
}
