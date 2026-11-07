import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { UNAUTHORIZED_REMEDY } from "../../src/http/errors.js";
import { HELP } from "../../src/ops/cli-help.js";
import { deadmanPing } from "../../src/ops/cli-http.js";
import type { OpsReply } from "../../src/ops/cli-io.js";
import { runCli } from "../../src/ops/cli-run.js";
import { DoctorReport } from "../../src/ops/schemas.js";
import { validConfig } from "../support/config.js";
import { leaks, run, stdinOf, TOKEN, URL_BASE } from "./support/cli-harness.js";

const AT = "2026-11-05T02:30:00.000Z";
const RUN_OK = { ok: true, kind: "copy", ran: true, started_at: AT, finished_at: AT, ops: { ok: true, file: "/b/ops.sqlite", bytes: 10 }, scopes: [] };
const PROBE_OK = { ok: true, kind: "copy", checked_at: AT, ops: { ok: true, checks: [{ check: "integrity", ok: true }], key_id: "k0123456789ab" }, scopes: [] };
const DEADMAN = "https://hc.example.org/ping/0b1c2d3e-secret-uuid";

interface Fetched {
  url: string;
  init: RequestInit | undefined;
}

interface Wired {
  code: number;
  out: string;
  err: string;
  ops: string[];
  fetched: Fetched[];
}

/** Runs the CLI with an ops caller that answers by `METHOD path` and a fetch that records each request. */
async function wired(argv: string[], answers: Readonly<Record<string, unknown>>, env: Record<string, string> = {}): Promise<Wired> {
  const dir = mkdtempSync(join(tmpdir(), "groundnote-wiring-"));
  const backup = { kind: "litestream", target: "s3://bucket/groundnote", prefix: "example", deadman_url: DEADMAN, retention_days: 30, max_plain_bytes: 2 ** 30 };
  writeFileSync(join(dir, "groundnote.json"), JSON.stringify({ ...validConfig(), backup }));
  const result: Wired = { code: -1, out: "", err: "", ops: [], fetched: [] };
  result.code = await runCli(argv, {
    env: { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_TOKEN: TOKEN, GROUNDNOTE_CONFIG: join(dir, "groundnote.json"), ...env },
    stdout: (t) => {
      result.out += t;
    },
    stderr: (t) => {
      result.err += t;
    },
    serve: () => Promise.resolve(),
    fetch: (input, init) => {
      result.fetched.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init });
      return Promise.resolve(Response.json({ service: "groundnote", version: "0.1.0" }));
    },
    cwd: dir,
    home: dir,
    stdin: stdinOf(""),
    ops: (method, path, body) => {
      result.ops.push(`${method} ${path} ${JSON.stringify(body)}`);
      const answer = answers[`${method} ${path}`];
      return Promise.resolve<OpsReply>(answer === undefined ? { status: 404, body: { error: "not-found" } } : { status: 200, body: answer });
    },
  });
  return result;
}

describe("backup run, probe, nightly through the route table", () => {
  it("backup run posts {} to /ops/backup/run and prints the answer under --json", async () => {
    const r = await wired(["backup", "run", "--json"], { "POST /ops/backup/run": RUN_OK });
    expect(r).toMatchObject({ code: 0, ops: ["POST /ops/backup/run {}"], fetched: [] });
    expect(JSON.parse(r.out)).toEqual(RUN_OK);
  });

  it("backup probe posts the scope to /ops/backup/probe", async () => {
    const r = await wired(["backup", "probe", "--scope", "acme"], { "POST /ops/backup/probe": PROBE_OK });
    expect(r).toMatchObject({ code: 0, out: "", ops: ['POST /ops/backup/probe {"scope":"acme"}'] });
  });

  it("backup reseeded posts the scope to /ops/backup/reseeded and needs --scope", async () => {
    const r = await wired(["backup", "reseeded", "--scope", "acme"], { "POST /ops/backup/reseeded": { scope: "acme", purged: 2 } });
    expect(r).toMatchObject({ code: 0, out: "", ops: ['POST /ops/backup/reseeded {"scope":"acme"}'] });
    expect(r.err).toContain("2 tombstones purged");
    expect((await wired(["backup", "reseeded"], {})).code).toBe(2);
  });

  it("backup nightly runs, probes, then pings the dead-man url once without any credential", async () => {
    const r = await wired(["backup", "nightly", "--json"], { "POST /ops/backup/run": RUN_OK, "POST /ops/backup/probe": PROBE_OK });
    expect(r.code).toBe(0);
    expect(r.ops).toEqual(["POST /ops/backup/run {}", "POST /ops/backup/probe {}"]);
    expect(r.fetched.map((f) => f.url)).toEqual([DEADMAN]);
    const init = r.fetched[0]?.init;
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect(init?.headers).toBeUndefined();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, deadman: "sent" });
    expect(leaks({ ...r, calls: [] }, TOKEN)).toBe(false);
  });

  it("backup nightly sends no ping when the run fails", async () => {
    const r = await wired(["backup", "nightly"], { "POST /ops/backup/run": { ...RUN_OK, ok: false } });
    expect(r).toMatchObject({ code: 1, fetched: [], ops: ["POST /ops/backup/run {}"] });
  });
});

