import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { reindexRule } from "../../src/db/fts.js";
import { intake, type IntakeContext } from "../../src/decision/policy/intake.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { jsonLogger } from "../../src/log.js";
import { buildExport, exportArchive } from "../../src/export/export.js";
import { JAMIE_WINDOW_S, MAX_WINDOW_CHARS, windowSegments } from "../../src/domain/quote-check.js";
import { INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { boundCombining } from "../../src/security/combining.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { callTool, mcpClient, structured } from "../e2e/stack.js";
import { accessApp, AUD, type AppFixture } from "../http/fixture.js";
import { JAMIE_QUOTE, MAIL_QUOTE, proposalBody, storeSources } from "../http/proposal-fixtures.js";
import { insert, NOW } from "../support/db.js";

const fixtures: AppFixture[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const f of fixtures.splice(0)) f.close();
});

interface Setup {
  f: AppFixture;
  mcp: Client;
  advance(days: number): void;
}

async function setup(rights: ("read" | "propose")[] = ["read", "propose"], config: Record<string, unknown> = {}, email = "anna@example.org"): Promise<Setup> {
  let at = NOW.getTime();
  const f = await accessApp(["acme", "beta"], { now: () => new Date(at), config });
  fixtures.push(f);
  storeSources(f, "acme", f.person(email, ["acme"], rights).id);
  const mcp = await mcpClient(f.app, { "cf-access-jwt-assertion": await f.sign({ email }, { aud: AUD.mcp, expiresInS: 86_400 * 365 }) });
  clients.push(mcp);
  return { f, mcp, advance: (days) => (at += days * 86_400_000) };
}

const JAMIE = { kind: "jamie", id: "jamie:m-42", quote: JAMIE_QUOTE, timestamp_s: 120 };
const MAIL = { kind: "mail", id: "mail:<abc@example.org>", quote: MAIL_QUOTE };

async function propose(s: Setup, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return structured(await callTool(s.mcp, "propose_rule", proposalBody(overrides)));
}

function confirm(s: Setup, id: string): void {
  const db = s.f.stores.scopes.open("acme");
  const current = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(id) as Record<string, string | number | null>;
  insert(db, "rule_version", { ...current, version: Number(current.version) + 1, status: "confirmed", reason: "confirmed" });
  reindexRule(db, id, DEFAULT_OPTIONS);
}

function storeLinked(s: Setup, id: string, link: string): void {
  const db = s.f.stores.scopes.open("acme");
  db.prepare("INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder) SELECT ?, kind, title, occurred_at, sender, NULL, ?, NULL, fulltext_sha256, fetched_at, feeder FROM source WHERE id = 'jamie:m-42'").run(id, link);
  db.prepare("INSERT INTO source_segment (source_id, n, start_s, speaker, text) SELECT ?, n, start_s, speaker, text FROM source_segment WHERE source_id = 'jamie:m-42'").run(id);
}

describe("derived proposal fields (P6)", () => {
  it("scans a link taken from the source for secrets like a given one", async () => {
    const s = await setup();
    const secret = `https://jamie.example/m?token=ghp_${"a".repeat(36)}`;
    storeLinked(s, "jamie:m-secret", secret);
    const result = await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, id: "jamie:m-secret" }, said_at: undefined }));
    expect(structured(result).error).toBe("secret-detected");
    expect(s.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get()).toEqual({ n: 0 });
  });

  it("refuses an offset no recording has, instead of an internal error", async () => {
    const s = await setup();
    const result = await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, timestamp_s: 9_000_000_000_000 }, said_at: undefined }));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('"internal"');
  });

  it("treats a null link on a jamie source as left out", async () => {
    const s = await setup();
    await propose(s, { source: { ...JAMIE, link: null } });
    const db = s.f.stores.scopes.open("acme");
    expect(db.prepare("SELECT source_link FROM rule_version").get()).toEqual(db.prepare("SELECT link AS source_link FROM source WHERE id = 'jamie:m-42'").get());
  });


  it("takes link and said_at from the stored source, a given value wins", async () => {
    const s = await setup();
    const db = s.f.stores.scopes.open("acme");
    const stored = db.prepare("SELECT link, occurred_at FROM source WHERE id = 'jamie:m-42'").get() as { link: string; occurred_at: string };
    await propose(s, { source: JAMIE, said_at: undefined });
    const row = db.prepare("SELECT source_link, said_at, quote FROM rule_version WHERE rule_id = 'acme-0001'").get() as { source_link: string; said_at: string };
    expect(row.source_link).toBe(stored.link);
    expect(row.said_at).toBe(new Date(Date.parse(stored.occurred_at) + 120_000).toISOString());

    await propose(s, { source: { ...JAMIE, link: "https://jamie.example/other" }, said_at: "2026-03-12T10:00:00Z" });
    expect(db.prepare("SELECT source_link, said_at FROM rule_version WHERE rule_id = 'acme-0002'").get()).toEqual({ source_link: "https://jamie.example/other", said_at: "2026-03-12T10:00:00.000Z".replace(".000", "") });
  });

  it("dates a mail from the source and still checks its quote", async () => {
    const s = await setup();
    const created = await propose(s, { source: MAIL, said_at: undefined });
    expect(created.quote_check).toEqual({ checked: true });
    const wrong = await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...MAIL, quote: "this was never written in that mail at all" }, said_at: undefined }));
    expect(wrong.isError).toBe(true);
  });

  it("refuses a manual proposal without said_at", async () => {
    const s = await setup();
    const result = await callTool(s.mcp, "propose_rule", proposalBody({ source: { kind: "manual", quote: "own words", link: null }, said_at: undefined }));
    expect(result.isError).toBe(true);
    expect(structured(result)).toMatchObject({ error: "validation-failed", message: "said_at is required for a manual source" });
  });
});

