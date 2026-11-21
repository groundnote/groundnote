import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { MAX_ENTRIES_PER_SOURCE } from "../../src/contracts/extraction.js";
import type { Db } from "../../src/db/connection.js";
import { applyDiscardPolicies, type DiscardApplyContext } from "../../src/decision/discard-apply.js";
import { attestDiscardPolicy, draftDiscardPolicy, previewDiscardPolicy, revokeDiscardPolicy } from "../../src/decision/discard-attest.js";
import { intake } from "../../src/decision/policy/intake.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { openAsk } from "../../src/trust/asks.js";
import { discardPolicies, type PolicyPerson } from "../../src/trust/discard.js";
import { weeklyList } from "../../src/trust/weekly.js";
import { DiscardApplyAnswer, DiscardFilter } from "../../src/trust/discard-schemas.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";

// The discard policy the person attests once (docs/approval-modes.md §17, D465, #412). Mail, statements and names are
// invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<lager@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const ITEMS = MAX_ENTRIES_PER_SOURCE + 1;
/** One line per proposal; the last names an amount, which a lower threshold turns into a payment. */
const SUBJECTS = ["Schrauben", "Dübel", "Kabel", "Lampen", "Farben", "Pinsel", "Leitern", "Zangen", "Bohrer", "Muttern", "Scharniere", "Schläuche", "Ventile", "Filter", "Riemen", "Federn", "Bürsten", "Eimer", "Planen", "Seile", "Ketten", "Haken", "Nägel", "Klammern", "Rollen", "Sägen", "Feilen", "Hämmer", "Kellen", "Spachtel", "Mörtel", "Gips"];
const PLACES = ["Nord", "Süd", "Ost", "West", "Mitte", "Hafen", "Bahnhof", "Markt", "Wald", "Berg", "Tal", "Fluss", "Brücke", "Turm", "Garten", "Feld", "Insel", "Kanal", "Park", "Wiese", "Heide", "Moor", "Bucht", "Hügel", "Quelle", "Mühle", "Scheune", "Kloster", "Schloss", "Kirche", "Allee", "Ufer"];
/** One line per proposal, each with its own words; the last names an amount, which a lower threshold turns into a payment. */
const LINES = Array.from({ length: ITEMS + 1 }, (_, i) => (i === ITEMS - 1 ? `Die ${SUBJECTS[i] ?? ""} kosten im Einkauf 300 EUR.` : `Die ${SUBJECTS[i] ?? ""} kommen aus dem Lager ${PLACES[i] ?? ""}.`));

const ANNA: PolicyPerson = { grantId: "person:1", identity: "anna@example.org", agentEmails: new Set(), via: "cli" };

function approval(extra: Record<string, unknown> = {}): ApprovalConfig {
  return ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], ...extra });
}

const MANUAL = approval();

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

interface Backlog {
  stores: Stores;
  db: Db;
  ids: string[];
  logs: string[];
}

function file(db: Db, scope: string, line: string): string {
  const result = intake(
    db,
    ProposalRequest.parse({
      scope,
      kind: "rule",
      statement: line,
      source: { kind: "mail", id: MAIL, quote: line, link: null },
      said_at: "2026-03-12T09:00:00Z",
      speaker: null,
      relations: [],
      keywords: [],
      valid_from: "2026-03-12",
      supersedes: null,
    }),
    {
      channel: "mcp",
      grantId: "service:1",
      rights: ["read", "propose"],
      now: NOW,
      publicUrl: "https://groundnote.example.org",
      search: SETTINGS,
      approval: MANUAL,
      feeders: [],
      release: undefined,
      agentEmails: new Set<string>(),
      log: jsonLogger(() => undefined, () => NOW),
    },
  );
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  const id = /^rule\/(.+)@1$/.exec(result.created.ref)?.[1];
  if (id === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return id;
}

function scopeWithBacklog(stores: Stores, scope: string): { db: Db; ids: string[] } {
  stores.scopes.create(scope);
  const db = stores.scopes.open(scope);
  const mail = mailRequest({ scope, text: LINES.join("\n"), attachments: [] });
  const auth = { from: "lager@example.org", authentication_results: [TRUSTED] };
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), id: MAIL, auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return { db, ids: LINES.slice(0, ITEMS).map((line) => file(db, scope, line)) };
}

