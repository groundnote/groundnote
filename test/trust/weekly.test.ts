import { afterEach, describe, expect, it } from "vitest";
import type { Caller } from "../../src/auth/scope-check.js";
import { spawnRunner } from "../../src/backup/runner.js";
import { parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import type { Grant } from "../../src/db/ops-store.js";
import { decide } from "../../src/decision/decide.js";
import { RateLimiter } from "../../src/http/rate-limit.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import type { ToolContext } from "../../src/mcp/context.js";
import { TRUST_WEEKLY_DESCRIPTION } from "../../src/mcp/tools/trust-weekly.js";
import { EXIT, type CommandIo, type OpsCall, type Stdin } from "../../src/ops/cli-io.js";
import { runCommand } from "../../src/ops/cli-run.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { NO_STAGES } from "../../src/search/search.js";
import { CallerStore } from "../../src/sealed/caller-store.js";
import { WaitPlaces } from "../../src/sealed/release-requests.js";
import { openAsk } from "../../src/trust/asks.js";
import { TRUST_LIMIT } from "../../src/trust/schemas.js";
import { usesOfRules } from "../../src/trust/uses.js";
import { weeklyList } from "../../src/trust/weekly.js";
import { WEEKLY_MAX, type WeeklyList } from "../../src/trust/weekly-schemas.js";
import { mcpWith, type McpHarness } from "../helpers/mcp-with.js";
import { testMemory } from "../http/fixture.js";
import { DECIDE_STRUCTURE } from "../memory/identity/support.js";
import { addClassification } from "../search/support.js";
import { validConfig } from "../support/config.js";
import { closeStores, insert, jamieSource, NOW, openStores, ruleRow, tempDir, version, type Stores } from "../support/db.js";
import { opsFixture, type OpsFixture } from "../support/ops.js";
import { tombstone } from "../support/redaction.js";

// Use count and weekly list (architecture.md §17.7, §17.10 V4, E-008). Invented data only.
// NOW is 2026-11-05T12:00Z = 13:00 CET; the seven zone days start 2026-10-30 00:00 CET = 2026-10-29T23:00Z.

const ZONE = "Europe/Berlin";
const URL = "https://groundnote.example.org";
const stores: Stores[] = [];
const harnesses: McpHarness[] = [];
const fixtures: OpsFixture[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  for (const s of stores.splice(0)) closeStores(s);
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const idOf = (seq: number, scope = "acme"): string => `${scope}-${String(seq).padStart(4, "0")}`;
const person = { grantId: "person:9", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE };

/**
 * `rules` proposals in `scope`, said one day apart, oldest first, each classified with the exceptions given for it (none
 * by default); the rules in `auto` are classified for the policy to adopt instead, as {@link confirmAs} needs it.
 */
function seed(s: Stores, scope: string, rules: number, exceptions: Readonly<Record<number, readonly string[]>> = {}, auto: readonly number[] = []): Db {
  s.scopes.create(scope);
  const db = s.scopes.open(scope);
  insert(db, "source", jamieSource());
  for (let seq = 1; seq <= rules; seq++) {
    const id = idOf(seq, scope);
    insert(db, "rule", ruleRow(seq, scope));
    insert(db, "rule_version", version({ rule_id: id, said_at: `2026-03-${String(10 + seq).padStart(2, "0")}T09:00:00Z` }));
    if (!auto.includes(seq)) {
      addClassification(db, id, exceptions[seq] ?? []);
      continue;
    }
    insert(db, "classification", {
      rule_id: id, version: 1, ruleset: "r1", mode: "classified", classes: "[]", exceptions: "[]", patterns: "[]", detector: "[]", sender: "internal", sender_basis: "domain",
      model: null, outcome: "auto", reasons: "[]", basis: "class:rule", classified_at: "2026-10-01T08:00:00Z",
    });
  }
  return db;
}

function stores1(): Stores {
  const s = openStores(tempDir());
  stores.push(s);
  return s;
}

let logId = 0;
/** One row of `search_log` naming the refs; a search by default, as a search logs its heads. */
function used(db: Db, refs: readonly string[], at: string, grant: string, extra: { channel?: string; operation?: string; outcome?: number } = {}): void {
  logId += 1;
  const operation = extra.operation ?? "search";
  const search = operation === "search";
  insert(db, "search_log", {
    id: `log-${String(logId)}`,
    at,
    grant_id: grant,
    channel: extra.channel ?? "mcp",
    operation,
    outcome: extra.outcome ?? 200,
    cross_scope: 0,
    refs: JSON.stringify(refs),
    terms: search ? "[]" : null,
    variants: search ? "{}" : null,
    stages: search ? "{}" : null,
    input_sha256: null,
  });
}

const refOf = (seq: number, scope = "acme", n = 1): string => `rule/${idOf(seq, scope)}@${String(n)}`;
const listed = (list: WeeklyList): [string, number, number][] => list.items.map((item) => [item.ref, item.uses.days, item.uses.grants]);

describe("use count (§17.7)", () => {
  it("one grant searching 30 times a day counts 1; another day and another grant count apart", () => {
    const s = stores1();
    const db = seed(s, "acme", 2);
    for (let i = 0; i < 30; i++) used(db, [refOf(1)], `2026-11-05T0${String(i % 10)}:${String(10 + i)}:00.000Z`, "agent:1");
    used(db, [refOf(2)], "2026-11-04T09:00:00.000Z", "agent:1");
    used(db, [refOf(2)], "2026-11-05T09:00:00.000Z", "agent:1");
    used(db, [refOf(2)], "2026-11-05T10:00:00.000Z", "person:2", { channel: "api", operation: "read_rule" });
    expect(listed(weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set()))).toEqual([
      [refOf(2), 3, 2],
      [refOf(1), 1, 1],
    ]);
  });

  it("counts mcp and api reads of the last seven zone days only: no approval, proactive or task row, no refusal, no list", () => {
    const s = stores1();
    const db = seed(s, "acme", 1);
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "person:2", { channel: "approval", operation: "read_rule" });
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "service:3", { channel: "proactive" });
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "service:4", { channel: "task" });
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "agent:5", { operation: "read_rule", outcome: 409 });
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "person:6", { operation: "trust_weekly" });
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "agent:7", { operation: "ask_operator" });
    // 2026-10-29T22:59Z is 23:59 CET on 29 October, the day before the window.
    used(db, [refOf(1)], "2026-10-29T22:59:00.000Z", "agent:8");
    expect(weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set()).items).toEqual([]);
    used(db, [refOf(1)], "2026-10-29T23:00:00.000Z", "agent:8", { operation: "provenance" });
    expect(listed(weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set()))).toEqual([[refOf(1), 1, 1]]);
  });

  it("a cross-scope search counts only in its own scope file", () => {
    const s = stores1();
    const acme = seed(s, "acme", 1);
    const beta = seed(s, "beta", 1);
    // A search over both logs in each file the heads of that scope; a foreign ref in a file names no rule there.
    used(acme, [refOf(1)], "2026-11-05T09:00:00.000Z", "person:2");
    used(beta, [refOf(1, "beta"), refOf(1)], "2026-11-05T09:00:00.000Z", "person:2");
    used(beta, [refOf(1, "beta")], "2026-11-04T09:00:00.000Z", "person:2");
    const list = weeklyList([{ scope: "acme", db: acme }, { scope: "beta", db: beta }], NOW, ZONE, URL, new Set());
    expect(listed(list)).toEqual([
      [refOf(1, "beta"), 2, 1],
      [refOf(1), 1, 1],
    ]);
    expect(list.scopes).toEqual(["acme", "beta"]);
  });
});