describe("quote-not-found over MCP (P5)", () => {
  it("gives a remedy and a diagnosis in plain JSON without source text", async () => {
    const s = await setup();
    const quote = "bei den schwarzen Haken müssen wir niemals die Lieferzeit erfragen und sonst auch nichts";
    const result = await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, quote } }));
    expect(result.isError).toBe(true);
    const body = structured(result) as { error: string; remedy: string; diagnosis: { cause: string; closest: unknown } };
    expect(body.error).toBe("quote-not-found");
    expect(body.remedy).toContain("word for word");
    expect(body.diagnosis.closest).toMatchObject({ segment: expect.any(Number) as number });
    const stored = s.f.stores.scopes.open("acme").prepare("SELECT text FROM source_segment").all() as { text: string }[];
    const text = JSON.stringify(body.diagnosis);
    for (const { text: segment } of stored) expect(text).not.toContain(segment);
  });

  it("gives a grant without read no answer that depends on the stored text", async () => {
    const s = await setup(["propose"]);
    const stored = JAMIE_QUOTE.toLowerCase();
    const split = `${stored.slice(0, 12)} ${stored.slice(12, 30)}`;
    const answers = [];
    for (const quote of [split, "bei den xchwarzen haken muessen wir immer erst"]) {
      answers.push(structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, quote } }))).diagnosis);
    }
    expect(answers[0]).toEqual({ cause: "no-match", matched: "none", failed_part: null, closest: null });
    expect(answers[1]).toEqual(answers[0]);
  });

  it("refuses a NUL, whether or not the quote is right", async () => {
    const s = await setup(["propose"]);
    const answer = (statement: string, quote: string) => callTool(s.mcp, "propose_rule", proposalBody({ statement, source: { ...JAMIE, quote } }));
    const statement = "abc\u0000defghijklmnopqrstuvwxyz";
    const hit = await answer(statement, JAMIE_QUOTE);
    expect(structured(hit).error).toBe("validation-failed");
    expect(await answer(statement, "this sentence was never said in the meeting")).toEqual(hit);
    expect(s.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get()).toEqual({ n: 0 });
  });

  it("leaves nothing behind when the quote fails, also what comes before the check", async () => {
    const s = await setup(["propose"]);
    await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, quote: "this sentence was never said in the meeting" } }));
    const db = s.f.stores.scopes.open("acme");
    for (const table of ["rule", "rule_version", "classification"]) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM search_log WHERE outcome = 422").get()).toEqual({ n: 1 });
  });

  it("loads only the window for a grant without read, and finds the quote there", async () => {
    const s = await setup(["propose"]);
    const db = s.f.stores.scopes.open("acme");
    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      statements.push(sql);
      return prepare(sql);
    };
    await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, quote: "this sentence was never said in the meeting" } }));
    db.prepare = prepare;
    expect(statements.filter((sql) => sql.includes("source_segment")).every((sql) => sql.includes("BETWEEN"))).toBe(true);
    expect((await propose(s)).status).toBe("proposed");
  });

  it("loads what the whole transcript would give, whatever the segments look like", async () => {
    const s = await setup();
    const db = s.f.stores.scopes.open("acme");
    db.prepare("INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder) SELECT 'jamie:gaps', kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder FROM source WHERE id = 'jamie:m-42'").run();
    const segments = [[1, 0], [4, 500], [5, 100], [9, 200], [12, 900], [20, 1500]] as const;
    for (const [n, start] of segments) db.prepare("INSERT INTO source_segment (source_id, n, start_s, speaker, text) VALUES ('jamie:gaps', ?, ?, NULL, ?)").run(n, start, `segment ${String(n)}`);
    const whole = (t: number): number[] => {
      const inside = segments.map(([n, start]) => (start >= t - JAMIE_WINDOW_S && start <= t + JAMIE_WINDOW_S ? n : null)).filter((n) => n !== null);
      if (inside.length === 0) return [];
      const ns = segments.map(([n]) => n as number);
      return ns.slice(Math.max(ns.indexOf(inside[0] ?? 0) - 1, 0), ns.indexOf(inside.at(-1) ?? 0) + 2);
    };
    for (const t of [0, 100, 160, 300, 600, 700, 900, 1500, 5000]) {
      expect((windowSegments(db, "jamie:gaps", t) ?? []).map((row) => row.n).sort((a, b) => a - b)).toEqual(whole(t));
    }
  });

  it("holds no quote in a window over the bound, and stores nothing", async () => {
    const s = await setup(["propose"]);
    const db = s.f.stores.scopes.open("acme");
    db.prepare("INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder) SELECT 'jamie:dense', kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder FROM source WHERE id = 'jamie:m-42'").run();
    db.prepare("INSERT INTO source_segment (source_id, n, start_s, speaker, text) VALUES ('jamie:dense', 1, 0, NULL, ?)").run(`${JAMIE_QUOTE} ${"x".repeat(MAX_WINDOW_CHARS)}`);
    const answer = structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, id: "jamie:dense", timestamp_s: 0 } })));
    expect(answer.error).toBe("quote-not-found");
    expect((answer.diagnosis as { cause: string }).cause).toBe("no-match");
    expect(db.prepare("SELECT count(*) AS n FROM rule").get()).toEqual({ n: 0 });
  });

  it("names a dense window behind the part of a transcript it locates in", async () => {
    const s = await setup();
    const db = s.f.stores.scopes.open("acme");
    db.prepare("INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder) SELECT 'jamie:late', kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder FROM source WHERE id = 'jamie:m-42'").run();
    const add = db.prepare("INSERT INTO source_segment (source_id, n, start_s, speaker, text) VALUES ('jamie:late', ?, ?, NULL, ?)");
    for (let n = 1; n <= 35; n++) add.run(n, 0, "x".repeat(10_000));
    for (let n = 36; n <= 41; n++) add.run(n, 5000, "y".repeat(10_000));
    const body = structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, id: "jamie:late", timestamp_s: 5000 } }))) as { diagnosis: { cause: string } };
    expect(body.diagnosis.cause).toBe("dense-window");
  });

  it("checks a mail full of combining marks in linear time", async () => {
    const s = await setup(["propose"]);
    const db = s.f.stores.scopes.open("acme");
    const excerpt = `a${"\u0301".repeat(2_000_000)}`;
    db.prepare("INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder) SELECT 'mail:<marks@example.org>', kind, title, occurred_at, sender, thread, link, ?, fulltext_sha256, fetched_at, feeder FROM source WHERE id = 'mail:<abc@example.org>'").run(excerpt);
    expect(boundCombining(excerpt)).toHaveLength(31);
    const answer = structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...MAIL, id: "mail:<marks@example.org>" } })));
    expect(answer.error).toBe("quote-not-found");
  });

  it("counts a window's characters past a NUL, and tells a reader why it holds no quote", async () => {
    const s = await setup();
    const db = s.f.stores.scopes.open("acme");
    db.prepare("INSERT INTO source (id, kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder) SELECT 'jamie:nul', kind, title, occurred_at, sender, thread, link, excerpt, fulltext_sha256, fetched_at, feeder FROM source WHERE id = 'jamie:m-42'").run();
    const insertSegment = db.prepare("INSERT INTO source_segment (source_id, n, start_s, speaker, text) VALUES ('jamie:nul', ?, 0, NULL, ?)");
    for (let n = 1; n <= 60; n++) insertSegment.run(n, `a\u0000${"x".repeat(1000)} ${JAMIE_QUOTE}`);
    expect(windowSegments(db, "jamie:nul", 0)).toBeNull();
    const body = structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, id: "jamie:nul", timestamp_s: 0 } }))) as { diagnosis: { cause: string } };
    expect(body.diagnosis.cause).toBe("dense-window");
    expect(s.f.logs.some((line) => line.includes("quote-window-too-dense"))).toBe(true);
  });

  it("does not undo the index build of a connection's first use with a wrong quote", async () => {
    const s = await setup();
    await propose(s);
    const second = new Database(s.f.stores.scopes.open("acme").name);
    second.exec("DELETE FROM lex_meta WHERE key = 'build'; DELETE FROM lex_word; DELETE FROM lex_stem; DELETE FROM lex_tri; DELETE FROM lex_doc;");
    const context = {
      channel: "mcp",
      grantId: "person:1",
      rights: ["propose"],
      now: NOW,
      publicUrl: "https://x.example.org",
      approval: undefined,
      log: jsonLogger(() => undefined, () => NOW),
      search: { zone: "Europe/Berlin", synonyms: [], languages: ["de"], minCoverage: 0.5, recheckAfterDays: 90, proposedMinConfidence: 0.8, lexical: DEFAULT_OPTIONS },
    } as unknown as IntakeContext;
    const request = ProposalRequest.parse(proposalBody({ source: { ...JAMIE, quote: "this sentence was never said in the meeting" } }));
    expect(intake(second, request, context)).toMatchObject({ ok: false, refusal: "quote-not-found" });
    expect(second.prepare("SELECT count(*) AS n FROM lex_doc").get()).toEqual({ n: 1 });
    second.close();
  });

  it("logs the daily limit once, and never for a quote that failed", async () => {
    const s = await setup(["read", "propose"], { approval: { mode: "autonomous", max_auto_per_day: 1, internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] } });
    const body = (i: number, quote: string) => proposalBody({ statement: `qwert${String(i)} yuiop${String(i)} asdfg${String(i)} zxcvb${String(i)}.`, keywords: [], relations: [], source: { ...JAMIE, quote } });
    const lines = () => s.f.logs.filter((line) => line.includes("approval-daily-limit")).length;
    await callTool(s.mcp, "propose_rule", body(1, JAMIE_QUOTE));
    for (const i of [2, 3, 4]) await callTool(s.mcp, "propose_rule", body(i, "this sentence was never said in the meeting"));
    expect(lines()).toBe(0);
    await callTool(s.mcp, "propose_rule", body(5, JAMIE_QUOTE));
    await callTool(s.mcp, "propose_rule", body(6, JAMIE_QUOTE));
    expect(lines()).toBe(1);
  });

  it("does not let single letters test a short passage for a grant with read", async () => {
    const s = await setup();
    const letters = JAMIE_QUOTE.toLowerCase().replaceAll(/[^a-zäöüß]/gu, "").slice(0, 11).split("").join(" ");
    const body = structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, quote: letters } }))) as { diagnosis: { cause: string } };
    expect(body.diagnosis.cause).not.toBe("line-break");
  });

  it("checks supersedes before the quote, so a refusal never confirms a quote", async () => {
    const s = await setup(["propose"]);
    const answer = async (quote: string) => structured(await callTool(s.mcp, "propose_rule", proposalBody({ source: { ...JAMIE, quote }, supersedes: "acme-9999" }))).error;
    expect(await answer(JAMIE_QUOTE)).toBe("reference-unknown");
    expect(await answer("this sentence was never said in the meeting")).toBe("reference-unknown");
    expect(s.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM rule").get()).toEqual({ n: 0 });
  });
});