function backlog(): Backlog {
  const stores = openStores(tempDir());
  opened.push(stores);
  return { stores, ...scopeWithBacklog(stores, "acme"), logs: [] };
}

function reading(b: Backlog, config: ApprovalConfig = MANUAL, now: Date = NOW) {
  return { now, search: SETTINGS, approval: config, feeders: [], log: jsonLogger((line) => b.logs.push(line), () => now) };
}

function applying(b: Backlog, extra: Partial<DiscardApplyContext> = {}, config: ApprovalConfig = MANUAL): DiscardApplyContext {
  const read = reading(b, config, extra.now ?? NOW);
  return {
    ...read,
    lexical: DEFAULT_OPTIONS,
    structure: { approval: config, scope: "acme", zone: "Europe/Berlin", log: read.log },
    attesterActive: () => true,
    ...extra,
  };
}

function apply(b: Backlog, options: { dryRun?: boolean; context?: DiscardApplyContext; scope?: string; db?: Db } = {}): DiscardApplyAnswer {
  return DiscardApplyAnswer.parse(applyDiscardPolicies(options.db ?? b.db, options.scope ?? "acme", options.context ?? applying(b), { after: 0, dryRun: options.dryRun ?? false, startedBy: "ops" }));
}

const FILTER = DiscardFilter.parse({ exception: "volume", source_ids: [MAIL] });

/** Drafts the policy and attests it with the count of its dry run, as a person would. */
function attested(b: Backlog, config: ApprovalConfig = MANUAL): number {
  const policy = draftDiscardPolicy(b.db, "acme", FILTER, NOW);
  const preview = previewDiscardPolicy(b.db, "acme", policy.id, reading(b, config));
  if (!preview.ok) throw new Error(preview.error.code);
  const outcome = attestDiscardPolicy(b.db, "acme", ANNA, { id: policy.id, policySha256: policy.policy_sha256, dryRunCount: preview.preview.dry_run_count }, reading(b, config));
  if (!outcome.ok) throw new Error(outcome.error.code);
  return policy.id;
}

const count = (db: Db, sql: string, ...params: unknown[]): number => db.prepare(sql).pluck().get(...params) as number;

function allCounts(db: Db): Record<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  return Object.fromEntries(tables.map((table) => [table, count(db, `SELECT count(*) FROM "${table}"`)]));
}

