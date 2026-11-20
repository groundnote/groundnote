import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { decide, parseDecision } from "../../src/decision/decide.js";
import { adopt } from "../../src/decision/policy/adopt.js";
import { RetractRequest } from "../../src/decision/policy/retract.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { openAsk } from "../../src/trust/asks.js";
import { basisOf } from "../../src/trust/level.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { EXIT_NEEDS_TERMINAL } from "../../src/ops/cli-trust.js";
import { spawnRunner } from "../../src/backup/runner.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";
import { closeStores, insert, jamieSource, NOW, ruleRow, version } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";
import { MANUAL, tombstone } from "../support/redaction.js";

// Attesting on use by CLI (architecture.md §17.6, §17.10 V3b, E-008). Invented data only.
// NOW is 2026-11-05T12:00Z = 13:00 CET; the next Berlin midnight is 23:00Z, 39600 s later.

const fixtures: OpsFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const ANNA = "anna@example.org";
const QUOTE = "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen";
const idOf = (seq: number): string => `acme-${String(seq).padStart(4, "0")}`;

function classify(db: Db, id: string, exceptions = "[]", mode: "manual" | "autonomous" = "manual"): number {
  const manual = mode === "manual";
  const row = { rule_id: id, version: 1, ruleset: "r1", mode, classes: "[]", exceptions, patterns: "[]", detector: "[]", sender: manual ? "none" : "internal", sender_basis: manual ? "none" : "domain", model: null, outcome: manual ? "review" : "auto", reasons: manual ? '["manual"]' : "[]", basis: manual ? "mode-manual" : "class-review:x", classified_at: NOW.toISOString() };
  return Number(insert(db, "classification", row).lastInsertRowid);
}

/** A scope with `rules` proposals on a manual source, each classified without an exception, and Anna's person grant. */
function setup(rules = 1, payment?: number, agentApplicationEmails?: ReadonlySet<string>): { f: OpsFixture; db: Db } {
  const f = opsFixture(agentApplicationEmails === undefined ? {} : { agentApplicationEmails });
  fixtures.push(f);
  f.stores.scopes.create("acme");
  const db = f.stores.scopes.open("acme");
  insert(db, "source", { id: MANUAL, kind: "manual", title: null, occurred_at: null, sender: null, thread: null, link: null, excerpt: null, fulltext_sha256: null, fetched_at: NOW.toISOString(), feeder: "service:1" });
  for (let seq = 1; seq <= rules; seq++) {
    insert(db, "rule", ruleRow(seq));
    insert(db, "rule_version", version({ rule_id: idOf(seq), source_id: MANUAL, timestamp_s: null }));
    classify(db, idOf(seq), seq === payment ? '["payment"]' : "[]");
  }
  f.stores.ops.createGrant({ kind: "person", auth: "email", identity: ANNA, scopes: ["acme"], rights: ["read", "decide"], label: null });
  return { f, db };
}

const attestOf = (f: OpsFixture, seq = 1, body: Record<string, unknown> = {}): Promise<Response> =>
  f.post(`/ops/rules/acme/${idOf(seq)}/attest`, { version: 1, quote: QUOTE, as: ANNA, ...body });
const count = (db: Db, table: string): number => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
const json = async (response: Response): Promise<Record<string, unknown>> => (await response.json()) as Record<string, unknown>;

