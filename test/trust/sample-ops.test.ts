import { afterEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { releaseBrake } from "../../src/decision/policy/sample.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { EXIT_NEEDS_TERMINAL } from "../../src/ops/cli-trust.js";
import type { OpsDeps } from "../../src/ops/app.js";
import { closeStores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

// D458: `POST /ops/approval/:scope/brake/release` and `groundnote approval brake release`. Only a person grant with
// `decide` releases, never an agent application's e-mail (AGENTS.md: only the person decides). The brake itself is tested
// in test/decision/policy/sample.test.ts. Invented names only.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const AGENT = "agent-app@example.org";

async function setup(release?: OpsDeps["trust"]["releaseBrake"]): Promise<{ f: OpsFixture; calls: string[] }> {
  const calls: string[] = [];
  const f = opsFixture({
    agentApplicationEmails: new Set([AGENT]),
    releaseBrake: (db, releaser, request) => {
      calls.push(`${releaser.grantId} ${releaser.identity}`);
      return (release ?? releaseBrake)(db, releaser, request);
    },
  });
  fixtures.push(f);
  f.stores.scopes.create("acme");
  for (const [email, rights] of [["anna@example.org", ["read", "decide"]], ["bert@example.org", ["read"]], [AGENT, ["read", "decide"]]] as const) {
    expect((await f.post("/ops/grants", { kind: "person", email, scopes: ["acme"], rights })).status).toBe(201);
  }
  return { f, calls };
}

function cli(f: OpsFixture, terminal: { typed: string } | null = null): { io: CommandIo; out: () => string; err: () => string; ops: OpsCall } {
  let out = "";
  let err = "";
  const stdin: Stdin = {
    isTTY: terminal !== null,
    readAll: () => Promise.reject(new Error("no stdin")),
    readSecret: () => Promise.reject(new Error("no secret")),
    readLine: () => (terminal === null ? Promise.reject(new Error("no prompt")) : Promise.resolve(terminal.typed)),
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
    stdoutIsTTY: terminal !== null,
    stderrIsTTY: terminal !== null,
  };
  const ops: OpsCall = async (method, path, body) => {
    expect(method).toBe("POST");
    const response = await f.post(path, body);
    return { status: response.status, body: await response.json() };
  };
  return { io, out: () => out, err: () => err, ops };
}

describe("POST /ops/approval/:scope/brake/release and groundnote approval brake release (D458)", () => {
  const body = { as: "anna@example.org", reason: "Einstellungen geprüft." };

  it("refuses an agent application's e-mail, a grant without decide and an unknown e-mail before the writer runs", async () => {
    const { f, calls } = await setup();
    expect((await f.post("/ops/approval/acme/brake/release", { ...body, as: AGENT })).status).toBe(403);
    expect((await f.post("/ops/approval/acme/brake/release", { ...body, as: "bert@example.org" })).status).toBe(403);
    expect((await f.post("/ops/approval/acme/brake/release", { ...body, as: "nobody@example.org" })).status).toBe(403);
    expect((await f.post("/ops/approval/acme/brake/release", { ...body, reason: " " })).status).toBe(400);
    expect((await f.post("/ops/approval/acme/brake/release", { ...body, more: 1 })).status).toBe(400);
    expect((await f.post("/ops/approval/nope/brake/release", body)).status).toBe(400);
    expect((await f.post("/ops/approval/acme/brake/release", body, null)).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("answers 409 while no brake is engaged and 422 for a secret in the reason, storing nothing", async () => {
    const { f, calls } = await setup();
    const refused = await f.post("/ops/approval/acme/brake/release", body);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "brake-not-engaged" });
    expect((await f.post("/ops/approval/acme/brake/release", { ...body, reason: "ghp_0123456789abcdefghijABCDEFGHIJ012345" })).status).toBe(422);
    expect(calls).toHaveLength(2);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM sample_brake_release").pluck().get()).toBe(0);
  });

  it("releases as the named person grant, logs it without the reason, and the CLI prints the answer", async () => {
    const { f, calls } = await setup(() => ({ ok: true, released_at: "2026-11-11T09:00:00.000Z", judged: 5, wrong: 2 }));
    const human = cli(f, { typed: "acme" });
    expect(await runCommand(["approval", "brake", "release", "acme", "--as", "anna@example.org", "--reason", "Einstellungen geprüft."], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.err()).toBe("brake of acme released at 2026-11-11T09:00:00.000Z (2 of 5 judged were wrong); it engages again at the next verdict that trips it\n");
    const json = cli(f, { typed: "acme" });
    expect(await runCommand(["approval", "brake", "release", "acme", "--as", "anna@example.org", "--reason", "x", "--json"], json.io, () => json.ops)).toBe(EXIT.ok);
    expect(JSON.parse(json.out())).toEqual({ scope: "acme", released_at: "2026-11-11T09:00:00.000Z", judged: 5, wrong: 2 });
    expect(calls.every((call) => call.startsWith("person:") && call.endsWith(" anna@example.org"))).toBe(true);
    const logged = f.logs.filter((line) => line.includes('"approval-brake-release"'));
    expect(logged).toHaveLength(2);
    expect(logged.join("")).not.toContain("geprüft");
    const missing = cli(f, { typed: "acme" });
    expect(await runCommand(["approval", "brake", "release", "acme", "--as", "anna@example.org"], missing.io, () => missing.ops)).not.toBe(EXIT.ok);
  });

  it("the CLI is a hurdle for an agent in the operator's shell: no terminal or a wrong typed scope, also with --json, writes nothing", async () => {
    const { f, calls } = await setup(() => ({ ok: true, released_at: "2026-11-11T09:00:00.000Z", judged: 5, wrong: 2 }));
    const args = ["approval", "brake", "release", "acme", "--as", "anna@example.org", "--reason", "geprüft"];
    for (const extra of [[], ["--json"]]) {
      const piped = cli(f);
      expect(await runCommand([...args, ...extra], piped.io, () => piped.ops)).toBe(EXIT_NEEDS_TERMINAL);
      expect(piped.err()).toContain("release-needs-terminal");
      const mistyped = cli(f, { typed: "beta" });
      expect(await runCommand([...args, ...extra], mistyped.io, () => mistyped.ops)).not.toBe(EXIT.ok);
    }
    expect(calls).toEqual([]);
  });
});
