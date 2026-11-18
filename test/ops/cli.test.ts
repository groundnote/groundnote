import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startOpsListener, type OpsListener } from "../../src/ops/app.js";
import { runCli } from "../../src/ops/cli-run.js";
import { closeStores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";
import { randomSecret } from "../support/secrets.js";

let f: OpsFixture;
let listener: OpsListener;

beforeEach(async () => {
  f = opsFixture();
  listener = await startOpsListener(f.app, join(f.stores.dataDir, "ops.sock"));
});

afterEach(async () => {
  await listener.close();
  closeStores(f.stores);
});

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  served: boolean;
}

async function cli(argv: string[], env: Record<string, string> = {}): Promise<Run> {
  const run: Run = { code: -1, stdout: "", stderr: "", served: false };
  run.code = await runCli(argv, {
    env: { GROUNDNOTE_DATA_DIR: f.stores.dataDir, GROUNDNOTE_OPS_TOKEN: f.token, ...env },
    stdout: (t) => {
      run.stdout += t;
    },
    stderr: (t) => {
      run.stderr += t;
    },
    serve: () => {
      run.served = true;
      return Promise.resolve();
    },
  });
  return run;
}

describe("groundnote CLI", () => {
  it("creates a scope and reports scope-exists on the second call", async () => {
    expect(await cli(["scope", "create", "acme"])).toMatchObject({ code: 0, stdout: "" });
    const again = await cli(["scope", "create", "acme"]);
    expect(again).toMatchObject({ code: 1, stdout: "", stderr: "scope-exists: HTTP 409\n" });
    expect((await cli(["scope", "create", "gamma"])).stderr).toMatch(/^scope-not-configured: /);
    const json = await cli(["scope", "create", "acme", "--json"]);
    expect(json).toMatchObject({ code: 1, stdout: '{"error":"scope-exists"}\n' });
  });

  it("adds a person grant and prints nothing to stdout", async () => {
    await cli(["scope", "create", "acme"]);
    await cli(["scope", "create", "beta"]);
    const run = await cli(["grants", "add", "--kind", "person", "--email", "p@example.org", "--scope", "acme", "--scope", "beta", "--rights", "read,propose,decide"]);
    expect(run).toMatchObject({ code: 0, stdout: "", stderr: "created grant person:1\n" });
    expect(JSON.stringify(f.stores.ops.getGrant("person:1"))).toContain("p@example.org");
    expect(f.stores.ops.getGrant("person:1")).toMatchObject({ scopes: ["acme", "beta"], rights: ["read", "propose", "decide"] });
  });

  it("prints a service bearer once, alone on stdout", async () => {
    await cli(["scope", "create", "acme"]);
    const run = await cli(["grants", "add", "--kind", "service", "--scope", "acme", "--rights", "read,propose", "--label", "feeder"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/^gn_[A-Za-z0-9_-]{43}\n$/);
    expect(run.stderr).not.toContain(run.stdout.trim());
    expect(f.stores.ops.getGrant("service:1")?.label).toBe("feeder");
  });

  it("adds an Access service grant without a token", async () => {
    await cli(["scope", "create", "acme"]);
    const run = await cli(["grants", "add", "--kind", "service", "--access-common-name", "abc.access", "--scope", "acme", "--rights", "read"]);
    expect(run).toMatchObject({ code: 0, stdout: "" });
    expect(f.stores.ops.getGrant("service:1")?.auth).toBe("access-service");
  });

  it("reports validation-failed for decide on a service and scope-unknown", async () => {
    await cli(["scope", "create", "acme"]);
    expect((await cli(["grants", "add", "--kind", "service", "--scope", "acme", "--rights", "decide"])).stderr).toMatch(/^validation-failed: /);
    const unknown = await cli(["grants", "add", "--kind", "person", "--email", "p@example.org", "--scope", "beta", "--rights", "read"]);
    expect(unknown).toMatchObject({ code: 1, stderr: expect.stringMatching(/^scope-unknown: /) as unknown });
  });

  it("disables a grant; unknown ids fail", async () => {
    await cli(["scope", "create", "acme"]);
    await cli(["grants", "add", "--kind", "person", "--email", "p@example.org", "--scope", "acme", "--rights", "read"]);
    expect(await cli(["grants", "disable", "person:1"])).toMatchObject({ code: 0, stdout: "" });
    expect(f.stores.ops.getGrant("person:1")?.active).toBe(false);
    expect(await cli(["grants", "disable", "person:9"])).toMatchObject({ code: 1, stderr: "not-found: HTTP 404\n" });
  });

  it("fails with unauthorized for a wrong token", async () => {
    const run = await cli(["scope", "create", "acme"], { GROUNDNOTE_OPS_TOKEN: randomSecret() });
    expect(run).toMatchObject({ code: 1, stderr: "unauthorized: HTTP 401\n" });
  });

  it("refuses to run without an ops token and never echoes it", async () => {
    const short = "s".repeat(10);
    const missing = await cli(["scope", "create", "acme"], { GROUNDNOTE_OPS_TOKEN: "" });
    expect(missing).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/^secret-missing: GROUNDNOTE_OPS_TOKEN/) as unknown });
    const tooShort = await cli(["scope", "create", "acme"], { GROUNDNOTE_OPS_TOKEN: short });
    expect(tooShort).toMatchObject({ code: 1, stderr: expect.stringMatching(/^secret-too-short: /) as unknown });
    expect(tooShort.stderr).not.toContain(short);
  });

  it("reports an unreachable listener", async () => {
    await listener.close();
    const run = await cli(["scope", "create", "acme"]);
    expect(run).toMatchObject({ code: 1, stderr: expect.stringContaining("ops-unreachable") as unknown });
    listener = await startOpsListener(f.app, join(f.stores.dataDir, "ops.sock"));
  });

  it("never sends the token to a file that is not a socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "groundnote-cli-"));
    writeFileSync(join(dir, "ops.sock"), "");
    const run = await cli(["scope", "create", "acme"], { GROUNDNOTE_DATA_DIR: dir });
    expect(run).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("ops-socket-untrusted") as unknown });
  });

  it("reports a missing socket or data dir as unreachable, never as a pass", async () => {
    const empty = mkdtempSync(join(tmpdir(), "groundnote-cli-"));
    const missing = await cli(["scope", "create", "acme"], { GROUNDNOTE_DATA_DIR: empty });
    expect(missing).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/^ops-unreachable: no ops listener at .*ops\.sock\n$/) as unknown });
    const noDir = await cli(["scope", "create", "acme"], { GROUNDNOTE_DATA_DIR: join(empty, "nope") });
    expect(noDir).toMatchObject({ code: 1, stderr: expect.stringContaining("ops-unreachable") as unknown });
  });

  it("refuses a data dir that is a symlink", async () => {
    const link = join(mkdtempSync(join(tmpdir(), "groundnote-cli-")), "data");
    symlinkSync(f.stores.dataDir, link);
    const run = await cli(["scope", "create", "acme"], { GROUNDNOTE_DATA_DIR: link });
    expect(run).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("ops-socket-untrusted: data directory") as unknown });
  });

  it.each([0o750, 0o705, 0o755])("refuses a data dir with mode %o", async (mode) => {
    chmodSync(f.stores.dataDir, mode);
    try {
      const run = await cli(["scope", "create", "acme"]);
      expect(run).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("mode 0700") as unknown });
    } finally {
      chmodSync(f.stores.dataDir, 0o700);
    }
  });

  it("refuses an ops.sock that is a symlink to the real socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "groundnote-cli-"));
    symlinkSync(join(f.stores.dataDir, "ops.sock"), join(dir, "ops.sock"));
    const run = await cli(["scope", "create", "acme"], { GROUNDNOTE_DATA_DIR: dir });
    expect(run).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("ops-socket-untrusted") as unknown });
    expect(f.stores.scopes.exists("acme")).toBe(false);
  });

  it("refuses the removed GROUNDNOTE_OPS_PORT", async () => {
    const run = await cli(["scope", "create", "acme"], { GROUNDNOTE_OPS_PORT: "8795" });
    expect(run).toMatchObject({ code: 1, stderr: expect.stringMatching(/^invalid-env: unset GROUNDNOTE_OPS_PORT/) as unknown });
  });

  it("names a data dir whose ops.sock exceeds sun_path instead of failing with EINVAL; the token is not sent", async () => {
    const long = join(mkdtempSync(join(tmpdir(), "groundnote-cli-")), "d".repeat(120));
    const run = await cli(["scope", "create", "acme"], { GROUNDNOTE_DATA_DIR: long });
    expect(run).toMatchObject({ code: 1, stdout: "" });
    expect(run.stderr).toMatch(/^ops-socket-path-too-long: .*ops\.sock is \d+ bytes with the terminating null byte, over the 10[48]-byte Unix socket limit on \w+; choose a shorter GROUNDNOTE_DATA_DIR\n$/);
    expect(run.stderr).not.toContain("EINVAL");
    expect(f.stores.scopes.exists("acme")).toBe(false);
  });

  it.each([
    [[]],
    [["scope"]],
    [["scope", "create"]],
    [["grants", "add", "--kind", "robot", "--scope", "acme", "--rights", "read"]],
    [["grants", "add", "--kind", "person", "--scope", "acme", "--rights", "read"]],
    [["grants", "add", "--kind", "person", "--email", "p@example.org", "--scope", "acme"]],
    [["grants", "add", "--kind", "person", "--email", "p@example.org", "--bogus"]],
    [["grants", "disable"]],
  ])("prints usage and exits 2 for %j", async (argv) => {
    const run = await cli(argv);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("usage:");
  });

  it.each([[["help"]], [["--help"]]])("prints usage and exits 0 for %j", async (argv) => {
    const run = await cli(argv);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("usage:");
  });

  it("exits 2 for an unknown command", async () => {
    const run = await cli(["bogus"]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("unknown command");
  });

  it("lists grants with a fingerprint for bearers, never a token; --all shows disabled ones", async () => {
    await cli(["scope", "create", "acme"]);
    await cli(["scope", "create", "beta"]);
    const bearer = await cli(["grants", "add", "--kind", "service", "--scope", "acme", "--rights", "propose", "--label", "feeder"]);
    const token = bearer.stdout.trim();
    await cli(["grants", "add", "--kind", "person", "--email", "p@example.org", "--scope", "beta", "--rights", "read"]);
    await cli(["grants", "disable", "person:2"]);
    const list = await cli(["grants", "list"]);
    expect(list).toMatchObject({ code: 0, stdout: "" });
    expect(list.stderr).toMatch(/^active {3}service:1 bearer sha256:[0-9a-f]{12} scopes=acme rights=propose "feeder" since /);
    expect(list.stderr).not.toContain("person:2");
    const all = await cli(["grants", "list", "--all", "--json"]);
    const parsed = JSON.parse(all.stdout) as { grants: { id: string; active: boolean }[] };
    expect(parsed.grants.map((g) => [g.id, g.active])).toEqual([["service:1", true], ["person:2", false]]);
    const scoped = JSON.parse((await cli(["grants", "list", "--scope", "beta", "--all", "--json"])).stdout) as { grants: unknown[] };
    expect(scoped.grants).toHaveLength(1);
    expect([list, all].map((r) => r.stdout + r.stderr).join("")).not.toContain(token);
    expect(await cli(["grants", "list", "--scope", "Not A Scope"])).toMatchObject({ code: 2, stdout: "" });
  });

  it("prints {id, token} once under --json for a new bearer", async () => {
    await cli(["scope", "create", "acme"]);
    const run = await cli(["grants", "add", "--kind", "service", "--scope", "acme", "--rights", "read", "--json"]);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ id: "service:1", token: expect.stringMatching(/^gn_/) as unknown });
    expect(run.stderr).toBe("");
  });

  it("prints a gna_ agent bearer once, alone on stdout, and its expiry on stderr", async () => {
    await cli(["scope", "create", "acme"]);
    const run = await cli(["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "30", "--label", "nightly"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/^gna_[A-Za-z0-9_-]{43}\n$/);
    expect(run.stderr).toBe("created grant agent:1, expires 2026-12-05T12:00:00.000Z\n");
    expect(f.stores.ops.getGrant("agent:1")).toMatchObject({ auth: "agent-bearer", rights: ["read"], label: "nightly", expiresAt: "2026-12-05T12:00:00.000Z" });
  });

  it("prints {id, token, expires_at} once under --json for an agent bearer; an access agent has no token", async () => {
    await cli(["scope", "create", "acme"]);
    const bearer = await cli(["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "1", "--json"]);
    expect(bearer).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(bearer.stdout)).toEqual({ id: "agent:1", token: expect.stringMatching(/^gna_[A-Za-z0-9_-]{43}$/) as unknown, expires_at: "2026-11-06T12:00:00.000Z" });
    const access = await cli(["grants", "add", "--kind", "agent", "--access-common-name", "runner.access", "--scope", "acme", "--expires-in", "90"]);
    expect(access).toMatchObject({ code: 0, stdout: "", stderr: "created grant agent:2, expires 2027-02-03T12:00:00.000Z\n" });
    expect(f.stores.ops.getGrant("agent:2")).toMatchObject({ auth: "access-agent", identity: "runner.access" });
  });

  it.each([
    [["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "7", "--rights", "read"]],
    // Agents ask, a person releases (16.15 5e, decided by the coordinator, 2026-11-18).
    [["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "7", "--rights", "sealed-release-mcp"]],
    [["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "0"]],
    [["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "91"]],
    [["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "1.5"]],
    [["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "7d"]],
    [["grants", "add", "--kind", "agent", "--scope", "acme"]],
    [["grants", "add", "--kind", "agent", "--email", "p@example.org", "--scope", "acme", "--expires-in", "7"]],
    [["grants", "add", "--kind", "service", "--scope", "acme", "--rights", "read", "--expires-in", "7"]],
  ])("exits 2 for %j before any request", async (argv) => {
    await cli(["scope", "create", "acme"]);
    const run = await cli(argv);
    expect(run).toMatchObject({ code: 2, stdout: "" });
    expect(run.stderr).toContain("usage:");
    expect(f.stores.ops.listGrants({ all: true })).toEqual([]);
  });

  it("names a mistyped --kind before an --expires-in that only agents take", async () => {
    const run = await cli(["grants", "add", "--kind", "agnet", "--scope", "acme", "--expires-in", "7"]);
    expect(run).toMatchObject({ code: 2, stdout: "" });
    expect(run.stderr).toContain("--kind must be person, service or agent");
  });

  it("lists agent grants with fingerprint and expiry, never the token or its hash, and disables agent:<n>", async () => {
    await cli(["scope", "create", "acme"]);
    const token = (await cli(["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "2"])).stdout.trim();
    await cli(["grants", "add", "--kind", "agent", "--access-common-name", "runner.access", "--scope", "acme", "--expires-in", "3"]);
    const hash = createHash("sha256").update(token).digest("hex");
    const list = await cli(["grants", "list"]);
    expect(list).toMatchObject({ code: 0, stdout: "" });
    expect(list.stderr).toBe(
      `active   agent:1 agent-bearer sha256:${hash.slice(0, 12)} scopes=acme rights=read since 2026-11-05T12:00:00.000Z expires 2026-11-07T12:00:00.000Z\n` +
        "active   agent:2 access-agent runner.access scopes=acme rights=read since 2026-11-05T12:00:00.000Z expires 2026-11-08T12:00:00.000Z\n",
    );
    const json = await cli(["grants", "list", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ grants: [{ id: "agent:1", expires_at: "2026-11-07T12:00:00.000Z", expired: false }, { id: "agent:2", expired: false }] });
    expect([list, json].map((r) => r.stdout + r.stderr).join("")).not.toContain(token);
    expect(json.stdout).not.toContain(hash);
    expect(await cli(["grants", "disable", "agent:1"])).toMatchObject({ code: 0, stdout: "", stderr: "disabled grant agent:1\n" });
    expect((await cli(["grants", "list", "--all"])).stderr).toMatch(/^disabled agent:1 agent-bearer sha256:[0-9a-f]{12} .* – disabled 2026-11-05T12:00:00\.000Z expires 2026-11-07T12:00:00\.000Z\n/);
  });

  it("marks an expired agent grant in the listing by the clock of the ops listener", async () => {
    await listener.close();
    closeStores(f.stores);
    f = opsFixture({ now: () => new Date("2026-11-08T00:00:00.000Z") });
    listener = await startOpsListener(f.app, join(f.stores.dataDir, "ops.sock"));
    await cli(["scope", "create", "acme"]);
    await cli(["grants", "add", "--kind", "agent", "--access-common-name", "runner.access", "--scope", "acme", "--expires-in", "1"]);
    const list = await cli(["grants", "list"]);
    expect(list.stderr).toBe("active   agent:1 access-agent runner.access scopes=acme rights=read since 2026-11-05T12:00:00.000Z expired 2026-11-06T12:00:00.000Z\n");
    expect(JSON.parse((await cli(["grants", "list", "--json"])).stdout)).toMatchObject({ grants: [{ id: "agent:1", active: true, expired: true }] });
  });

  it("exits 1 with agent-bearer-needs-dev-token in cloudflare-access mode and prints no token; an access agent still works", async () => {
    await listener.close();
    closeStores(f.stores);
    f = opsFixture({ authMode: "cloudflare-access" });
    listener = await startOpsListener(f.app, join(f.stores.dataDir, "ops.sock"));
    await cli(["scope", "create", "acme"]);
    const run = await cli(["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "7"]);
    expect(run).toMatchObject({ code: 1, stdout: "" });
    expect(run.stderr).toMatch(/^agent-bearer-needs-dev-token: /);
    const json = await cli(["grants", "add", "--kind", "agent", "--scope", "acme", "--expires-in", "7", "--json"]);
    expect(json).toMatchObject({ code: 1, stdout: '{"error":"agent-bearer-needs-dev-token"}\n' });
    expect(f.stores.ops.listGrants({ all: true })).toEqual([]);
    const access = await cli(["grants", "add", "--kind", "agent", "--access-common-name", "runner.access", "--scope", "acme", "--expires-in", "7"]);
    expect(access).toMatchObject({ code: 0, stdout: "", stderr: "created grant agent:1, expires 2026-11-12T12:00:00.000Z\n" });
  });

  it.each([[["grant", "add", "--kind", "person"]], [["grant", "disable", "person:1"]], [["grant"]]])("exits 2 for the renamed %j", async (argv) => {
    const run = await cli(argv);
    expect(run).toMatchObject({ code: 2, stdout: "" });
    expect(run.stderr).toMatch(/^renamed: use groundnote grants …\n/);
  });

  it("delegates serve", async () => {
    expect(await cli(["serve"])).toMatchObject({ code: 0, served: true });
  });
});
