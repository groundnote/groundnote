import { afterEach, describe, expect, it } from "vitest";
import { spawnRunner } from "../../src/backup/runner.js";
import { attestStandingDiscard, revokeStandingDiscard, standingCallDiscarder } from "../../src/decision/standing-discard.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import type { OpsDeps } from "../../src/ops/app.js";
import { EXIT_NEEDS_TERMINAL } from "../../src/ops/cli-trust.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import type { ApprovalRerunAnswer } from "../../src/trust/rerun-schemas.js";
import { bottomK, DISCARD_COUNT_MAX, type StandingSampleAnswer } from "../../src/trust/standing-discard.js";
import { parseConfig } from "../../src/config/file.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { searchSettings } from "../../src/domain/rules.js";
import { jsonLogger } from "../../src/log.js";
import { standingOps } from "../../src/main.js";
import { validConfig } from "../support/config.js";
import { closeStores, NOW } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";
import { file, LINES, MANUAL, openMany, seed } from "../support/standing-discard.js";

// The standing discard policy over the ops socket and the CLI (approval-modes.md §17.8, D480, S6): only a person grant
// with `decide` in the scope attests or revokes it, the CLI only at a terminal with the scope typed again and after the
// paged dry run. The writer itself is tested in test/decision/standing-discard.test.ts. Invented names only.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const AGENT_APP = "agent-app@example.org";
const AGENT = "agent@example.org";
const BASE = "/ops/approval/acme/standing-discard";

/** Two pages of a dry run: what an attestation would discard now, per hit (S2/S3 numbers). */
function dryRunPages(): { rerun: OpsDeps["trust"]["approvalRerun"]; calls: { after: number; dryRun: boolean }[] } {
  const calls: { after: number; dryRun: boolean }[] = [];
  const empty = { same: { confirmed: 0, open: 0 }, similar: { confirmed: 0, open: 0 }, excluded: {}, truncated: 0, volume: { first: 0, any: 0, excluded: {} }, union: { same_or_volume_first: 0, same_or_volume_any: 0, duplicate_or_volume_first: 0, duplicate_or_volume_any: 0 } };
  const rerun: OpsDeps["trust"]["approvalRerun"] = (_, scope, request): ApprovalRerunAnswer => {
    calls.push(request);
    const first = request.after === 0;
    return {
      scope, mode: "manual", run: null, dry_run: true, examined: first ? 600 : 40, adopted: [], adopted_by: {}, held: {}, held_exceptions: {}, held_without_exception: 0, held_patterns: {}, held_doubt_sites: {}, held_exception_sets: {},
      held_digit_runs: { by_trigger: {}, by_field: {} }, digit_run_shadow: { would_free: 0, would_leave_no_exception: 0 }, held_duplicates: empty, discarded: {}, would_discard: {},
      would_discard_unattested: first ? { duplicate: 3, volume: 7 } : { duplicate: 2 }, discard_held: {}, next_after: first ? 600 : null,
    };
  };
  return { rerun, calls };
}