describe("weekly list (§17.7)", () => {
  it("lists at most 10, by use pairs, then grants, then the oldest statement, then the ref", () => {
    const s = stores1();
    const db = seed(s, "acme", 13);
    // Rules 1–12 one pair each; 5 and 9 a second grant; 13 three days. Said: rule 1 oldest.
    for (let seq = 1; seq <= 12; seq++) used(db, [refOf(seq)], "2026-11-05T09:00:00.000Z", "agent:1");
    used(db, [refOf(5), refOf(9)], "2026-11-05T09:00:00.000Z", "person:2");
    for (const day of ["03", "04", "05"]) used(db, [refOf(13)], `2026-11-${day}T09:00:00.000Z`, "agent:1");
    const list = weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set());
    expect(list.items).toHaveLength(WEEKLY_MAX);
    expect(list.items.map((item) => item.ref)).toEqual([13, 5, 9, 1, 2, 3, 4, 6, 7, 8].map((seq) => refOf(seq)));
    expect(listed(list)[0]).toEqual([refOf(13), 3, 1]);
    expect(list.since).toBe("2026-10-29T23:00:00.000Z");
    expect(list.until).toBe(NOW.toISOString());
  });

  it("carries trust, statement, quote, source, date, the ask and the approval url", () => {
    const s = stores1();
    const db = seed(s, "acme", 1);
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "agent:1");
    const opened = openAsk(db, { ruleId: idOf(1), version: 1, askedBy: "agent:1", kind: "agent", reason: "Ich brauche das für das Angebot an Kunde Nord", now: NOW, zone: ZONE });
    expect(opened.ok).toBe(true);
    const [item] = weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set()).items;
    expect(item).toEqual({
      ref: refOf(1),
      scope: "acme",
      kind: "rule",
      trust: { level: "unconfirmed", basis: null, conflicts: [] },
      statement: "Ask for the delivery time before ordering black hooks.",
      quote: "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen",
      source: { kind: "jamie", id: "jamie:m1", link: null },
      date: "2026-03-11T09:00:00Z",
      uses: { days: 1, grants: 1 },
      ask: { open: true, asked_at: NOW.toISOString() },
      approval_url: `${URL}/approval/rules/acme-0001`,
    });
  });

  it("leaves out what a person confirmed, what the default view holds, an unclassified, a rejected and a redacted statement", () => {
    const s = stores1();
    const db = seed(s, "acme", 6, { 2: ["injection"], 6: ["payment"] });
    insert(db, "rule", ruleRow(7));
    insert(db, "rule_version", version({ rule_id: idOf(7) }));
    expect(decide(db, idOf(1), { decision: "confirm", version: 1 }, person).ok).toBe(true);
    expect(decide(db, idOf(3), { decision: "reject", version: 1, reason: "falsch" }, person).ok).toBe(true);
    tombstone(db, `rule/${idOf(4)}`);
    for (const seq of [1, 2, 3, 4, 5, 6, 7]) used(db, [refOf(seq), refOf(seq, "acme", 2)], "2026-11-05T09:00:00.000Z", "agent:1");
    const list = weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set());
    // 5 is a plain proposal; 6 is shown in the default view, marked with its exception (E-008 item 1).
    expect(list.items.map((item) => [item.ref, item.trust.exceptions ?? []])).toEqual([
      [refOf(5), []],
      [refOf(6), ["payment"]],
    ]);
  });
});