describe("possible_duplicates (P4)", () => {
  it("names the repeat in the same batch with its statement and reason", async () => {
    const s = await setup();
    await propose(s);
    const again = await propose(s, { statement: "Ask for the delivery time before ordering the black hooks." });
    const [first] = again.possible_duplicates as Record<string, unknown>[];
    expect(first).toMatchObject({
      ref: "rule/acme-0001@1",
      statement: "Ask for the delivery time before ordering black hooks.",
      status: "proposed",
      same_source: true,
      same_batch: true,
    });
    expect(first?.matched_on).toEqual(expect.arrayContaining(["same-quote", "same-source", "same-batch", "similar-statement"]));
    expect(Number(first?.score)).toBeGreaterThanOrEqual(0.6);
  });

  it("stays quiet for a rule on another topic that shares a common word (the practice test's noise)", async () => {
    const s = await setup();
    await propose(s, { statement: "Invoices for black hooks go to the accounting team every month.", source: MAIL, keywords: ["rechnung"], relations: [] });
    const other = await propose(s, { statement: "Ask for the delivery time before ordering black hooks.", keywords: ["lieferzeit"], relations: [] });
    expect(other.possible_duplicates).toEqual([]);
  });

  it("marks another grant's rule as not of this batch, and frames its statement as foreign text", async () => {
    const s = await setup();
    await propose(s);
    const email = "ben@example.org";
    s.f.person(email, ["acme"], ["read", "propose"]);
    const ben = await mcpClient(s.f.app, { "cf-access-jwt-assertion": await s.f.sign({ email }, { aud: AUD.mcp }) });
    clients.push(ben);
    const result = await callTool(ben, "propose_rule", proposalBody());
    const [first] = structured(result).possible_duplicates as Record<string, unknown>[];
    expect(first).toMatchObject({ same_batch: false, same_source: true });
    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    expect(text).toMatch(/possible_duplicates\[0\]\.matched_on\[0\]: same-quote/);
    expect(text).not.toMatch(/possible_duplicates\[0\]\.statement: Ask/);
  });

  it("does not list the rule the proposal replaces", async () => {
    const s = await setup();
    await propose(s);
    expect((await propose(s, { supersedes: "acme-0001" })).possible_duplicates).toEqual([]);
  });

  it("never lists a rejected rule", async () => {
    const s = await setup();
    await propose(s);
    const db = s.f.stores.scopes.open("acme");
    const current = db.prepare("SELECT * FROM current_version WHERE rule_id = 'acme-0001'").get() as Record<string, string | number | null>;
    insert(db, "rule_version", { ...current, version: 2, status: "rejected", reason: "wrong" });
    reindexRule(db, "acme-0001", DEFAULT_OPTIONS);
    expect((await propose(s)).possible_duplicates).toEqual([]);
  });
});

