import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import { migration as m0068 } from "../../src/db/migrations/scope/0068-discard-policy.js";
import { migration as m0072 } from "../../src/db/migrations/scope/0072-standing-discard.js";
import { intake } from "../../src/decision/policy/intake.js";
import { expireProposals } from "../../src/decision/policy/expire.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { jsonLogger } from "../../src/log.js";
import { activeStandingPolicy, discardRejectionsToday, fallenOriginals, isDiscardOriginal, standingPolicies } from "../../src/trust/standing-discard.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { tombstone } from "../support/redaction.js";

// Scope 0072, the standing discard policy (docs/approval-modes.md §17.8, D480). No writer exists before S6 of
// docs/proposals/standing-discard-step2.md, so every row here is an SQL fixture and the triggers are what is tested.
// Mail and statements are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<stehend@example.org>";
const LINES = ["Die Schrauben kommen aus dem Lager Nord.", "Die Dübel kommen aus dem Lager Süd.", "Die Kabel kommen aus dem Lager Ost.", "Die Lampen kommen aus dem Lager West."];
const ANNA = ["person:1", "anna@example.org"] as const;
const MANUAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

function file(db: Db, line: string, kind = "rule", quote = line): string {
  const result = intake(
    db,
    ProposalRequest.parse({
      scope: "acme",
      kind,
      statement: line,
      source: { kind: "mail", id: MAIL, quote, link: null },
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
  const id = /^[a-z]+\/(.+)@1$/.exec(result.created.ref)?.[1];
  if (id === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return id;
}

function scopeDb(): { db: Db; ids: string[] } {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const mail = mailRequest({ scope: "acme", text: LINES.join("\n"), attachments: [] });
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), id: MAIL } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return { db, ids: LINES.map((line) => file(db, line)) };
}

function attest(db: Db, hits = "duplicate+volume", by: readonly [string, string] = ANNA, at = NOW.toISOString()): number {
  return Number(
    db.prepare("INSERT INTO standing_discard_policy (hits, attested_at, attested_by, attested_by_identity, via) VALUES (?, ?, ?, ?, 'cli')").run(hits, at, by[0], by[1]).lastInsertRowid,
  );
}

function revoke(db: Db, policy: number): void {
  db.prepare("INSERT INTO standing_discard_revocation (policy_id, revoked_at, revoked_by, revoked_by_identity, via) VALUES (?, ?, 'person:1', 'anna@example.org', 'approval')").run(policy, NOW.toISOString());
}

/** The rejected version 2 and its decision in one transaction, as `decide()` writes them; the decision triggers check the reason. */
function reject(db: Db, ruleId: string, reason: string, by: readonly [string, string] = ANNA, at = NOW.toISOString()): number {
  return db.transaction((): number => {
    db.prepare(
      "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, NULL, expires_on, supersedes, NULL, 'rejected', ?, ?, ?, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
    ).run(reason, by[0], at, ruleId);
    const decision = db
      .prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'reject', 'grant', ?, ?, ?, ?, 2)")
      .run(ruleId, by[0], by[1], at, reason);
    return Number(decision.lastInsertRowid);
  })();
}

function confirm(db: Db, ruleId: string): void {
  db.prepare(
    "INSERT INTO rule_version (rule_id, version, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, status, reason, changed_by, changed_at, details, reading) SELECT rule_id, 2, kind, statement, source_id, quote, timestamp_s, source_link, said_at, speaker, relations, keywords, valid_from, valid_until, expires_on, supersedes, superseded_by, 'confirmed', 'passt', 'person:1', ?, details, reading FROM rule_version WHERE rule_id = ? AND version = 1",
  ).run(NOW.toISOString(), ruleId);
  db.prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'confirm', 'grant', 'person:1', 'anna@example.org', ?, NULL, 2)").run(ruleId, NOW.toISOString());
}

function journal(db: Db, decision: number, policy: number, hit: "duplicate" | "volume", ruleId: string, original: string | null): number {
  return db.prepare("INSERT INTO standing_discard_rejection (decision_id, policy_id, hit, rule_id, version, original_rule_id, discarded_at, via) VALUES (?, ?, ?, ?, 2, ?, ?, 'rerun')").run(
    decision, policy, hit, ruleId, original, NOW.toISOString(),
  ).changes;
}