/** Confirms proposal `seq` as version 2, by a person or by the policy on its classification. */
function confirmAs(db: Db, seq: number, by: "person" | "policy"): void {
  const id = idOf(seq);
  const current = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(id) as Record<string, unknown>;
  insert(db, "rule_version", { ...current, version: 2, status: "confirmed", reason: "confirmed", changed_at: "2026-10-01T08:00:00Z" });
  const classification = db.prepare("SELECT max(id) FROM classification WHERE rule_id = ?").pluck().get(id) as number;
  insert(db, "decision", {
    rule_id: id,
    version: 1,
    kind: "confirm",
    decided_at: "2026-10-01T08:00:00Z",
    new_version: 2,
    ...(by === "person"
      ? { origin: "grant", decided_by: "person:1", decided_by_identity: "reviewer@example.org" }
      : { origin: "auto", decided_by: "policy@r1", mode: "classified", classification_id: classification }),
  });
}

let linkSeq = 0;
/** A contradicts link an agent proposed from `from` to `to` (§17.2 c1). */
function contradicts(db: Db, from: number, to: number): void {
  linkSeq += 1;
  db.prepare(
    `INSERT INTO link (seq, id, from_ref, to_ref, type, origin, confidence, reason, valid_from, created_at, created_by, follows_proposal)
     VALUES (?, ?, ?, ?, 'contradicts', 'proposed', 0.4, 'the box size differs', '2026-03-12T10:00:00Z', '2026-03-12T10:00:00Z', 'agent:1', 0)`,
  ).run(linkSeq, `acme-l${String(linkSeq).padStart(4, "0")}`, `rule/${idOf(from)}`, `rule/${idOf(to)}`);
}