describe("doctor", () => {
  it("asks GET /health without and GET /v1/status with the api credential and prints one DoctorReport under --json", async () => {
    const r = await wired(["doctor", "--json"], {});
    expect([0, 3]).toContain(r.code);
    expect(DoctorReport.safeParse(JSON.parse(r.out)).success).toBe(true);
    expect(r.fetched.map((f) => f.url)).toEqual([`${URL_BASE}/health`, `${URL_BASE}/v1/status`]);
    const [health, status] = r.fetched;
    expect(health?.init).toMatchObject({ method: "GET", redirect: "error", headers: {} });
    expect(JSON.stringify(health?.init)).not.toContain(TOKEN);
    expect(status?.init).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(leaks({ ...r, calls: [] }, TOKEN)).toBe(false);
  });
});

describe("deadmanPing", () => {
  it("returns the status of one GET without headers and with redirect error", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const ping = deadmanPing({ fetch: (_url, init) => (seen.push(init), Promise.resolve(new Response("ok", { status: 202 }))) });
    expect(await ping(DEADMAN, 1000)).toBe(202);
    expect(seen[0]).toMatchObject({ method: "GET", redirect: "error" });
    expect(seen[0]?.headers).toBeUndefined();
  });

  it("rejects with a TimeoutError when no answer comes in time", async () => {
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      });
    await expect(deadmanPing({ fetch: hanging })(DEADMAN, 10)).rejects.toMatchObject({ name: "TimeoutError" });
  });
});

describe("overview help and --version", () => {
  it.each([[["help"]], [["--help"]], [["-h"]]])("%j lists every command with one line and examples, exit 0", async (argv) => {
    const r = await run(argv);
    expect(r).toMatchObject({ code: 0, out: "" });
    expect(r.err).toMatch(/^usage: groundnote <command>/);
    for (const name of Object.keys(HELP)) expect(r.err, name).toMatch(new RegExp(`^ {2}${name} +\\S`, "m"));
    expect(r.err).toMatch(/^ {2}backup nightly +Runs backup run, then backup probe, then one GET to backup\.deadman_url, only if both succeeded; for the daily timer\.$/m);
    expect(r.err).toContain("examples:\n  groundnote search");
    expect(r.err).toContain("exit codes: 0 ok, 1 error");
  });

  it.each([[["--version"]], [["-V"]], [["--version", "--json"]]])("%j prints the same as version", async (argv) => {
    const same = await run(["version", ...argv.slice(1)]);
    const r = await run(argv);
    expect(r).toMatchObject({ code: 0, out: same.out, err: "" });
    expect(r.out).toMatch(/^(\d+\.\d+\.\d+\n|\{"version":"\d+\.\d+\.\d+"\}\n)$/);
  });
});

describe("401 with remedy", () => {
  it("prints the code and the remedy on stderr; --json keeps the body", async () => {
    const answer = { error: "unauthorized", remedy: UNAUTHORIZED_REMEDY };
    const r = await run(["status"], { status: 401, answer });
    expect(r).toMatchObject({ code: 1, out: "" });
    expect(r.err).toMatch(/^unauthorized: HTTP 401\n/);
    expect(r.err).toContain(UNAUTHORIZED_REMEDY);
    expect(JSON.parse((await run(["status", "--json"], { status: 401, answer })).out)).toEqual(answer);
  });
});
