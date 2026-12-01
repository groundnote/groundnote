import { afterEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { SampleJudgeStatus } from "../../src/contracts/sample-judge.js";
import { judgeStatus } from "../../src/decision/policy/sample-judge.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { OpsStatus } from "../../src/ops/schemas.js";
import { closeStores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

// D490: `GET /ops/approval/:scope/sample/judge`, the status of a scope whose switch is on, and
// `groundnote approval sample judge-status`. What the status counts is tested in test/memory/extraction/judge-runner.test.ts.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

function setup(on: boolean): OpsFixture {
  const enabled = (scope: string): boolean => on && scope === "acme";
  const f = opsFixture({ sampleJudge: { enabled, status: (db, scope) => judgeStatus(db, scope, { enabled, model: "judge-model", agentEmails: new Set(), now: () => new Date("2026-11-11T09:00:00Z") }) } });
  fixtures.push(f);
  f.stores.scopes.create("acme");
  return f;
}

function cli(f: OpsFixture): { io: CommandIo; out: () => string; ops: OpsCall } {
  let out = "";
  const stdin: Stdin = { isTTY: false, readAll: () => Promise.reject(new Error("no stdin")), readSecret: () => Promise.reject(new Error("no secret")), readLine: () => Promise.reject(new Error("no prompt")) };
  const io: CommandIo = {
    env: {},
    stdout: (text) => {
      out += text;
    },
    stderr: () => undefined,
    fetch: () => Promise.reject(new Error("no api call")),
    runner: spawnRunner,
    cwd: "/nonexistent",
    home: "/nonexistent",
    stdin,
    stdoutIsTTY: false,
    stderrIsTTY: false,
  };
  const ops: OpsCall = async (method, path) => {
    expect(method).toBe("GET");
    const response = await f.get(path);
    return { status: response.status, body: await response.json() };
  };
  return { io, out: () => out, ops };
}

describe("GET /ops/approval/:scope/sample/judge and groundnote approval sample judge-status (D490)", () => {
  it("answers the status of a scope, refuses an unknown one, and reports it in the status only while the switch is on", async () => {
    const f = setup(true);
    const answer = await f.get("/ops/approval/acme/sample/judge");
    expect(answer.status).toBe(200);
    expect(SampleJudgeStatus.parse(await answer.json())).toMatchObject({ scope: "acme", enabled: true, model: "judge-model", open: 0, last_run: null });
    expect((await f.get("/ops/approval/nope/sample/judge")).status).toBe(400);
    const on = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(on.scopes.find((s) => s.scope === "acme")?.sample_judge).toMatchObject({ enabled: true, open: 0 });
    const off = OpsStatus.parse(await (await setup(false).get("/ops/status")).json());
    expect(off.scopes.find((s) => s.scope === "acme")?.sample_judge).toBeUndefined();
  });

  it("prints counts and classes, or the answer with --json, and names the actions it knows", async () => {
    const f = setup(true);
    const human = cli(f);
    expect(await runCommand(["approval", "sample", "judge-status", "acme"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.out()).toContain("judge on, model judge-model\nopen 0, of them 0 drawn more than 8 days ago\n");
    expect(human.out()).toContain("no run delivered yet\n");
    const json = cli(f);
    expect(await runCommand(["approval", "sample", "judge-status", "acme", "--json"], json.io, () => json.ops)).toBe(EXIT.ok);
    expect(SampleJudgeStatus.parse(JSON.parse(json.out()))).toMatchObject({ scope: "acme" });
    const wrong = cli(f);
    expect(await runCommand(["approval", "sample", "judge"], wrong.io, () => wrong.ops)).not.toBe(EXIT.ok);
  });
});
