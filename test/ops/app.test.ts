import { createHash } from "node:crypto";
import { chmodSync, lstatSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { grantOut, startOpsListener, type OpsListener } from "../../src/ops/app.js";
import { BackupRefused } from "../../src/backup/directory.js";
import { RestoreRefused } from "../../src/backup/restore.js";
import { ProbeAnswer, RunAnswer } from "../../src/backup/schemas.js";
import { GrantList, OpsStatus, type GrantOut } from "../../src/ops/schemas.js";
import { MAX_ISSUES } from "../../src/domain/schemas.js";
import { failure } from "../../src/ops/cli-http.js";
import { keyedDirectory } from "../support/keys.js";
import { richScope } from "../backup/seed.js";
import { closeStores, tempDir } from "../support/db.js";
import { spentThisMonthUsd, recordUsage } from "../../src/search/rerank/budget.js";
import { FIXTURE_NOW, opsFixture, postSocket, type OpsFixture, type OpsFixtureOptions } from "../support/ops.js";
import { randomSecret } from "../support/secrets.js";

const fixtures: OpsFixture[] = [];
const listeners: OpsListener[] = [];

function fixture(options: OpsFixtureOptions = {}): OpsFixture {
  const f = opsFixture(options);
  fixtures.push(f);
  return f;
}

afterEach(async () => {
  for (const l of listeners.splice(0)) await l.close();
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function socketPath(f: OpsFixture): string {
  return join(f.stores.dataDir, "ops.sock");
}

/** Leaves a socket file nobody listens on, as a crashed process would. */
async function staleSocket(path: string): Promise<void> {
  const server = createServer();
  const bound = `${path}.tmp`;
  await new Promise<void>((resolve) => server.listen(bound, resolve));
  renameSync(bound, path);
  await new Promise<void>((resolve) => server.close(() => {
    resolve();
  }));
}

describe("ops listener", () => {
  it("listens only on a Unix socket with mode 0600", async () => {
    const f = fixture();
    const listener = await startOpsListener(f.app, socketPath(f));
    listeners.push(listener);
    expect(listener.server.address()).toBe(socketPath(f));
    const stat = lstatSync(socketPath(f));
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    const response = await postSocket(socketPath(f), "/ops/scopes", f.token, { name: "acme" });
    expect(response.status).toBe(201);
  });

  it("refuses a socket that another listener serves", async () => {
    const f = fixture();
    const listener = await startOpsListener(f.app, socketPath(f));
    listeners.push(listener);
    await expect(startOpsListener(f.app, socketPath(f))).rejects.toThrow(/ops-socket-unavailable: .* another running process/);
  });

  it("refuses a path that is not a socket", async () => {
    const f = fixture();
    writeFileSync(socketPath(f), "");
    await expect(startOpsListener(f.app, socketPath(f))).rejects.toThrow(/ops-socket-unavailable: .* not a socket/);
  });

  it("replaces a stale socket left by a crashed process", async () => {
    const f = fixture();
    await staleSocket(socketPath(f));
    expect(lstatSync(socketPath(f)).isSocket()).toBe(true);
    const listener = await startOpsListener(f.app, socketPath(f));
    listeners.push(listener);
    expect((await postSocket(socketPath(f), "/ops/scopes", f.token, { name: "acme" })).status).toBe(201);
  });
});

describe("ops token", () => {
  it.each([
    ["missing", null],
    ["wrong", randomSecret()],
    ["empty", ""],
  ])("answers 401 when the token is %s", async (_name, token) => {
    const f = fixture();
    const response = await f.post("/ops/scopes", { name: "acme" }, token);
    expect(response.status).toBe(401);
    expect(await json(response)).toEqual({ error: "unauthorized" });
    expect(f.stores.scopes.exists("acme")).toBe(false);
  });

  it("answers 401 for a non-bearer scheme and on unknown routes", async () => {
    const f = fixture();
    const basic = await f.app.request("/ops/scopes", { method: "POST", headers: { authorization: `Basic ${f.token}` } });
    expect(basic.status).toBe(401);
    expect((await f.post("/ops/unknown", {}, null)).status).toBe(401);
    expect((await f.post("/ops/unknown")).status).toBe(404);
  });
});

describe("POST /ops/scopes", () => {
  it("creates a configured scope once", async () => {
    const f = fixture();
    const created = await f.post("/ops/scopes", { name: "acme" });
    expect(created.status).toBe(201);
    expect(await json(created)).toEqual({ scope: "acme" });
    expect(f.stores.scopes.exists("acme")).toBe(true);
    expect(f.stores.ops.getBackupState("acme")?.versionCount).toBe(0);

    const again = await f.post("/ops/scopes", { name: "acme" });
    expect(again.status).toBe(409);
    expect(await json(again)).toEqual({ error: "scope-exists" });
  });

  it("refuses a scope that is not configured", async () => {
    const f = fixture();
    const response = await f.post("/ops/scopes", { name: "gamma" });
    expect(response.status).toBe(400);
    expect(await json(response)).toEqual({ error: "scope-not-configured" });
  });

  it.each([{ name: "Acme" }, { name: "acme", extra: 1 }, {}, "{"])("answers validation-failed for %j", async (body) => {
    const f = fixture();
    const response = await f.post("/ops/scopes", body);
    expect(response.status).toBe(400);
    expect((await json(response)).error).toBe("validation-failed");
  });

  it("lists at most 20 issues, with their count, and the CLI reads the answer as validation-failed (D429)", async () => {
    const f = fixture();
    const scopes = Array.from({ length: 30 }, (_, i) => `Bad Scope ${String(i)}`);
    const response = await f.post("/ops/grants", { kind: "service", auth: "bearer", scopes, rights: ["read"] });
    expect(response.status).toBe(400);
    const body = (await json(response)) as { error: string; issues: unknown[]; issues_total: number; truncated: boolean };
    expect(body.issues).toHaveLength(MAX_ISSUES);
    expect(body.issues_total).toBeGreaterThan(MAX_ISSUES);
    expect(body.truncated).toBe(true);
    expect(failure(400, body).code).toBe("validation-failed");
  });

  it("answers 413 above the body limit", async () => {
    const f = fixture();
    const response = await f.post("/ops/scopes", { name: "acme", pad: "x".repeat(300 * 1024) });
    expect(response.status).toBe(413);
  });
});

describe("POST /ops/grants", () => {
  async function withScopes(): Promise<OpsFixture> {
    const f = fixture();
    await f.post("/ops/scopes", { name: "acme" });
    await f.post("/ops/scopes", { name: "beta" });
    return f;
  }

  it("creates a person grant without a token and lowercases the email", async () => {
    const f = await withScopes();
    const response = await f.post("/ops/grants", {
      kind: "person",
      email: "Person@Example.org",
      scopes: ["acme", "beta"],
      rights: ["read", "propose", "decide"],
    });
    expect(response.status).toBe(201);
    expect(await json(response)).toEqual({ id: "person:1" });
    expect(f.stores.ops.getGrant("person:1")).toMatchObject({ auth: "email", identity: "person@example.org" });
  });

  it("returns a service bearer once and stores only its SHA-256", async () => {
    const f = await withScopes();
    const response = await f.post("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["read", "propose"], label: "mail feeder" });
    expect(response.status).toBe(201);
    const body = await json(response);
    expect(body.id).toBe("service:1");
    const token = body.token;
    if (typeof token !== "string") throw new Error("token missing");
    expect(token).toMatch(/^gn_[A-Za-z0-9_-]{43}$/);

    const hash = createHash("sha256").update(token).digest("hex");
    expect(f.stores.ops.getGrant("service:1")).toMatchObject({ auth: "bearer", identity: hash });
    const dump = JSON.stringify(f.stores.ops.db.prepare("SELECT * FROM grant").all());
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(token.slice(3));
    expect(f.logs.join("")).toContain("grant-created");
    expect(f.logs.join("")).not.toContain(token);

    const second = await json(await f.post("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["read"] }));
    expect(second.token).not.toBe(token);
  });

  it("creates an Access service-token grant without a bearer", async () => {
    const f = await withScopes();
    const response = await f.post("/ops/grants", { kind: "service", auth: "access-service", common_name: "abc.access", scopes: ["acme"], rights: ["read"] });
    expect(response.status).toBe(201);
    expect(await json(response)).toEqual({ id: "service:1" });
    expect(f.stores.ops.getGrant("service:1")).toMatchObject({ auth: "access-service", identity: "abc.access" });
  });

  it("refuses decide for a service", async () => {
    const f = await withScopes();
    for (const body of [
      { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["read", "decide"] },
      { kind: "service", auth: "access-service", common_name: "cn", scopes: ["acme"], rights: ["decide"] },
    ]) {
      const response = await f.post("/ops/grants", body);
      expect(response.status).toBe(400);
      expect((await json(response)).error).toBe("validation-failed");
    }
    expect(f.stores.ops.getGrant("service:1")).toBeUndefined();
  });

  it("gives sealed-release-mcp to a person by name only, and refuses it for a service", async () => {
    const f = await withScopes();
    for (const body of [
      { kind: "service", auth: "bearer", scopes: ["acme"], rights: ["sealed-release", "sealed-release-mcp"] },
      { kind: "service", auth: "access-service", common_name: "cn", scopes: ["acme"], rights: ["sealed-release-mcp"] },
    ]) {
      const response = await f.post("/ops/grants", body);
      expect(response.status).toBe(400);
      expect((await json(response)).error).toBe("validation-failed");
    }
    expect((await f.post("/ops/grants", { kind: "person", email: "anna@example.org", scopes: ["acme"], rights: ["sealed-release"] })).status).toBe(201);
    expect((await f.post("/ops/grants", { kind: "person", email: "berta@example.org", scopes: ["acme"], rights: ["sealed-release", "sealed-release-mcp"] })).status).toBe(201);
    expect(f.stores.ops.listGrants({ all: true }).map((g) => [g.identity, g.rights])).toEqual([
      ["anna@example.org", ["sealed-release"]],
      ["berta@example.org", ["sealed-release", "sealed-release-mcp"]],
    ]);
  });

  it("refuses a scope without a file", async () => {
    const f = fixture();
    await f.post("/ops/scopes", { name: "acme" });
    for (const scopes of [["beta"], ["acme", "gamma"]]) {
      const response = await f.post("/ops/grants", { kind: "person", email: "p@example.org", scopes, rights: ["read"] });
      expect(response.status).toBe(400);
      expect(await json(response)).toEqual({ error: "scope-unknown" });
    }
  });

  it("answers 409 for a second active grant of the same identity", async () => {
    const f = await withScopes();
    const body = { kind: "person", email: "p@example.org", scopes: ["acme"], rights: ["read"] };
    await f.post("/ops/grants", body);
    const response = await f.post("/ops/grants", body);
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "grant-exists" });
  });

  it.each([
    { kind: "person", scopes: ["acme"], rights: ["read"] },
    { kind: "person", email: "not-an-email", scopes: ["acme"], rights: ["read"] },
    { kind: "person", email: "p@example.org", scopes: [], rights: ["read"] },
    { kind: "person", email: "p@example.org", scopes: ["acme"], rights: [] },
    { kind: "person", email: "p@example.org", scopes: ["acme"], rights: ["admin"] },
    { kind: "service", scopes: ["acme"], rights: ["read"] },
    { kind: "service", auth: "bearer", identity: "x", scopes: ["acme"], rights: ["read"] },
  ])("answers validation-failed for %j", async (body) => {
    const f = await withScopes();
    expect((await json(await f.post("/ops/grants", body))).error).toBe("validation-failed");
  });
});

describe("POST /ops/grants for agents (architecture.md §5.4, slice G2)", () => {
  async function withScopes(options: OpsFixtureOptions = {}): Promise<OpsFixture> {
    const f = fixture(options);
    await f.post("/ops/scopes", { name: "acme" });
    await f.post("/ops/scopes", { name: "beta" });
    return f;
  }
  const bearerBody = { kind: "agent", auth: "agent-bearer", scopes: ["acme"], expires_in_days: 7 };
  const accessBody = { kind: "agent", auth: "access-agent", common_name: "runner.access", scopes: ["acme", "beta"], expires_in_days: 90, label: "nightly agent" };

  it("returns a gna_ bearer once with expires_at, stores only its SHA-256 and never logs it", async () => {
    const f = await withScopes();
    const response = await f.post("/ops/grants", bearerBody);
    expect(response.status).toBe(201);
    const body = await json(response);
    expect(Object.keys(body).sort()).toEqual(["expires_at", "id", "token"]);
    expect(body).toMatchObject({ id: "agent:1", expires_at: "2026-11-12T12:00:00.000Z" });
    const token = body.token;
    if (typeof token !== "string") throw new Error("token missing");
    expect(token).toMatch(/^gna_[A-Za-z0-9_-]{43}$/);

    const hash = createHash("sha256").update(token).digest("hex");
    expect(f.stores.ops.getGrant("agent:1")).toMatchObject({
      kind: "agent", auth: "agent-bearer", identity: hash, rights: ["read"], createdAt: "2026-11-05T12:00:00.000Z", expiresAt: "2026-11-12T12:00:00.000Z",
    });
    const dump = JSON.stringify(f.stores.ops.db.prepare("SELECT * FROM grant").all());
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(token.slice(4));
    expect(f.logs.join("")).toContain("grant-created");
    expect(f.logs.join("")).not.toContain(token);
    expect(f.logs.join("")).not.toContain(hash);

    const listing = await (await f.get("/ops/grants")).text();
    expect(listing).not.toContain(token);
    expect(listing).not.toContain(hash);
    const second = await json(await f.post("/ops/grants", bearerBody));
    expect(second).toMatchObject({ id: "agent:2" });
    expect(second.token).not.toBe(token);
  });

  it("creates an access-agent grant without a token; it may share its common name with a service grant", async () => {
    const f = await withScopes();
    const service = await f.post("/ops/grants", { kind: "service", auth: "access-service", common_name: "runner.access", scopes: ["acme"], rights: ["propose"] });
    expect(service.status).toBe(201);
    const response = await f.post("/ops/grants", accessBody);
    expect(response.status).toBe(201);
    expect(await json(response)).toEqual({ id: "agent:2", expires_at: "2027-02-03T12:00:00.000Z" });
    expect(f.stores.ops.getGrant("agent:2")).toMatchObject({ auth: "access-agent", identity: "runner.access", rights: ["read"], scopes: ["acme", "beta"], label: "nightly agent" });
  });

  it.each([
    ["expires_in_days 0", { ...bearerBody, expires_in_days: 0 }],
    ["expires_in_days 91", { ...bearerBody, expires_in_days: 91 }],
    ["expires_in_days 1.5", { ...bearerBody, expires_in_days: 1.5 }],
    ["expires_in_days as a string", { ...bearerBody, expires_in_days: "7" }],
    ["no expires_in_days", { kind: "agent", auth: "agent-bearer", scopes: ["acme"] }],
    ["rights", { ...bearerBody, rights: ["read"] }],
    ["rights on access-agent", { ...accessBody, rights: ["read"] }],
    // Agents ask, a person releases (16.15 5e, decided by the coordinator, 2026-11-18).
    ["sealed-release-mcp for an agent", { ...bearerBody, rights: ["read", "sealed-release-mcp"] }],
    ["sealed-release-mcp for an access-agent", { ...accessBody, rights: ["sealed-release-mcp"] }],
    ["an unknown key", { ...bearerBody, identity: "x" }],
    ["no auth", { kind: "agent", scopes: ["acme"], expires_in_days: 7 }],
    ["access-agent without common_name", { kind: "agent", auth: "access-agent", scopes: ["acme"], expires_in_days: 7 }],
    ["agent with a service auth", { kind: "agent", auth: "bearer", scopes: ["acme"], expires_in_days: 7 }],
  ])("answers 400 validation-failed for %s and stores nothing", async (_name, body) => {
    const f = await withScopes();
    const response = await f.post("/ops/grants", body);
    expect(response.status).toBe(400);
    expect((await json(response)).error).toBe("validation-failed");
    expect(f.stores.ops.listGrants({ all: true })).toEqual([]);
  });

  it("answers 409 grant-exists for a second active agent grant of one common name, until the first is disabled", async () => {
    const f = await withScopes();
    expect((await f.post("/ops/grants", accessBody)).status).toBe(201);
    const again = await f.post("/ops/grants", { ...accessBody, expires_in_days: 1 });
    expect(again.status).toBe(409);
    expect(await json(again)).toEqual({ error: "grant-exists" });
    expect((await f.post("/ops/grants/agent:1/disable")).status).toBe(200);
    expect(await json(await f.post("/ops/grants", accessBody))).toMatchObject({ id: "agent:2" });
  });

  it("refuses agent-bearer in cloudflare-access mode with 400 agent-bearer-needs-dev-token; access-agent still works", async () => {
    const f = await withScopes({ authMode: "cloudflare-access" });
    const response = await f.post("/ops/grants", bearerBody);
    expect(response.status).toBe(400);
    expect(await json(response)).toEqual({ error: "agent-bearer-needs-dev-token" });
    expect(f.stores.ops.listGrants({ all: true })).toEqual([]);
    expect((await f.post("/ops/grants", accessBody)).status).toBe(201);
  });

  it("answers scope-unknown for an agent on a scope without a file", async () => {
    const f = await withScopes();
    const response = await f.post("/ops/grants", { ...bearerBody, scopes: ["gamma"] });
    expect(response.status).toBe(400);
    expect(await json(response)).toEqual({ error: "scope-unknown" });
  });
});

describe("POST /ops/grants/:id/disable", () => {
  it("disables for good", async () => {
    const f = fixture();
    await f.post("/ops/scopes", { name: "acme" });
    await f.post("/ops/grants", { kind: "person", email: "p@example.org", scopes: ["acme"], rights: ["read"] });

    const response = await f.post("/ops/grants/person:1/disable");
    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({ id: "person:1", active: false });
    expect(f.stores.ops.findActiveGrant("email", "p@example.org")).toBeUndefined();

    const again = await f.post("/ops/grants/person:1/disable");
    expect(again.status).toBe(200);
    expect((await f.post("/ops/grants/person:1/enable")).status).toBe(404);
    expect(f.stores.ops.getGrant("person:1")?.active).toBe(false);
  });

  it("answers 404 for an unknown grant", async () => {
    const f = fixture();
    const response = await f.post("/ops/grants/person:7/disable");
    expect(response.status).toBe(404);
    expect(await json(response)).toEqual({ error: "not-found" });
  });
});

const DEADMAN = "https://hc.example.org/ping/abc";

/** Scope `acme` with rules and a private backup directory of the service user. */
async function backupFixture(extra: { export_directory?: string } = {}): Promise<{ f: OpsFixture; directory: string }> {
  const { stores } = richScope();
  const directory = realpathSync(tempDir("groundnote-copy-"));
  const keyDir = await keyedDirectory(stores.ops, ["acme"]);
  return { f: fixture({ stores, keyDir, backup: { kind: "copy", directory, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30, ...extra } }), directory };
}

/** A job that runs until the test releases it. */
function held<T>(value: T): { job: () => Promise<T>; release: () => void } {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { job: async () => { await gate; return value; }, release };
}

describe("POST /ops/backup/run", () => {
  it("copies and answers RunAnswer", async () => {
    const { f, directory } = await backupFixture();
    const response = await f.post("/ops/backup/run", {});
    expect(response.status).toBe(200);
    const answer = RunAnswer.parse(await response.json());
    expect(answer).toMatchObject({ ok: true, kind: "copy", ran: true, ops: { ok: true, file: join(directory, "ops.sqlite.age") } });
    expect(answer.scopes.map((s) => [s.scope, s.ok])).toEqual([["acme", true]]);
    expect(f.logs.some((l) => l.includes('"backup-run"'))).toBe(true);
  });

  it("answers litestream without copying", async () => {
    const f = fixture({ backup: { kind: "litestream", target: "s3://b/g", prefix: "g", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 } });
    expect(RunAnswer.parse(await (await f.post("/ops/backup/run", {})).json())).toMatchObject({ ok: true, ran: false, kind: "litestream" });
  });

  it("answers 409 backup-directory-invalid naming the reason", async () => {
    const { f, directory } = await backupFixture();
    chmodSync(directory, 0o755);
    const response = await f.post("/ops/backup/run", {});
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "backup-directory-invalid", message: `${directory} has mode 755, not 700 (chmod 700)` });
  });

  it.each([{ scope: "acme" }, "not json", []])("answers validation-failed for %j", async (body) => {
    const f = fixture();
    const response = await f.post("/ops/backup/run", body);
    expect(response.status).toBe(400);
    expect((await json(response)).error).toBe("validation-failed");
  });

  it("needs the ops token", async () => {
    const f = fixture();
    expect((await f.post("/ops/backup/run", {}, null)).status).toBe(401);
    expect((await f.get("/ops/status", "wrong")).status).toBe(401);
    expect((await f.get("/ops/grants", null)).status).toBe(401);
  });
});

describe("one lock for run, probe and verify", () => {
  it("answers 409 backup-running while a job runs and shows it in the status", async () => {
    const answer: RunAnswer = { ok: true, kind: "litestream", ran: false, started_at: "2026-11-05T12:00:00.000Z", finished_at: "2026-11-05T12:00:00.000Z", ops: null, scopes: [] };
    const gate = held(answer);
    const f = fixture({ run: gate.job });
    await f.post("/ops/scopes", { name: "acme" });
    const first = f.post("/ops/backup/run", {});
    await new Promise((resolve) => setImmediate(resolve));
    for (const [path, body] of [["/ops/backup/run", {}], ["/ops/backup/probe", {}], ["/ops/backup/verify", {}]] as const) {
      const response = await f.post(path, body);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "backup-running", running: "run" });
    }
    expect(OpsStatus.parse(await (await f.get("/ops/status")).json()).backup.running).toBe("run");
    gate.release();
    expect((await first).status).toBe(200);
    expect(OpsStatus.parse(await (await f.get("/ops/status")).json()).backup.running).toBeNull();
    expect((await f.post("/ops/backup/verify", {})).status).toBe(200);
  });

  it("releases the lock after a refusal and after an internal error", async () => {
    let calls = 0;
    const f = fixture({
      run: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new BackupRefused("backup-directory-invalid", "x")) : Promise.reject(new Error("boom"));
      },
    });
    expect((await f.post("/ops/backup/run", {})).status).toBe(409);
    expect((await f.post("/ops/backup/run", {})).status).toBe(500);
    expect((await json(await f.post("/ops/backup/run", {}))).error).toBe("internal");
  });
});