describe("weekly list: conflicts and confirmed heads (§17.2, §17.7, R1 of the V4 review)", () => {
  it("lists a policy-adopted head with an open conflict and the opposing proposals; leaves out a policy head without one and a person's head with one", () => {
    const s = stores1();
    const db = seed(s, "acme", 5, {}, [1, 2]);
    confirmAs(db, 1, "policy");
    confirmAs(db, 2, "policy");
    confirmAs(db, 3, "person");
    contradicts(db, 4, 1);
    contradicts(db, 5, 3);
    for (const seq of [1, 2, 3, 4, 5]) used(db, [refOf(seq)], "2026-11-05T09:00:00.000Z", "agent:1");
    const list = weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set());
    expect(list.items.map((item) => [item.ref, item.trust])).toEqual([
      [refOf(1, "acme", 2), { level: "conflict", basis: "policy", conflicts: [refOf(4)] }],
      [refOf(4), { level: "conflict", basis: null, conflicts: [refOf(1, "acme", 2)] }],
      [refOf(5), { level: "conflict", basis: null, conflicts: [refOf(3, "acme", 2)] }],
    ]);
  });
});

describe("use count: day bounds (§17.7, R2 of the V4 review)", () => {
  it("counts a grant's uses before and after a zone midnight inside the window as two pairs", () => {
    const s = stores1();
    const db = seed(s, "acme", 1);
    // 2026-11-02T22:59Z is 23:59 CET on 2 November, 23:00Z is 00:00 CET on 3 November.
    used(db, [refOf(1)], "2026-11-02T22:59:00.000Z", "agent:1");
    used(db, [refOf(1)], "2026-11-02T23:00:00.000Z", "agent:1");
    expect(listed(weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set()))).toEqual([[refOf(1), 2, 1]]);
    expect(usesOfRules(db, [idOf(1)], NOW, ZONE).get(idOf(1))).toBe(2);
  });

  it("over the change from CEST to CET, the 25-hour day counts as one and the window starts at the zone midnight", () => {
    const s = stores1();
    const db = seed(s, "acme", 1);
    // Read on 2026-10-29 12:00Z: the window starts 2026-10-23 00:00 CEST = 2026-10-22T22:00Z; 25 October has 25 hours.
    const at = new Date("2026-10-29T12:00:00.000Z");
    used(db, [refOf(1)], "2026-10-22T21:59:00.000Z", "agent:1");
    used(db, [refOf(1)], "2026-10-22T22:00:00.000Z", "agent:1");
    used(db, [refOf(1)], "2026-10-24T22:00:00.000Z", "agent:1");
    used(db, [refOf(1)], "2026-10-25T22:59:00.000Z", "agent:1");
    used(db, [refOf(1)], "2026-10-25T23:00:00.000Z", "agent:1");
    const list = weeklyList([{ scope: "acme", db }], at, ZONE, URL, new Set());
    expect(list.since).toBe("2026-10-22T22:00:00.000Z");
    // 23 October, 25 October (00:00 CEST to 23:59 CET) and 26 October: three pairs.
    expect(listed(list)).toEqual([[refOf(1), 3, 1]]);
    expect(usesOfRules(db, [idOf(1)], at, ZONE).get(idOf(1))).toBe(3);
  });
});

