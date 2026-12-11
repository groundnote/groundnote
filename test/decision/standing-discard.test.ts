import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { EXTRACTION_GRANT, MAX_ENTRIES_PER_SOURCE } from "../../src/contracts/extraction.js";
import { parseConfig } from "../../src/config/file.js";
import type { Db } from "../../src/db/connection.js";
import { decide, type DecideContext } from "../../src/decision/decide.js";
import { rerunApproval, unattestedHits } from "../../src/decision/policy/approval-rerun.js";
import type { Classification } from "../../src/decision/policy/classify.js";
import { duplicatePage, type DuplicatePage, type Head } from "../../src/decision/policy/duplicate-original.js";
import { intake } from "../../src/decision/policy/intake.js";
import { standingMatch } from "../../src/decision/policy/standing-match.js";
import { classifyRow } from "../../src/decision/policy/trust-refresh.js";
import { attestStandingDiscard, revokeStandingDiscard, standingDiscarder, type StandingDiscardContext } from "../../src/decision/standing-discard.js";
import { absorbCorroborating } from "../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../src/domain/rules.js";
import { SourceRequest } from "../../src/domain/source-schemas.js";
import { storeSource } from "../../src/domain/sources.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../src/graph/config.js";
import type { GraphWriteDeps } from "../../src/graph/deps.js";
import { createEntity } from "../../src/graph/entities.js";
import { jsonLogger } from "../../src/log.js";
import { standingSamplePage } from "../../src/main.js";
import { judgeShown } from "../../src/quality/nutzen/verdicts.js";
import { DEFAULT_OPTIONS } from "../../src/search/lexical/options.js";
import type { PolicyPerson } from "../../src/trust/discard.js";
import { ApprovalRerunAnswer } from "../../src/trust/rerun-schemas.js";
import { activeStandingPolicy, DISCARD_DAILY_LIMIT, discardRejectionsToday, fallenOriginals, isDiscardOriginal, type StandingHit } from "../../src/trust/standing-discard.js";
import { mailRequest } from "../domain/sources-fixtures.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { validConfig } from "../support/config.js";
import { tombstone } from "../support/redaction.js";
import { openMany, seed } from "../support/standing-discard.js";

// The standing discard policy's writer and the approval rerun (docs/approval-modes.md §17.8, D480, E-046). Mail,
// statements and names are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<abc@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const LINE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const STATEMENT = "Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.";
const MANUAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const ANNA: PolicyPerson = { grantId: "person:1", identity: "anna@example.org", agentEmails: new Set(), via: "cli" };

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

interface Scope {
  db: Db;
  name: string;
  logs: string[];
}

