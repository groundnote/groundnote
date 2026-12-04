import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ResultWindow, Usage } from "../../../src/contracts/extraction.js";
import type { SampleJudgementRequest } from "../../../src/contracts/sample-judge.js";
import { HttpJobSource } from "../../../src/extraction/http-jobs.js";
import { HttpJudgeSource } from "../../../src/extraction/judge-runner.js";
import { runnerCredential, type ServiceCredential } from "../../../src/extraction/runner-credential.js";
import { tempDir } from "../../support/db.js";

// The runners behind Cloudflare Access (#538): with both files of an Access service token every request carries the
// token's two headers and no bearer, with one of them the runner does not start, without them it sends what it sent
// before. All values are invented.

const ROOT = resolve(import.meta.dirname, "../../..");
const ID = "0123456789abcdef0123456789abcdef.access";
const SECRET = "invented-access-secret-0123456789abcdef";
const TOKEN = "invented-grant-token";
const PROGRAMS = [
  ["src/extraction/external-main.ts", "groundnote-runner"],
  ["src/extraction/judge-external-main.ts", "groundnote-judge-runner"],
] as const;

/** The two files of an Access service token, with the line end and blanks a hand-written file has. */
function accessFiles(): { id: string; secret: string } {
  const dir = tempDir("groundnote-access-");
  const id = join(dir, "access-client-id");
  const secret = join(dir, "access-client-secret");
  writeFileSync(id, `${ID}\n`);
  writeFileSync(secret, `  ${SECRET} \n`);
  return { id, secret };
}

interface Sent {
  url: string;
  init: RequestInit;
}

function recordingFetch(status: number, json: unknown): { fetchFn: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchFn = ((url: URL, init: RequestInit) => {
    sent.push({ url: url.toString(), init });
    return Promise.resolve(Response.json(json, { status }));
  }) as typeof fetch;
  return { fetchFn, sent };
}

/** Every request both HTTP clients send: claim and result of extraction, pending and judgements of the sample judge. */
async function everyRequest(credential: ServiceCredential): Promise<Sent[]> {
  const base = "https://groundnote.example.org";
  const claim = recordingFetch(200, { jobs: [] });
  await new HttpJobSource(base, credential, claim.fetchFn).claim({ runner: "external", scopes: ["acme"], limit: 2 });
  const result = recordingFetch(404, { error: "job-not-found" });
  await new HttpJobSource(base, credential, result.fetchFn).deliver("job-1", { lease: "lease-1", windows: [] as ResultWindow[], usage: {} as Usage });
  const judge = recordingFetch(500, null);
  const source = new HttpJudgeSource(base, credential, judge.fetchFn);
  await expect(source.pending("acme", "run-1")).rejects.toThrow("pending answered 500");
  await expect(source.deliver("acme", { run: "run-1" } as unknown as SampleJudgementRequest)).rejects.toThrow("judgements answered 500");
  return [...claim.sent, ...result.sent, ...judge.sent];
}

async function run(file: string, env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, file), "acme"], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } });
  let out = "";
  let err = "";
  child.stdout.on("data", (c: Buffer) => (out += c.toString()));
  child.stderr.on("data", (c: Buffer) => (err += c.toString()));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, out, err };
}

describe("runner credential (#538)", () => {
  const files = accessFiles();
  const env = (vars: Record<string, string>) => (name: string) => vars[name];

  it("takes the grant token as before when no Access variable is set", () => {
    expect(runnerCredential(env({ GROUNDNOTE_TOKEN: TOKEN }))).toEqual({ ok: true, credential: { kind: "bearer", token: TOKEN } });
    expect(runnerCredential(env({}))).toEqual({ ok: false, message: null });
  });

  it("reads both Access files, trimmed, and refuses one alone, a grant token beside them or an empty file", () => {
    const both = { GROUNDNOTE_ACCESS_CLIENT_ID_FILE: files.id, GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE: files.secret };
    expect(runnerCredential(env(both))).toEqual({ ok: true, credential: { kind: "access", clientId: ID, clientSecret: SECRET } });
    const refused = [
      runnerCredential(env({ GROUNDNOTE_ACCESS_CLIENT_ID_FILE: files.id })),
      runnerCredential(env({ GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE: files.secret, GROUNDNOTE_TOKEN: TOKEN })),
      runnerCredential(env({ ...both, GROUNDNOTE_TOKEN_FILE: files.id })),
      runnerCredential(env(both), (path) => (path === files.secret ? "" : ID)),
    ];
    expect(refused.map((r) => (r.ok ? "ok" : r.message))).toEqual([
      "GROUNDNOTE_ACCESS_CLIENT_ID_FILE and GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE go together: set both or neither",
      "GROUNDNOTE_ACCESS_CLIENT_ID_FILE and GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE go together: set both or neither",
      "with an Access service token the runner sends no grant token: unset GROUNDNOTE_TOKEN and GROUNDNOTE_TOKEN_FILE",
      "GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE names an empty file",
    ]);
  });
});