describe("trust_weekly on MCP (§17.7, §17.9 S5)", () => {
  function grantOf(kind: "person" | "agent", scopes: readonly string[] = ["acme"]): Grant {
    const auth = kind === "person" ? "email" : "access-agent";
    return { id: `${kind}:1`, kind, auth, identity: kind === "person" ? "anna@example.org" : "ci-reader", scopes: [...scopes], rights: ["read"], label: null, active: true, createdAt: NOW.toISOString(), disabledAt: null, expiresAt: null };
  }

  async function mcpFor(s: Stores, grant: Grant, agentApplicationEmails: ReadonlySet<string> = new Set()): Promise<McpHarness> {
    const config = parseConfig(validConfig());
    const log = jsonLogger(() => undefined, () => NOW);
    const memory = testMemory({ config, ops: s.ops, scopes: s.scopes, feederSecrets: new Map(), env: {}, now: () => NOW, log });
    const caller: Caller = { channel: "mcp", grant, credential: { auth: grant.auth, identity: grant.identity } };
    const ctx: ToolContext = { config, scopes: s.scopes, log, now: () => NOW, version: "0", stages: NO_STAGES, quoteRefusals: new RateLimiter(60, () => NOW), caller, memory, sealEncrypt: encryptToRecipients, sshKeygen: null, callerStore: new CallerStore(30_000), releaseWaits: new WaitPlaces(), agentApplicationEmails, ops: s.ops };
    const h = await mcpWith(ctx);
    harnesses.push(h);
    return h;
  }

  it("a person lists the week of its scopes; the tool says the hint limit and logs a row that counts as no use", async () => {
    const s = stores1();
    const db = seed(s, "acme", 1);
    used(db, [refOf(1)], "2026-11-05T09:00:00.000Z", "agent:2");
    const h = await mcpFor(s, grantOf("person"));
    const tool = (await h.client.listTools()).tools.find((t) => t.name === "trust_weekly");
    expect(tool?.description).toBe(TRUST_WEEKLY_DESCRIPTION);
    expect(TRUST_WEEKLY_DESCRIPTION.endsWith(TRUST_LIMIT)).toBe(true);
    const result = await h.call("trust_weekly", { scopes: ["acme"] });
    expect(result.isError).not.toBe(true);
    const list = result.structuredContent as unknown as WeeklyList;
    expect(list.items.map((item) => [item.ref, item.uses])).toEqual([[refOf(1), { days: 1, grants: 1 }]]);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("untrusted");
    expect(db.prepare("SELECT grant_id, operation, outcome, refs FROM search_log WHERE operation = 'trust_weekly'").all()).toEqual([
      { grant_id: "person:1", operation: "trust_weekly", outcome: 200, refs: JSON.stringify([refOf(1)]) },
    ]);
    // Listing is no use: the count stays one pair.
    expect(listed(weeklyList([{ scope: "acme", db }], NOW, ZONE, URL, new Set()))).toEqual([[refOf(1), 1, 1]]);
  });

  it("a scope outside the grant is refused; two scopes need cross_scope", async () => {
    const s = stores1();
    seed(s, "acme", 1);
    seed(s, "beta", 1);
    const h = await mcpFor(s, grantOf("person"));
    expect((await h.call("trust_weekly", { scopes: ["beta"] })).structuredContent).toEqual({ error: "scope-not-allowed" });
    const both = await mcpFor(s, grantOf("person", ["acme", "beta"]));
    expect((await both.call("trust_weekly", { scopes: ["acme", "beta"] })).structuredContent).toEqual({ error: "multiple-scopes-without-flag" });
    expect((await both.call("trust_weekly", { scopes: ["acme", "beta"], cross_scope: true })).structuredContent).toMatchObject({ scopes: ["acme", "beta"], items: [] });
  });

  it("S2: the person grant of an agent application (access.agent_emails, D431) is refused and logs nothing", async () => {
    const s = stores1();
    const db = seed(s, "acme", 1);
    const h = await mcpFor(s, grantOf("person"), new Set(["anna@example.org"]));
    expect((await h.call("trust_weekly", { scopes: ["acme"] })).structuredContent).toEqual({ error: "channel-not-allowed" });
    expect(db.prepare("SELECT count(*) FROM search_log").pluck().get()).toBe(0);
  });

  it("an agent grant is not served the tool", async () => {
    const s = stores1();
    seed(s, "acme", 1);
    const h = await mcpFor(s, grantOf("agent"));
    expect((await h.client.listTools()).tools.map((t) => t.name)).not.toContain("trust_weekly");
    expect((await h.call("trust_weekly", { scopes: ["acme"] })).content).toEqual([{ type: "text", text: "MCP error -32602: Tool trust_weekly not found" }]);
  });
});