describe("POST /ops/rules/:scope/:id/attest (§17.6)", () => {
  it("confirms a proposal as the named person: reason attest:cli, basis operator_on_use, one search_log row and a process log line", async () => {
    const { f, db } = setup();
    const response = await attestOf(f);
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ ref: "rule/acme-0001@2", trust: { level: "confirmed", basis: "operator_on_use", conflicts: [] }, decided_at: NOW.toISOString(), ask_id: null });
    expect(db.prepare("SELECT kind, decided_by, decided_by_identity, reason FROM decision").all()).toEqual([{ kind: "confirm", decided_by: "person:1", decided_by_identity: ANNA, reason: "attest:cli" }]);
    expect(db.prepare("SELECT grant_id, channel, operation, outcome, refs FROM search_log").all()).toEqual([
      { grant_id: "person:1", channel: "approval", operation: "attest", outcome: 200, refs: JSON.stringify(["rule/acme-0001@2"]) },
    ]);
    expect(f.logs.some((line) => line.includes('"attest"') && line.includes("person:1") && !line.includes(ANNA))).toBe(true);
  });

  it("closes an open ask with the decision's id, names it in the reason, and the head reads operator_on_use", async () => {
    const { f, db } = setup();
    const asked = openAsk(db, { ruleId: idOf(1), version: 1, askedBy: "agent:1", kind: "agent", reason: "Ich brauche das für das Angebot", now: NOW, zone: "Europe/Berlin" });
    expect(asked.ok).toBe(true);
    const response = await attestOf(f);
    expect(await json(response)).toMatchObject({ ask_id: 1 });
    const decision = db.prepare("SELECT id, reason FROM decision").get() as { id: number; reason: string };
    expect(decision.reason).toBe("attest:cli:ask-1");
    expect(db.prepare("SELECT outcome, closed_by, decision_id FROM trust_ask").get()).toEqual({ outcome: "confirmed", closed_by: "person:1", decision_id: decision.id });
    expect(basisOf(db, { rule_id: idOf(1), version: 2, status: "confirmed" })).toBe("operator_on_use");
  });

  it("gives a rule the policy adopted a person's review without change; a second attest is already-confirmed", async () => {
    const { f, db } = setup();
    // A meeting whose transcript still holds the quote, so check 5 finds it in the current source version.
    insert(db, "source", jamieSource());
    insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 0, speaker: "Anna", text: QUOTE });
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: idOf(2) }));
    const classified = classify(db, idOf(2), "[]", "autonomous");
    db.transaction(() => adopt(db, idOf(2), { id: classified, ruleset: "r1", mode: "autonomous" }, { now: NOW, lexical: DEFAULT_OPTIONS, release: undefined }))();
    expect(basisOf(db, { rule_id: idOf(2), version: 2, status: "confirmed" })).toBe("policy");
    const response = await attestOf(f, 2, { version: 2 });
    expect(await json(response)).toMatchObject({ ref: "rule/acme-0002@2", trust: { level: "confirmed", basis: "operator_on_use" } });
    expect(db.prepare("SELECT kind, decided_by, reason, new_version FROM decision WHERE origin = 'grant'").all()).toEqual([{ kind: "review", decided_by: "person:1", reason: "attest:cli", new_version: null }]);
    const again = await attestOf(f, 2, { version: 2 });
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ error: "already-confirmed", current: "rule/acme-0002@2" });
  });

  it("gives a confirmed version no decision led to (basis null) a person's review, like an adoption without a person (#404)", async () => {
    const { f, db } = setup();
    insert(db, "source", jamieSource());
    insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 0, speaker: "Anna", text: QUOTE });
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: idOf(2) }));
    classify(db, idOf(2));
    insert(db, "rule_version", version({ rule_id: idOf(2), version: 2, status: "confirmed", reason: "confirmed", changed_at: "2026-10-01T08:00:00Z" }));
    expect(basisOf(db, { rule_id: idOf(2), version: 2, status: "confirmed" })).toBeNull();
    const response = await attestOf(f, 2, { version: 2 });
    expect(await json(response)).toMatchObject({ ref: "rule/acme-0002@2", trust: { level: "confirmed", basis: "operator_on_use" } });
    expect(db.prepare("SELECT kind, decided_by, reason, new_version FROM decision WHERE rule_id = ?").all(idOf(2))).toEqual([{ kind: "review", decided_by: "person:1", reason: "attest:cli", new_version: null }]);
  });

  it("check 1: --as of an agent, a service, a disabled grant, one without decide or without the scope, or nobody is refused, nothing written", async () => {
    const { f, db } = setup();
    const ops = f.stores.ops;
    ops.createGrant({ kind: "agent", auth: "access-agent", identity: "bot@example.org", scopes: ["acme"], rights: ["read"], label: null, expiresInDays: 30 });
    ops.createGrant({ kind: "service", auth: "access-service", identity: "svc@example.org", scopes: ["acme"], rights: ["read"], label: null });
    const off = ops.createGrant({ kind: "person", auth: "email", identity: "off@example.org", scopes: ["acme"], rights: ["read", "decide"], label: null });
    ops.disableGrant(off.id);
    ops.createGrant({ kind: "person", auth: "email", identity: "reader@example.org", scopes: ["acme"], rights: ["read"], label: null });
    ops.createGrant({ kind: "person", auth: "email", identity: "beta@example.org", scopes: ["beta"], rights: ["read", "decide"], label: null });
    const cases: [string, string][] = [
      ["bot@example.org", "channel-not-allowed"],
      ["svc@example.org", "channel-not-allowed"],
      ["off@example.org", "channel-not-allowed"],
      ["reader@example.org", "channel-not-allowed"],
      ["nobody@example.org", "channel-not-allowed"],
      ["beta@example.org", "scope-not-allowed"],
    ];
    for (const [as, code] of cases) {
      const response = await attestOf(f, 1, { as });
      expect([as, response.status, (await json(response)).error]).toEqual([as, 403, code]);
    }
    expect([count(db, "decision"), count(db, "search_log"), db.prepare("SELECT status FROM current_version").pluck().get()]).toEqual([0, 0, "proposed"]);
  });

  it("checks 3–8 refuse in order with their codes and write no decision; a payment exception and a conflict name the page", async () => {
    const { f, db } = setup(5, 3);
    insert(db, "source", jamieSource());
    insert(db, "rule", ruleRow(6));
    insert(db, "rule_version", version({ rule_id: idOf(6) }));
    classify(db, idOf(6));
    db.prepare(
      `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, valid_from, created_at, created_by, follows_proposal)
       VALUES (1, 'acme-l0001', 'rule/acme-0004', 'rule/acme-0005', 'contradicts', 'proposed', 0.4, 'the box size differs', '2026-03-12T10:00:00Z', '2026-03-12T10:00:00Z', 'agent:1', 0)`,
    ).run();
    tombstone(db, "rule/acme-0002");
    const cases: [Promise<Response>, number, Record<string, unknown>][] = [
      [attestOf(f, 99), 404, { error: "not-found" }],
      [attestOf(f, 1, { version: 2 }), 409, { error: "version-outdated", current: "rule/acme-0001@1" }],
      [attestOf(f, 2), 409, { error: "redacted" }],
      [attestOf(f, 1, { quote: "ganz etwas anderes als das Zitat" }), 409, { error: "quote-mismatch" }],
      [attestOf(f, 6), 422, { error: "quote-not-found" }],
      [attestOf(f, 3), 409, { error: "mandatory-exception", approval_url: "https://groundnote.example.org/approval/rules/acme-0003" }],
      [attestOf(f, 4), 409, { error: "conflict", approval_url: "https://groundnote.example.org/approval/rules/acme-0004" }],
    ];
    for (const [pending, status, body] of cases) {
      const response = await pending;
      expect([response.status, await json(response)]).toEqual([status, expect.objectContaining(body)]);
    }
    expect(count(db, "decision")).toBe(0);
    expect(db.prepare("SELECT DISTINCT operation FROM search_log").pluck().all()).toEqual(["attest"]);
  });

  it("refuses a proposal with a look-alike word and no mandatory exception as mandatory-exception (check 6, S4)", async () => {
    const { f, db } = setup(1);
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: idOf(2), source_id: MANUAL, timestamp_s: null, speaker: "Søren Berg" }));
    classify(db, idOf(2));
    const response = await attestOf(f, 2);
    expect([response.status, await json(response)]).toEqual([409, { error: "mandatory-exception", approval_url: "https://groundnote.example.org/approval/rules/acme-0002" }]);
    expect(count(db, "decision")).toBe(0);
  });

  it("refuses a statement a person already confirmed", async () => {
    const { f, db } = setup();
    decide(db, idOf(1), { decision: "confirm", version: 1 }, { grantId: "person:1", identity: ANNA, now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE });
    const response = await attestOf(f, 1, { version: 2 });
    expect([response.status, (await json(response)).error]).toEqual([409, "already-confirmed"]);
  });

  it("R1/R5: a superseded head and a replaced proposal answer superseded before the version, with current", async () => {
    const { f, db } = setup(4);
    const person = { grantId: "person:1", identity: ANNA, now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE };
    decide(db, idOf(1), { decision: "confirm", version: 1 }, person);
    decide(db, idOf(1), { decision: "revoke", version: 2, reason: "no longer true", valid_until: "2026-11-05" }, person);
    insert(db, "proposal_expiry", { seq: 1, rule_id: idOf(2), version: 1, expired_at: NOW.toISOString(), ttl_days: 30 });
    insert(db, "proposal_replaced", { rule_id: idOf(2), version: 1, by_rule_id: idOf(3), cause: "expired", source_version: null, replaced_at: NOW.toISOString() });
    insert(db, "rule_source_check", { rule_id: idOf(4), rule_version: 1, source_id: MANUAL, source_version: 1, outcome: "proposed", at: NOW.toISOString() });
    insert(db, "proposal_replaced", { rule_id: idOf(4), version: 1, by_rule_id: null, cause: "source-version", source_version: 2, replaced_at: NOW.toISOString() });
    const cases: [number, number, string][] = [
      [1, 1, "rule/acme-0001@3"],
      [1, 3, "rule/acme-0001@3"],
      [2, 1, "rule/acme-0003@1"],
      [2, 7, "rule/acme-0003@1"],
      [4, 1, "rule/acme-0004@1"],
    ];
    for (const [seq, n, current] of cases) {
      const response = await attestOf(f, seq, { version: n });
      expect([seq, n, response.status, await json(response)]).toEqual([seq, n, 409, { error: "superseded", current }]);
    }
    expect(count(db, "decision")).toBe(2);
  });

  it("R4: the first refusal wins: a redacted rule with a wrong quote is redacted (check 7 before 5)", async () => {
    const { f, db } = setup();
    tombstone(db, "rule/acme-0001");
    const response = await attestOf(f, 1, { quote: "ganz etwas anderes als das Zitat" });
    expect([response.status, (await json(response)).error]).toEqual([409, "redacted"]);
  });

  it("R4: a review of a policy-adopted rule closes the open ask with its decision_id", async () => {
    const { f, db } = setup(1);
    insert(db, "source", jamieSource());
    insert(db, "source_segment", { source_id: "jamie:m1", n: 1, start_s: 0, speaker: "Anna", text: QUOTE });
    insert(db, "rule", ruleRow(2));
    insert(db, "rule_version", version({ rule_id: idOf(2) }));
    const classified = classify(db, idOf(2), "[]", "autonomous");
    db.transaction(() => adopt(db, idOf(2), { id: classified, ruleset: "r1", mode: "autonomous" }, { now: NOW, lexical: DEFAULT_OPTIONS, release: undefined }))();
    expect(openAsk(db, { ruleId: idOf(2), version: 2, askedBy: "agent:1", kind: "agent", reason: "Ich brauche das für das Angebot", now: NOW, zone: "Europe/Berlin" }).ok).toBe(true);
    const response = await attestOf(f, 2, { version: 2 });
    expect(await json(response)).toMatchObject({ ref: "rule/acme-0002@2", ask_id: 1 });
    const decision = db.prepare("SELECT id, kind, reason FROM decision WHERE origin = 'grant'").get() as { id: number; kind: string; reason: string };
    expect([decision.kind, decision.reason]).toEqual(["review", "attest:cli:ask-1"]);
    expect(db.prepare("SELECT outcome, closed_by, decision_id FROM trust_ask").get()).toEqual({ outcome: "confirmed", closed_by: "person:1", decision_id: decision.id });
  });

  it("S2: --as an e-mail of access.agent_emails (D431) is channel-not-allowed, nothing written", async () => {
    const { f, db } = setup(1, undefined, new Set([ANNA]));
    const response = await attestOf(f);
    expect([response.status, (await json(response)).error]).toEqual([403, "channel-not-allowed"]);
    expect([count(db, "decision"), count(db, "search_log")]).toEqual([0, 0]);
  });

  it("S3: only confirm and review count toward the day limit; a retract reason cannot start attest:", async () => {
    const { f, db } = setup(21);
    const person = { grantId: "person:1", identity: ANNA, now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE };
    // decide() itself does not parse: 20 rejections carrying such a reason are no attests.
    for (let seq = 2; seq <= 21; seq++) expect(decide(db, idOf(seq), { decision: "reject", version: 1, reason: "attest:cli" }, person).ok).toBe(true);
    expect((await attestOf(f)).status).toBe(200);
    expect(RetractRequest.safeParse({ version: 1, reason: "attest:cli" }).success).toBe(false);
  });

  it("check 8: the 21st attest of the grant's zone day is attest-limit with retry_after_s to the Berlin midnight", async () => {
    const { f, db } = setup(21);
    for (let seq = 1; seq <= 20; seq++) expect((await attestOf(f, seq)).status).toBe(200);
    const response = await attestOf(f, 21);
    expect([response.status, await json(response)]).toEqual([429, { error: "attest-limit", retry_after_s: 39600 }]);
    expect(db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(idOf(21))).toBe("proposed");
  });

  it("a form or API reason still cannot start with attest: (V3a-1 S5 stays)", () => {
    expect(parseDecision({ decision: "confirm", version: 1, reason: "attest:cli" })).toMatchObject({ ok: false, error: { code: "validation-failed" } });
  });
});

