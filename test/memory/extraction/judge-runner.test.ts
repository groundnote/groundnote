import { spawn } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import type { Db } from "../../../src/db/connection.js";
import { bearerIdentity, type Right } from "../../../src/db/ops-store.js";
import { intake } from "../../../src/decision/policy/intake.js";
import { drawSample } from "../../../src/decision/policy/sample.js";
import { judgeStatus } from "../../../src/decision/policy/sample-judge.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { CLAUDE_ARGS, claudeCall } from "../../../src/extraction/claude-cli.js";
import { HttpJudgeSource, JUDGE_EXIT, runJudge, type JudgeAsk, type JudgeRunDeps } from "../../../src/extraction/judge-runner.js";
import { jsonLogger } from "../../../src/log.js";
import { newServiceToken } from "../../../src/ops/app.js";
import { accessApp, type AppFixture } from "../../http/fixture.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { NOW, tempDir } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// The external sample judge's runner (D490, threat model AM13): it asks a model CLI without tools, whose environment
// holds no token, delivers the raw answer per item, repeats a delivery after a lost answer without a second row, stops
// after two calls without an answer, and prints counts only. Mail and statements are invented.

const ROOT = resolve(import.meta.dirname, "../../..");
const MAIL = "mail:<hof@example.org>";
const STATEMENTS = ["Die Hoftore schließen werktags um achtzehn Uhr.", "Fahrräder stehen im Unterstand."];
const LATER = new Date("2026-11-11T09:00:00Z");
const RUN = "run-test-0001";

const fixtures: AppFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.close();
  vi.unstubAllEnvs();
});

function config(): Record<string, unknown> {
  const base = validConfig() as { approval?: object };
  return {
    scopes: [{ name: "acme", providers_allowed: ["anthropic"] }],
    approval: { ...base.approval, mode: "autonomous", auto_sample: { size: 10, judge: { provider: "anthropic", model: "judge-model" } }, scopes: { acme: { mode: "autonomous", auto_sample: { judge: { enabled: true } } } } },
  };
}

