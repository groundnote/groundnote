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

  it.each([[["grant", "add", "--kind", "person"]], [["grant", "disable", "person:1"]], [["grant"]]])("exits 2 for the renamed %j", async (argv) => {
    const run = await cli(argv);
    expect(run).toMatchObject({ code: 2, stdout: "" });
    expect(run.stderr).toMatch(/^renamed: use groundnote grants …\n/);
  });

  it("delegates serve", async () => {
    expect(await cli(["serve"])).toMatchObject({ code: 0, served: true });
  });
});
