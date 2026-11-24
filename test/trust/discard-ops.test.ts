import { afterEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { EXIT_NEEDS_TERMINAL } from "../../src/ops/cli-trust.js";
import { checkDiscardPolicies } from "../../src/ops/doctor/approval-checks.js";
import { OpsStatus } from "../../src/ops/schemas.js";
import { closeStores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";

// The discard policy over the ops socket and the CLI (approval-modes.md §17, D465). Only a person grant with `decide`
// attests or revokes, never an agent application's e-mail; the CLI asks at a terminal for the typed scope. The policy
// itself is tested in test/decision/discard-policy.test.ts. Invented names only.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const AGENT = "agent-app@example.org";

async function setup(): Promise<OpsFixture> {
  const f = opsFixture({ agentApplicationEmails: new Set([AGENT]) });
  fixtures.push(f);
  f.stores.scopes.create("acme");
  for (const [email, rights] of [["anna@example.org", ["read", "decide"]], ["bert@example.org", ["read"]], [AGENT, ["read", "decide"]]] as const) {
    expect((await f.post("/ops/grants", { kind: "person", email, scopes: ["acme"], rights })).status).toBe(201);
  }
  return f;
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
    const response = method === "GET" ? await f.get(path) : await f.post(path, body);
    return { status: response.status, body: await response.json() };
  };
  return { io, out: () => out, err: () => err, ops };
}

const POLICIES = "/ops/approval/acme/discard-policies";

describe("/ops/approval/:scope/discard-policies and groundnote approval discard-policy (D465)", () => {
  it("drafts, previews and refuses an agent's e-mail, a grant without decide and another count before anything is attested", async () => {
    const f = await setup();
    const drafted = await f.post(POLICIES, { exception: "volume", source_kind: "mail" });
    expect(drafted.status).toBe(201);
    const policy = (await drafted.json()) as { id: number; policy_sha256: string; state: string };
    expect(policy.state).toBe("draft");
    expect((await f.post(POLICIES, { exception: "volume", statement: "x" })).status).toBe(400);
    expect((await f.post(POLICIES, { exception: "payment" })).status).toBe(400);
    const preview = (await (await f.get(`${POLICIES}/${String(policy.id)}`)).json()) as { dry_run_count: number; match_sha256: string };
    expect(preview.dry_run_count).toBe(0);
    expect(preview.match_sha256).toMatch(/^[0-9a-f]{64}$/);
    const body = { as: "anna@example.org", policy_sha256: policy.policy_sha256, dry_run_count: 0, match_sha256: preview.match_sha256 };
    expect((await f.post(`${POLICIES}/${String(policy.id)}/attest`, { ...body, as: AGENT })).status).toBe(403);
    expect((await f.post(`${POLICIES}/${String(policy.id)}/attest`, { ...body, as: "bert@example.org" })).status).toBe(403);
    expect((await f.post(`${POLICIES}/${String(policy.id)}/attest`, body, null)).status).toBe(401);
    const moved = await f.post(`${POLICIES}/${String(policy.id)}/attest`, { ...body, dry_run_count: 3 });
    expect(moved.status).toBe(409);
    expect(await moved.json()).toMatchObject({ error: "dry-run-mismatch", dry_run_count: 0 });
    const otherSet = await f.post(`${POLICIES}/${String(policy.id)}/attest`, { ...body, match_sha256: "a".repeat(64) });
    expect(otherSet.status).toBe(409);
    expect(await otherSet.json()).toMatchObject({ error: "match-changed" });
    expect((await f.post(`${POLICIES}/${String(policy.id)}/attest`, { as: "anna@example.org", policy_sha256: policy.policy_sha256, dry_run_count: 0 })).status).toBe(400);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM discard_policy_attestation").pluck().get()).toBe(0);
    expect((await f.post(`${POLICIES}/${String(policy.id)}/revoke`, { as: AGENT })).status).toBe(403);
  });

  it("attests and revokes at a terminal with the typed scope, never without one", async () => {
    const f = await setup();
    const drafter = cli(f);
    expect(await runCommand(["approval", "discard-policy", "draft", "acme", "--source-kind", "mail"], drafter.io, () => drafter.ops)).toBe(EXIT.ok);
    expect(drafter.err()).toContain("drafted policy 1 (draft): reject where first exception volume, source kind mail");
    const agentShell = cli(f);
    expect(await runCommand(["approval", "discard-policy", "attest", "acme", "1", "--as", "anna@example.org", "--json"], agentShell.io, () => agentShell.ops)).toBe(EXIT_NEEDS_TERMINAL);
    expect(agentShell.err()).toContain("attest-needs-terminal");
    const wrong = cli(f, { typed: "beta" });
    await expect(runCommand(["approval", "discard-policy", "attest", "acme", "1", "--as", "anna@example.org"], wrong.io, () => wrong.ops)).resolves.not.toBe(EXIT.ok);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM discard_policy_attestation").pluck().get()).toBe(0);
    const human = cli(f, { typed: "acme" });
    expect(await runCommand(["approval", "discard-policy", "attest", "acme", "1", "--as", "anna@example.org"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.err()).toContain("it would reject 0 open proposals now (set ");
    expect(f.stores.scopes.open("acme").prepare("SELECT attested_by_identity, via FROM discard_policy_attestation").get()).toEqual({ attested_by_identity: "anna@example.org", via: "cli" });
    const applier = cli(f);
    expect(await runCommand(["approval", "discard-policy", "apply", "acme", "--dry-run"], applier.io, () => applier.ops)).toBe(EXIT.ok);
    expect(applier.err()).toContain("policy 1: 0 read, 0 would reject");
    const noTerminal = cli(f);
    expect(await runCommand(["approval", "discard-policy", "revoke", "acme", "1", "--as", "anna@example.org"], noTerminal.io, () => noTerminal.ops)).toBe(EXIT_NEEDS_TERMINAL);
    const revoker = cli(f, { typed: "acme" });
    expect(await runCommand(["approval", "discard-policy", "revoke", "acme", "1", "--as", "anna@example.org"], revoker.io, () => revoker.ops)).toBe(EXIT.ok);
    const lister = cli(f);
    expect(await runCommand(["approval", "discard-policy", "list", "acme"], lister.io, () => lister.ops)).toBe(EXIT.ok);
    expect(lister.out()).toContain("policy 1 (revoked)");
    expect(f.logs.some((line) => line.includes('"discard-policy-attest"'))).toBe(true);
    // doctor names the applied count per attested policy from the ops status.
    const status = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(status.scopes.find((s) => s.scope === "acme")?.discard_policies).toEqual([{ id: 1, state: "revoked", applied: 0, attester_active: null }]);
    expect(checkDiscardPolicies(status)).toEqual({ id: "approval-discard", status: "ok", message: "acme policy 1 (revoked) rejected 0", remedy: null });
  });

  it("withdraws a draft over the socket and the CLI, and apply --after needs --policy (#432 R3, R7)", async () => {
    const f = await setup();
    const drafted = (await (await f.post(POLICIES, { exception: "volume", source_kind: "mail" })).json()) as { id: number };
    const withdrawn = await f.post(`${POLICIES}/${String(drafted.id)}/withdraw`, {});
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toMatchObject({ state: "withdrawn" });
    expect((await f.post(`${POLICIES}/${String(drafted.id)}/withdraw`, {})).status).toBe(409);
    expect((await f.post(`${POLICIES}/${String(drafted.id)}/withdraw`, {}, null)).status).toBe(401);
    expect(await runCommand(["approval", "discard-policy", "draft", "acme", "--source-kind", "mail"], cli(f).io, () => cli(f).ops)).toBe(EXIT.ok);
    const withdrawer = cli(f);
    expect(await runCommand(["approval", "discard-policy", "withdraw", "acme", "2"], withdrawer.io, () => withdrawer.ops)).toBe(EXIT.ok);
    expect(withdrawer.err()).toContain("withdrew policy 2 (withdrawn)");
    const applier = cli(f);
    expect(await runCommand(["approval", "discard-policy", "apply", "acme", "--after", "5"], applier.io, () => applier.ops)).toBe(EXIT.usage);
    expect(applier.err()).toContain("--after needs --policy <id>");
    const scoped = cli(f);
    expect(await runCommand(["approval", "discard-policy", "apply", "acme", "--policy", "2", "--after", "5", "--dry-run"], scoped.io, () => scoped.ops)).toBe(EXIT.ok);
  });

  it("warns in doctor while an active policy halts because its attester no longer decides (#432 R8)", async () => {
    const f = await setup();
    const policy = (await (await f.post(POLICIES, { exception: "volume", source_kind: "mail" })).json()) as { id: number; policy_sha256: string };
    const preview = (await (await f.get(`${POLICIES}/${String(policy.id)}`)).json()) as { match_sha256: string };
    const body = { as: "anna@example.org", policy_sha256: policy.policy_sha256, dry_run_count: 0, match_sha256: preview.match_sha256 };
    expect((await f.post(`${POLICIES}/${String(policy.id)}/attest`, body)).status).toBe(200);
    const active = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(checkDiscardPolicies(active)).toMatchObject({ status: "ok", message: "acme policy 1 (active) rejected 0" });
    const anna = f.stores.ops.listGrants().find((g) => g.identity === "anna@example.org");
    expect((await f.post(`/ops/grants/${anna?.id ?? ""}/disable`, {})).status).toBe(200);
    const halted = OpsStatus.parse(await (await f.get("/ops/status")).json());
    expect(halted.scopes.find((s) => s.scope === "acme")?.discard_policies).toEqual([{ id: 1, state: "active", applied: 0, attester_active: false }]);
    expect(checkDiscardPolicies(halted)).toMatchObject({ status: "warn", message: "acme policy 1 (active, halted) rejected 0" });
  });
});