describe("discard policy (approval-modes.md §17, D465)", () => {
  it("only rejects: every match becomes a person's reject with the policy's reason and a journal row, nothing is adopted", () => {
    const b = backlog();
    const id = attested(b);
    const answer = apply(b);
    expect(answer.policies).toHaveLength(1);
    expect(answer.policies[0]?.rejected).toHaveLength(ITEMS);
    expect(answer.policies[0]?.run).toBe(1);
    expect(count(b.db, "SELECT count(*) FROM decision WHERE kind <> 'reject'")).toBe(0);
    expect(count(b.db, "SELECT count(*) FROM rule_version WHERE status = 'confirmed'")).toBe(0);
    expect(b.db.prepare("SELECT DISTINCT kind, origin, decided_by, decided_by_identity, reason FROM decision").all()).toEqual([
      { kind: "reject", origin: "grant", decided_by: "person:1", decided_by_identity: "anna@example.org", reason: `discard-policy:${String(id)}` },
    ]);
    expect(count(b.db, "SELECT count(*) FROM discard_policy_rejection")).toBe(ITEMS);
    expect(discardPolicies(b.db)[0]).toMatchObject({ state: "active", applied: ITEMS, dry_run_count: ITEMS, attested_by: "person:1" });
    // The policy has no adopt action, and the schema refuses one.
    expect(DiscardFilter.safeParse({ exception: "volume", action: "confirm" }).success).toBe(false);
    expect(() => b.db.prepare("INSERT INTO discard_policy (drafted_at, exception, action, policy_sha256) VALUES (?, 'volume', 'confirm', ?)").run(NOW.toISOString(), "a".repeat(64))).toThrow();
    expect(DiscardFilter.safeParse({ exception: "payment" }).success).toBe(false);
    // The weekly list shows what the policy rejected.
    const weekly = weeklyList([{ scope: "acme", db: b.db }], NOW, "Europe/Berlin", "https://groundnote.example.org", new Set());
    expect(weekly.discard_policies).toEqual([{ scope: "acme", id, state: "active", applied: ITEMS, applied_since: ITEMS }]);
  });

  it("rejects nothing before a person attests the policy", () => {
    const b = backlog();
    draftDiscardPolicy(b.db, "acme", FILTER, NOW);
    expect(apply(b).policies).toEqual([]);
    expect(count(b.db, "SELECT count(*) FROM decision")).toBe(0);
    expect(discardPolicies(b.db)[0]?.state).toBe("draft");
  });

  it("refuses an agent's e-mail and a grant that is no person's, for the attestation and the revocation", () => {
    const b = backlog();
    const policy = draftDiscardPolicy(b.db, "acme", FILTER, NOW);
    const request = { id: policy.id, policySha256: policy.policy_sha256, dryRunCount: ITEMS };
    const agentMail: PolicyPerson = { ...ANNA, agentEmails: new Set(["anna@example.org"]) };
    expect(attestDiscardPolicy(b.db, "acme", agentMail, request, reading(b))).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    expect(attestDiscardPolicy(b.db, "acme", { ...ANNA, grantId: "agent:1" }, request, reading(b))).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    expect(attestDiscardPolicy(b.db, "acme", { ...ANNA, grantId: "service:1" }, request, reading(b))).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    expect(count(b.db, "SELECT count(*) FROM discard_policy_attestation")).toBe(0);
    expect(attestDiscardPolicy(b.db, "acme", ANNA, request, reading(b)).ok).toBe(true);
    expect(revokeDiscardPolicy(b.db, agentMail, policy.id, NOW)).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    expect(revokeDiscardPolicy(b.db, { ...ANNA, grantId: "agent:1" }, policy.id, NOW)).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    expect(count(b.db, "SELECT count(*) FROM discard_policy_revocation")).toBe(0);
  });

  it("answers 409 for another dry-run count or another hash and stores no attestation", () => {
    const b = backlog();
    const policy = draftDiscardPolicy(b.db, "acme", FILTER, NOW);
    expect(attestDiscardPolicy(b.db, "acme", ANNA, { id: policy.id, policySha256: policy.policy_sha256, dryRunCount: ITEMS - 1 }, reading(b))).toEqual({
      ok: false,
      error: { status: 409, code: "dry-run-mismatch", dry_run_count: ITEMS },
    });
    expect(attestDiscardPolicy(b.db, "acme", ANNA, { id: policy.id, policySha256: "0".repeat(64), dryRunCount: ITEMS }, reading(b))).toEqual({ ok: false, error: { status: 409, code: "policy-changed" } });
    expect(count(b.db, "SELECT count(*) FROM discard_policy_attestation")).toBe(0);
    // A proposal that comes after the dry run the person saw changes the count.
    file(b.db, "acme", LINES[ITEMS] ?? "");
    expect(attestDiscardPolicy(b.db, "acme", ANNA, { id: policy.id, policySha256: policy.policy_sha256, dryRunCount: ITEMS }, reading(b))).toMatchObject({ ok: false, error: { status: 409, code: "dry-run-mismatch" } });
  });

  it("filters by the classification computed now, not the stored one", () => {
    const b = backlog();
    const last = b.ids[ITEMS - 1] ?? "";
    // Stored: the last proposal raised volume, the earlier ones did not (their source held fewer entries then).
    expect(JSON.parse(b.db.prepare("SELECT exceptions FROM classification WHERE rule_id = ?").pluck().get(last) as string)).toEqual(["volume"]);
    expect(JSON.parse(b.db.prepare("SELECT exceptions FROM classification WHERE rule_id = ?").pluck().get(b.ids[0]) as string)).toEqual([]);
    // Now the threshold is lower: the amount of the last one is a payment, its first exception no longer volume.
    const lower = approval({ amount_threshold_eur: 100 });
    attested(b, lower);
    const answer = apply(b, { context: applying(b, {}, lower) });
    expect(answer.policies[0]?.rejected).toHaveLength(ITEMS - 1);
    expect(answer.policies[0]?.skipped).toEqual({ "exception-changed": 1 });
    expect(b.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(last)).toBe("proposed");
    expect(b.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(b.ids[0])).toBe("rejected");
  });

  it("rejects no proposal that came after the attestation (expiry 0 days)", () => {
    const b = backlog();
    attested(b);
    const late = file(b.db, "acme", LINES[ITEMS] ?? "");
    const answer = apply(b);
    expect(answer.policies[0]?.rejected).toHaveLength(ITEMS);
    expect(b.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(late)).toBe("proposed");
  });

  it("stops after the person revokes it; what it rejected stays", () => {
    const b = backlog();
    const id = attested(b);
    apply(b, { context: applying(b, { dailyLimit: 3 }) });
    expect(revokeDiscardPolicy(b.db, ANNA, id, NOW).ok).toBe(true);
    expect(revokeDiscardPolicy(b.db, ANNA, id, NOW)).toEqual({ ok: false, error: { status: 409, code: "already-revoked" } });
    expect(apply(b).policies).toEqual([]);
    expect(count(b.db, "SELECT count(*) FROM decision")).toBe(3);
    expect(discardPolicies(b.db)[0]).toMatchObject({ state: "revoked", applied: 3 });
    // The schema refuses a run of a revoked policy too.
    expect(() => b.db.prepare("INSERT INTO discard_policy_run (policy_id, started_at, started_by, after_seq) VALUES (?, ?, 'ops', 0)").run(id, NOW.toISOString())).toThrow(/policy-revoked/);
  });

  it("dry run writes and logs nothing and names what the real run would reject", () => {
    const b = backlog();
    attested(b);
    const before = allCounts(b.db);
    const logs = b.logs.length;
    const answer = apply(b, { dryRun: true });
    expect(answer.dry_run).toBe(true);
    expect(answer.policies[0]).toMatchObject({ run: null, examined: ITEMS });
    expect(answer.policies[0]?.rejected).toHaveLength(ITEMS);
    expect(allCounts(b.db)).toEqual(before);
    expect(b.logs.length).toBe(logs);
  });

  it("holds the daily limit of the scope over runs of one zone day", () => {
    const b = backlog();
    attested(b);
    const first = apply(b, { context: applying(b, { dailyLimit: 5 }) });
    expect(first.policies[0]).toMatchObject({ stopped: "daily-limit", examined: 5 });
    expect(first.policies[0]?.rejected).toHaveLength(5);
    const second = apply(b, { context: applying(b, { dailyLimit: 5 }) });
    expect(second.policies[0]).toMatchObject({ stopped: "daily-limit", examined: 0, rejected: [] });
    const nextDay = apply(b, { context: applying(b, { dailyLimit: 5, now: new Date(NOW.getTime() + 86_400_000) }) });
    expect(nextDay.policies[0]?.rejected).toHaveLength(5);
  });

  it("skips a proposal a person asked about and stops while the attesting grant is no longer active", () => {
    const b = backlog();
    const asked = openAsk(b.db, { ruleId: b.ids[0] ?? "", version: 1, askedBy: "person:2", kind: "person", reason: "Bitte noch einmal ansehen, bevor es weg ist", now: NOW, zone: "Europe/Berlin" });
    expect(asked.ok).toBe(true);
    attested(b);
    expect(apply(b, { context: applying(b, { attesterActive: () => false }) }).policies[0]).toMatchObject({ stopped: "attester-inactive", examined: 0 });
    const answer = apply(b);
    expect(answer.policies[0]?.skipped).toEqual({ "person-ask": 1 });
    expect(answer.policies[0]?.rejected).toHaveLength(ITEMS - 1);
  });

  it("stays in its scope: another scope's backlog is untouched and its hash does not attest there", () => {
    const b = backlog();
    const beta = scopeWithBacklog(b.stores, "beta");
    const id = attested(b);
    apply(b);
    expect(count(beta.db, "SELECT count(*) FROM decision")).toBe(0);
    expect(apply(b, { db: beta.db, scope: "beta" }).policies).toEqual([]);
    const acmeHash = discardPolicies(b.db).find((p) => p.id === id)?.policy_sha256 ?? "";
    const other = draftDiscardPolicy(beta.db, "beta", FILTER, NOW);
    expect(other.policy_sha256).not.toBe(acmeHash);
    expect(attestDiscardPolicy(beta.db, "beta", ANNA, { id: other.id, policySha256: acmeHash, dryRunCount: ITEMS }, reading(b))).toEqual({ ok: false, error: { status: 409, code: "policy-changed" } });
  });

  it("keeps every table of scope 0068 append-only", () => {
    const b = backlog();
    const id = attested(b);
    apply(b, { context: applying(b, { dailyLimit: 1 }) });
    expect(revokeDiscardPolicy(b.db, ANNA, id, NOW).ok).toBe(true);
    const keys: Record<string, string> = { discard_policy: "id", discard_policy_attestation: "policy_id", discard_policy_revocation: "policy_id", discard_policy_run: "id", discard_policy_rejection: "decision_id" };
    for (const [table, key] of Object.entries(keys)) {
      expect(count(b.db, `SELECT count(*) FROM ${table}`), table).toBe(1);
      expect(() => b.db.prepare(`UPDATE ${table} SET ${key} = ${key}`).run(), table).toThrow(/append-only/);
      expect(() => b.db.prepare(`DELETE FROM ${table}`).run(), table).toThrow(/append-only/);
    }
    // An attestation names exactly the stored hash of its policy.
    const other = draftDiscardPolicy(b.db, "acme", DiscardFilter.parse({ exception: "volume" }), NOW);
    expect(() =>
      b.db
        .prepare("INSERT INTO discard_policy_attestation (policy_id, attested_at, attested_by, attested_by_identity, via, policy_sha256, dry_run_count, cutoff_seq) VALUES (?, ?, 'person:1', 'anna@example.org', 'cli', ?, 0, 0)")
        .run(other.id, NOW.toISOString(), "c".repeat(64)),
    ).toThrow(/policy-changed/);
    expect(() =>
      b.db
        .prepare("INSERT INTO discard_policy_attestation (policy_id, attested_at, attested_by, attested_by_identity, via, policy_sha256, dry_run_count, cutoff_seq) VALUES (?, ?, 'agent:1', 'bot@example.org', 'cli', ?, 0, 0)")
        .run(other.id, NOW.toISOString(), other.policy_sha256),
    ).toThrow();
  });

  it("binds a journal row to a reject of the attesting person with the policy's reason (trigger)", () => {
    const b = backlog();
    const id = attested(b);
    const run = b.db.prepare("INSERT INTO discard_policy_run (policy_id, started_at, started_by, after_seq) VALUES (?, ?, 'ops', 0)").run(id, NOW.toISOString());
    b.db.prepare("INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, NULL, expires_on, supersedes, NULL, 'rejected', 'nein', 'person:2', changed_at, details, reading FROM rule_version WHERE rule_id = ? AND version = 1").run(b.ids[0]);
    const decision = b.db.prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'reject', 'grant', 'person:2', 'bert@example.org', ?, 'nein', 2)").run(b.ids[0], NOW.toISOString());
    expect(() =>
      b.db.prepare("INSERT INTO discard_policy_rejection (decision_id, run_id, rule_id, version) VALUES (?, ?, ?, 2)").run(Number(decision.lastInsertRowid), Number(run.lastInsertRowid), b.ids[0]),
    ).toThrow(/not-a-policy-rejection/);
  });
});
