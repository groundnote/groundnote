import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backupNightly, backupProbe, backupRun, DEADMAN_TIMEOUT_MS, type BackupCalls, type DeadmanPing } from "../../src/ops/cli-backup-run.js";
import { CommandError, CommandUsageError, type CommandIo } from "../../src/ops/cli-io.js";
import { validConfig } from "../support/config.js";

const AT = "2026-11-05T02:30:00.000Z";
const SECRET_PATH = "/ping/0b1c2d3e-secret-uuid";

const RUN_OK = {
  ok: true,
  kind: "copy",
  ran: true,
  started_at: AT,
  finished_at: AT,
  ops: { ok: true, file: "/b/ops.sqlite", bytes: 10 },
  scopes: [{ scope: "acme", ok: true, file: "/b/scopes/acme.sqlite", bytes: 20 }],
};
const RUN_FAILED = { ...RUN_OK, ok: false, scopes: [{ scope: "acme", ok: false, file: "/b/scopes/acme.sqlite", bytes: null, detail: "scope-locked" }] };
const PROBE_OK = {
  ok: true,
  kind: "copy",
  checked_at: AT,
  ops: { ok: true, checks: [{ check: "integrity", ok: true }], key_id: "k0123456789ab" },
  scopes: [{ scope: "acme", ok: true, checks: [{ check: "pair-consistent", ok: true }], exceptions: [], export: null }],
};
const PROBE_FAILED = { ...PROBE_OK, ok: false, scopes: [{ ...PROBE_OK.scopes[0], ok: false, checks: [{ check: "export-hashes", ok: false, detail: "1 differs" }] }] };

interface Harness {
  io: CommandIo;
  out: string[];
  err: string[];
  pings: { url: string; timeout: number }[];
  calls: string[];
}

function harness(deadmanUrl = `https://hc.example.org${SECRET_PATH}`): Harness {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-nightly-"));
  const backup = { kind: "litestream", target: "s3://bucket/groundnote", prefix: "example", deadman_url: deadmanUrl, retention_days: 30, max_plain_bytes: 2 ** 30 };
  writeFileSync(join(dir, "groundnote.json"), JSON.stringify({ ...validConfig(), backup }));
  const out: string[] = [];
  const err: string[] = [];
  const io: CommandIo = {
    env: { GROUNDNOTE_CONFIG: join(dir, "groundnote.json") },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: () => Promise.reject(new Error("no fetch in this test")),
    runner: () => ({ status: 127, stderr: "" }),
    cwd: dir,
    home: dir,
    stdin: { isTTY: false, readAll: () => Promise.resolve(""), readSecret: () => Promise.resolve(""), readLine: () => Promise.resolve("") },
  };
  return { io, out, err, pings: [], calls: [] };
}

function calls(h: Harness, run: () => Promise<unknown>, probe: () => Promise<unknown>, ping: DeadmanPing = () => Promise.resolve(200)): BackupCalls & { ping: DeadmanPing } {
  return {
    run: () => (h.calls.push("run"), run()),
    probe: (body) => (h.calls.push(`probe ${JSON.stringify(body)}`), probe()),
    ping: (url, timeout) => (h.pings.push({ url, timeout }), ping(url, timeout)),
  };
}

const json = (h: Harness): unknown => JSON.parse(h.out.join(""));

describe("backup run / probe", () => {
  it("run: exit 0 on success, 1 on a failed copy; --json prints the answer on one line", async () => {
    const h = harness();
    expect(await backupRun(["--json"], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_OK)))).toBe(0);
    expect(h.out).toHaveLength(1);
    expect(json(h)).toEqual(RUN_OK);
    const f = harness();
    expect(await backupRun([], f.io, calls(f, () => Promise.resolve(RUN_FAILED), () => Promise.resolve(PROBE_OK)))).toBe(1);
    expect(f.out).toEqual([]);
    expect(f.err.join("")).toContain("FAILED acme → /b/scopes/acme.sqlite: scope-locked");
  });

  it("run: Litestream has nothing to copy and exits 0", async () => {
    const h = harness();
    const answer = { ok: true, kind: "litestream", ran: false, started_at: AT, finished_at: AT, message: "Litestream replicates continuously; nothing to copy", ops: null, scopes: [] };
    expect(await backupRun([], h.io, calls(h, () => Promise.resolve(answer), () => Promise.resolve(PROBE_OK)))).toBe(0);
    expect(h.err.join("")).toContain("nothing to copy");
  });

  it("probe: passes --scope, exit 3 on a failed check, unknown shapes and bad flags are refused", async () => {
    const h = harness();
    expect(await backupProbe(["--scope", "acme"], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_FAILED)))).toBe(3);
    expect(h.calls).toEqual(['probe {"scope":"acme"}']);
    expect(h.err.join("")).toContain("FAILED export-hashes: 1 differs");
    await expect(backupProbe(["--scope", "Bad Name"], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_OK)))).rejects.toBeInstanceOf(CommandUsageError);
    await expect(backupProbe([], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve({ ok: true })))).rejects.toMatchObject({ code: "unexpected-response" });
    await expect(backupRun(["extra"], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_OK)))).rejects.toBeInstanceOf(CommandUsageError);
  });
});

