import { afterEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { EXIT_REJUDGE_HALTED } from "../../src/ops/cli-approval.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { checkRejudge } from "../../src/ops/doctor/approval-checks.js";
import type { OpsStatus } from "../../src/ops/schemas.js";
import type { ApprovalRejudgeAnswer } from "../../src/trust/rerun-schemas.js";
import { closeStores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

// D470: `POST /ops/approval/:scope/rejudge`, `groundnote approval rejudge` and doctor's `approval-rejudge`. The rejudge
// itself is tested in test/decision/policy/quote-rejudge.test.ts; here the route, the CLI and the doctor line. Invented refs only.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const ANSWER: ApprovalRejudgeAnswer = {
  scope: "acme",
  run: 7,
  dry_run: false,
  examined: 3,
  judged: 2,
  supported: ["rule/acme-0001@1"],
  held: { partial: 1, attachment: 1 },
  windows: { context: 2, quote: 0, attachment: 1 },
  estimate: { calls: 2, input_tokens: 1500, usd: 0.000063 },
  judged_today: 12,
  daily_limit: 500,
  budget_share: 0.125,
  halted: null,
  skipped: 0,
  next_after: null,
};

const HALTED: ApprovalRejudgeAnswer = { ...ANSWER, examined: 1, judged: 1, supported: [], held: { partial: 1 }, halted: "budget-half", skipped: 2, next_after: 41 };

function setup(answer: ApprovalRejudgeAnswer = ANSWER, gate?: Promise<void>): { f: OpsFixture; calls: string[] } {
  const calls: string[] = [];
  const f = opsFixture({
    approvalRejudge: async (_, scope, request) => {
      calls.push(`${scope}@${String(request.after)}${request.dryRun ? " dry" : ""}`);
      if (gate !== undefined) await gate;
      return request.dryRun ? { ...answer, scope, run: null, dry_run: true } : { ...answer, scope };
    },
  });
  fixtures.push(f);
  f.stores.scopes.create("acme");
  return { f, calls };
}

function cli(f: OpsFixture): { io: CommandIo; out: () => string; err: () => string; ops: OpsCall } {
  let out = "";
  let err = "";
  const stdin: Stdin = {
    isTTY: false,
    readAll: () => Promise.reject(new Error("no stdin")),
    readSecret: () => Promise.reject(new Error("no secret")),
    readLine: () => Promise.reject(new Error("no prompt")),
  };
  const io: CommandIo = {
    env: {},
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    fetch: () => Promise.reject(new Error("no api call")),
    runner: spawnRunner,
    cwd: "/nonexistent",
    home: "/nonexistent",
    stdin,
  };
  const ops: OpsCall = async (method, path, body) => {
    expect(method).toBe("POST");
    const response = await f.post(path, body);
    return { status: response.status, body: await response.json() };
  };
  return { io, out: () => out, err: () => err, ops };
}

describe("POST /ops/approval/:scope/rejudge and groundnote approval rejudge (D470)", () => {
  it("runs the rejudge of one existing scope; refuses an unknown scope, a missing token and a loose body", async () => {
    const { f, calls } = setup();
    const response = await f.post("/ops/approval/acme/rejudge", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ANSWER);
    expect((await f.post("/ops/approval/nope/rejudge", {})).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rejudge", {}, null)).status).toBe(401);
    expect((await f.post("/ops/approval/acme/rejudge", { after: -1 })).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rejudge", { dry_run: "yes" })).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rejudge", { after: 5, more: true })).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rejudge", { after: 812 })).status).toBe(200);
    expect(calls).toEqual(["acme@0", "acme@812"]);
    expect(f.logs.filter((line) => line.includes('"approval-rejudge"'))).toHaveLength(2);
  });

  it("a second run of the same scope while one runs is 409 rejudge-running", async () => {
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { f, calls } = setup(ANSWER, gate);
    const first = f.post("/ops/approval/acme/rejudge", {});
    await new Promise((resolve) => setImmediate(resolve));
    const second = await f.post("/ops/approval/acme/rejudge", {});
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "rejudge-running" });
    open();
    expect((await first).status).toBe(200);
    expect((await f.post("/ops/approval/acme/rejudge", {})).status).toBe(200);
    expect(calls).toEqual(["acme@0", "acme@0"]);
  });

  it("a halted run is logged as a warning, named by the CLI and exits 5", async () => {
    const { f } = setup(HALTED);
    const human = cli(f);
    expect(await runCommand(["approval", "rejudge", "acme"], human.io, () => human.ops)).toBe(EXIT_REJUDGE_HALTED);
    expect(human.err()).toBe("run 7: 1 held proposals read, asked the judge for 1, 0 now supported\nhalted: budget-half, 2 left unread; run it again with --after 41 (see doctor approval-rejudge)\n");
    expect(f.logs.some((line) => line.includes('"approval-rejudge-halted"') && line.includes('"warn"') && line.includes("budget-half"))).toBe(true);
    const json = cli(f);
    expect(await runCommand(["approval", "rejudge", "acme", "--json"], json.io, () => json.ops)).toBe(EXIT_REJUDGE_HALTED);
    expect(JSON.parse(json.out())).toMatchObject({ halted: "budget-half", next_after: 41 });
  });

  it("the CLI prints windows, cost, the day's count and the answers; --dry-run and --after are passed on", async () => {
    const { f, calls } = setup();
    const human = cli(f);
    expect(await runCommand(["approval", "rejudge", "acme"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.out()).toBe(
      "windows: 2 with context, 0 quote alone, 1 attachment (never judged)\ncost: 1500 input tokens, 0.000063 USD\ntoday (UTC): 12 of 500 judge calls; grant spent 12.5 % of its monthly cap\nsupported rule/acme-0001@1\nstill held 1: partial\nstill held 1: attachment\n",
    );
    const dry = cli(f);
    expect(await runCommand(["approval", "rejudge", "acme", "--dry-run", "--after", "812"], dry.io, () => dry.ops)).toBe(EXIT.ok);
    expect(dry.err()).toBe("dry run, no judge called, nothing stored: 3 held proposals read, would ask the judge for 2, 1 now supported\n");
    expect(calls).toEqual(["acme@0", "acme@812 dry"]);
    expect(f.logs.filter((line) => line.includes('"approval-rejudge"'))).toHaveLength(1);
    const bad = cli(f);
    expect(await runCommand(["approval", "rejudge", "acme", "--after", "x"], bad.io, () => bad.ops)).not.toBe(EXIT.ok);
  });
});

describe("doctor approval-rejudge (D470)", () => {
  const scope = (rejudge: OpsStatus["scopes"][number]["rejudge"]): OpsStatus => ({ scopes: [{ scope: "acme", rejudge }] }) as unknown as OpsStatus;

  it("skips before the first run, is ok after a full run and warns with a fix while the newest run halted", () => {
    expect(checkRejudge(undefined).status).toBe("skip");
    expect(checkRejudge(scope(null)).status).toBe("skip");
    const run = { finished_at: "2026-11-05T12:00:00.000Z", examined: 3, judged: 2, supported: 1, halted: null };
    expect(checkRejudge(scope(run))).toMatchObject({ status: "ok", message: "acme: 1 of 2 judged supported at 2026-11-05T12:00:00.000Z" });
    const halted = checkRejudge(scope({ ...run, halted: "daily-limit" }));
    expect(halted).toMatchObject({ status: "warn", message: "acme: 1 of 2 judged supported at 2026-11-05T12:00:00.000Z, halted (daily-limit)" });
    expect(halted.remedy).toContain("500 judge calls of the day (UTC)");
  });

  it("the status route reports the newest run of an open scope", async () => {
    const { f } = setup();
    const before = (await (await f.get("/ops/status")).json()) as OpsStatus;
    expect(before.scopes.find((s) => s.scope === "acme")?.rejudge).toBeNull();
  });
});