function seed(db: Db): void {
  const internal = mailRequest({ text: STATEMENTS.join("\n") });
  const auth = { from: "hof@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };
  const stored = storeSource(db, SourceRequest.parse({ ...internal, source: { ...(internal.source as object), id: MAIL, auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  for (const statement of STATEMENTS) {
    const request = ProposalRequest.parse({ scope: "acme", kind: "rule", statement, source: { kind: "mail", id: MAIL, quote: statement, link: null }, said_at: "2026-11-04T09:00:00Z", speaker: null, relations: [], keywords: [], valid_from: "2026-11-04", supersedes: null }) as ProposalRequest;
    const result = intake(db, request, {
      channel: "mcp",
      grantId: "service:1",
      rights: ["read", "propose"],
      now: NOW,
      publicUrl: "https://groundnote.example.org",
      search: searchSettings(parseConfig(validConfig())),
      approval: ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], max_auto_per_day: 100 }),
      feeders: [],
      release: undefined,
      agentEmails: new Set<string>(),
      log: jsonLogger(() => undefined, () => NOW),
    });
    if (!result.ok || result.created.adoption !== "auto") throw new Error("not adopted");
  }
  expect(drawSample(db, { size: 10, zone: "Europe/Berlin", now: new Date("2026-11-09T08:00:00Z") })?.drawn).toBe(2);
}

interface Setup {
  f: AppFixture;
  acme: Db;
  token: (rights: Right[]) => string;
  fetchFn: typeof fetch;
}

async function setup(): Promise<Setup> {
  const f = await accessApp(["acme"], { config: config(), now: () => LATER });
  fixtures.push(f);
  const acme = f.stores.scopes.open("acme");
  seed(acme);
  const token = (rights: Right[]): string => {
    const value = newServiceToken();
    f.stores.ops.createGrant({ kind: "service", auth: "bearer", identity: bearerIdentity(value), scopes: ["acme"], rights, label: null });
    return value;
  };
  const fetchFn = ((url: URL, init: RequestInit) => Promise.resolve(f.app.request(url.pathname, init))) as typeof fetch;
  return { f, acme, token, fetchFn };
}

const rows = (db: Db): { run: string; verdict: string; reason: string }[] => db.prepare("SELECT run, verdict, reason FROM auto_sample_judgement ORDER BY seq").all() as { run: string; verdict: string; reason: string }[];

const RIGHT: JudgeAsk = () => Promise.resolve({ answer: { verdict: "right", reason: "stated" } });

function deps(s: Setup, token: string, over: Partial<JudgeRunDeps> = {}): JudgeRunDeps {
  return { source: new HttpJudgeSource("http://groundnote.test", { kind: "bearer", token }, s.fetchFn), ask: RIGHT, scopes: ["acme"], run: RUN, limit: 60, dryRun: false, ...over };
}

/** A stand-in for `claude`: records its arguments, environment and stdin under `dir`, then answers or fails. */
function fakeClaude(dir: string, mode: "answer" | "fail"): string {
  const path = join(dir, "claude");
  const record = join(dir, "record.json");
  const answer = JSON.stringify({ result: "", structured_output: { answer: { verdict: "right", reason: "stated" } }, usage: { input_tokens: 1, output_tokens: 1 } });
  writeFileSync(
    path,
    [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'let stdin = "";',
      'process.stdin.on("data", (c) => (stdin += c));',
      'process.stdin.on("end", () => {',
      `  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, stdin }));`,
      mode === "answer" ? `  process.stdout.write(${JSON.stringify(answer)});` : "  process.exitCode = 1;",
      "});",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

describe("the external sample judge's runner (D490)", () => {
  it("asks a CLI without tools whose environment holds no token, and stores one judgement per item (AM13)", async () => {
    const s = await setup();
    const token = s.token(["judge"]);
    vi.stubEnv("GROUNDNOTE_TOKEN", token);
    const dir = tempDir();
    const command = fakeClaude(dir, "answer");
    const report = await runJudge(deps(s, token, { ask: async (call) => JSON.parse((await claudeCall({ command, timeoutMs: 10_000 }, call)).text) as unknown }));
    expect(report).toMatchObject({ asked: 2, exit: JUDGE_EXIT.ok, stored: { right: 2 }, repeated: 0, no_answer: 0 });
    expect(rows(s.acme)).toEqual([
      { run: RUN, verdict: "right", reason: "stated" },
      { run: RUN, verdict: "right", reason: "stated" },
    ]);
    const seen = JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) as { args: string[]; env: Record<string, string>; stdin: string };
    expect(seen.args.slice(0, CLAUDE_ARGS.length)).toEqual([...CLAUDE_ARGS]);
    expect(seen.args[seen.args.indexOf("--tools") + 1]).toBe("");
    expect(seen.args[seen.args.indexOf("--model") + 1]).toBe("judge-model");
    expect(Object.keys(seen.env).filter((name) => name.startsWith("GROUNDNOTE"))).toEqual([]);
    expect(JSON.stringify(seen.env)).not.toContain(token);
    // The window goes on stdin only, never into the argument list.
    expect(seen.stdin).toContain("Fahrräder");
    expect(seen.args.join(" ")).not.toMatch(/Hoftore|Fahrräder/);
  });

  it("repeats a delivery whose answer got lost, and the server stores it once", async () => {
    const s = await setup();
    const token = s.token(["judge"]);
    let lost = false;
    const fetchFn = (async (url: URL, init: RequestInit) => {
      const response = await s.f.app.request(url.pathname, init);
      if (url.pathname.endsWith("/judgements") && !lost) {
        lost = true;
        throw new TypeError("fetch failed");
      }
      return response;
    }) as typeof fetch;
    const report = await runJudge(deps(s, token, { source: new HttpJudgeSource("http://groundnote.test", { kind: "bearer", token }, fetchFn) }));
    expect(report).toMatchObject({ asked: 2, repeated: 1, stored: { right: 1 }, exit: JUDGE_EXIT.ok });
    expect(rows(s.acme)).toHaveLength(2);
  });

  it("delivers judge-failed and stops after two calls in a row without an answer", async () => {
    const s = await setup();
    const token = s.token(["judge"]);
    const command = fakeClaude(tempDir(), "fail");
    const report = await runJudge(deps(s, token, { ask: (call) => claudeCall({ command, timeoutMs: 10_000 }, call) }));
    expect(report).toMatchObject({ asked: 2, no_answer: 2, stored: { failed: 2 }, exit: JUDGE_EXIT.model });
    expect(rows(s.acme).map((r) => r.reason)).toEqual(["judge-failed", "judge-failed"]);
  });

  it("keeps to its cap, asks nothing in a dry run, and ends on a refused grant", async () => {
    const s = await setup();
    const token = s.token(["judge"]);
    expect(await runJudge(deps(s, token, { limit: 1 }))).toMatchObject({ asked: 1, left: { acme: 1 }, stored: { right: 1 } });
    const ask = vi.fn(RIGHT);
    expect(await runJudge(deps(s, token, { dryRun: true, ask }))).toMatchObject({ asked: 0, left: { acme: 1 }, halted: { acme: null } });
    expect(ask).not.toHaveBeenCalled();
    expect(rows(s.acme)).toHaveLength(1);
    expect(await runJudge(deps(s, s.token(["read", "extract"])))).toMatchObject({ asked: 0, exit: JUDGE_EXIT.grant });
  });

  it("shows the run in the status, counted from the stored rows", async () => {
    const s = await setup();
    const status = () => judgeStatus(s.acme, "acme", { enabled: () => true, model: "judge-model", agentEmails: new Set(), now: () => LATER });
    const counts = () => [s.acme.prepare("SELECT count(*) FROM source_reading").pluck().get(), s.acme.prepare("SELECT count(*) FROM auto_sample_judgement").pluck().get()];
    const before = counts();
    expect(status()).toMatchObject({ open: 2, stale: 0, last_run: null, failed_in_a_row: 0 });
    // The windows are built in a transaction that is rolled back: no reading and no judgement stays.
    expect(counts()).toEqual(before);
    await runJudge(deps(s, s.token(["judge"]), { limit: 1 }));
    expect(status()).toMatchObject({ open: 1, judged_today: 1, last_run: { run: RUN, verdicts: { right: 1, failed: 0 } } });
    expect(judgeStatus(s.acme, "acme", { enabled: () => true, model: null, agentEmails: new Set(), now: () => new Date("2026-11-18T09:00:00Z") })).toMatchObject({ open: 1, stale: 1, oldest_open_drawn_at: "2026-11-09T08:00:00.000Z" });
  });

  it("as a program prints nothing on stdout and only counts on stderr", async () => {
    const s = await setup();
    const token = s.token(["judge"]);
    const server = createAdaptorServer({ fetch: s.f.app.fetch, hostname: "127.0.0.1" });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const command = fakeClaude(tempDir(), "answer");
      const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GROUNDNOTE_URL: `http://127.0.0.1:${String(port)}`, GROUNDNOTE_TOKEN: token, GROUNDNOTE_CLAUDE: command, GROUNDNOTE_RUNNER: "mini" };
      const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/extraction/judge-external-main.ts"), "acme"], { cwd: ROOT, env });
      let out = "";
      let err = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString()));
      child.stderr.on("data", (c: Buffer) => (err += c.toString()));
      const code = await new Promise<number | null>((done) => child.on("close", done));
      expect([code, out]).toEqual([0, ""]);
      const lines = err.trim().split("\n").map((line) => JSON.parse(line) as { event: string; run: string; stored: Record<string, number> });
      expect(lines.map((line) => line.event)).toEqual(["judge-runner-run"]);
      expect(lines[0]?.stored.right).toBe(2);
      expect(lines[0]?.run).toMatch(/^mini-[0-9a-f]{16}$/);
      expect(err).not.toMatch(/Hoftore|Fahrräder|⟪gn/);
      expect(err).not.toContain(token);
      expect(rows(s.acme).map((r) => r.run)).toEqual([lines[0]?.run, lines[0]?.run]);
    } finally {
      server.close();
    }
  }, 30_000);

  it("behind Access sends the service token alone on every request, and no value reaches the log or the CLI (#538)", async () => {
    const s = await setup();
    const id = "0123456789abcdef0123456789abcdef.access";
    const secret = "invented-access-secret-0123456789abcdef";
    s.f.service(id, ["acme"], ["judge"]);
    const seen: Headers[] = [];
    // A stand-in for the Access edge: it admits only this service token and hands the service its JWT in its place.
    const edge = async (request: Request): Promise<Response> => {
      seen.push(new Headers(request.headers));
      if (request.headers.get("cf-access-client-id") !== id || request.headers.get("cf-access-client-secret") !== secret) return new Response(null, { status: 403 });
      const headers = new Headers(request.headers);
      headers.delete("cf-access-client-id");
      headers.delete("cf-access-client-secret");
      headers.set("cf-access-jwt-assertion", await s.f.sign({ common_name: id }, { expiresInS: (LATER.getTime() - NOW.getTime()) / 1000 + 300 }));
      return s.f.app.fetch(new Request(request.url, { method: request.method, headers, body: await request.text() }));
    };
    const server = createAdaptorServer({ fetch: edge, hostname: "127.0.0.1" });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const dir = tempDir();
      const command = fakeClaude(dir, "answer");
      writeFileSync(join(dir, "access-client-id"), `${id}\n`);
      writeFileSync(join(dir, "access-client-secret"), `${secret}\n`);
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        GROUNDNOTE_URL: `http://127.0.0.1:${String(port)}`,
        GROUNDNOTE_ACCESS_CLIENT_ID_FILE: join(dir, "access-client-id"),
        GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE: join(dir, "access-client-secret"),
        GROUNDNOTE_CLAUDE: command,
      };
      const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/extraction/judge-external-main.ts"), "acme"], { cwd: ROOT, env });
      let err = "";
      child.stderr.on("data", (c: Buffer) => (err += c.toString()));
      const code = await new Promise<number | null>((done) => child.on("close", done));
      expect(code).toBe(0);
      expect((JSON.parse(err) as { stored: Record<string, number> }).stored.right).toBe(2);
      expect(seen.length).toBeGreaterThanOrEqual(4);
      for (const headers of seen) expect([headers.get("cf-access-client-id"), headers.get("cf-access-client-secret"), headers.get("authorization")]).toEqual([id, secret, null]);
      const record = readFileSync(join(dir, "record.json"), "utf8");
      for (const value of [id, secret]) {
        expect(err).not.toContain(value);
        expect(record).not.toContain(value);
      }
      expect(Object.keys((JSON.parse(record) as { env: Record<string, string> }).env).filter((name) => name.startsWith("GROUNDNOTE_"))).toEqual([]);
    } finally {
      server.close();
    }
  }, 30_000);
});