/** `duplicate` rejected behind `original` under a fresh policy: the row every guard below reads. */
function behind(db: Db, original: string, duplicate: string): number {
  const policy = attest(db);
  journal(db, reject(db, duplicate, `discard-policy:standing-${String(policy)}:duplicate`), policy, "duplicate", duplicate, original);
  return policy;
}

const count = (db: Db, sql: string): number => db.prepare(sql).pluck().get() as number;

describe("scope 0072: the standing discard policy's schema (D480)", () => {
  it("is inert without a policy: nothing is an original, nothing counts against the daily limit", () => {
    const { db, ids } = scopeDb();
    expect(standingPolicies(db)).toEqual([]);
    expect(activeStandingPolicy(db)).toBeUndefined();
    expect(ids.some((id) => isDiscardOriginal(db, id))).toBe(false);
    expect(fallenOriginals(db)).toEqual([]);
    expect(discardRejectionsToday(db, "Europe/Berlin", NOW)).toBe(0);
  });

  it("recreates 0068's decision_discard_policy with only its WHEN narrowed", () => {
    const { db } = scopeDb();
    const triggerOf = (sql: string): string => /CREATE TRIGGER decision_discard_policy [\s\S]*?\nEND;/.exec(sql)?.[0] ?? "";
    const withoutWhen = (sql: string): string => sql.replace(/ WHEN [\s\S]*? BEGIN\n/, " BEGIN\n").replace(/;$/, "");
    const before = triggerOf(m0068.sql);
    const after = triggerOf(m0072.sql);
    expect(before).not.toBe("");
    expect(after).toContain("WHEN NEW.reason GLOB 'discard-policy:*' AND NEW.reason NOT GLOB 'discard-policy:standing-*' BEGIN");
    expect(withoutWhen(after)).toBe(withoutWhen(before));
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'decision_discard_policy'").pluck().get()).toBe(after.replace(/;$/, ""));
  });

  it("keeps all three tables append-only and at most one policy active", () => {
    const { db, ids } = scopeDb();
    const first = behind(db, ids[0] ?? "", ids[1] ?? "");
    expect(() => attest(db)).toThrow(/already-active/);
    revoke(db, first);
    expect(activeStandingPolicy(db)).toBeUndefined();
    const second = attest(db, "volume");
    expect(activeStandingPolicy(db)?.id).toBe(second);
    expect(standingPolicies(db).map((p) => [p.id, p.state, p.hits, p.discarded])).toEqual([
      [first, "revoked", ["duplicate", "volume"], { duplicate: 1 }],
      [second, "active", ["volume"], {}],
    ]);
    for (const [table, key] of [["standing_discard_policy", "id"], ["standing_discard_revocation", "policy_id"], ["standing_discard_rejection", "decision_id"]] as const) {
      expect(() => db.prepare(`UPDATE ${table} SET ${key} = ${key}`).run(), table).toThrow(/append-only/);
      expect(() => db.prepare(`DELETE FROM ${table}`).run(), table).toThrow(/append-only/);
    }
  });

  it("reserves discard-policy:standing-<id>:<hit> to the attesting person of an active policy naming the hit, after its attestation", () => {
    const { db, ids } = scopeDb();
    const id = ids[0] ?? "";
    expect(() => reject(db, id, "discard-policy:standing-1:duplicate")).toThrow(/reason-reserved/);
    const policy = attest(db, "duplicate");
    const reason = `discard-policy:standing-${String(policy)}`;
    expect(() => reject(db, id, `${reason}:volume`)).toThrow(/reason-reserved/);
    expect(() => reject(db, id, `${reason}:duplicate`, ["person:2", "bert@example.org"])).toThrow(/reason-reserved/);
    expect(() => reject(db, id, `${reason}:duplicate`, ANNA, new Date(NOW.getTime() - 1000).toISOString())).toThrow(/reason-reserved/);
    expect(() => reject(db, id, `${reason}:duplicate+volume`)).toThrow(/reason-reserved/);
    // The set-bound form stays reserved to its own attested set (0068).
    expect(() => reject(db, id, "discard-policy:99")).toThrow(/reason-reserved/);
    expect(count(db, "SELECT count(*) FROM decision")).toBe(0);
    revoke(db, policy);
    expect(() => reject(db, id, `${reason}:duplicate`)).toThrow(/reason-reserved/);
    const again = attest(db, "duplicate+volume");
    expect(reject(db, id, `discard-policy:standing-${String(again)}:volume`)).toBeGreaterThan(0);
  });

  it("binds a journal row to the policy's reject, and refuses it once the policy is revoked", () => {
    const { db, ids } = scopeDb();
    const policy = attest(db);
    const other = reject(db, ids[0] ?? "", "nein");
    expect(() => journal(db, other, policy, "volume", ids[0] ?? "", null)).toThrow(/not-a-policy-rejection/);
    const decision = reject(db, ids[1] ?? "", `discard-policy:standing-${String(policy)}:volume`);
    expect(() => journal(db, decision, policy, "duplicate", ids[1] ?? "", ids[2] ?? "")).toThrow(/not-a-policy-rejection/);
    revoke(db, policy);
    expect(() => journal(db, decision, policy, "volume", ids[1] ?? "", null)).toThrow(/policy-revoked/);
  });

  it("refuses a duplicate whose original is gone: erased, a younger open proposal, or of another kind", () => {
    const { db, ids } = scopeDb();
    const [older, duplicate, younger] = [ids[0] ?? "", ids[1] ?? "", ids[2] ?? ""];
    const policy = attest(db);
    const decision = reject(db, duplicate, `discard-policy:standing-${String(policy)}:duplicate`);
    expect(() => journal(db, decision, policy, "duplicate", duplicate, younger)).toThrow(/original-gone/);
    expect(() => journal(db, decision, policy, "duplicate", duplicate, duplicate)).toThrow(/original-gone/);
    const note = file(db, "Die Lampen kommen aus dem Lager West, notiert der Einkauf.", "note", LINES[3]);
    expect(() => journal(db, decision, policy, "duplicate", duplicate, note)).toThrow(/original-gone/);
    tombstone(db, `rule/${older}`);
    expect(() => journal(db, decision, policy, "duplicate", duplicate, older)).toThrow(/original-gone/);
    expect(count(db, "SELECT count(*) FROM standing_discard_rejection")).toBe(0);
  });

  it("lets an original go only behind a confirmed rule, and keeps it from every automatic way", () => {
    const { db, ids } = scopeDb();
    const [older, original, duplicate, rule] = [ids[0] ?? "", ids[1] ?? "", ids[2] ?? "", ids[3] ?? ""];
    const policy = behind(db, original, duplicate);
    expect(isDiscardOriginal(db, original)).toBe(true);
    expect(isDiscardOriginal(db, duplicate)).toBe(false);
    // No expiry, no retirement without a successor, no set-bound rejection.
    expect(() => db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, 1, ?, 14)").run(original, NOW.toISOString())).toThrow(/is-original/);
    expect(() =>
      db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, 1, NULL, 'source-version', 2, ?)").run(original, NOW.toISOString()),
    ).toThrow(/is-original/);
    const someDecision = count(db, "SELECT max(id) FROM decision");
    expect(() => db.prepare("INSERT INTO discard_policy_rejection (decision_id, run_id, rule_id, version) VALUES (?, 1, ?, 2)").run(someDecision, original)).toThrow(/is-original/);
    // Itself a duplicate of an older open proposal: refused, the statement would stand behind one nobody confirmed.
    const decision = reject(db, original, `discard-policy:standing-${String(policy)}:duplicate`);
    expect(() => journal(db, decision, policy, "duplicate", original, older)).toThrow(/is-original/);
    // Behind a confirmed rule it may go: the statement is held there, so nothing has fallen.
    confirm(db, rule);
    journal(db, decision, policy, "duplicate", original, rule);
    expect(fallenOriginals(db)).toEqual([]);
    expect(discardRejectionsToday(db, "Europe/Berlin", NOW)).toBe(2);
  });

  it("names the rejected behind an original a person rejected", () => {
    const { db, ids } = scopeDb();
    const [original, duplicate] = [ids[0] ?? "", ids[1] ?? ""];
    behind(db, original, duplicate);
    reject(db, original, "doch nicht");
    expect(fallenOriginals(db)).toEqual([{ original, rejected: [duplicate] }]);
  });

  it("never expires an original, though its clock ran out", () => {
    const { db, ids } = scopeDb();
    const [original, duplicate] = [ids[0] ?? "", ids[1] ?? ""];
    behind(db, original, duplicate);
    const expired = expireProposals(db, MANUAL, new Date(NOW.getTime() + 400 * 86_400_000));
    expect(expired).toBe(ids.length - 2);
    expect(count(db, `SELECT count(*) FROM proposal_expiry WHERE rule_id = '${original}'`)).toBe(0);
  });
});