describe("POST /ops/backup/probe", () => {
  it("probes every created scope after a run and writes the export", async () => {
    const exportDir = realpathSync(tempDir("groundnote-export-"));
    const { f } = await backupFixture({ export_directory: exportDir });
    await f.post("/ops/backup/run", {});
    const response = await f.post("/ops/backup/probe", {});
    expect(response.status).toBe(200);
    const answer = ProbeAnswer.parse(await response.json());
    expect(answer.ok).toBe(true);
    expect(answer.scopes.map((s) => s.scope)).toEqual(["acme"]);
    expect(answer.scopes[0]?.export?.file.startsWith(join(exportDir, "acme"))).toBe(true);
  });

  it("names a restore that is refused as a 409, not a 500", async () => {
    const f = fixture({ probe: () => Promise.reject(new RestoreRefused("target-in-backup-dir", "x")) });
    const response = await f.post("/ops/backup/probe", {});
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "target-in-backup-dir", message: "x" });
    expect((await json(await f.get("/ops/status"))).backup).toMatchObject({ running: null });
  });

  it("answers scope-unknown, validation-failed and export-directory-invalid", async () => {
    const { f } = await backupFixture({ export_directory: "/nonexistent-groundnote-export" });
    expect(await json(await f.post("/ops/backup/probe", { scope: "beta" }))).toEqual({ error: "scope-unknown" });
    expect((await json(await f.post("/ops/backup/probe", { scope: "Not A Scope" }))).error).toBe("validation-failed");
    expect((await json(await f.post("/ops/backup/probe", { scopes: ["acme"] }))).error).toBe("validation-failed");
    const response = await f.post("/ops/backup/probe", { scope: "acme" });
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "export-directory-invalid", message: "/nonexistent-groundnote-export does not exist" });
  });
});

