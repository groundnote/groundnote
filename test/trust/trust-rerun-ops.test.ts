import { afterEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import type { TrustRerunAnswer } from "../../src/trust/rerun-schemas.js";
import { closeStores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

// E-008 V7c: `POST /ops/trust/:scope/rerun` and `groundnote trust rerun` (architecture.md §17.5). The follow-up itself is
// tested in test/trust/operator-self.test.ts; here the route and the CLI around it. Invented refs only.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const ANSWER: TrustRerunAnswer = { scope: "acme", grounds: ["operator-self"], examined: 3, adopted: ["rule/acme-r0001@3"], held: { "self-no-sighting": 2 }, next_after: null };

function setup(answer: TrustRerunAnswer = ANSWER): { f: OpsFixture; scopes: string[] } {
  const scopes: string[] = [];
  const f = opsFixture({
    rerun: (_, scope, after) => {
      scopes.push(`${scope}@${String(after)}`);
      return { ...answer, scope };
    },
  });
  fixtures.push(f);
  f.stores.scopes.create("acme");
  return { f, scopes };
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

describe("POST /ops/trust/:scope/rerun and groundnote trust rerun (§17.5, V7c)", () => {
  it("runs the follow-up of one existing scope; refuses an unknown scope and a missing token", async () => {
    const { f, scopes } = setup();
    const response = await f.post("/ops/trust/acme/rerun", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ANSWER);
    expect((await f.post("/ops/trust/nope/rerun", {})).status).toBe(400);
    expect((await f.post("/ops/trust/acme/rerun", {}, null)).status).toBe(401);
    expect((await f.post("/ops/trust/acme/rerun", { after: -1 })).status).toBe(400);
    expect((await f.post("/ops/trust/acme/rerun", { after: 5, more: true })).status).toBe(400);
    expect((await f.post("/ops/trust/acme/rerun", { after: 812 })).status).toBe(200);
    expect(scopes).toEqual(["acme@0", "acme@812"]);
    expect(f.logs.some((line) => line.includes('"trust-rerun"') && line.includes('"adopted":1'))).toBe(true);
  });

  it("the CLI prints the answer as JSON, and per ref and reason without --json", async () => {
    const { f } = setup();
    const json = cli(f);
    expect(await runCommand(["trust", "rerun", "acme", "--json"], json.io, () => json.ops)).toBe(EXIT.ok);
    expect(JSON.parse(json.out())).toEqual(ANSWER);
    const human = cli(f);
    expect(await runCommand(["trust", "rerun", "acme"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.err()).toContain("3 open proposals read, 1 adopted");
    expect(human.out()).toBe("adopted rule/acme-r0001@3\nheld 2: self-no-sighting\n");
  });

  it("passes --after on and names the next one when more remain", async () => {
    const { f, scopes } = setup({ ...ANSWER, next_after: 912 });
    const human = cli(f);
    expect(await runCommand(["trust", "rerun", "acme", "--after", "812"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(scopes).toEqual(["acme@812"]);
    expect(human.err()).toContain("more remain: run it again with --after 912");
    const bad = cli(f);
    expect(await runCommand(["trust", "rerun", "acme", "--after", "x"], bad.io, () => bad.ops)).not.toBe(EXIT.ok);
  });

  it("says so when no ground is switched on", async () => {
    const { f } = setup({ scope: "acme", grounds: [], examined: 0, adopted: [], held: {}, next_after: null });
    const human = cli(f);
    expect(await runCommand(["trust", "rerun", "acme"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.err()).toBe("no trust ground is switched on in acme; nothing was read\n");
  });
});