async function setup(options: { approvalRerun?: OpsDeps["trust"]["approvalRerun"] } = {}): Promise<OpsFixture> {
  const f = opsFixture({ agentApplicationEmails: new Set([AGENT_APP]), agentEmails: new Set([AGENT]), ...(options.approvalRerun === undefined ? {} : { approvalRerun: options.approvalRerun }) });
  fixtures.push(f);
  f.stores.scopes.create("acme");
  f.stores.scopes.create("beta");
  const people = [["anna@example.org", ["read", "decide"], ["acme"]], ["bert@example.org", ["read"], ["acme"]], ["cleo@example.org", ["read", "decide"], ["beta"]], ["dora@example.org", ["read", "decide"], ["acme"]], [AGENT_APP, ["read", "decide"], ["acme"]], [AGENT, ["read", "decide"], ["acme"]]] as const;
  for (const [email, rights, scopes] of people) {
    expect((await f.post("/ops/grants", { kind: "person", email, scopes, rights })).status).toBe(201);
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

const codeOf = async (response: Response): Promise<[number, unknown]> => [response.status, ((await response.json()) as { error?: string }).error];

describe("/ops/approval/:scope/standing-discard (D480, S6)", () => {
  it("refuses every way but a person with decide in the scope, typed scope and hits, each logged", async () => {
    const f = await setup();
    const attest = (body: object) => f.post(`${BASE}/attest`, body);
    expect(await codeOf(await attest({ as: "anna@example.org", scope: "acme" }))).toEqual([400, "validation-failed"]);
    expect(await codeOf(await attest({ as: "anna@example.org", scope: "acme", hits: ["adopt"] }))).toEqual([400, "validation-failed"]);
    expect(await codeOf(await f.post("/ops/approval/nope/standing-discard/attest", { as: "anna@example.org", scope: "nope", hits: ["duplicate"] }))).toEqual([400, "scope-unknown"]);
    expect(await codeOf(await attest({ as: "anna@example.org", scope: "acme", hits: [] }))).toEqual([400, "no-hits"]);
    expect(await codeOf(await attest({ as: "anna@example.org", scope: "acme", hits: ["volume", "volume-any"] }))).toEqual([400, "hits-conflict"]);
    expect(await codeOf(await attest({ as: "bert@example.org", scope: "acme", hits: ["duplicate"] }))).toEqual([403, "channel-not-allowed"]);
    expect(await codeOf(await attest({ as: "cleo@example.org", scope: "acme", hits: ["duplicate"] }))).toEqual([403, "scope-not-allowed"]);
    expect(await codeOf(await attest({ as: AGENT_APP, scope: "acme", hits: ["duplicate"] }))).toEqual([403, "channel-not-allowed"]);
    expect(await codeOf(await attest({ as: AGENT, scope: "acme", hits: ["duplicate"] }))).toEqual([403, "not-a-person"]);
    expect(await codeOf(await attest({ as: "anna@example.org", scope: "beta", hits: ["duplicate"] }))).toEqual([409, "scope-mismatch"]);
    expect(((await (await f.get(BASE)).json()) as { policies: unknown[] }).policies).toEqual([]);
    const attested = await attest({ as: "anna@example.org", scope: "acme", hits: ["volume", "duplicate"] });
    expect(attested.status).toBe(200);
    const policy = (await attested.json()) as { id: number; hits: string[]; state: string };
    expect(policy).toMatchObject({ hits: ["duplicate", "volume"], state: "active" });
    expect(f.stores.scopes.open("acme").prepare("SELECT attested_by_identity, via FROM standing_discard_policy").get()).toEqual({ attested_by_identity: "anna@example.org", via: "cli" });
    expect(await codeOf(await attest({ as: "anna@example.org", scope: "acme", hits: ["duplicate"] }))).toEqual([409, "already-active"]);
    const revoke = (id: string, as = "anna@example.org") => f.post(`${BASE}/${id}/revoke`, { as });
    expect(await codeOf(await revoke("x"))).toEqual([400, "validation-failed"]);
    expect(await codeOf(await revoke("77"))).toEqual([404, "not-found"]);
    expect(await codeOf(await revoke(String(policy.id), "bert@example.org"))).toEqual([403, "channel-not-allowed"]);
    expect((await revoke(String(policy.id))).status).toBe(200);
    expect(await codeOf(await revoke(String(policy.id)))).toEqual([409, "already-revoked"]);
    const listed = (await (await f.get(BASE)).json()) as { policies: { state: string }[] };
    expect(listed.policies.map((p) => p.state)).toEqual(["revoked"]);
    expect(f.logs.filter((line) => line.includes('"standing-discard-attest-refused"')).length).toBeGreaterThanOrEqual(7);
    expect(f.logs.some((line) => line.includes('"standing-discard-attest"'))).toBe(true);
    expect(f.logs.some((line) => line.includes('"standing-discard-revoke"'))).toBe(true);
  });

  it("P-10574: a person whose grant no longer decides is refused and blocks no later attestation", async () => {
    const f = await setup();
    const grants = (await (await f.get("/ops/grants")).json()) as { grants: { id: string; identity: string }[] };
    const dora = grants.grants.find((g) => g.identity === "dora@example.org");
    expect((await f.post(`/ops/grants/${dora?.id ?? ""}/disable`)).status).toBe(200);
    expect(await codeOf(await f.post(`${BASE}/attest`, { as: "dora@example.org", scope: "acme", hits: ["duplicate"] }))).toEqual([403, "channel-not-allowed"]);
    expect((await f.post(`${BASE}/attest`, { as: "anna@example.org", scope: "acme", hits: ["duplicate"] })).status).toBe(200);
  });

  it("P-10574: the writer's own test answers 403 not-a-decider where the grants read at the write no longer decide", async () => {
    const decides: { id: string; scope: string }[] = [];
    const f = opsFixture({
      standing: {
        attest: (db, scope, person, request) =>
          attestStandingDiscard(db, scope, person, request, {
            now: NOW,
            decides: (grant, on) => {
              decides.push({ id: grant.id, scope: on });
              return false;
            },
          }),
        revoke: (db, _scope, person, id) => revokeStandingDiscard(db, person, id, NOW),
        sample: () => {
          throw new Error("no sample in this test");
        },
      },
    });
    fixtures.push(f);
    f.stores.scopes.create("acme");
    expect((await f.post("/ops/grants", { kind: "person", email: "anna@example.org", scopes: ["acme"], rights: ["read", "decide"] })).status).toBe(201);
    expect(await codeOf(await f.post(`${BASE}/attest`, { as: "anna@example.org", scope: "acme", hits: ["duplicate"] }))).toEqual([403, "not-a-decider"]);
    expect(decides.map((d) => d.scope)).toEqual(["acme"]);
    expect(decides[0]?.id).toMatch(/^person:/);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM standing_discard_policy").pluck().get()).toBe(0);
    expect(f.logs.some((line) => line.includes('"standing-discard-attest-refused"') && line.includes('"not-a-decider"'))).toBe(true);
  });

  it("an attestation discards the next duplicate at intake; after the revocation the next one stays open", async () => {
    const f = await setup();
    const db = f.stores.scopes.open("acme");
    const [original] = seed(db);
    const discard = { discard: standingCallDiscarder({ lexical: DEFAULT_OPTIONS, approval: MANUAL, attesterActive: () => true }) };
    const line = LINES[0] ?? "";
    expect((await f.post(`${BASE}/attest`, { as: "anna@example.org", scope: "acme", hits: ["duplicate"] })).status).toBe(200);
    const copy = file(db, line, "rule", line, discard);
    expect(db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(copy)).toBe("rejected");
    expect(db.prepare("SELECT original_rule_id, via FROM standing_discard_rejection").all()).toEqual([{ original_rule_id: original, via: "intake" }]);
    const policy = db.prepare("SELECT id FROM standing_discard_policy").pluck().get() as number;
    expect((await f.post(`${BASE}/${String(policy)}/revoke`, { as: "anna@example.org" })).status).toBe(200);
    const after = file(db, line, "rule", line, discard);
    expect(db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(after)).toBe("proposed");
    expect(db.prepare("SELECT count(*) FROM standing_discard_rejection").pluck().get()).toBe(1);
  });
});

describe("groundnote approval standing-discard (D480, S6)", () => {
  it("attests only at a terminal with the scope typed again, after the paged dry run per hit", async () => {
    const pages = dryRunPages();
    const f = await setup({ approvalRerun: pages.rerun });
    const args = ["approval", "standing-discard", "attest", "acme", "--as", "anna@example.org", "--hit", "duplicate", "--hit", "volume"];
    const agentShell = cli(f);
    expect(await runCommand([...args, "--json"], agentShell.io, () => agentShell.ops)).toBe(EXIT_NEEDS_TERMINAL);
    expect(agentShell.err()).toContain("attest-needs-terminal");
    expect(pages.calls).toEqual([]);
    const wrong = cli(f, { typed: "beta" });
    expect(await runCommand(args, wrong.io, () => wrong.ops)).not.toBe(EXIT.ok);
    expect(wrong.err()).toContain("not-attested");
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM standing_discard_policy").pluck().get()).toBe(0);
    pages.calls.length = 0;
    const human = cli(f, { typed: "acme" });
    expect(await runCommand(args, human.io, () => human.ops)).toBe(EXIT.ok);
    expect(pages.calls).toEqual([{ after: 0, dryRun: true }, { after: 600, dryRun: true }]);
    expect(human.err()).toContain("dry run over 640 open proposals, nothing stored");
    expect(human.err()).toContain("it would reject 5 now as duplicate");
    expect(human.err()).toContain("it would reject 7 now as volume");
    expect(human.err()).toMatch(/attested standing policy \d+ \(active\): duplicate and volume, attested by anna@example\.org/);
    expect(f.stores.scopes.open("acme").prepare("SELECT hits, via FROM standing_discard_policy").get()).toEqual({ hits: "duplicate+volume", via: "cli" });
    const again = cli(f, { typed: "acme" });
    expect(await runCommand(args, again.io, () => again.ops)).not.toBe(EXIT.ok);
    expect(again.err()).toContain("already-active");
  });

  it("passes the refusals of the route through: no hits, not a person, no right to decide", async () => {
    const f = await setup({ approvalRerun: dryRunPages().rerun });
    const run = async (as: string, hits: string[]) => {
      const c = cli(f, { typed: "acme" });
      const code = await runCommand(["approval", "standing-discard", "attest", "acme", "--as", as, ...hits.flatMap((hit) => ["--hit", hit])], c.io, () => c.ops);
      return { code, err: c.err() };
    };
    expect((await run("anna@example.org", [])).err).toContain("no-hits");
    expect((await run(AGENT, ["duplicate"])).err).toContain("not-a-person");
    expect((await run("bert@example.org", ["duplicate"])).err).toContain("channel-not-allowed");
    const bogus = cli(f, { typed: "acme" });
    expect(await runCommand(["approval", "standing-discard", "attest", "acme", "--as", "anna@example.org", "--hit", "adopt"], bogus.io, () => bogus.ops)).toBe(EXIT.usage);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM standing_discard_policy").pluck().get()).toBe(0);
  });

  it("revokes only at a terminal, lists the policies, and passes not-found and already-revoked through", async () => {
    const f = await setup();
    expect((await f.post(`${BASE}/attest`, { as: "anna@example.org", scope: "acme", hits: ["duplicate"] })).status).toBe(200);
    const revoke = (id: string): string[] => ["approval", "standing-discard", "revoke", "acme", id, "--as", "anna@example.org"];
    const noTerminal = cli(f);
    expect(await runCommand(revoke("1"), noTerminal.io, () => noTerminal.ops)).toBe(EXIT_NEEDS_TERMINAL);
    expect(noTerminal.err()).toContain("revoke-needs-terminal");
    // A-9305: a scope typed wrong calls no ops route, and the policy stays active.
    const mistyped = cli(f, { typed: "acm" });
    const called: string[] = [];
    const counted: OpsCall = (method, path, body) => {
      called.push(`${method} ${path}`);
      return mistyped.ops(method, path, body);
    };
    expect(await runCommand(revoke("1"), mistyped.io, () => counted)).not.toBe(EXIT.ok);
    expect(mistyped.err()).toContain("not-revoked");
    expect(called).toEqual([]);
    expect(f.stores.scopes.open("acme").prepare("SELECT count(*) FROM standing_discard_revocation").pluck().get()).toBe(0);
    const missing = cli(f, { typed: "acme" });
    expect(await runCommand(revoke("77"), missing.io, () => missing.ops)).not.toBe(EXIT.ok);
    expect(missing.err()).toContain("not-found");
    const human = cli(f, { typed: "acme" });
    expect(await runCommand(revoke("1"), human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.err()).toMatch(/revoked standing policy 1 \(revoked /);
    const twice = cli(f, { typed: "acme" });
    expect(await runCommand(revoke("1"), twice.io, () => twice.ops)).not.toBe(EXIT.ok);
    expect(twice.err()).toContain("already-revoked");
    const lister = cli(f);
    expect(await runCommand(["approval", "standing-discard", "list", "acme"], lister.io, () => lister.ops)).toBe(EXIT.ok);
    expect(lister.out()).toMatch(/^standing policy 1 \(revoked .+\): duplicate, attested by anna@example\.org at .+; rejected duplicate 0\n$/);
  });
});

describe("groundnote approval standing-discard sample (E-083)", () => {
  /** An extraction's source over the bound: from the 31st first version on, each proposal goes as volume. */
  async function stocked(): Promise<OpsFixture> {
    const f = await setup();
    const db = f.stores.scopes.open("acme");
    seed(db);
    openMany(db, 60);
    return f;
  }
  const SAMPLE = `${BASE}/sample`;
  const tables = (f: OpsFixture): unknown =>
    f.stores.scopes.open("acme").prepare("SELECT (SELECT count(*) FROM decision) AS decisions, (SELECT count(*) FROM rule_version) AS versions, (SELECT count(*) FROM standing_discard_policy) AS policies").get();

  it("draws at most the limit of what volume-any would reject, the same again with the seed, and stores nothing", async () => {
    const f = await stocked();
    const before = tables(f);
    const first = (await (await f.post(SAMPLE, { hit: "volume-any", limit: 5, seed: 7 })).json()) as { seed: number; matched: number; examined: number; sample: { rule_id: string; exceptions: string[]; volume_at: number | null }[] };
    expect(first.seed).toBe(7);
    expect(first.matched).toBeGreaterThan(5);
    expect(first.sample).toHaveLength(5);
    expect(first.sample.every((item) => item.volume_at !== null && item.exceptions[item.volume_at] === "volume")).toBe(true);
    const again = (await (await f.post(SAMPLE, { hit: "volume-any", limit: 5, seed: 7 })).json()) as { sample: { rule_id: string }[] };
    expect(again.sample.map((i) => i.rule_id)).toEqual(first.sample.map((i) => i.rule_id));
    // Drawn over the whole stock: not simply the first five that match in reading order, but the five smallest keys.
    const all = (await (await f.post(SAMPLE, { hit: "volume-any", limit: 100, seed: 7 })).json()) as { sample: { rule_id: string }[] };
    expect(all.sample).toHaveLength(first.matched);
    expect(first.sample.map((i) => i.rule_id)).toEqual(all.sample.slice(0, 5).map((i) => i.rule_id));
    expect(first.sample.map((i) => i.rule_id)).not.toEqual(all.sample.map((i) => i.rule_id).sort().slice(0, 5));
    expect(tables(f)).toEqual(before);
    expect(await codeOf(await f.post(SAMPLE, { hit: "volume-any", limit: 0 }))).toEqual([400, "validation-failed"]);
    expect(await codeOf(await f.post(SAMPLE, { hit: "volume-any", limit: 101 }))).toEqual([400, "validation-failed"]);
    // A later page needs the first page's seed (A-9955): a seed drawn anew per page would mix draws.
    expect(await codeOf(await f.post(SAMPLE, { hit: "volume-any", after: 200 }))).toEqual([400, "validation-failed"]);
    expect((await f.post(SAMPLE, { hit: "volume-any", after: 200, seed: 7 })).status).toBe(200);
    for (const after of [-1, 1.5, "200"]) expect(await codeOf(await f.post(SAMPLE, { hit: "volume-any", seed: 7, after }))).toEqual([400, "validation-failed"]);
    expect((await f.post(`${BASE}/attest`, { as: "anna@example.org", scope: "acme", hits: ["volume-any"] })).status).toBe(200);
    expect(await codeOf(await f.post(SAMPLE, { hit: "volume-any" }))).toEqual([409, "already-active"]);
  });

  it("runs without a terminal, names the seed and the place of volume, and prints JSON with --json", async () => {
    const f = await stocked();
    const shell = cli(f);
    expect(await runCommand(["approval", "standing-discard", "sample", "acme", "--hit", "volume-any", "--limit", "3", "--seed", "11"], shell.io, () => shell.ops)).toBe(EXIT.ok);
    expect(shell.err()).toMatch(/^3 of \d+ proposals volume-any would reject now, of \d+ read; seed 11\n$/);
    expect(shell.out().split("\n").filter((line) => line !== "")).toHaveLength(3);
    expect(shell.out()).toMatch(/\[volume[^\]]*, volume at 1\]: Die Muttern Nr\. \d+ kommen aus dem Lager Nord\./);
    const json = cli(f);
    expect(await runCommand(["approval", "standing-discard", "sample", "acme", "--hit", "volume-any", "--limit", "3", "--seed", "11", "--json"], json.io, () => json.ops)).toBe(EXIT.ok);
    expect((JSON.parse(json.out()) as { seed: number; sample: unknown[] }).sample).toHaveLength(3);
    const bad = cli(f);
    expect(await runCommand(["approval", "standing-discard", "sample", "acme", "--hit", "adopt"], bad.io, () => bad.ops)).toBe(EXIT.usage);
  });

  /** A host that answers `pages` pages of 200, one match each, and names seed 42 where the call carried none. */
  function pagedHost(pages: number, bodies: { after: number; seed?: number; limit: number }[]): OpsCall {
    return (_method, _target, body) => {
      const request = body as { after: number; seed?: number; limit: number };
      bodies.push(request);
      const item = { rule_id: `acme-${String(request.after)}`, source_id: "mail:<x@example.org>", statement: "Die Muttern kommen aus dem Lager Nord.", exceptions: ["volume"], volume_at: 0 };
      const next = request.after + 200 < pages * 200 ? request.after + 200 : null;
      return Promise.resolve({ status: 200, body: { scope: "acme", hit: "volume-any", seed: request.seed ?? 42, examined: 200, matched: 1, sample: [item], next_after: next } });
    };
  }

  it("asks page after page with the first page's seed and keeps the smallest keys of all (A-9955)", async () => {
    const f = await setup();
    const shell = cli(f);
    const bodies: { after: number; seed?: number; limit: number }[] = [];
    expect(await runCommand(["approval", "standing-discard", "sample", "acme", "--hit", "volume-any", "--limit", "3", "--json"], shell.io, () => pagedHost(4, bodies))).toBe(EXIT.ok);
    expect(bodies.map((b) => b.after)).toEqual([0, 200, 400, 600]);
    expect(bodies[0]).not.toHaveProperty("seed");
    expect(bodies.slice(1).every((b) => b.seed === 42 && b.limit === 3)).toBe(true);
    const answer = JSON.parse(shell.out()) as StandingSampleAnswer;
    expect(answer).toMatchObject({ scope: "acme", seed: 42, examined: 800, capped: false, matched: 4 });
    const all = [0, 200, 400, 600].map((after) => ({ rule_id: `acme-${String(after)}`, source_id: "mail:<x@example.org>", statement: "Die Muttern kommen aus dem Lager Nord.", exceptions: ["volume"], volume_at: 0 }));
    expect(answer.sample).toEqual(bottomK(all, 42, 3));
  });

  it("stops at DISCARD_COUNT_MAX and names the draw capped (A-9323)", async () => {
    const f = await setup();
    const shell = cli(f);
    const bodies: { after: number; seed?: number; limit: number }[] = [];
    expect(await runCommand(["approval", "standing-discard", "sample", "acme", "--hit", "volume-any", "--seed", "5", "--json"], shell.io, () => pagedHost(100, bodies))).toBe(EXIT.ok);
    expect(bodies).toHaveLength(DISCARD_COUNT_MAX / 200);
    expect(bodies.every((b) => b.seed === 5 && b.limit === 30)).toBe(true);
    expect(JSON.parse(shell.out()) as StandingSampleAnswer).toMatchObject({ seed: 5, examined: DISCARD_COUNT_MAX, capped: true, matched: DISCARD_COUNT_MAX / 200 });
    // At the cap exactly with nothing left: not capped.
    const last = cli(f);
    expect(await runCommand(["approval", "standing-discard", "sample", "acme", "--hit", "volume-any", "--json"], last.io, () => pagedHost(DISCARD_COUNT_MAX / 200, []))).toBe(EXIT.ok);
    expect(JSON.parse(last.out()) as StandingSampleAnswer).toMatchObject({ examined: DISCARD_COUNT_MAX, capped: false });
  });
});

// The page's dry run of a scope goes with each standing attestation or revocation written over ops (D498, review R3 of
// #577), as with those of the page; a refused one leaves it.
describe("standingOps: the page's dry run is dropped after each write, not after a refusal (D498)", () => {
  it("calls forget with the scope after an attestation and a revocation that were written, never after a refused one", () => {
    const f = opsFixture();
    fixtures.push(f);
    f.stores.scopes.create("acme");
    const db = f.stores.scopes.open("acme");
    const grant = f.stores.ops.createGrant({ kind: "person", auth: "email", identity: "anna@example.org", scopes: ["acme"], rights: ["read", "decide"], label: null });
    const forgotten: string[] = [];
    const ops = standingOps(
      { follow: () => ({ now: NOW, search: searchSettings(parseConfig(validConfig())), approval: undefined, feeders: [], release: undefined, log: jsonLogger(() => undefined), absorb: absorbCorroborating, agentEmails: new Set() }), lexical: DEFAULT_OPTIONS, approval: undefined, ops: f.stores.ops, agentEmails: new Set() },
      (scope) => {
        forgotten.push(scope);
      },
    );
    const person = { grantId: grant.id, identity: "anna@example.org", agentEmails: new Set<string>(), via: "cli" as const };
    const mismatch = ops.attest(db, "acme", person, { scope: "beta", hits: ["duplicate"] });
    expect(mismatch.ok).toBe(false);
    expect(forgotten).toEqual([]);
    const attested = ops.attest(db, "acme", person, { scope: "acme", hits: ["duplicate"] });
    if (!attested.ok) throw new Error(attested.error.code);
    expect(forgotten).toEqual(["acme"]);
    expect(ops.revoke(db, "acme", person, 77).ok).toBe(false);
    expect(forgotten).toEqual(["acme"]);
    expect(ops.revoke(db, "acme", person, attested.policy.id).ok).toBe(true);
    expect(forgotten).toEqual(["acme", "acme"]);
    expect(ops.revoke(db, "acme", person, attested.policy.id).ok).toBe(false);
    expect(forgotten).toEqual(["acme", "acme"]);
  });
});
