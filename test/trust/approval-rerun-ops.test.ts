import { afterEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import type { ApprovalRerunAnswer } from "../../src/trust/rerun-schemas.js";
import { closeStores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

// D455: `POST /ops/approval/:scope/rerun` and `groundnote approval rerun` (approval-modes.md §2, third exception). The
// rerun itself is tested in test/decision/policy/approval-rerun.test.ts; here the route and the CLI around it. Invented refs only.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const ANSWER: ApprovalRerunAnswer = {
  scope: "acme",
  mode: "autonomous",
  run: 4,
  dry_run: false,
  examined: 3,
  adopted: ["rule/acme-0001@3"],
  adopted_by: { "mode-autonomous": 1 },
  held: { "mode-hold:due": 2 },
  held_exceptions: { uncertain: 1 },
  held_without_exception: 1,
  held_patterns: { "digit-run": 1 },
  held_doubt_sites: { "digit-run|mail|N|window": 1 },
  held_exception_sets: { uncertain: 1 },
  held_digit_runs: { by_trigger: { window16: 1 }, by_field: { "N|near": 1 } },
  digit_run_shadow: { would_free: 1, would_leave_no_exception: 1 },
  held_duplicates: {
    same: { confirmed: 1, open: 0 },
    similar: { confirmed: 0, open: 0 },
    excluded: { "similar|foreign-original": 1 },
    truncated: 1,
    volume: { first: 0, any: 1, excluded: { "person-ask": 1 } },
    union: { same_or_volume_first: 1, same_or_volume_any: 2, duplicate_or_volume_first: 1, duplicate_or_volume_any: 2 },
  },
  discarded: { duplicate: 2 },
  would_discard: {},
  would_discard_unattested: {},
  discard_held: { refused: 1 },
  next_after: null,
};

function setup(answer: ApprovalRerunAnswer = ANSWER): { f: OpsFixture; calls: string[] } {
  const calls: string[] = [];
  const f = opsFixture({
    approvalRerun: (_, scope, request) => {
      calls.push(`${scope}@${String(request.after)}${request.dryRun ? " dry" : ""}`);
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

describe("POST /ops/approval/:scope/rerun and groundnote approval rerun (D455)", () => {
  it("runs the rerun of one existing scope; refuses an unknown scope, a missing token and a loose body", async () => {
    const { f, calls } = setup();
    const response = await f.post("/ops/approval/acme/rerun", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ANSWER);
    expect((await f.post("/ops/approval/nope/rerun", {})).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rerun", {}, null)).status).toBe(401);
    expect((await f.post("/ops/approval/acme/rerun", { after: -1 })).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rerun", { dry_run: "yes" })).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rerun", { after: 5, more: true })).status).toBe(400);
    expect((await f.post("/ops/approval/acme/rerun", { after: 812 })).status).toBe(200);
    expect(calls).toEqual(["acme@0", "acme@812"]);
    expect(f.logs.filter((line) => line.includes('"approval-rerun"'))).toHaveLength(2);
    expect(f.logs.some((line) => line.includes('"approval-rerun"') && line.includes('"run":4') && line.includes('"adopted":1'))).toBe(true);
  });

  it("a dry run reaches the rerun as such and leaves the process log silent", async () => {
    const { f, calls } = setup();
    const response = await f.post("/ops/approval/acme/rerun", { dry_run: true });
    expect(await response.json()).toMatchObject({ run: null, dry_run: true });
    expect(calls).toEqual(["acme@0 dry"]);
    expect(f.logs.filter((line) => line.includes('"approval-rerun"'))).toEqual([]);
  });

  it("the CLI prints the answer as JSON, and per ref and basis without --json", async () => {
    const { f } = setup();
    const json = cli(f);
    expect(await runCommand(["approval", "rerun", "acme", "--json"], json.io, () => json.ops)).toBe(EXIT.ok);
    expect(JSON.parse(json.out())).toEqual(ANSWER);
    const human = cli(f);
    expect(await runCommand(["approval", "rerun", "acme"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.err()).toBe("run 4: 3 open proposals read, 1 adopted\n");
    expect(human.out()).toBe(
      "adopted rule/acme-0001@3\nby mode-autonomous: 1\nheld 2: mode-hold:due\ndiscarded 2: duplicate\ndiscard halted 1: refused\nnow held 1: exception uncertain\nnow held 1: no exception\nnow held 1: pattern digit-run\nnow held 1: doubt site digit-run|mail|N|window\n" +
        "now held 1: exceptions uncertain\nnow held 1: digit-run rule window16\nnow held 1: digit-run field N|near\n" +
        "measured 1: duplicate same|confirmed\nmeasured 1: duplicate excluded similar|foreign-original\nmeasured 1: duplicate truncated\nmeasured 1: volume any\nmeasured 1: volume excluded person-ask\n" +
        "measured 1: union same_or_volume_first\nmeasured 2: union same_or_volume_any\nmeasured 1: union duplicate_or_volume_first\nmeasured 2: union duplicate_or_volume_any\n" +
        "r18 candidate (measured, not applied): 1 would lose digit-run, 1 of them no exception left\n",
    );
  });

  it("D480: a dry run names what the policy would discard, and apart what an attestation would", async () => {
    const dry = { ...ANSWER, run: null, dry_run: true, discarded: {}, discard_held: {}, would_discard: { duplicate: 3 }, would_discard_unattested: { volume: 4 } };
    const { f } = setup(dry);
    const human = cli(f);
    expect(await runCommand(["approval", "rerun", "acme", "--dry-run"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.out()).toContain("held 2: mode-hold:due\nwould discard 3: duplicate\nwould discard once attested 4: volume\nnow held");
  });

  it("--dry-run asks for a dry run and says nothing was stored; --after is passed on and the next start named", async () => {
    const { f, calls } = setup({ ...ANSWER, mode: "manual", adopted: [], adopted_by: {}, next_after: 912 });
    const human = cli(f);
    expect(await runCommand(["approval", "rerun", "acme", "--dry-run", "--after", "812"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(calls).toEqual(["acme@812 dry"]);
    expect(human.err()).toBe("dry run, nothing stored: 3 open proposals read, 0 would adopt (mode manual: only a trust ground adopts), more remain: run it again with --after 912\n");
    const bad = cli(f);
    expect(await runCommand(["approval", "rerun", "acme", "--after", "x"], bad.io, () => bad.ops)).not.toBe(EXIT.ok);
  });
});