describe("GET /ops/status", () => {
  it("reports the service facts, the backup state and every configured scope in config order", async () => {
    const { f, directory } = await backupFixture();
    const before = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(before).toMatchObject({
      service: "groundnote",
      instance: "example",
      version: "0.0.0-test",
      started_at: "2026-11-05T11:00:00.000Z",
      now: "2026-11-05T12:00:00.000Z",
      data_dir: f.stores.dataDir,
      backup: { kind: "copy", directory, export_directory: null, running: null, ops_backup_at: null, last_run: null, last_probe: null },
    });
    expect(before.scopes.map((s) => [s.scope, s.created, s.locked, s.version_count])).toEqual([["acme", true, false, 5], ["beta", false, false, null]]);
    expect(before.usage).toEqual({ reranker_month_usd: 0, reranker_month_usd_by_grant: [], reranker_month_usd_agents: 0 });
    recordUsage(f.stores.ops, { now: FIXTURE_NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:1", calls: 2, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    const november = spentThisMonthUsd(f.stores.ops, FIXTURE_NOW, "Europe/Berlin");
    expect(november).toBeGreaterThan(0);
    // 2026-10-31T22:30Z is 23:30 CET, still October in the instance zone: not this month's spending
    recordUsage(f.stores.ops, { now: new Date("2026-10-31T22:30:00.000Z"), zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "service:1", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    expect(OpsStatus.parse(await (await f.get("/ops/status")).json()).usage).toEqual({ reranker_month_usd: november, reranker_month_usd_by_grant: [{ grant_id: "service:1", usd: november }], reranker_month_usd_agents: 0 });
    // an agent grant's spending counts for the instance and in the agents' sum, which names no grant (D435)
    recordUsage(f.stores.ops, { now: FIXTURE_NOW, zone: "Europe/Berlin", provider: "typesafe", model: "jev-1.14.0", scope: "acme", grantId: "agent:7", calls: 1, unmeteredCalls: 0, inputTokens: 1_000_000, outputTokens: 0 });
    const usage = OpsStatus.parse(await (await f.get("/ops/status")).json()).usage;
    expect(usage?.reranker_month_usd_agents).toBe(0.042);
    expect(usage?.reranker_month_usd).toBeCloseTo(november + 0.042, 12);

    await f.post("/ops/backup/run", {});
    await f.post("/ops/backup/probe", {});
    const after = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(after.backup).toMatchObject({
      ops_backup_at: "2026-11-05T12:00:00.000Z",
      last_run: { seq: 1, kind: "run", ok: true },
      last_probe: { seq: 2, kind: "probe", ok: true },
    });
    expect(after.scopes[0]).toMatchObject({
      scope: "acme", last_backup_at: "2026-11-05T12:00:00.000Z", probed_at: "2026-11-05T12:00:00.000Z", probe_ok: true,
      verified_at: null, verify_ok: null, exported_at: null, export_sha256: null,
    });
  });

  it.each(["cloudflare-access", "dev-token"] as const)("reports the service's auth mode as auth_mode in %s mode, for doctor's agent-grants (§5.4)", async (mode) => {
    const status = OpsStatus.parse(await (await fixture({ authMode: mode }).get("/ops/status")).json());
    expect(status.auth_mode).toBe(mode);
  });

  it("reports a locked scope with its reason", async () => {
    const { f } = await backupFixture();
    f.stores.scopes.close();
    f.stores.ops.raiseVersionCount("acme", 99);
    const status = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(status.scopes[0]).toMatchObject({ scope: "acme", created: true, locked: true, lock_reason: "versions-missing", version_count: 99 });
  });

  it("reports backup.directory and export_directory resolved like data_dir", async () => {
    const { stores } = richScope();
    const real = realpathSync(tempDir("groundnote-copy-"));
    const link = join(tempDir("groundnote-link-"), "copies");
    symlinkSync(real, link);
    const missingExport = join(real, "exports", "..", "not-yet");
    const f = fixture({ stores, backup: { kind: "copy", directory: link, deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30, export_directory: missingExport } });
    const status = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(status.backup).toMatchObject({ directory: real, export_directory: join(real, "not-yet") });
  });
});

describe("GET /ops/grants", () => {
  async function withGrants(): Promise<{ f: OpsFixture; token: string }> {
    const f = fixture();
    await f.post("/ops/scopes", { name: "acme" });
    await f.post("/ops/scopes", { name: "beta" });
    await f.post("/ops/grants", { kind: "person", email: "P@example.org", scopes: ["acme"], rights: ["read", "decide"] });
    const created = await json(await f.post("/ops/grants", { kind: "service", auth: "bearer", scopes: ["acme", "beta"], rights: ["read"], label: "feeder" }));
    await f.post("/ops/grants", { kind: "service", auth: "access-service", common_name: "cn.example", scopes: ["beta"], rights: ["propose"] });
    await f.post("/ops/grants/person:1/disable");
    return { f, token: String(created.token) };
  }

  it("lists active grants in seq order; a bearer grant shows only a fingerprint", async () => {
    const { f, token } = await withGrants();
    const response = await f.get("/ops/grants");
    expect(response.status).toBe(200);
    const text = await response.text();
    const hash = createHash("sha256").update(token).digest("hex");
    expect(text).not.toContain(token);
    expect(text).not.toContain(hash);
    const { grants } = GrantList.parse(JSON.parse(text));
    expect(grants).toEqual([
      {
        id: "service:2", kind: "service", auth: "bearer", identity: null, fingerprint: `sha256:${hash.slice(0, 12)}`,
        scopes: ["acme", "beta"], rights: ["read"], label: "feeder", active: true, created_at: "2026-11-05T12:00:00.000Z", disabled_at: null,
        expires_at: null, expired: false,
      },
      expect.objectContaining({ id: "service:3", auth: "access-service", identity: "cn.example", fingerprint: null }),
    ]);
  });

  it("shows an agent bearer grant by its fingerprint only, like a service bearer", () => {
    const hash = createHash("sha256").update("gna_example").digest("hex");
    const out = grantOut({
      id: "agent:4", kind: "agent", auth: "agent-bearer", identity: hash, scopes: ["acme"], rights: ["read"], label: null,
      active: true, createdAt: "2026-11-05T12:00:00.000Z", disabledAt: null, expiresAt: "2026-11-06T12:00:00.000Z",
    }, FIXTURE_NOW);
    expect(GrantList.parse({ grants: [out] }).grants[0]).toMatchObject({ kind: "agent", auth: "agent-bearer", identity: null, fingerprint: `sha256:${hash.slice(0, 12)}` });
    expect(JSON.stringify(out)).not.toContain(hash);
  });

  it("shows an access-agent grant by its common name, without a fingerprint, like an access service", () => {
    const out = grantOut({
      id: "agent:5", kind: "agent", auth: "access-agent", identity: "runner.example", scopes: ["acme"], rights: ["read"], label: null,
      active: true, createdAt: "2026-11-05T12:00:00.000Z", disabledAt: null, expiresAt: "2026-11-06T12:00:00.000Z",
    }, FIXTURE_NOW);
    expect(GrantList.parse({ grants: [out] }).grants[0]).toMatchObject({ kind: "agent", auth: "access-agent", identity: "runner.example", fingerprint: null });
  });

  it("marks an agent grant expired by the rule of the auth path, also when its expires_at cannot be read", () => {
    for (const expiresAt of ["not-a-date", "", null]) {
      const out = grantOut({
        id: "agent:6", kind: "agent", auth: "agent-bearer", identity: "a".repeat(64), scopes: ["acme"], rights: ["read"], label: null,
        active: true, createdAt: "2026-11-05T12:00:00.000Z", disabledAt: null, expiresAt,
      }, FIXTURE_NOW);
      expect(out.expired, String(expiresAt)).toBe(true);
    }
  });

  it("lists an agent grant with expires_at and marks it expired from that instant on, by the clock of the ops listener", async () => {
    let now = FIXTURE_NOW;
    const f = fixture({ now: () => now });
    await f.post("/ops/scopes", { name: "acme" });
    const created = await json(await f.post("/ops/grants", { kind: "agent", auth: "agent-bearer", scopes: ["acme"], expires_in_days: 1 }));
    const token = String(created.token);
    const hash = createHash("sha256").update(token).digest("hex");
    const listed = async (): Promise<{ text: string; grant: GrantOut | undefined }> => {
      const text = await (await f.get("/ops/grants")).text();
      return { text, grant: GrantList.parse(JSON.parse(text)).grants[0] };
    };
    const before = await listed();
    expect(before.grant).toMatchObject({ id: "agent:1", auth: "agent-bearer", identity: null, fingerprint: `sha256:${hash.slice(0, 12)}`, expires_at: "2026-11-06T12:00:00.000Z", expired: false });
    expect(before.text).not.toContain(token);
    expect(before.text).not.toContain(hash);
    now = new Date("2026-11-06T11:59:59.999Z");
    expect((await listed()).grant?.expired).toBe(false);
    now = new Date("2026-11-06T12:00:00.000Z");
    expect((await listed()).grant).toMatchObject({ active: true, expired: true });
  });

  it("includes disabled grants with all=true and filters by scope", async () => {
    const { f } = await withGrants();
    const ids = async (query: string): Promise<string[]> =>
      GrantList.parse(await (await f.get(`/ops/grants${query}`)).json()).grants.map((g) => g.id);
    expect(await ids("?all=true")).toEqual(["person:1", "service:2", "service:3"]);
    expect(await ids("?scope=acme&all=true")).toEqual(["person:1", "service:2"]);
    expect(await ids("?scope=beta")).toEqual(["service:2", "service:3"]);
    expect(await ids("?all=false&scope=acme")).toEqual(["service:2"]);
    const person = GrantList.parse(await (await f.get("/ops/grants?all=true")).json()).grants[0];
    expect(person).toMatchObject({ identity: "p@example.org", fingerprint: null, active: false, disabled_at: "2026-11-05T12:00:00.000Z" });
  });

  it.each(["?all=yes", "?scope=Not", "?limit=3"])("answers validation-failed for %s", async (query) => {
    const f = fixture();
    const response = await f.get(`/ops/grants${query}`);
    expect(response.status).toBe(400);
    expect((await json(response)).error).toBe("validation-failed");
  });
});