function scope(stores?: Stores, name = "acme"): Scope {
  const own = stores ?? openStores(tempDir());
  if (stores === undefined) opened.push(own);
  own.scopes.create(name);
  const db = own.scopes.open(name);
  const mail = mailRequest({ scope: name, text: LINE, attachments: [] });
  const auth = { from: "einkauf@example.org", authentication_results: [TRUSTED] };
  const stored = storeSource(db, SourceRequest.parse({ ...mail, source: { ...(mail.source as object), auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return { db, name, logs: [] };
}

function filed(s: Scope, overrides: Record<string, unknown> = {}, grant = "service:1"): string {
  const result = intake(
    s.db,
    ProposalRequest.parse({
      scope: s.name,
      kind: "rule",
      statement: STATEMENT,
      source: { kind: "mail", id: MAIL, quote: LINE, link: null },
      said_at: "2026-03-12T09:00:00Z",
      speaker: null,
      relations: [],
      keywords: [],
      valid_from: "2026-03-12",
      supersedes: null,
      ...overrides,
    }),
    {
      channel: "mcp",
      grantId: grant,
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

const person = (s: Scope): DecideContext => ({
  grantId: "person:1",
  identity: "anna@example.org",
  now: NOW,
  lexical: DEFAULT_OPTIONS,
  structure: { approval: MANUAL, scope: s.name, zone: "Europe/Berlin", log: jsonLogger(() => undefined, () => NOW) },
});

function attest(s: Scope, hits: StandingHit[] = ["duplicate"]): number {
  const outcome = attestStandingDiscard(s.db, s.name, ANNA, { scope: s.name, hits }, { now: NOW, decides: () => true });
  if (!outcome.ok) throw new Error(outcome.error.code);
  return outcome.policy.id;
}

function discarding(extra: Partial<StandingDiscardContext> = {}): StandingDiscardContext {
  return { lexical: DEFAULT_OPTIONS, approval: MANUAL, attesterActive: () => true, ...extra };
}

function rerun(s: Scope, options: { dryRun?: boolean; context?: StandingDiscardContext; seen?: Map<string, readonly StandingHit[]> } = {}): ApprovalRerunAnswer {
  const seen = options.seen;
  const answer = rerunApproval(
    s.db,
    s.name,
    {
      now: NOW,
      search: SETTINGS,
      approval: MANUAL,
      feeders: [],
      release: undefined,
      log: jsonLogger((line) => s.logs.push(line), () => NOW),
      absorb: absorbCorroborating,
      agentEmails: new Set<string>(),
      discard: standingDiscarder(options.context ?? discarding()),
      ...(seen === undefined ? {} : { onUnattested: (row: Head, _: Classification, hits: readonly StandingHit[]) => seen.set(row.rule_id, hits) }),
    },
    { after: 0, dryRun: options.dryRun ?? false, startedBy: "ops" },
  );
  return ApprovalRerunAnswer.parse(answer);
}

const status = (db: Db, id: string): string => db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(id) as string;
const count = (db: Db, table: string): number => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
const row = (db: Db, id: string): Head => db.prepare("SELECT c.*, r.seq AS seq FROM rule r JOIN current_version c ON c.rule_id = r.id WHERE r.id = ?").get(id) as Head;
const reading = { now: NOW, search: SETTINGS, approval: MANUAL, feeders: [], log: jsonLogger(() => undefined, () => NOW) };
const page = (s: Scope): DuplicatePage => duplicatePage(s.name, reading);
const reserved = (policy: number, hit: StandingHit = "duplicate"): string => `discard-policy:standing-${String(policy)}:${hit}`;

/** More first versions on the source than the bound, by `grant` (the extraction unless named, as from a Graph or Jamie feeder): P-10643. */
function crowd(s: Scope, grant = EXTRACTION_GRANT): void {
  for (let i = 0; i <= MAX_ENTRIES_PER_SOURCE; i += 1) filed(s, { statement: `Kiste ${String(i)} geht an das Lager West.` }, grant);
}

/** The journal row of a standing reject written by hand, for the triggers. */
function journal(s: Scope, values: { policy: number; rule: string; original: string | null; hit?: StandingHit; at?: string }): void {
  const decision = s.db.prepare("SELECT id, new_version, decided_at FROM decision WHERE rule_id = ? ORDER BY id DESC LIMIT 1").get(values.rule) as { id: number; new_version: number; decided_at: string };
  s.db
    .prepare("INSERT INTO standing_discard_rejection (decision_id, policy_id, hit, rule_id, version, original_rule_id, discarded_at, via) VALUES (?, ?, ?, ?, ?, ?, ?, 'rerun')")
    .run(decision.id, values.policy, values.hit ?? "duplicate", values.rule, decision.new_version, values.original, values.at ?? decision.decided_at);
}

describe("standing discard policy: the writer in the approval rerun (D480, E-046)", () => {
  it("discards a duplicate of a confirmed rule as a person's reject: decision, rejected version, rejected_fts and its journal row", () => {
    const s = scope();
    const original = filed(s);
    expect(decide(s.db, original, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const copy = filed(s);
    const policy = attest(s);
    const fts = count(s.db, "rejected_fts");
    const answer = rerun(s);
    expect(answer.discarded).toEqual({ duplicate: 1 });
    expect(answer.held).toEqual({});
    expect(status(s.db, copy)).toBe("rejected");
    expect(status(s.db, original)).toBe("confirmed");
    const decision = s.db.prepare("SELECT kind, origin, decided_by, reason, decided_at FROM decision WHERE rule_id = ?").get(copy);
    expect(decision).toEqual({ kind: "reject", origin: "grant", decided_by: "person:1", reason: reserved(policy), decided_at: NOW.toISOString() });
    expect(count(s.db, "rejected_fts")).toBe(fts + 1);
    expect(s.db.prepare("SELECT hit, original_rule_id, via, discarded_at FROM standing_discard_rejection").all()).toEqual([
      { hit: "duplicate", original_rule_id: original, via: "rerun", discarded_at: NOW.toISOString() },
    ]);
    expect(activeStandingPolicy(s.db)?.discarded).toEqual({ duplicate: 1 });
    // As a set-bound policy's (#432 R6): the rejection is nobody's verdict on the statement.
    expect(judgeShown(s.db, [`rule/${copy}@1`]).unconfirmed_wrong.denominator).toBe(0);
  });

  it("discards the younger of open duplicates and keeps the oldest; the oldest becomes a kept original", () => {
    const s = scope();
    const [a, b, c] = [filed(s), filed(s), filed(s)];
    attest(s);
    expect(rerun(s).discarded).toEqual({ duplicate: 2 });
    expect([status(s.db, a), status(s.db, b), status(s.db, c)]).toEqual(["proposed", "rejected", "rejected"]);
    expect([isDiscardOriginal(s.db, a), isDiscardOriginal(s.db, b)]).toEqual([true, false]);
    expect(s.db.prepare("SELECT rule_id FROM discard_original").pluck().all()).toEqual([a]);
  });

  it("never rejects both of a pair: the journal refuses an original younger than the duplicate", () => {
    const s = scope();
    const [a, b] = [filed(s), filed(s)];
    const policy = attest(s);
    const olderBehindYounger = s.db.transaction(() => {
      decide(s.db, a, { decision: "reject", version: 1, reason: reserved(policy) }, person(s));
      journal(s, { policy, rule: a, original: b });
    });
    expect(() => {
      olderBehindYounger();
    }).toThrow(/original-gone/);
    expect(rerun(s).discarded).toEqual({ duplicate: 1 });
    expect([status(s.db, a), status(s.db, b)]).toEqual(["proposed", "rejected"]);
  });

  it("does not discard where the original was erased", () => {
    const s = scope();
    const original = filed(s);
    const copy = filed(s);
    attest(s);
    tombstone(s.db, `rule/${original}`);
    expect(rerun(s).discarded).toEqual({});
    expect(status(s.db, copy)).toBe("proposed");
  });

  it("matches neither a real conflict, a proposal that replaces another, a commitment with a due date nor one a person asked about", () => {
    const s = scope();
    const a = filed(s);
    const b = filed(s);
    const held = classifyRow(s.db, s.name, row(s.db, b), reading, []);
    expect(held.patterns).toContain("contra-duplicate");
    expect(standingMatch(s.db, row(s.db, b), held, ["duplicate"], page(s))).toEqual({ hit: "duplicate", original: a });
    for (const conflict of ["contra-overlap", "contra-supersedes", "contra-key"]) {
      const named: Classification = { ...held, patterns: [...held.patterns, conflict] };
      expect(standingMatch(s.db, row(s.db, b), named, ["duplicate"], page(s)), conflict).toBeNull();
    }
    expect(standingMatch(s.db, { ...row(s.db, b), supersedes: a }, held, ["duplicate"], page(s))).toBeNull();
    const due: Head = { ...row(s.db, b), kind: "commitment", details: JSON.stringify({ debtor: null, creditor: null, due: "2026-12-01", due_basis: "stated" }) };
    const volume: Classification = { ...held, exceptions: ["volume"], patterns: [] };
    expect(standingMatch(s.db, due, volume, ["duplicate", "volume"], page(s))).toBeNull();
    s.db.prepare("INSERT INTO trust_ask (rule_id, version, asked_by, asked_at, reason) VALUES (?, 1, 'person:1', ?, 'stimmt das wirklich?')").run(b, NOW.toISOString());
    expect(standingMatch(s.db, row(s.db, b), held, ["duplicate"], page(s))).toBeNull();
  });

  it("reads FOLLOWED again: a proposal that waits for the judge is no match", () => {
    const s = scope();
    filed(s);
    const b = filed(s);
    const held = classifyRow(s.db, s.name, row(s.db, b), reading, []);
    s.db.prepare("INSERT INTO proposal_wait (rule_id, can_read, since) VALUES (?, 1, ?)").run(b, NOW.toISOString());
    expect(standingMatch(s.db, row(s.db, b), held, ["duplicate"], page(s))).toBeNull();
  });

  it("volume only as the first exception, and only where the scope's policy names it", () => {
    const stores = openStores(tempDir(), ["ug", "privat"]);
    opened.push(stores);
    const ug = scope(stores, "ug");
    const privat = scope(stores, "privat");
    attest(ug, ["duplicate", "volume"]);
    attest(privat, ["duplicate"]);
    crowd(ug);
    crowd(privat);
    const discard = standingDiscarder(discarding());
    for (const s of [ug, privat]) {
      const id = filed(s);
      const plain = classifyRow(s.db, s.name, row(s.db, id), reading, []);
      const behind: Classification = { ...plain, exceptions: ["uncertain", "volume"], patterns: [] };
      expect(discard(s.db, row(s.db, id), behind, page(s), "rerun"), s.name).toBeNull();
      const first: Classification = { ...plain, exceptions: ["volume", "uncertain"], patterns: [] };
      expect(discard(s.db, row(s.db, id), first, page(s), "rerun"), s.name).toEqual(s === ug ? { discarded: "volume" } : null);
    }
  });

  it("a proposal others were rejected behind is never discarded for volume, and goes as a duplicate only behind a confirmed rule", () => {
    const s = scope();
    const [a, b] = [filed(s), filed(s)];
    const policy = attest(s, ["duplicate", "volume"]);
    expect(rerun(s).discarded).toEqual({ duplicate: 1 });
    expect(status(s.db, b)).toBe("rejected");
    const volume: Classification = { ...classifyRow(s.db, s.name, row(s.db, a), reading, []), exceptions: ["volume"], patterns: [] };
    expect(standingDiscarder(discarding())(s.db, row(s.db, a), volume, page(s), "rerun")).toBeNull();
    const write = s.db.transaction(() => {
      decide(s.db, a, { decision: "reject", version: 1, reason: reserved(policy, "volume") }, person(s));
      journal(s, { policy, rule: a, original: null, hit: "volume" });
    });
    expect(() => {
      write();
    }).toThrow(/is-original/);
    expect(status(s.db, a)).toBe("proposed");
  });
});

describe("standing discard policy: a refusal is an outcome (D480, S3)", () => {
  it("a trigger's refusal rolls back that discard alone, is counted and warned once, and the run goes on", () => {
    const s = scope();
    const [a, b, c] = [filed(s), filed(s), filed(s)];
    attest(s);
    // The matcher and the database disagree: a trigger the test adds refuses every journal row as the original's would.
    s.db.exec("CREATE TRIGGER test_refuse BEFORE INSERT ON standing_discard_rejection BEGIN SELECT RAISE(ABORT, 'original-gone'); END");
    const decisions = count(s.db, "decision");
    const answer = rerun(s);
    expect(answer.discarded).toEqual({});
    expect(answer.discard_held).toEqual({ refused: 2 });
    expect([status(s.db, a), status(s.db, b), status(s.db, c)]).toEqual(["proposed", "proposed", "proposed"]);
    expect(count(s.db, "decision")).toBe(decisions);
    expect(s.logs.filter((line) => line.includes("standing-discard-held"))).toHaveLength(1);
  });

  // Every refusal of the triggers of 0072 and 0073 is an outcome; the test trigger stands in for a disagreement.
  it.each(["original-gone", "is-original", "policy-revoked", "reason-reserved", "person-ask", "decided", "waiting", "commitment-due", "supersedes"])("counts the trigger refusal %s as refused", (refusal) => {
    const s = scope();
    filed(s);
    const copy = filed(s);
    attest(s);
    s.db.exec(`CREATE TRIGGER test_refuse BEFORE INSERT ON standing_discard_rejection BEGIN SELECT RAISE(ABORT, '${refusal}'); END`);
    expect(rerun(s).discard_held).toEqual({ refused: 1 });
    expect(status(s.db, copy)).toBe("proposed");
  });

  it("any other error is no refusal: it ends the run as before", () => {
    const s = scope();
    filed(s);
    filed(s);
    attest(s);
    s.db.exec("CREATE TRIGGER test_fault BEFORE INSERT ON standing_discard_rejection BEGIN SELECT RAISE(ABORT, 'append-only'); END");
    expect(() => rerun(s)).toThrow(/append-only/);
  });
});

describe("standing discard policy: what the database checks itself (scope 0073)", () => {
  function attempt(s: Scope, policy: number, rule: string): () => void {
    return () => {
      s.db.transaction(() => {
        const decided = decide(s.db, rule, { decision: "reject", version: 1, reason: reserved(policy, "volume") }, person(s));
        if (!decided.ok) throw new Error(decided.error.code);
        journal(s, { policy, rule, original: null, hit: "volume" });
      })();
    };
  }

  it("refuses the reserved reason on a proposal a person asked about or dismissed, one waiting for the judge, or one decided before", () => {
    const s = scope();
    const policy = attest(s, ["duplicate", "volume"]);
    const asked = filed(s);
    s.db.prepare("INSERT INTO trust_ask (rule_id, version, asked_by, asked_at, reason) VALUES (?, 1, 'person:1', ?, 'stimmt das wirklich?')").run(asked, NOW.toISOString());
    expect(attempt(s, policy, asked)).toThrow(/person-ask/);
    const waiting = filed(s, { statement: "Eine ganz andere Aussage über die Lieferzeit." });
    s.db.prepare("INSERT INTO proposal_wait (rule_id, can_read, since) VALUES (?, 1, ?)").run(waiting, NOW.toISOString());
    expect(attempt(s, policy, waiting)).toThrow(/waiting/);
    expect(count(s.db, "proposal_wait")).toBe(1);
    const reviewed = filed(s, { statement: "Noch eine Aussage über die Lieferzeit." });
    // A person's decision that left the proposal open, as a fixture: the matcher's FOLLOWED never hands such a row in.
    s.db
      .prepare("INSERT INTO decision (rule_id, version, kind, origin, decided_by, decided_by_identity, decided_at, reason, new_version) VALUES (?, 1, 'review', 'grant', 'person:1', 'anna@example.org', ?, NULL, NULL)")
      .run(reviewed, NOW.toISOString());
    expect(attempt(s, policy, reviewed)).toThrow(/decided/);
    const plain = filed(s, { statement: "Eine vierte Aussage über die Lieferzeit." });
    expect(attempt(s, policy, plain)).not.toThrow();
  });

  it("P-10575: a person's ask on a proposal carries over to the one that took its place, in the predicate and the trigger", () => {
    const s = scope();
    const original = filed(s);
    expect(decide(s.db, original, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const asked = filed(s);
    s.db.prepare("INSERT INTO trust_ask (rule_id, version, asked_by, asked_at, reason) VALUES (?, 1, 'person:1', ?, 'stimmt das wirklich?')").run(asked, NOW.toISOString());
    s.db.prepare("INSERT INTO proposal_expiry (rule_id, version, expired_at, ttl_days) VALUES (?, 1, ?, 14)").run(asked, NOW.toISOString());
    const successor = filed(s);
    if (s.db.prepare("SELECT 1 FROM proposal_replaced WHERE rule_id = ?").get(asked) === undefined) {
      s.db.prepare("INSERT INTO proposal_replaced (rule_id, version, by_rule_id, cause, source_version, replaced_at) VALUES (?, 1, ?, 'expired', NULL, ?)").run(asked, successor, NOW.toISOString());
    }
    expect(s.db.prepare("SELECT by_rule_id FROM proposal_replaced WHERE rule_id = ?").pluck().get(asked)).toBe(successor);
    const held = classifyRow(s.db, s.name, row(s.db, successor), reading, []);
    expect(held.patterns).toContain("contra-duplicate");
    expect(standingMatch(s.db, row(s.db, successor), held, ["duplicate"], page(s))).toBeNull();
    expect(standingMatch(s.db, row(s.db, successor), { ...held, exceptions: ["volume"], patterns: [] }, ["volume"], page(s))).toBeNull();
    // Measured apart under a key of its own, so no D481 count moves under an existing one.
    expect(rerun(s, { dryRun: true }).held_duplicates.excluded).toEqual({ "same|predecessor-ask": 1 });
    const policy = attest(s, ["duplicate", "volume"]);
    expect(rerun(s).discarded).toEqual({});
    expect(attempt(s, policy, successor)).toThrow(/person-ask/);
    expect(status(s.db, successor)).toBe("proposed");
  });

  it("refuses the reserved reason on a proposal with an earlier version that was not open, even without a decision row", () => {
    const s = scope();
    const policy = attest(s, ["volume"]);
    const id = filed(s);
    // A confirmed version that no writer of a decision wrote (a fault the arch test keeps out), then the feeder's refresh
    // that opens it again (quote lost): the clause on earlier versions holds even where no decision row is left.
    const insert = (version: number, status: string, reason: string, by: string): void => {
      const current = s.db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(id) as Record<string, unknown>;
      const next = { ...current, version, status, reason, changed_by: by, changed_at: NOW.toISOString() };
      const columns = Object.keys(next);
      s.db.prepare(`INSERT INTO rule_version (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})`).run(next);
    };
    insert(2, "confirmed", "fixture", "person:1");
    insert(3, "proposed", "source-refresh:quote-lost", "feeder-refresh@service:1");
    expect(count(s.db, "decision")).toBe(0);
    const reject = (): unknown => decide(s.db, id, { decision: "reject", version: 3, reason: reserved(policy, "volume") }, person(s));
    expect(reject).toThrow(/decided/);
  });

  it("refuses the reserved reason on a commitment with a due date", () => {
    const s = scope();
    const policy = attest(s, ["volume"]);
    const actor = { grantId: "service:1", channel: "mcp" as const, canRead: true };
    const deps: GraphWriteDeps = { db: s.db, scope: s.name, allowedScopes: new Set([s.name]), graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] }), zone: "Europe/Berlin", publicUrl: "https://groundnote.example.org", now: NOW, actor };
    const debtor = `entity/${createEntity(deps, { type: "department", name: "Einkauf", parent_id: null }).entity.id}`;
    const due = filed(s, { kind: "commitment", statement: "Wir liefern die Haken bis zum 1. Dezember.", details: { debtor, creditor: null, due: "2026-12-01", due_basis: "stated" } });
    expect(attempt(s, policy, due)).toThrow(/commitment-due/);
    expect(status(s.db, due)).toBe("proposed");
  });

  it("refuses the reserved reason on an agent's ask a person dismissed", () => {
    const s = scope();
    const policy = attest(s, ["volume"]);
    const dismissed = filed(s);
    s.db.prepare("INSERT INTO trust_ask (rule_id, version, asked_by, asked_at, reason) VALUES (?, 1, 'agent:1', ?, 'stimmt das wirklich?')").run(dismissed, NOW.toISOString());
    s.db.prepare("UPDATE trust_ask SET closed_at = ?, closed_by = 'person:1', outcome = 'dismissed' WHERE rule_id = ?").run(NOW.toISOString(), dismissed);
    expect(attempt(s, policy, dismissed)).toThrow(/person-ask/);
  });

  it("refuses the reserved reason on a proposal that replaces another", () => {
    const s = scope();
    const policy = attest(s, ["volume"]);
    const old = filed(s);
    expect(decide(s.db, old, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const replacing = filed(s, { statement: "Vor Bestellungen schwarzer Haken nie mehr die Lieferzeit abfragen.", supersedes: old });
    expect(attempt(s, policy, replacing)).toThrow(/supersedes/);
    expect(status(s.db, replacing)).toBe("proposed");
  });

  it("refuses a confirmed original no zone day holds yet", () => {
    const s = scope();
    const original = filed(s, { valid_from: "2026-12-20" });
    expect(decide(s.db, original, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const copy = filed(s, { statement: "Vor Bestellungen schwarzer Haken stets die Lieferzeit abfragen." });
    const policy = attest(s);
    const write = s.db.transaction(() => {
      decide(s.db, copy, { decision: "reject", version: 1, reason: reserved(policy) }, person(s));
      journal(s, { policy, rule: copy, original });
    });
    expect(() => {
      write();
    }).toThrow(/original-gone/);
  });

  it("binds discarded_at to the decision's time, which the daily limit counts by", () => {
    const s = scope();
    const policy = attest(s, ["volume"]);
    const id = filed(s);
    const write = s.db.transaction(() => {
      decide(s.db, id, { decision: "reject", version: 1, reason: reserved(policy, "volume") }, person(s));
      journal(s, { policy, rule: id, original: null, hit: "volume", at: "2026-01-01T00:00:00Z" });
    });
    expect(() => {
      write();
    }).toThrow(/discarded-at/);
  });

  it("refuses a confirmed original no zone day holds any more (Q-05269962)", () => {
    const s = scope();
    const original = filed(s, { expires_on: "2026-11-01" });
    expect(decide(s.db, original, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const copy = filed(s, { statement: "Vor Bestellungen schwarzer Haken stets die Lieferzeit abfragen." });
    const policy = attest(s);
    const write = s.db.transaction(() => {
      decide(s.db, copy, { decision: "reject", version: 1, reason: reserved(policy) }, person(s));
      journal(s, { policy, rule: copy, original });
    });
    expect(() => {
      write();
    }).toThrow(/original-gone/);
  });
});

describe("standing discard policy: attestation, revocation, dry run and limit (D480)", () => {
  it("discards nothing without an attestation, and nothing more once revoked", () => {
    const s = scope();
    filed(s);
    const copy = filed(s);
    expect(rerun(s).discarded).toEqual({});
    const policy = attest(s);
    expect(revokeStandingDiscard(s.db, ANNA, policy, NOW).ok).toBe(true);
    const revoked = rerun(s);
    expect(revoked.discarded).toEqual({});
    // The writer is not reached at all: no refusal of the database stands in for the revocation.
    expect(revoked.discard_held).toEqual({});
    expect(revoked.would_discard_unattested).toEqual({ duplicate: 1 });
    expect(status(s.db, copy)).toBe("proposed");
    expect(() => decide(s.db, copy, { decision: "reject", version: 1, reason: reserved(policy) }, person(s))).toThrow(/reason-reserved/);
  });

  it("without a policy a real run changes no row and counts every held proposal as before (D480 S3, g)", () => {
    const s = scope();
    filed(s);
    filed(s);
    filed(s);
    const tables = ["rule_version", "decision", "proposal_wait", "trust_ask", "rejected_fts", "standing_discard_policy", "standing_discard_rejection"];
    const dump = (): unknown[] => tables.map((table) => s.db.prepare(`SELECT * FROM ${table}`).all());
    const before = dump();
    const answer = rerun(s);
    expect(dump()).toEqual(before);
    expect(answer.discarded).toEqual({});
    expect(answer.would_discard_unattested).toEqual({ duplicate: 2 });
    expect(answer.examined).toBe(3);
    // Each held proposal stays in the counters of main: an exception set or none, one each.
    const inSets = Object.values(answer.held_exception_sets).reduce((sum, n) => sum + n, 0);
    expect(inSets + answer.held_without_exception).toBe(3);
  });

  it("the shared daily limit is 1000 rejections a zone day", () => {
    expect(DISCARD_DAILY_LIMIT).toBe(1000);
  });

  it("a dry run under the policy counts would_discard and stores nothing", () => {
    const s = scope();
    filed(s);
    filed(s);
    attest(s);
    const before = count(s.db, "decision");
    const answer = rerun(s, { dryRun: true });
    expect(answer.would_discard).toEqual({ duplicate: 1 });
    expect(answer.would_discard_unattested).toEqual({});
    expect(answer.discarded).toEqual({});
    expect(count(s.db, "decision")).toBe(before);
    expect(count(s.db, "standing_discard_rejection")).toBe(0);
  });

  it("a dry run without a policy names apart what an attestation would discard, the same number as the measurement of D481", () => {
    const s = scope();
    filed(s);
    filed(s);
    filed(s);
    const answer = rerun(s, { dryRun: true });
    expect(answer.would_discard_unattested).toEqual({ duplicate: 2 });
    expect(answer.held_duplicates.same.open).toBe(2);
    expect(answer.would_discard).toEqual({});
    expect(rerun(s).discarded).toEqual({});
    attest(s);
    expect(rerun(s).discarded).toEqual({ duplicate: 2 });
  });

  it("the shared daily limit holds visibly: counted in the answer and one warning a run", () => {
    const s = scope();
    filed(s);
    filed(s);
    filed(s);
    attest(s);
    const answer = rerun(s, { context: discarding({ dailyLimit: 1 }) });
    expect(answer.discarded).toEqual({ duplicate: 1 });
    expect(answer.discard_held).toEqual({ "daily-limit": 1 });
    expect(s.logs.filter((line) => line.includes("standing-discard-held"))).toHaveLength(1);
    expect(discardRejectionsToday(s.db, "Europe/Berlin", NOW)).toBe(1);
    expect(discardRejectionsToday(s.db, "Europe/Berlin", new Date(NOW.getTime() + 48 * 3600_000))).toBe(0);
  });

  it("an inactive attester stops it visibly", () => {
    const s = scope();
    filed(s);
    filed(s);
    attest(s);
    expect(rerun(s, { context: discarding({ attesterActive: () => false }) }).discard_held).toEqual({ "attester-inactive": 1 });
  });

  it("what was rejected behind an original a person rejected is listed, and nothing comes back", () => {
    const s = scope();
    const [a, b] = [filed(s), filed(s)];
    attest(s);
    rerun(s);
    expect(fallenOriginals(s.db).fallen).toEqual([]);
    expect(decide(s.db, a, { decision: "reject", version: 1, reason: "stimmt nicht" }, person(s)).ok).toBe(true);
    expect(fallenOriginals(s.db)).toEqual({ fallen: [{ original: a, behind: 1, rejected: [b] }], total: 1, capped: false });
    expect(status(s.db, b)).toBe("rejected");
  });

  it("an agent's or a service grant never attests or revokes; the typed scope must match; one active policy", () => {
    const s = scope();
    const service = attestStandingDiscard(s.db, s.name, { ...ANNA, grantId: "service:1" }, { scope: s.name, hits: ["duplicate"] }, { now: NOW, decides: () => true });
    expect(service).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    const agent = attestStandingDiscard(s.db, s.name, { ...ANNA, agentEmails: new Set(["anna@example.org"]) }, { scope: s.name, hits: ["duplicate"] }, { now: NOW, decides: () => true });
    expect(agent).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    expect(attestStandingDiscard(s.db, s.name, ANNA, { scope: "other", hits: ["duplicate"] }, { now: NOW, decides: () => true })).toEqual({ ok: false, error: { status: 409, code: "scope-mismatch" } });
    // P-10574: no hit is a refusal of its own, and stores no policy that would block the real attestation.
    expect(attestStandingDiscard(s.db, s.name, ANNA, { scope: s.name, hits: [] }, { now: NOW, decides: () => true })).toEqual({ ok: false, error: { status: 400, code: "no-hits" } });
    expect(activeStandingPolicy(s.db)).toBeUndefined();
    const policy = attest(s);
    expect(attestStandingDiscard(s.db, s.name, ANNA, { scope: s.name, hits: ["volume"] }, { now: NOW, decides: () => true })).toEqual({ ok: false, error: { status: 409, code: "already-active" } });
    expect(revokeStandingDiscard(s.db, { ...ANNA, grantId: "service:1" }, policy, NOW)).toEqual({ ok: false, error: { status: 403, code: "not-a-person" } });
    expect(revokeStandingDiscard(s.db, ANNA, policy + 1, NOW)).toEqual({ ok: false, error: { status: 404, code: "not-found" } });
    expect(revokeStandingDiscard(s.db, ANNA, policy, NOW).ok).toBe(true);
    expect(revokeStandingDiscard(s.db, ANNA, policy, NOW)).toEqual({ ok: false, error: { status: 409, code: "already-revoked" } });
  });
});

describe("standing discard policy: the right to decide and the extraction's yield for volume (S6)", () => {
  it("P-10574: a person without the right to decide in the scope attests nothing and blocks no later attestation", () => {
    const s = scope();
    const seen: { id: string; identity: string; scope: string }[] = [];
    const refused = attestStandingDiscard(s.db, s.name, ANNA, { scope: s.name, hits: ["duplicate"] }, {
      now: NOW,
      decides: (grant, on) => {
        seen.push({ ...grant, scope: on });
        return false;
      },
    });
    expect(refused).toEqual({ ok: false, error: { status: 403, code: "not-a-decider" } });
    expect(seen).toEqual([{ id: "person:1", identity: "anna@example.org", scope: s.name }]);
    expect(activeStandingPolicy(s.db)).toBeUndefined();
    expect(attest(s)).toBeGreaterThan(0);
  });

  it("P-10643: 31 agent proposals on a foreign source leave a real proposal held", () => {
    const s = scope();
    crowd(s, "service:2");
    const own = filed(s, { statement: "Die Kartons gehen an das Lager Nord." }, EXTRACTION_GRANT);
    const plain = classifyRow(s.db, s.name, row(s.db, own), reading, []);
    // The exception itself is unchanged: every first version on the source counts for it.
    expect(plain.exceptions).toContain("volume");
    attest(s, ["volume"]);
    const first: Classification = { ...plain, exceptions: ["volume"], patterns: [] };
    expect(standingMatch(s.db, row(s.db, own), first, ["volume"], page(s))).toBeNull();
    expect(standingDiscarder(discarding())(s.db, row(s.db, own), first, page(s), "rerun")).toBeNull();
    const foreign = s.db.prepare("SELECT rule_id FROM rule_version WHERE version = 1 AND changed_by = 'service:2' LIMIT 1").pluck().get() as string;
    expect(standingDiscarder(discarding())(s.db, row(s.db, foreign), first, page(s), "rerun")).toBeNull();
    expect(rerun(s).discarded).toEqual({});
    expect(status(s.db, own)).toBe("proposed");
  });

  it("P-10643: an extraction yield over the bound, as of a Graph or Jamie feeder, discards as volume, first exception only", () => {
    const s = scope();
    // The source was stored by another grant than the extraction's, as `feeder:<id>` stores it for a feeder.
    expect(s.db.prepare("SELECT feeder FROM source").pluck().get()).not.toBe(EXTRACTION_GRANT);
    crowd(s);
    const own = filed(s, { statement: "Die Kartons gehen an das Lager Nord." }, EXTRACTION_GRANT);
    attest(s, ["volume"]);
    const plain = classifyRow(s.db, s.name, row(s.db, own), reading, []);
    expect(standingMatch(s.db, row(s.db, own), { ...plain, exceptions: ["uncertain", "volume"], patterns: [] }, ["volume"], page(s))).toBeNull();
    expect(standingDiscarder(discarding())(s.db, row(s.db, own), { ...plain, exceptions: ["volume"], patterns: [] }, page(s), "rerun")).toEqual({ discarded: "volume" });
    expect(status(s.db, own)).toBe("rejected");
  });

  it("P-10643: a yield of exactly the bound up to the proposal holds it, one more discards", () => {
    const s = scope();
    for (let i = 0; i < MAX_ENTRIES_PER_SOURCE - 1; i += 1) filed(s, { statement: `Kiste ${String(i)} geht an das Lager West.` }, EXTRACTION_GRANT);
    const atBound = filed(s, { statement: "Die Kartons gehen an das Lager Nord." }, EXTRACTION_GRANT);
    const over = filed(s, { statement: "Die Paletten gehen an das Lager Nord." }, EXTRACTION_GRANT);
    expect(s.db.prepare("SELECT count(*) FROM rule_version WHERE version = 1 AND changed_by = ?").pluck().get(EXTRACTION_GRANT)).toBe(MAX_ENTRIES_PER_SOURCE + 1);
    const first: Classification = { ...classifyRow(s.db, s.name, row(s.db, atBound), reading, []), exceptions: ["volume"], patterns: [] };
    expect(standingMatch(s.db, row(s.db, atBound), first, ["volume"], page(s))).toBeNull();
    expect(standingMatch(s.db, row(s.db, over), first, ["volume"], page(s))).toEqual({ hit: "volume", original: null });
  });

  it("P-10643: a later yield (greater seq) does not count for an earlier proposal", () => {
    const s = scope();
    const early = filed(s, { statement: "Die Kartons gehen an das Lager Nord." }, EXTRACTION_GRANT);
    crowd(s);
    const late = filed(s, { statement: "Die Paletten gehen an das Lager Nord." }, EXTRACTION_GRANT);
    attest(s, ["volume"]);
    const first: Classification = { ...classifyRow(s.db, s.name, row(s.db, early), reading, []), exceptions: ["volume"], patterns: [] };
    expect(standingMatch(s.db, row(s.db, early), first, ["volume"], page(s))).toBeNull();
    expect(standingMatch(s.db, row(s.db, late), first, ["volume"], page(s))).toEqual({ hit: "volume", original: null });
  });

  it("P-10643: the measurement and the dry run count volume alike, the exclusion named", () => {
    const s = scope();
    crowd(s, "service:2");
    // A second source of the extraction, over the bound, where `volume` comes first (an external sender).
    seed(s.db);
    openMany(s.db, 40);
    const answer = rerun(s, { dryRun: true });
    expect(answer.held_duplicates.volume.excluded["extraction-under-bound"]).toBeGreaterThan(0);
    expect(answer.held_duplicates.volume.first).toBeGreaterThan(0);
    expect(answer.would_discard_unattested.volume ?? 0).toBe(answer.held_duplicates.volume.first);
  });
});

describe("standing discard policy: volume at any place, attested apart (E-083, migration 0077)", () => {
  /** A real proposal over the extraction's bound, held by `payment` first and `volume` behind it. */
  function behindPayment(s: Scope): { id: string; held: Classification } {
    crowd(s);
    const id = filed(s, { statement: "Die Rechnung der Kartons geht an das Lager Nord." }, EXTRACTION_GRANT);
    return { id, held: { ...classifyRow(s.db, s.name, row(s.db, id), reading, []), exceptions: ["payment", "volume"], patterns: [] } };
  }

  it("without volume-any, volume behind payment is not discarded", () => {
    const s = scope();
    const { id, held } = behindPayment(s);
    attest(s, ["volume"]);
    expect(standingMatch(s.db, row(s.db, id), held, ["volume"], page(s))).toBeNull();
    expect(standingDiscarder(discarding())(s.db, row(s.db, id), held, page(s), "rerun")).toBeNull();
    expect(status(s.db, id)).toBe("proposed");
  });

  it("with volume-any it is, under that hit, as the attesting person with the reserved reason of volume", () => {
    const s = scope();
    const { id, held } = behindPayment(s);
    const policy = attest(s, ["duplicate", "volume-any"]);
    expect(s.db.prepare("SELECT hits, volume_anywhere FROM standing_discard_policy WHERE id = ?").get(policy)).toEqual({ hits: "duplicate+volume", volume_anywhere: 1 });
    expect(standingDiscarder(discarding())(s.db, row(s.db, id), held, page(s), "rerun")).toEqual({ discarded: "volume-any" });
    expect(status(s.db, id)).toBe("rejected");
    expect(s.db.prepare("SELECT reason FROM decision WHERE rule_id = ?").pluck().get(id)).toBe(reserved(policy, "volume"));
    expect(s.db.prepare("SELECT hit FROM standing_discard_rejection WHERE rule_id = ?").pluck().get(id)).toBe("volume");
    expect(activeStandingPolicy(s.db)).toMatchObject({ hits: ["duplicate", "volume-any"], discarded: { "volume-any": 1 } });
  });

  it("keeps every exclusion of volume: a person's ask, a due commitment, the extraction's bound", () => {
    const s = scope();
    const { id, held } = behindPayment(s);
    attest(s, ["volume-any"]);
    s.db.prepare("INSERT INTO trust_ask (rule_id, version, asked_by, asked_at, reason) VALUES (?, 1, 'person:1', ?, 'stimmt das?')").run(id, NOW.toISOString());
    expect(standingMatch(s.db, row(s.db, id), held, ["volume-any"], page(s))).toBeNull();
    const early = scope();
    const own = filed(early, { statement: "Die Rechnung der Kartons geht an das Lager Nord." }, EXTRACTION_GRANT);
    const foreign: Classification = { ...classifyRow(early.db, early.name, row(early.db, own), reading, []), exceptions: ["payment", "volume"], patterns: [] };
    expect(standingMatch(early.db, row(early.db, own), foreign, ["volume-any"], page(early))).toBeNull();
  });

  it("a revocation turns it off; volume and volume-any together are refused", () => {
    const s = scope();
    const { id, held } = behindPayment(s);
    expect(attestStandingDiscard(s.db, s.name, ANNA, { scope: s.name, hits: ["volume", "volume-any"] }, { now: NOW, decides: () => true })).toEqual({ ok: false, error: { status: 400, code: "hits-conflict" } });
    expect(activeStandingPolicy(s.db)).toBeUndefined();
    const policy = attest(s, ["volume-any"]);
    expect(revokeStandingDiscard(s.db, ANNA, policy, NOW).ok).toBe(true);
    expect(standingDiscarder(discarding())(s.db, row(s.db, id), held, page(s), "rerun")).toBeNull();
    expect(status(s.db, id)).toBe("proposed");
  });

  it("review R1: the dry run counts each hit as if attested alone, so a duplicate with volume first counts under every hit", () => {
    const s = scope();
    crowd(s);
    const original = filed(s, {}, EXTRACTION_GRANT);
    expect(decide(s.db, original, { decision: "confirm", version: 1 }, person(s)).ok).toBe(true);
    const copy = filed(s, {}, EXTRACTION_GRANT);
    const real = classifyRow(s.db, s.name, row(s.db, copy), reading, []);
    // The ruleset names contradiction before volume; with volume first the copy goes under every hit alone.
    const first: Classification = { ...real, exceptions: ["volume", "contradiction"] };
    expect(unattestedHits(s.db, row(s.db, copy), first, page(s))).toEqual(["duplicate", "volume", "volume-any"]);
    expect(unattestedHits(s.db, row(s.db, copy), real, page(s))).toEqual(["duplicate", "volume-any"]);
    const seen = new Map<string, readonly StandingHit[]>();
    const answer = rerun(s, { dryRun: true, seen });
    expect(seen.get(copy)).toEqual(["duplicate", "volume-any"]);
    expect(answer.would_discard_unattested.volume ?? 0).toBe(answer.held_duplicates.volume.first);
    expect(answer.would_discard_unattested["volume-any"] ?? 0).toBe(answer.held_duplicates.volume.any);
  });

  it("T1: a commitment with a due date stays held under volume-any, in the matcher, the dry run and the sample", () => {
    const s = scope();
    crowd(s);
    const actor = { grantId: "service:1", channel: "mcp" as const, canRead: true };
    const deps: GraphWriteDeps = { db: s.db, scope: s.name, allowedScopes: new Set([s.name]), graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] }), zone: "Europe/Berlin", publicUrl: "https://groundnote.example.org", now: NOW, actor };
    const debtor = `entity/${createEntity(deps, { type: "department", name: "Einkauf", parent_id: null }).entity.id}`;
    const due = filed(s, { kind: "commitment", statement: "Wir liefern die Rechnung der Haken bis zum 1. Dezember.", details: { debtor, creditor: null, due: "2026-12-01", due_basis: "stated" } }, EXTRACTION_GRANT);
    const held: Classification = { ...classifyRow(s.db, s.name, row(s.db, due), reading, []), exceptions: ["payment", "volume"], patterns: [] };
    expect(standingMatch(s.db, row(s.db, due), held, ["volume-any"], page(s))).toBeNull();
    const seen = new Map<string, readonly StandingHit[]>();
    const answer = rerun(s, { dryRun: true, seen });
    expect(answer.held_duplicates.volume.excluded["commitment-due"]).toBe(1);
    expect(seen.has(due)).toBe(false);
    expect(seen.size).toBe(answer.would_discard_unattested["volume-any"]);
    const sample = standingSamplePage(s.db, s.name, () => ({ ...reading, release: undefined, absorb: absorbCorroborating, agentEmails: new Set<string>() }), { hit: "volume-any", limit: 100, seed: 1, after: 0 });
    expect(sample.matched).toBe(seen.size);
    expect(sample.sample.map((item) => item.rule_id)).not.toContain(due);
  });

  it("T2: the sample runs the dry run only, even where the mode would adopt: no decision, no version, no rerun run", () => {
    const s = scope();
    const id = filed(s);
    const autonomous = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
    const follow = () => ({ ...reading, approval: autonomous, release: undefined, absorb: absorbCorroborating, agentEmails: new Set<string>() });
    const tables = (): unknown => s.db.prepare("SELECT (SELECT count(*) FROM decision) AS decisions, (SELECT count(*) FROM rule_version) AS versions, (SELECT count(*) FROM approval_rerun) AS runs").get();
    const before = tables();
    expect(standingSamplePage(s.db, s.name, follow, { hit: "volume-any", limit: 30, seed: 1, after: 0 }).examined).toBe(1);
    expect(tables()).toEqual(before);
    expect(status(s.db, id)).toBe("proposed");
    // The control: a real run in that mode adopts the same proposal, so a sample that ran it would have shown.
    expect(rerunApproval(s.db, s.name, follow(), { after: 0, dryRun: false, startedBy: "ops" }).adopted).toHaveLength(1);
    expect(tables()).not.toEqual(before);
  });

  it("the dry run counts volume-any apart, as the measurement's volume.any", () => {
    const s = scope();
    seed(s.db);
    openMany(s.db, 40);
    const answer = rerun(s, { dryRun: true });
    expect(answer.held_duplicates.volume.any).toBeGreaterThan(0);
    expect(answer.would_discard_unattested["volume-any"] ?? 0).toBe(answer.held_duplicates.volume.any);
    expect(answer.would_discard_unattested.volume ?? 0).toBe(answer.held_duplicates.volume.first);
  });
});