describe("backup nightly", () => {
  it("pings only after run and probe passed, with the 10 s timeout, and prints the url's host only", async () => {
    const h = harness();
    expect(await backupNightly(["--json"], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_OK)))).toBe(0);
    expect(h.calls).toEqual(["run", "probe {}"]);
    expect(h.pings).toEqual([{ url: `https://hc.example.org${SECRET_PATH}`, timeout: DEADMAN_TIMEOUT_MS }]);
    expect(h.out).toHaveLength(1);
    expect(json(h)).toEqual({ ok: true, run: RUN_OK, probe: PROBE_OK, deadman: "sent" });
    const human = harness();
    expect(await backupNightly([], human.io, calls(human, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_OK)))).toBe(0);
    expect(human.out).toEqual([]);
    expect(human.err.join("")).toContain("dead-man ping to hc.example.org: sent");
    expect(human.err.join("")).not.toContain(SECRET_PATH);
  });

  it("a failed run skips probe and ping (exit 1)", async () => {
    const h = harness();
    expect(await backupNightly(["--json"], h.io, calls(h, () => Promise.resolve(RUN_FAILED), () => Promise.resolve(PROBE_OK)))).toBe(1);
    expect(h.calls).toEqual(["run"]);
    expect(h.pings).toEqual([]);
    expect(json(h)).toEqual({ ok: false, run: RUN_FAILED, probe: null, deadman: "not-sent" });
  });

  it("a failed probe sends no ping (exit 3); an unreachable probe is exit 1", async () => {
    const h = harness();
    expect(await backupNightly(["--json"], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_FAILED)))).toBe(3);
    expect(h.pings).toEqual([]);
    expect(json(h)).toMatchObject({ ok: false, deadman: "not-sent" });
    const busy = harness();
    const refused = calls(busy, () => Promise.resolve(RUN_OK), () => Promise.reject(new CommandError("backup-running", "a backup job is running")));
    expect(await backupNightly(["--json"], busy.io, refused)).toBe(1);
    expect(busy.pings).toEqual([]);
    expect(busy.err.join("")).toContain("backup-running: a backup job is running");
    expect(json(busy)).toEqual({ ok: false, run: RUN_OK, probe: null, deadman: "not-sent" });
  });

  it("a failed ping is deadman-failed (exit 1) without echoing the url", async () => {
    for (const ping of [() => Promise.resolve(503), () => Promise.reject(new TypeError(`fetch failed: redirect to https://hc.example.org${SECRET_PATH}`))]) {
      const h = harness();
      expect(await backupNightly(["--json"], h.io, calls(h, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_OK), ping))).toBe(1);
      expect(json(h)).toMatchObject({ ok: false, deadman: "failed" });
      expect(h.err.join("")).toMatch(/^deadman-failed: hc\.example\.org/m);
      expect(h.err.join("") + h.out.join("")).not.toContain(SECRET_PATH);
    }
  });

  it("a run that cannot reach the service throws its error; a non-https dead-man url is refused before the run", async () => {
    const h = harness();
    await expect(backupNightly([], h.io, calls(h, () => Promise.reject(new CommandError("ops-unreachable", "no ops listener")), () => Promise.resolve(PROBE_OK)))).rejects.toMatchObject({ code: "ops-unreachable" });
    expect(h.pings).toEqual([]);
    const plain = harness("http://hc.example.org/ping/x");
    await expect(backupNightly([], plain.io, calls(plain, () => Promise.resolve(RUN_OK), () => Promise.resolve(PROBE_OK)))).rejects.toMatchObject({ code: "deadman-url-invalid" });
    expect(plain.calls).toEqual([]);
  });
});