describe("groundnote rule attest (§17.6 CLI, check 2)", () => {
  const STATEMENT = "Ask for the delivery time ‮before ordering black hooks.";

  /** stderr is a terminal unless `stderrTTY` says otherwise; stdout only when `stdoutTTY` says so. */
  function cli(f: OpsFixture, options: { stdinTTY?: boolean; stdoutTTY?: boolean; stderrTTY?: boolean; typed?: string }): { io: CommandIo; err: () => string; ops: OpsCall; calls: string[] } {
    let err = "";
    const calls: string[] = [];
    const stdin: Stdin = {
      isTTY: options.stdinTTY ?? true,
      readAll: () => Promise.reject(new Error("readAll is not used")),
      readSecret: () => Promise.reject(new Error("attest reads no secret")),
      readLine: () => (options.typed === undefined ? Promise.reject(new Error("unexpected prompt")) : Promise.resolve(options.typed)),
    };
    const answer = {
      versions: [{ ref: "rule/acme-0001@1", version: 1, kind: "rule", statement: STATEMENT, said_at: "2026-03-12T09:02:00Z", reason: "proposed via mcp", changed_by: "person:2", source: { kind: "manual", id: MANUAL, quote: QUOTE } }],
    };
    const io: CommandIo = {
      env: { GROUNDNOTE_URL: "https://groundnote.example.org", GROUNDNOTE_API_TOKEN: `gn_${"a".repeat(43)}` },
      stdout: () => undefined,
      stderr: (text) => {
        err += text;
      },
      fetch: (input) => {
        calls.push(`fetch ${input instanceof Request ? input.url : input.toString()}`);
        return Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
      },
      runner: spawnRunner,
      cwd: "/nonexistent",
      home: "/nonexistent",
      stdin,
      ...(options.stdoutTTY === undefined ? {} : { stdoutIsTTY: options.stdoutTTY }),
      stderrIsTTY: options.stderrTTY ?? true,
    };
    const ops: OpsCall = async (_method, path, body) => {
      calls.push(`ops ${path}`);
      const response = await f.post(path, body);
      return { status: response.status, body: await response.json() };
    };
    return { io, err: () => err, ops, calls };
  }

  const ARGS = ["rule", "attest", "acme", "acme-0001@1", "--as", ANNA];

  it("without a terminal on stdin, stdout or stderr: exit 64 attest-needs-terminal, nothing read or written", async () => {
    const without = [{ stdinTTY: false, stdoutTTY: true }, { stdinTTY: true }, { stdinTTY: true, stdoutTTY: false }, { stdinTTY: true, stdoutTTY: true, stderrTTY: false }];
    for (const tty of without) {
      const { f, db } = setup();
      const h = cli(f, { ...tty, typed: "acme-0001" });
      expect(await runCommand(ARGS, h.io, () => h.ops)).toBe(EXIT_NEEDS_TERMINAL);
      expect(h.err()).toContain("attest-needs-terminal");
      expect([h.calls, count(db, "decision"), count(db, "search_log")]).toEqual([[], 0, 0]);
    }
  });

  it("a wrongly typed id writes nothing; the shown statement has its bidi control made visible", async () => {
    const { f, db } = setup();
    const h = cli(f, { stdoutTTY: true, typed: "acme-0002" });
    expect(await runCommand(ARGS, h.io, () => h.ops)).toBe(EXIT.failed);
    expect(h.err()).toContain("not-attested");
    expect(h.err()).toContain("[U+202E]");
    expect(h.err()).not.toContain("‮");
    expect(h.err()).toContain("is a hint, never on its own the basis");
    // Prüfpunkt (a): a manual source is named unchecked with its filer and channel, as on the approval page.
    expect(h.err()).toContain("unchecked: the quote was not checked against a source; filed by person:2 via mcp");
    expect(h.calls.filter((c) => c.startsWith("ops"))).toEqual([]);
    expect(count(db, "decision")).toBe(0);
  });

  it("the typed id attests through the ops route with the quote of the rule", async () => {
    const { f, db } = setup();
    const h = cli(f, { stdoutTTY: true, typed: " acme-0001 " });
    expect(await runCommand(ARGS, h.io, () => h.ops)).toBe(EXIT.ok);
    expect(h.calls).toEqual(["fetch https://groundnote.example.org/v1/rules/acme-0001?version=1", "ops /ops/rules/acme/acme-0001/attest"]);
    expect(h.err()).toContain("attested rule/acme-0001@2: trust confirmed (operator_on_use)");
    expect(db.prepare("SELECT reason, decided_by_identity FROM decision").get()).toEqual({ reason: "attest:cli", decided_by_identity: ANNA });
  });

  it("has no --yes and no --json", async () => {
    const { f } = setup();
    for (const flag of ["--yes", "--json"]) {
      const h = cli(f, { stdoutTTY: true, typed: "acme-0001" });
      expect(await runCommand([...ARGS, flag], h.io, () => h.ops)).toBe(EXIT.usage);
      expect(h.calls).toEqual([]);
    }
  });
});
