import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import { EXTRACTION_GRANT, MAX_ENTRIES_PER_SOURCE } from "../../src/contracts/extraction.js";
import type { Db } from "../../src/db/connection.js";
import { decide, DecisionRequest } from "../../src/decision/decide.js";
import { BulkDecisionRequest } from "../../src/decision/bulk.js";
import { applyDiscardPolicies, type DiscardApplyContext } from "../../src/decision/discard-apply.js";
import { attestDiscardPolicy, DISCARD_OPEN_DRAFTS, draftDiscardPolicy, previewDiscardPolicy, revokeDiscardPolicy, withdrawDiscardPolicy } from "../../src/decision/discard-attest.js";
import type { Classification } from "../../src/decision/policy/classify.js";
import { duplicatePage, type Head } from "../../src/decision/policy/duplicate-original.js";
import { intake } from "../../src/decision/policy/intake.js";
import { classifyRow } from "../../src/decision/policy/trust-refresh.js";
import { attestStandingDiscard, standingDiscarder } from "../../src/decision/standing-discard.js";
import { buildExport } from "../../src/export/export.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../src/graph/config.js";
import type { GraphWriteDeps } from "../../src/graph/deps.js";
import { createEntity } from "../../src/graph/entities.js";
import { judgeShown } from "../../src/quality/nutzen/verdicts.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import { openAsk } from "../../src/trust/asks.js";
import { discardPolicies, type PolicyPerson } from "../../src/trust/discard.js";
import { discardRejectionsToday } from "../../src/trust/standing-discard.js";
import { weeklyList } from "../../src/trust/weekly.js";
import { DiscardApplyAnswer, DiscardFilter, type DiscardPolicyPreview, type DiscardPolicyState } from "../../src/trust/discard-schemas.js";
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
/** A commitment with a due date in the same mail: never rejected as a group (§17). */
const PROMISE = "Der Einkauf liefert die Gipssäcke bis zum 20. November.";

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