describe("the HTTP clients of both runners (#538)", () => {
  it("send exactly the requests of before with a grant token", async () => {
    const sent = await everyRequest({ kind: "bearer", token: TOKEN });
    expect(sent.map((s) => s.url)).toEqual([
      "https://groundnote.example.org/v1/extraction/jobs/claim",
      "https://groundnote.example.org/v1/extraction/jobs/job-1/result",
      "https://groundnote.example.org/v1/approval/acme/sample/pending",
      "https://groundnote.example.org/v1/approval/acme/sample/judgements",
    ]);
    for (const s of sent) {
      expect(Object.keys(s.init).sort()).toEqual(["body", "headers", "method"]);
      expect(s.init.method).toBe("POST");
      expect(s.init.headers).toEqual({ authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
    }
  });

  it("send both headers of the Access service token and no bearer on every request", async () => {
    const sent = await everyRequest({ kind: "access", clientId: ID, clientSecret: SECRET });
    expect(sent).toHaveLength(4);
    for (const s of sent) expect(s.init.headers).toEqual({ "cf-access-client-id": ID, "cf-access-client-secret": SECRET, "content-type": "application/json" });
  });
});

describe("the runner programs behind Access (#538)", () => {
  for (const [file, bin] of PROGRAMS) {
    it(`${bin} does not start with one Access file or with a grant token beside them, and names no value`, async () => {
      const files = accessFiles();
      const base = { GROUNDNOTE_URL: "http://127.0.0.1:9" };
      const one = await run(file, { ...base, GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE: files.secret, GROUNDNOTE_TOKEN: TOKEN });
      expect([one.code, one.out]).toEqual([2, ""]);
      expect(one.err).toMatch(/^GROUNDNOTE_ACCESS_CLIENT_ID_FILE and GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE go together: set both or neither\nusage: /);
      const beside = await run(file, { ...base, GROUNDNOTE_ACCESS_CLIENT_ID_FILE: files.id, GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE: files.secret, GROUNDNOTE_TOKEN: TOKEN });
      expect([beside.code, beside.out]).toEqual([2, ""]);
      expect(beside.err).toMatch(/^with an Access service token the runner sends no grant token/);
      for (const err of [one.err, beside.err]) for (const value of [ID, SECRET, TOKEN]) expect(err).not.toContain(value);
    }, 30_000);
  }

  it("groundnote-runner sends the Access headers on its claim, or the bearer as before without them", async () => {
    const seen: IncomingHttpHeaders[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      req.resume();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jobs: [] }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const files = accessFiles();
      const access = await run("src/extraction/external-main.ts", { GROUNDNOTE_URL: url, GROUNDNOTE_ACCESS_CLIENT_ID_FILE: files.id, GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE: files.secret });
      const bearer = await run("src/extraction/external-main.ts", { GROUNDNOTE_URL: url, GROUNDNOTE_TOKEN: TOKEN });
      expect([access.code, bearer.code]).toEqual([0, 0]);
      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({ "cf-access-client-id": ID, "cf-access-client-secret": SECRET });
      expect(seen[0]).not.toHaveProperty("authorization");
      expect(seen[1]).toMatchObject({ authorization: `Bearer ${TOKEN}` });
      expect(seen[1]).not.toHaveProperty("cf-access-client-id");
      expect(seen[1]).not.toHaveProperty("cf-access-client-secret");
      for (const value of [ID, SECRET]) expect(access.err).not.toContain(value);
    } finally {
      server.close();
    }
  }, 30_000);
});