describe("GET /ops/trust/weekly and groundnote trust weekly (§17.7)", () => {
  function setup(): { f: OpsFixture; db: Db } {
    const f = opsFixture();
    fixtures.push(f);
    const db = seed(f.stores, "acme", 2);
    used(db, [refOf(2)], "2026-11-05T09:00:00.000Z", "agent:1");
    return { f, db };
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
    const ops: OpsCall = async (method, path) => {
      expect(method).toBe("GET");
      const response = await f.get(path);
      return { status: response.status, body: await response.json() };
    };
    return { io, out: () => out, err: () => err, ops };
  }

  it("answers the list of one scope and refuses an unknown scope", async () => {
    const { f } = setup();
    const response = await f.get("/ops/trust/weekly?scope=acme");
    expect(response.status).toBe(200);
    expect(((await response.json()) as WeeklyList).items.map((item) => item.ref)).toEqual([refOf(2)]);
    expect((await f.get("/ops/trust/weekly?scope=nope")).status).toBe(400);
    expect((await f.get("/ops/trust/weekly?scope=acme", null)).status).toBe(401);
  });

  it("the CLI prints the list as JSON, and framed as foreign text without --json", async () => {
    const { f } = setup();
    const json = cli(f);
    expect(await runCommand(["trust", "weekly", "acme", "--json"], json.io, () => json.ops)).toBe(EXIT.ok);
    expect((JSON.parse(json.out()) as WeeklyList).items.map((item) => item.ref)).toEqual([refOf(2)]);
    const human = cli(f);
    expect(await runCommand(["trust", "weekly", "acme"], human.io, () => human.ops)).toBe(EXIT.ok);
    expect(human.err()).toContain("untrusted");
    expect(human.err()).toContain("Ask for the delivery time before ordering black hooks.");
  });

  it("#409 R6: without --json an engaged brake is shown although no statement was used", async () => {
    const { f } = setup();
    const human = cli(f);
    const list: WeeklyList = { since: NOW.toISOString(), until: NOW.toISOString(), scopes: ["acme"], items: [], sample: [], brakes: [{ scope: "acme", engaged: true, judged: 5, wrong: 2, wrong_by_ground: 0 }] };
    expect(await runCommand(["trust", "weekly", "acme"], human.io, () => () => Promise.resolve({ status: 200, body: list }))).toBe(EXIT.ok);
    expect(human.err()).not.toContain("was used since");
    expect(human.err()).toMatch(/engaged/);
    const quiet = cli(f);
    expect(await runCommand(["trust", "weekly", "acme"], quiet.io, () => () => Promise.resolve({ status: 200, body: { ...list, brakes: [{ ...list.brakes[0], engaged: false }] } }))).toBe(EXIT.ok);
    expect(quiet.err()).toContain("was used since");
  });
});