function file(db: Db, scope: string, line: string, kind: { kind: string; details?: unknown } = { kind: "rule" }): string {
  const result = intake(
    db,
    ProposalRequest.parse({
      scope,
      ...kind,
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
      // The extraction's yield, as a feeder's mails bring it: what `volume` counts for the standing policy (P-10643).
      grantId: EXTRACTION_GRANT,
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
  const id = /^[a-z]+\/(.+)@1$/.exec(result.created.ref)?.[1];
  if (id === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return id;
}

function scopeWithBacklog(stores: Stores, scope: string): { db: Db; ids: string[] } {
  stores.scopes.create(scope);
  const db = stores.scopes.open(scope);
  const mail = mailRequest({ scope, text: [...LINES, PROMISE].join("\n"), attachments: [] });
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

function drafted(db: Db, scope = "acme", filter: DiscardFilter = FILTER): DiscardPolicyState {
  const outcome = draftDiscardPolicy(db, scope, filter, NOW);
  if (!outcome.ok) throw new Error(outcome.error.code);
  return outcome.policy;
}

function previewOf(b: Backlog, id: number, config: ApprovalConfig = MANUAL): DiscardPolicyPreview {
  const preview = previewDiscardPolicy(b.db, "acme", id, reading(b, config));
  if (!preview.ok) throw new Error(preview.error.code);
  return preview.preview;
}

/** What a person sends back: the hashes and the count of the dry run they read. */
function seen(policy: DiscardPolicyState, preview: DiscardPolicyPreview) {
  return { id: policy.id, policySha256: policy.policy_sha256, dryRunCount: preview.dry_run_count, matchSha256: preview.match_sha256 };
}

/** Drafts the policy and attests it with the count and the set of its dry run, as a person would. */
function attested(b: Backlog, config: ApprovalConfig = MANUAL, filter: DiscardFilter = FILTER): number {
  const policy = drafted(b.db, "acme", filter);
  const outcome = attestDiscardPolicy(b.db, "acme", ANNA, seen(policy, previewOf(b, policy.id, config)), reading(b, config));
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
    expect(count(b.db, "SELECT count(*) FROM discard_policy_member WHERE policy_id = ?", id)).toBe(ITEMS);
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
    drafted(b.db);
    expect(apply(b).policies).toEqual([]);
    expect(count(b.db, "SELECT count(*) FROM decision")).toBe(0);
    expect(discardPolicies(b.db)[0]?.state).toBe("draft");
  });

  it("refuses an agent's e-mail and a grant that is no person's, for the attestation and the revocation", () => {
    const b = backlog();
    const policy = drafted(b.db);
    const request = seen(policy, previewOf(b, policy.id));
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

  it("answers 409 for another dry-run count, another policy hash or another set and stores no attestation", () => {
    const b = backlog();
    const policy = drafted(b.db);
    const shown = seen(policy, previewOf(b, policy.id));
    expect(attestDiscardPolicy(b.db, "acme", ANNA, { ...shown, dryRunCount: ITEMS - 1 }, reading(b))).toEqual({
      ok: false,
      error: { status: 409, code: "dry-run-mismatch", dry_run_count: ITEMS },
    });
    expect(attestDiscardPolicy(b.db, "acme", ANNA, { ...shown, policySha256: "0".repeat(64) }, reading(b))).toEqual({ ok: false, error: { status: 409, code: "policy-changed" } });
    expect(attestDiscardPolicy(b.db, "acme", ANNA, { ...shown, matchSha256: "0".repeat(64) }, reading(b))).toEqual({ ok: false, error: { status: 409, code: "match-changed" } });
    // A proposal that comes after the dry run the person saw changes the count.
    file(b.db, "acme", LINES[ITEMS] ?? "");
    expect(attestDiscardPolicy(b.db, "acme", ANNA, shown, reading(b))).toMatchObject({ ok: false, error: { status: 409, code: "dry-run-mismatch" } });
    // A person's ask takes one out again: the same count, but another set (#432 S1).
    expect(openAsk(b.db, { ruleId: b.ids[0] ?? "", version: 1, askedBy: "person:2", kind: "person", reason: "Diesen Vorschlag will ich selbst lesen", now: NOW, zone: "Europe/Berlin" }).ok).toBe(true);
    expect(previewOf(b, policy.id).dry_run_count).toBe(ITEMS);
    expect(attestDiscardPolicy(b.db, "acme", ANNA, shown, reading(b))).toEqual({ ok: false, error: { status: 409, code: "match-changed" } });
    expect(count(b.db, "SELECT count(*) FROM discard_policy_attestation")).toBe(0);
    expect(count(b.db, "SELECT count(*) FROM discard_policy_member")).toBe(0);
  });

  it("filters by the classification computed now, not the stored one, and the apply only narrows the attested set", () => {
    const b = backlog();
    const last = b.ids[ITEMS - 1] ?? "";
    // Stored: the last proposal raised volume, the earlier ones did not (their source held fewer entries then).
    expect(JSON.parse(b.db.prepare("SELECT exceptions FROM classification WHERE rule_id = ?").pluck().get(last) as string)).toEqual(["volume"]);
    expect(JSON.parse(b.db.prepare("SELECT exceptions FROM classification WHERE rule_id = ?").pluck().get(b.ids[0]) as string)).toEqual([]);
    // Now the threshold is lower: the amount of the last one is a payment, its first exception no longer volume.
    const lower = approval({ amount_threshold_eur: 100 });
    const policy = drafted(b.db);
    expect(previewOf(b, policy.id, lower)).toMatchObject({ dry_run_count: ITEMS - 1, skipped: { "exception-changed": 1 } });
    // Attested under the old threshold, applied under the lower one: the fresh classification takes the last one out.
    attested(b);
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

  it("skips a proposal a person asked about after the attestation and stops while the attesting grant is no longer active", () => {
    const b = backlog();
    attested(b);
    const asked = openAsk(b.db, { ruleId: b.ids[0] ?? "", version: 1, askedBy: "person:2", kind: "person", reason: "Bitte noch einmal ansehen, bevor es weg ist", now: NOW, zone: "Europe/Berlin" });
    expect(asked.ok).toBe(true);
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
    const other = drafted(beta.db, "beta");
    expect(other.policy_sha256).not.toBe(acmeHash);
    expect(attestDiscardPolicy(beta.db, "beta", ANNA, { id: other.id, policySha256: acmeHash, dryRunCount: ITEMS, matchSha256: "0".repeat(64) }, reading(b))).toEqual({ ok: false, error: { status: 409, code: "policy-changed" } });
  });

  it("keeps every table of scope 0068 append-only", () => {
    const b = backlog();
    const id = attested(b);
    apply(b, { context: applying(b, { dailyLimit: 1 }) });
    expect(revokeDiscardPolicy(b.db, ANNA, id, NOW).ok).toBe(true);
    expect(withdrawDiscardPolicy(b.db, drafted(b.db).id, "ops", NOW).ok).toBe(true);
    const keys: Record<string, string> = {
      discard_policy: "id",
      discard_policy_withdrawal: "policy_id",
      discard_policy_attestation: "policy_id",
      discard_policy_member: "rule_id",
      discard_policy_revocation: "policy_id",
      discard_policy_run: "id",
      discard_policy_rejection: "decision_id",
    };
    for (const [table, key] of Object.entries(keys)) {
      expect(count(b.db, `SELECT count(*) FROM ${table}`), table).toBeGreaterThan(0);
      expect(() => b.db.prepare(`UPDATE ${table} SET ${key} = ${key}`).run(), table).toThrow(/append-only/);
      expect(() => b.db.prepare(`DELETE FROM ${table}`).run(), table).toThrow(/append-only/);
    }
    // An attestation names exactly the stored hash of its policy.
    const other = drafted(b.db, "acme", DiscardFilter.parse({ exception: "volume" }));
    const attest = "INSERT INTO discard_policy_attestation (policy_id, attested_at, attested_by, attested_by_identity, via, policy_sha256, dry_run_count, match_sha256, cutoff_seq) VALUES (?, ?, ?, ?, 'cli', ?, 0, ?, 0)";
    expect(() => b.db.prepare(attest).run(other.id, NOW.toISOString(), "person:1", "anna@example.org", "c".repeat(64), "d".repeat(64))).toThrow(/policy-changed/);
    expect(() => b.db.prepare(attest).run(other.id, NOW.toISOString(), "agent:1", "bot@example.org", other.policy_sha256, "d".repeat(64))).toThrow();
    // A withdrawn draft is never attested.
    const withdrawn = drafted(b.db, "acme", DiscardFilter.parse({ exception: "volume", source_kind: "mail" }));
    expect(withdrawDiscardPolicy(b.db, withdrawn.id, "person:1", NOW).ok).toBe(true);
    expect(() => b.db.prepare(attest).run(withdrawn.id, NOW.toISOString(), "person:1", "anna@example.org", withdrawn.policy_sha256, "d".repeat(64))).toThrow(/withdrawn/);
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

  it("reserves the reason discard-policy:<id>: no person, form or bulk writes it, only a member's reject after the attestation (#432 R1)", () => {
    const b = backlog();
    const id = attested(b);
    const reason = `discard-policy:${String(id)}`;
    for (const r of [reason, ` ${reason}`, "discard-policy:99"]) {
      expect(DecisionRequest.safeParse({ decision: "reject", version: 1, reason: r }).success, r).toBe(false);
      expect(BulkDecisionRequest.safeParse({ decision: "reject", scope: "acme", hold: "exception:volume", reason: r, rules: [`${b.ids[0] ?? ""}@1`] }).success, r).toBe(false);
    }
    const insert = b.db.prepare(
      "INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'reject', 'grant', ?, ?, ?, ?, 2)",
    );
    // Another person, a time before the attestation, a proposal outside the set: refused by the schema.
    expect(() => insert.run(b.ids[0], "person:2", "bert@example.org", NOW.toISOString(), reason)).toThrow(/reason-reserved/);
    expect(() => insert.run(b.ids[0], "person:1", "anna@example.org", new Date(NOW.getTime() - 1000).toISOString(), reason)).toThrow(/reason-reserved/);
    const late = file(b.db, "acme", LINES[ITEMS] ?? "");
    expect(() => insert.run(late, "person:1", "anna@example.org", NOW.toISOString(), reason)).toThrow(/reason-reserved/);
    expect(count(b.db, "SELECT count(*) FROM decision")).toBe(0);
  });

  it("leaves a proposal alone that changed since the attestation or a person confirmed meanwhile (#432 R4)", () => {
    const b = backlog();
    attested(b);
    // A version written after the attestation by anyone but the policy: here the feeder's refresh of its source.
    b.db
      .prepare(
        "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, 'Bernd Beispiel', relations, keywords, valid_from, NULL, expires_on, supersedes, NULL, 'proposed', 'source-refresh:speaker', 'feeder-refresh@mail', ?, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
      )
      .run(new Date(NOW.getTime() + 1000).toISOString(), b.ids[0]);
    const read = reading(b);
    const confirmed = decide(b.db, b.ids[1] ?? "", { decision: "confirm", version: 1 }, { grantId: "person:2", identity: "bert@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: { approval: MANUAL, scope: "acme", zone: "Europe/Berlin", log: read.log } });
    expect(confirmed.ok).toBe(true);
    const answer = apply(b);
    expect(answer.policies[0]?.skipped).toEqual({ "changed-since-attestation": 1 });
    expect(answer.policies[0]?.rejected).toHaveLength(ITEMS - 2);
    expect(b.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(b.ids[0])).toBe("proposed");
    expect(b.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(b.ids[1])).toBe("confirmed");
    expect(count(b.db, "SELECT count(*) FROM decision WHERE rule_id = ? AND kind = 'reject'", b.ids[1])).toBe(0);
  });

  it("never counts a commitment with a due date and refuses a dry run past its candidate limit (422)", () => {
    const b = backlog();
    const actor = { grantId: "service:1", channel: "mcp" as const, canRead: true };
    const deps: GraphWriteDeps = { db: b.db, scope: "acme", allowedScopes: new Set(["acme"]), graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] }), zone: "Europe/Berlin", publicUrl: "https://groundnote.example.org", now: NOW, actor };
    const debtor = `entity/${createEntity(deps, { type: "department", name: "Einkauf", parent_id: null }).entity.id}`;
    file(b.db, "acme", PROMISE, { kind: "commitment", details: { debtor, creditor: null, due: "2026-11-20", due_basis: "stated" } });
    const policy = drafted(b.db);
    expect(previewOf(b, policy.id)).toMatchObject({ dry_run_count: ITEMS, skipped: { "commitment-due": 1 } });
    const narrow = { ...reading(b), countMax: ITEMS };
    expect(previewDiscardPolicy(b.db, "acme", policy.id, narrow)).toEqual({ ok: false, error: { status: 422, code: "too-many-candidates" } });
    expect(attestDiscardPolicy(b.db, "acme", ANNA, seen(policy, previewOf(b, policy.id)), narrow)).toEqual({ ok: false, error: { status: 422, code: "too-many-candidates" } });
    expect(count(b.db, "SELECT count(*) FROM discard_policy_attestation")).toBe(0);
  });

  it("matches by source kind, proposal kind and proposal date with real hits", () => {
    const b = backlog();
    const next = new Date(NOW.getTime() + 86_400_000).toISOString().slice(0, 10);
    const today = NOW.toISOString().slice(0, 10);
    const cases: [Record<string, unknown>, number][] = [
      [{ source_kind: "mail" }, ITEMS],
      [{ source_kind: "jamie" }, 0],
      [{ proposal_kind: "rule" }, ITEMS],
      [{ proposal_kind: "fact" }, 0],
      [{ extracted_before: next }, ITEMS],
      [{ extracted_before: today }, 0],
    ];
    for (const [extra, expected] of cases) {
      const policy = drafted(b.db, "acme", DiscardFilter.parse({ exception: "volume", ...extra }));
      expect(previewOf(b, policy.id).dry_run_count, JSON.stringify(extra)).toBe(expected);
      expect(withdrawDiscardPolicy(b.db, policy.id, "ops", NOW).ok).toBe(true);
    }
  });

  it("withdraws a draft nobody attested and holds at most DISCARD_OPEN_DRAFTS open drafts (#432 R3)", () => {
    const b = backlog();
    const first = drafted(b.db);
    const shown = seen(first, previewOf(b, first.id));
    expect(withdrawDiscardPolicy(b.db, first.id, "person:1", NOW).ok).toBe(true);
    expect(withdrawDiscardPolicy(b.db, first.id, "person:1", NOW)).toEqual({ ok: false, error: { status: 409, code: "withdrawn" } });
    expect(previewDiscardPolicy(b.db, "acme", first.id, reading(b))).toEqual({ ok: false, error: { status: 409, code: "withdrawn" } });
    expect(attestDiscardPolicy(b.db, "acme", ANNA, shown, reading(b))).toEqual({ ok: false, error: { status: 409, code: "withdrawn" } });
    expect(discardPolicies(b.db)[0]).toMatchObject({ state: "withdrawn", withdrawn_at: NOW.toISOString() });
    const id = attested(b);
    expect(withdrawDiscardPolicy(b.db, id, "person:1", NOW)).toEqual({ ok: false, error: { status: 409, code: "already-attested" } });
    expect(withdrawDiscardPolicy(b.db, 999, "ops", NOW)).toEqual({ ok: false, error: { status: 404, code: "not-found" } });
    const open = Array.from({ length: DISCARD_OPEN_DRAFTS }, () => drafted(b.db));
    expect(draftDiscardPolicy(b.db, "acme", FILTER, NOW)).toEqual({ ok: false, error: { status: 409, code: "too-many-drafts" } });
    expect(withdrawDiscardPolicy(b.db, open[0]?.id ?? 0, "ops", NOW).ok).toBe(true);
    expect(draftDiscardPolicy(b.db, "acme", FILTER, NOW).ok).toBe(true);
  });

  it("closes the set at the attestation and refuses a journal row of a revoked policy (triggers)", () => {
    const b = backlog();
    // An attestation written by hand with room for more members: a later proposal still never joins.
    const policy = drafted(b.db);
    const cutoff = count(b.db, "SELECT max(seq) FROM rule");
    b.db
      .prepare("INSERT INTO discard_policy_attestation (policy_id, attested_at, attested_by, attested_by_identity, via, policy_sha256, dry_run_count, match_sha256, cutoff_seq) VALUES (?, ?, 'person:1', 'anna@example.org', 'cli', ?, ?, ?, ?)")
      .run(policy.id, NOW.toISOString(), policy.policy_sha256, ITEMS + 5, "e".repeat(64), cutoff);
    const member = b.db.prepare("INSERT INTO discard_policy_member (policy_id, rule_id, version) VALUES (?, ?, 1)");
    member.run(policy.id, b.ids[0]);
    const late = file(b.db, "acme", LINES[ITEMS] ?? "");
    expect(() => member.run(policy.id, late)).toThrow(/rule-after-attestation/);
    b.db.prepare("INSERT INTO discard_policy_run (policy_id, started_at, started_by, after_seq) VALUES (?, ?, 'ops', 0)").run(policy.id, NOW.toISOString());
    expect(() => member.run(policy.id, b.ids[1])).toThrow(/set-closed/);
    // A reject written under the policy, then the revocation, then its journal row: refused.
    const run = count(b.db, "SELECT max(id) FROM discard_policy_run");
    b.db.prepare("INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, NULL, expires_on, supersedes, NULL, 'rejected', 'weg', 'person:1', changed_at, details, reading FROM rule_version WHERE rule_id = ? AND version = 1").run(b.ids[0]);
    const decision = b.db
      .prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'reject', 'grant', 'person:1', 'anna@example.org', ?, ?, 2)")
      .run(b.ids[0], NOW.toISOString(), `discard-policy:${String(policy.id)}`);
    b.db.prepare("INSERT INTO discard_policy_revocation (policy_id, revoked_at, revoked_by, revoked_by_identity, via) VALUES (?, ?, 'person:1', 'anna@example.org', 'cli')").run(policy.id, NOW.toISOString());
    expect(() =>
      b.db.prepare("INSERT INTO discard_policy_rejection (decision_id, run_id, rule_id, version) VALUES (?, ?, ?, 2)").run(Number(decision.lastInsertRowid), run, b.ids[0]),
    ).toThrow(/policy-revoked/);
  });

  it("names the policy and its attester in the export and leaves its rejections out of the use verdicts (#432 R6)", () => {
    const b = backlog();
    const id = attested(b);
    apply(b);
    const exported = buildExport(b.db, { zone: "Europe/Berlin", now: NOW }).files.find((f) => f.name === `${b.ids[0] ?? ""}.md`)?.content.toString("utf8") ?? "";
    expect(exported).toContain(`discard policy ${String(id)}, attested by person:1 (anna@example.org)`);
    // A person's own reject is a verdict "wrong"; a rejection the policy wrote judged nothing.
    expect(judgeShown(b.db, [`rule/${b.ids[0] ?? ""}@1`])).toEqual({ unconfirmed_wrong: { numerator: 0, denominator: 0 }, unconfirmed_unjudged: 1 });
  });
});

/**
 * One rejection by a standing policy (scope 0072, D480) as S6 will write it: the attestation and the journal row are SQL
 * fixtures, since no writer exists before S6; the reject goes through `decide()` as the attesting person.
 */
function standingReject(b: Backlog, ruleId: string, hit: "duplicate" | "volume", original: string | null, now: Date = NOW): void {
  const policy = Number(
    b.db.prepare("INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via) VALUES ('duplicate+volume', ?, 'person:1', 'anna@example.org', 'cli')").run(NOW.toISOString()).lastInsertRowid,
  );
  const reason = `discard-policy:standing-${String(policy)}:${hit}`;
  const read = reading(b, MANUAL, now);
  const decided = decide(b.db, ruleId, { decision: "reject", version: 1, reason }, { grantId: "person:1", identity: "anna@example.org", now, lexical: DEFAULT_OPTIONS, structure: { approval: MANUAL, scope: "acme", zone: "Europe/Berlin", log: read.log } });
  if (!decided.ok) throw new Error(decided.error.code);
  const decision = count(b.db, "SELECT max(id) FROM decision");
  b.db
    .prepare("INSERT INTO standing_discard_rejection (decision_id, policy_id, hit, rule_id, version, original_rule_id, discarded_at, via) VALUES (?, ?, ?, ?, 2, ?, ?, 'intake')")
    .run(decision, policy, hit, ruleId, original, now.toISOString());
}

describe("the set-bound policy beside a standing one (D480)", () => {
  it("shares one daily limit with the standing policy's rejections of the same zone day", () => {
    const b = backlog();
    attested(b);
    // Filed after the attestation, so no member of the set-bound policy: only the standing one rejects it.
    standingReject(b, file(b.db, "acme", LINES[ITEMS] ?? ""), "volume", null);
    expect(discardRejectionsToday(b.db, "Europe/Berlin", NOW)).toBe(1);
    const first = apply(b, { context: applying(b, { dailyLimit: 5 }) });
    expect(first.policies[0]).toMatchObject({ stopped: "daily-limit", examined: 4 });
    expect(first.policies[0]?.rejected).toHaveLength(4);
    expect(discardRejectionsToday(b.db, "Europe/Berlin", NOW)).toBe(5);
    // The standing rejection belongs to its own zone day: the next day the set-bound policy has the whole limit.
    const nextDay = new Date(NOW.getTime() + 86_400_000);
    expect(discardRejectionsToday(b.db, "Europe/Berlin", nextDay)).toBe(0);
    expect(apply(b, { context: applying(b, { dailyLimit: 5, now: nextDay }) }).policies[0]?.rejected).toHaveLength(5);
  });

  it("holds the standing writer at the limit the set-bound policy's rejections of the zone day used up (D480 S3)", () => {
    const b = backlog();
    attested(b);
    expect(apply(b, { context: applying(b, { dailyLimit: 2 }) }).policies[0]?.rejected).toHaveLength(2);
    expect(attestStandingDiscard(b.db, "acme", ANNA, { scope: "acme", hits: ["volume"] }, { now: NOW, decides: () => true }).ok).toBe(true);
    const id = file(b.db, "acme", LINES[ITEMS] ?? "");
    const head = b.db.prepare("SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?").get(id) as Head;
    const volume: Classification = { ...classifyRow(b.db, "acme", head, reading(b), []), exceptions: ["volume"], patterns: [] };
    const page = duplicatePage("acme", reading(b));
    const writer = (dailyLimit: number) => standingDiscarder({ lexical: DEFAULT_OPTIONS, approval: MANUAL, attesterActive: () => true, dailyLimit });
    expect(writer(2)(b.db, head, volume, page, "rerun")).toEqual({ held: "daily-limit" });
    expect(writer(3)(b.db, head, volume, page, "rerun")).toEqual({ discarded: "volume" });
    expect(discardRejectionsToday(b.db, "Europe/Berlin", NOW)).toBe(3);
  });

  it("leaves an original the standing policy rejected a duplicate behind to the person, and rejects the rest", () => {
    const b = backlog();
    attested(b);
    const [original, duplicate] = [b.ids[0] ?? "", b.ids[1] ?? ""];
    standingReject(b, duplicate, "duplicate", original);
    const answer = apply(b);
    expect(answer.policies[0]?.skipped).toEqual({ "discard-original": 1 });
    expect(answer.policies[0]?.rejected).toHaveLength(ITEMS - 2);
    expect(b.db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(original)).toBe("proposed");
    expect(count(b.db, "SELECT count(*) FROM discard_policy_rejection WHERE rule_id = ?", original)).toBe(0);
  });
});