describe("expiry and recheck (P7, P13)", () => {
  async function search(s: Setup, extra: Record<string, unknown> = {}): Promise<{ head: Record<string, unknown>; line: string }[]> {
    return structured(await callTool(s.mcp, "search_rules", { scopes: ["acme"], text: "Haken Lieferzeit", ...extra })).bundles as { head: Record<string, unknown>; line: string }[];
  }

  it("asks nothing for a fresh rule, asks 14 days before expiry, and drops it after the last day", async () => {
    const s = await setup();
    const today = NOW.toISOString().slice(0, 10);
    const expiry = new Date(NOW.getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
    await propose(s, { valid_from: today, expires_on: expiry });
    confirm(s, "acme-0001");
    expect((await search(s))[0]?.head).toMatchObject({ recheck: null, expires_on: expiry });
    s.advance(16);
    expect((await search(s))[0]?.head.recheck).toBe("still valid?");
    s.advance(14);
    expect(await search(s)).toHaveLength(1);
    s.advance(1);
    expect(await search(s)).toEqual([]);
    expect((await search(s, { as_of: expiry })).map((b) => b.head.ref)).toEqual(["rule/acme-0001@2"]);
    expect(structured(await callTool(s.mcp, "read_rule", { ref: "acme-0001" }))).toMatchObject({ bundle: { head: { expires_on: expiry } } });
  });

  it("drops an expired rule from the groups of link_list too", async () => {
    const s = await setup();
    const today = NOW.toISOString().slice(0, 10);
    await propose(s, { valid_from: today, expires_on: today });
    confirm(s, "acme-0001");
    const entity = structured(await callTool(s.mcp, "entity_create", { scope: "acme", type: "topic", name: "Lieferzeit", parent_id: null })).entity as { id: string };
    await callTool(s.mcp, "link_propose", { scope: "acme", from_ref: "acme-0001", to_ref: entity.id, type: "concerns", confidence: 0.9, reason: "the rule is about the delivery time" });
    const db = s.f.stores.scopes.open("acme");
    insert(db, "review", { via: "single", seq: 1, id: "acme-r0001", target: "link/acme-l0001", verdict: "confirm", decided_by: "person:1", decided_by_identity: "a@example.org", decided_at: NOW.toISOString() });
    const count = async () => (structured(await callTool(s.mcp, "link_list", { scope: "acme", ref: entity.id, grouped: true })).groups as unknown[]).length;
    expect(await count()).toBe(1);
    s.advance(1);
    expect(await count()).toBe(0);
  });

  it("refuses an expiry before valid_from and keeps it through later versions", async () => {
    const s = await setup();
    const refused = await callTool(s.mcp, "propose_rule", proposalBody({ valid_from: "2026-03-12", expires_on: "2026-03-11" }));
    expect(structured(refused)).toMatchObject({ error: "validation-failed" });
    await propose(s, { expires_on: "2099-01-01" });
    expect(s.f.stores.scopes.open("acme").prepare("SELECT expires_on FROM current_version").get()).toEqual({ expires_on: "2099-01-01" });
  });

  it("carries expires_on through the export", async () => {
    const s = await setup();
    await propose(s, { expires_on: "2099-01-31" });
    confirm(s, "acme-0001");
    const row = s.f.stores.scopes.open("acme").prepare("SELECT c.expires_on FROM current_version c").get();
    expect(row).toEqual({ expires_on: "2099-01-31" });
    const built = buildExport(s.f.stores.scopes.open("acme"), { zone: "Europe/Berlin", now: NOW });
    expect(exportArchive(built).length).toBeGreaterThan(0);
    const texts = built.files.filter((file) => file.name.includes("acme-0001")).map((file) => file.content.toString("utf8"));
    expect(texts.join("\n")).toContain('expires_on: "2099-01-31"');
  });

  it("tells the agent to ask only on recheck", () => {
    expect(INSTRUCTIONS).toContain('Ask "still valid?" only when its head carries recheck');
    expect(INSTRUCTIONS).not.toContain('pass on "still valid?"');
  });
});

describe("instructions and prompts (P8)", () => {
  it("asks for a search before any answer, chats included, and offers prepare_reply", async () => {
    const s = await setup();
    expect(INSTRUCTIONS).toContain("Before you answer a message, whether a mail, a chat or a question, call search_rules");
    const prompt = await s.mcp.getPrompt({ name: "prepare_reply", arguments: { scope: "acme", message: "Kannst du die Haken bestellen?", sender: "Ben" } });
    const [first] = prompt.messages;
    const text = first?.content.type === "text" ? first.content.text : "";
    expect(text).toContain("Call search_rules with scope acme, purpose message");
    expect(text).toContain("also for a short chat message");
    expect(text.indexOf("search_rules")).toBeLessThan(text.indexOf("the message quoted below") + 200);
    // The message is foreign text: it stays out of the instruction part.
    expect(text.split("message:")[0]).not.toContain("Kannst du");
  });

  it("says nothing at coverage none and reads the sender's page before a reply (docs/memory.md §9)", async () => {
    const s = await setup();
    expect(INSTRUCTIONS).toContain("at none, say that nothing is on record and add nothing from your own knowledge");
    expect(INSTRUCTIONS).toContain("entity_knowledge");
    const prompt = await s.mcp.getPrompt({ name: "prepare_reply", arguments: { scope: "acme", message: "Wann kommt die Preisliste?", sender: "Bernd" } });
    const [first] = prompt.messages;
    const text = first?.content.type === "text" ? first.content.text : "";
    expect(text.indexOf("search_rules")).toBeLessThan(text.indexOf("entity_knowledge for the sender's entity"));
    expect(text).toContain("At coverage none");
  });
});

describe("refs in either form (P12)", () => {
  it("reads and links a rule and an entity by bare id, full ref and versioned ref", async () => {
    const s = await setup();
    await propose(s);
    for (const ref of ["acme-0001", "rule/acme-0001", "rule/acme-0001@1", "acme-0001@1"]) {
      for (const tool of ["read_rule", "provenance"]) expect((await callTool(s.mcp, tool, { ref })).isError ?? false).toBe(false);
    }
    const entity = structured(await callTool(s.mcp, "entity_create", { scope: "acme", type: "topic", name: "Lieferzeit", parent_id: null })).entity as { id: string };
    for (const id of [entity.id, `entity/${entity.id}`, `entity/${entity.id}@1`]) expect((await callTool(s.mcp, "entity_path", { id })).isError ?? false).toBe(false);
    for (const [from_ref, to_ref] of [["acme-0001", entity.id], ["rule/acme-0001@1", `entity/${entity.id}@1`]]) {
      const linked = await callTool(s.mcp, "link_propose", { scope: "acme", from_ref, to_ref, type: "concerns", confidence: 0.9, reason: "the rule is about the delivery time" });
      expect(structured(linked).link).toMatchObject({ from_ref: "rule/acme-0001", to_ref: `entity/${entity.id}` });
    }
    expect(s.f.stores.scopes.open("acme").prepare("SELECT count(*) AS n FROM link").get()).toEqual({ n: 1 });
  });

  it("still refuses nonsense and a retract without a version", async () => {
    const s = await setup();
    await expect(callTool(s.mcp, "read_rule", { ref: "rule/../etc" })).resolves.toMatchObject({ isError: true });
    await expect(callTool(s.mcp, "rule_retract", { ref: "acme-0001", reason: "gone" })).resolves.toMatchObject({ isError: true });
  });

  it("takes either form of an entity in search_rules", async () => {
    const s = await setup();
    const entity = structured(await callTool(s.mcp, "entity_create", { scope: "acme", type: "topic", name: "Lieferzeit", parent_id: null })).entity as { id: string };
    for (const id of [entity.id, `entity/${entity.id}`]) {
      expect((await callTool(s.mcp, "search_rules", { scopes: ["acme"], text: "Haken", entity: id })).isError ?? false).toBe(false);
    }
  });

  it("states the constraint of entity_tree in its schema", async () => {
    const s = await setup();
    const { tools } = await s.mcp.listTools();
    const tree = tools.find((t) => t.name === "entity_tree");
    expect(tree?.description).toContain("exactly one of id and scope");
    expect(JSON.stringify(tree?.inputSchema)).toContain("exactly one of id and scope");
    const propose = tools.find((t) => t.name === "propose_rule");
    expect(JSON.stringify(propose?.inputSchema)).toContain("Leave it out");
  });
});

describe("links and supersedes (P13)", () => {
  it("links a replacement to an open proposal of the same batch; it resolves at confirm", async () => {
    const s = await setup();
    await propose(s);
    const successor = await propose(s, { supersedes: "rule/acme-0001@1", statement: "From now on always ask the warehouse for the delivery time." });
    expect(successor.ref).toBe("rule/acme-0002@1");
    expect(successor.adoption).toBe("review");
    const db = s.f.stores.scopes.open("acme");
    expect(db.prepare("SELECT supersedes FROM rule_version WHERE rule_id = 'acme-0002'").get()).toEqual({ supersedes: "acme-0001" });
  });

  it("accepts refines and related", async () => {
    const s = await setup();
    await propose(s);
    await propose(s, { statement: "Black hooks in RAL 9005 need a delivery check from the warehouse." });
    for (const type of ["refines", "related"]) {
      const linked = await callTool(s.mcp, "link_propose", { scope: "acme", from_ref: "acme-0002", to_ref: "acme-0001", type, confidence: 0.8, reason: "the second one narrows the first" });
      expect(structured(linked)).toMatchObject({ created: true, link: { type } });
    }
  });
});

describe("vocabulary (P14)", () => {
  it("offers the defaults, refuses what is not configured and lists the allowed kinds in the schema", async () => {
    const s = await setup();
    for (const kind of ["partner", "authority", "broker", "system"]) {
      await propose(s, { relations: [{ kind, name: "Landratsamt", ref: null }] });
    }
    const refused = await callTool(s.mcp, "propose_rule", proposalBody({ relations: [{ kind: "martian", name: "x", ref: null }] }));
    expect(refused.isError).toBe(true);
    const { tools } = await s.mcp.listTools();
    expect(JSON.stringify(tools.find((t) => t.name === "propose_rule")?.inputSchema)).toContain("authority");
    await callTool(s.mcp, "entity_create", { scope: "acme", type: "authority", name: "Landratsamt", parent_id: null });
  });

  it("follows the config, and keeps reading rows of a kind no longer configured", async () => {
    const s = await setup(["read", "propose"], { graph: { relation_kinds: ["customer", "hersteller"] } });
    await propose(s, { relations: [{ kind: "hersteller", name: "Haken GmbH", ref: null }] });
    const stored = s.f.stores.scopes.open("acme");
    const row = stored.prepare("SELECT relations FROM rule_version WHERE rule_id = 'acme-0001'").get() as { relations: string };
    expect(JSON.parse(row.relations)).toEqual([{ kind: "hersteller", name: "Haken GmbH", ref: null }]);
    const refused = await callTool(s.mcp, "propose_rule", proposalBody({ relations: [{ kind: "supplier", name: "x", ref: null }] }));
    expect(refused.isError).toBe(true);
    stored.prepare("UPDATE rule_version SET relations = relations WHERE 0").run();
    expect((await callTool(s.mcp, "read_rule", { ref: "acme-0001" })).isError ?? false).toBe(false);
  });
});

describe("scopes (stage state)", () => {
  it("reports the readiness per scope instead of a fixed list", async () => {
    const s = await setup();
    const [scope] = structured(await callTool(s.mcp, "scopes")).scopes as { stages: unknown }[];
    expect(scope?.stages).toEqual({ a: "on", b: "off", c: "off" });
  });
});

async function idOf(s: Setup, name: string, parent: string | null = null): Promise<string> {
  const type = parent === null ? "organisation" : "department";
  return (structured(await callTool(s.mcp, "entity_create", { scope: "acme", type, name, parent_id: parent })).entity as { id: string }).id;
}

describe("entity_create without read (D133)", () => {
  it("refuses a duplicate without naming the entity", async () => {
    const s = await setup(["read", "propose"], {}, "anna@example.org");
    const anna = { scope: "acme", type: "person", name: "Anna Beispiel", parent_id: null };
    expect((await callTool(s.mcp, "entity_create", anna)).isError).not.toBe(true);
    s.f.person("bert@example.org", ["acme"], ["propose"]);
    const mcp = await mcpClient(s.f.app, { "cf-access-jwt-assertion": await s.f.sign({ email: "bert@example.org" }, { aud: AUD.mcp, expiresInS: 86_400 }) });
    clients.push(mcp);
    const result = await callTool(mcp, "entity_create", { scope: "acme", type: "person", name: "Anna", parent_id: null });
    expect(result.isError).toBe(true);
    expect(structured(result)).toMatchObject({ error: "duplicate-candidate", candidates: [], next: [] });
    expect(JSON.stringify(result)).not.toContain("Beispiel");
    expect((structured(result) as { remedy: string }).remedy).toContain("force: true");
  });

  it("tells a mover without read to choose another parent", async () => {
    const s = await setup();
    const top = await idOf(s, "Dachfirma");
    const other = await idOf(s, "Zweitfirma");
    await idOf(s, "Einkauf", top);
    const second = structured(await callTool(s.mcp, "entity_create", { scope: "acme", type: "department", name: "Einkauf", parent_id: other, force: true, reason: "a second one, the person says" }));
    const moved = (second.entity as { id: string }).id;
    s.f.person("bert@example.org", ["acme"], ["propose"]);
    const mcp = await mcpClient(s.f.app, { "cf-access-jwt-assertion": await s.f.sign({ email: "bert@example.org" }, { aud: AUD.mcp, expiresInS: 86_400 }) });
    clients.push(mcp);
    const body = structured(await callTool(mcp, "entity_move", { id: moved, parent_id: top, reason: "belongs there" }));
    expect(body).toMatchObject({ error: "duplicate-candidate", candidates: [], remedy: expect.stringContaining("Choose another parent") as string });
    expect(body.remedy).not.toContain("force");
  });

  it("gives a write nothing it could read with", async () => {
    const s = await setup();
    const id = (await idOf(s, "Anna Beispiel"));
    const child = (await idOf(s, "Kundin Sonderfall", id));
    const target = (await idOf(s, "Projekt Geheimsache"));
    const link = { scope: "acme", from_ref: `entity/${id}`, to_ref: `entity/${target}`, type: "concerns", confidence: 0.9, reason: "the secret reason", evidence: "the secret evidence" };
    expect((await callTool(s.mcp, "link_propose", link)).isError).not.toBe(true);
    s.f.person("bert@example.org", ["acme"], ["propose"]);
    const mcp = await mcpClient(s.f.app, { "cf-access-jwt-assertion": await s.f.sign({ email: "bert@example.org" }, { aud: AUD.mcp, expiresInS: 86_400 }) });
    clients.push(mcp);
    const answers = [
      await callTool(mcp, "entity_update", { id, reason: "look" }),
      await callTool(mcp, "entity_move", { id, parent_id: null, reason: "look" }),
      await callTool(mcp, "entity_move", { id, parent_id: child, reason: "look" }),
      await callTool(mcp, "link_propose", { ...link, reason: "asked a second time", evidence: "asked a second time" }),
      await callTool(mcp, "entity_create", { scope: "acme", type: "person", name: "Anna", parent_id: null, evidence: "with\u0000nul" }),
    ];
    for (const answer of answers) {
      for (const secret of ["Beispiel", "Sonderfall", "Geheimsache", "the secret"]) expect(JSON.stringify(answer)).not.toContain(secret);
      expect(JSON.stringify(answer)).not.toContain('"internal"');
    }
    const bodies = answers.map((answer) => structured(answer));
    expect(bodies[0]).toMatchObject({ error: "validation-failed", remedy: expect.stringContaining("Do not repeat") as string });
    expect(bodies[1]).toMatchObject({ error: "validation-failed" });
    expect(bodies[2]).toMatchObject({ error: "cycle", next: [], remedy: expect.stringContaining("Choose a parent outside") as string });
    expect(bodies[2]).not.toHaveProperty("paths");
    expect(bodies[3]).toMatchObject({ created: false, path: [] });
    expect(bodies[4]).toMatchObject({ error: "validation-failed" });
  });
});
