import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { parseConfig } from "../../../src/config/file.js";
import type { Db } from "../../../src/db/connection.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { intake, type IntakeResult } from "../../../src/decision/policy/intake.js";
import { TRUST_RERUN_LIMIT } from "../../../src/decision/policy/trust-refresh.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { ProposalRequest } from "../../../src/domain/proposal-schemas.js";
import { searchSettings } from "../../../src/domain/rules.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { jsonLogger } from "../../../src/log.js";
import { dismissAsk, openAsk } from "../../../src/trust/asks.js";
import { basisOf, heldFromDefaultView } from "../../../src/trust/level.js";
import { quoteSupportLifted, recordRejudge, rejudgedSince } from "../../../src/domain/quote-rejudge.js";
import { ApprovalRerunAnswer } from "../../../src/trust/rerun-schemas.js";
import type { QualityGatePort } from "../../../src/contracts/ports.js";
import type { ReleaseLinks } from "../../../src/domain/release-links.js";
import { DEFAULT_ENTITY_TYPES, GraphConfig } from "../../../src/graph/config.js";
import { releaseLinksAt } from "../../../src/structure/policy/adopt.js";
import { intakeLink } from "../../../src/structure/policy/intake.js";
import { dismissedByPerson } from "../../../src/trust/grounds.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { seedEntity } from "../../graph/support.js";
import { addRule } from "../../search/support.js";
import { closeStores, insert, NOW, openStores, tempDir, type Stores } from "../../support/db.js";
import { validConfig } from "../../support/config.js";

// approval-modes.md §2, third exception (D455, #404 part d): the approval rerun of the backlog. Mail, statements and
// names are invented.

const SETTINGS = searchSettings(parseConfig(validConfig()));
const MAIL = "mail:<abc@example.org>";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const LEAD_TIME = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const BOXES = "Kartons für Haken kommen ab sofort vom Lager Nord.";
const PAYMENT = "Überweisungen für Haken bitte immer auf DE89 3704 0044 0532 0130 00 ausführen.";
const DEADLINE = "Der Einkauf schickt die Lieferzeiten bis zum ersten Dezember.";
const TEXT = [LEAD_TIME, BOXES, PAYMENT, DEADLINE].join("\n");

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

interface Scope {
  db: Db;
  logs: string[];
}

function scope(): Scope {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const internal = mailRequest({ text: TEXT, attachments: [] });
  const auth = { from: "einkauf@example.org", authentication_results: [TRUSTED] };
  const stored = storeSource(db, SourceRequest.parse({ ...internal, source: { ...(internal.source as object), auth } }), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return { db, logs: [] };
}

function approval(mode: string, extra: Record<string, unknown> = {}): ApprovalConfig {
  return ApprovalConfig.parse({ mode, internal_senders: ["example.org"], authserv_ids: ["mx.example.org"], ...extra });
}

const MANUAL = approval("manual");

function proposal(statement: string, quote: string, overrides: Record<string, unknown> = {}): ProposalRequest {
  return ProposalRequest.parse({
    scope: "acme",
    kind: "rule",
    statement,
    source: { kind: "mail", id: MAIL, quote, link: null },
    said_at: "2026-03-12T09:00:00Z",
    speaker: null,
    relations: [],
    keywords: [],
    valid_from: "2026-03-12",
    supersedes: null,
    ...overrides,
  }) as ProposalRequest;
}

/** Filed while the scope was manual: every proposal goes to review. */
function filed(s: Scope, request: ProposalRequest, gate?: QualityGatePort): string {
  const result: IntakeResult = intake(s.db, request, {
    channel: "mcp",
    grantId: "service:1",
    rights: ["read", "propose"],
    now: NOW,
    publicUrl: "https://groundnote.example.org",
    search: SETTINGS,
    approval: MANUAL,
    feeders: [],
    release: undefined, agentEmails: new Set<string>(),
    log: jsonLogger(() => undefined, () => NOW),
    ...(gate === undefined ? {} : { gate }),
  });
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  expect(result.created.adoption).toBe("review");
  const ref = /^rule\/(.+)@1$/.exec(result.created.ref)?.[1];
  if (ref === undefined) throw new Error(`unexpected ref ${result.created.ref}`);
  return ref;
}

function rerun(s: Scope, config: ApprovalConfig, options: { after?: number; dryRun?: boolean; release?: ReleaseLinks } = {}): ApprovalRerunAnswer {
  const answer = rerunApproval(
    s.db,
    "acme",
    { now: NOW, search: SETTINGS, approval: config, feeders: [], release: options.release, log: jsonLogger((line) => s.logs.push(line), () => NOW), absorb: absorbCorroborating, agentEmails: new Set<string>() },
    { after: options.after ?? 0, dryRun: options.dryRun ?? false, startedBy: "ops" },
  );
  return ApprovalRerunAnswer.parse(answer);
}

const count = (db: Db, table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Row counts of every table of the scope file, the FTS shadow tables included. */
function allCounts(db: Db): Record<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  return Object.fromEntries(tables.map((table) => [table, count(db, `"${table}"`)]));
}

interface Backlog {
  leadTime: string;
  boxes: string;
  payment: string;
  deadline: string;
}

/** One proposal of every kind the rerun must hold, and two it adopts. */
function backlog(s: Scope): Backlog {
  return {
    leadTime: filed(s, proposal("Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.", LEAD_TIME)),
    boxes: filed(s, proposal("Kartons für Haken liefert das Lager Nord.", BOXES)),
    payment: filed(s, proposal("Zahlungen für Haken gehen auf das bekannte Konto.", PAYMENT)),
    deadline: filed(
      s,
      proposal("Der Einkauf schickt die Lieferzeiten für schwarze Haken.", DEADLINE, {
        kind: "commitment",
        details: { debtor: `entity/${seedEntity(s.db, { name: "Einkauf", type: "department" })}`, creditor: null, due: "2026-12-01", due_basis: "stated" },
      }),
    ),
  };
}

describe("approval rerun (approval-modes.md §2, third exception, D455)", () => {
  it("criterion 1: after a switch from manual to autonomous it adopts the neutral backlog and holds the rest; a second call adopts nothing", () => {
    const s = scope();
    const ids = backlog(s);
    const answer = rerun(s, approval("autonomous"));
    expect(answer).toMatchObject({ scope: "acme", mode: "autonomous", dry_run: false, examined: 4, next_after: null });
    expect(answer.run).toBe(1);
    expect(answer.adopted.sort()).toEqual([`rule/${ids.leadTime}@3`, `rule/${ids.boxes}@3`].sort());
    expect(answer.adopted_by).toEqual({ "mode-autonomous": 2 });
    expect(answer.held).toEqual({ "exception:payment": 1, "mode-hold:due": 1 });

    // The copy carries the rerun's mark and its own classification; the decision confirms the copy.
    expect(s.db.prepare("SELECT version, status, reason, changed_by FROM rule_version WHERE rule_id = ? ORDER BY version").all(ids.leadTime)).toEqual([
      { version: 1, status: "proposed", reason: expect.any(String) as unknown, changed_by: "service:1" },
      { version: 2, status: "proposed", reason: "policy-rerun:reclassify", changed_by: expect.stringMatching(/^policy@r\d+$/) as unknown },
      { version: 3, status: "confirmed", reason: expect.stringContaining("(autonomous)") as unknown, changed_by: expect.stringMatching(/^policy@r\d+$/) as unknown },
    ]);
    expect(s.db.prepare("SELECT version, outcome, basis FROM classification WHERE rule_id = ? ORDER BY id").all(ids.leadTime)).toEqual([
      { version: 1, outcome: "review", basis: "mode-manual" },
      { version: 2, outcome: "auto", basis: "mode-autonomous" },
    ]);
    // Invariant 3 (architecture.md §17.1): an adoption by the rerun reads as `policy`, never as a person's.
    expect(basisOf(s.db, { rule_id: ids.leadTime, version: 3, status: "confirmed" })).toBe("policy");
    // The held proposals keep their classification and stay in their queue.
    expect(s.db.prepare("SELECT count(*) FROM rule_version WHERE rule_id IN (?, ?)").pluck().get(ids.payment, ids.deadline)).toBe(2);

    // The journal: the run and each adoption with the confirmed version and its decision.
    expect(s.db.prepare("SELECT id, started_by, after_seq, mode, ruleset FROM approval_rerun").all()).toEqual([
      { id: 1, started_by: "ops", after_seq: 0, mode: "autonomous", ruleset: expect.stringMatching(/^r\d+$/) as unknown },
    ]);
    expect(s.db.prepare("SELECT a.run_id, a.rule_id, a.version, d.origin FROM approval_rerun_adoption a JOIN decision d ON d.id = a.decision_id ORDER BY a.rule_id").all()).toEqual(
      [ids.leadTime, ids.boxes].sort().map((rule_id) => ({ run_id: 1, rule_id, version: 3, origin: "auto" })),
    );

    const before = allCounts(s.db);
    const again = rerun(s, approval("autonomous"));
    expect(again).toMatchObject({ run: 2, examined: 2, adopted: [], adopted_by: {}, held: { "exception:payment": 1, "mode-hold:due": 1 } });
    expect({ ...allCounts(s.db), approval_rerun: before.approval_rerun }).toEqual(before);
  });

  it("criterion 2: an open conflict, a person's dismissed ask, a decision row and a held class are never adopted", () => {
    const s = scope();
    const conflicted = filed(s, proposal("Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.", LEAD_TIME));
    const other = filed(s, proposal("Kartons für Haken liefert das Lager Nord.", BOXES));
    insert(s.db, "link", { follows_proposal: 0, seq: 1, id: "acme-l0001", from_ref: `rule/${conflicted}`, to_ref: `rule/${other}`, type: "contradicts", origin: "proposed", confidence: 0.7, reason: "Widerspruch", evidence: "Beleg", valid_from: "2026-03-12T09:00:00Z", valid_to: null, created_at: "2026-03-12T09:00:00Z", created_by: "service:1" });
    const dismissed = filed(s, proposal("Lieferzeiten für Haken immer schriftlich bestätigen.", LEAD_TIME));
    const asked = openAsk(s.db, { ruleId: dismissed, version: 1, askedBy: "agent:1", kind: "agent", reason: "Brauche die Regel für das Angebot", now: NOW, zone: "Europe/Berlin" });
    if (!asked.ok) throw new Error(JSON.stringify(asked.refusal));
    expect(dismissAsk(s.db, asked.ask.id, "person:anna@example.org", NOW.toISOString())).toBe(true);
    filed(s, proposal("Rabatt auf schwarze Haken nur nach Rücksprache geben.", LEAD_TIME));
    // Never read at all: a decision row of any kind, an expiry.
    const reviewed = filed(s, proposal("Haken vor dem Versand wiegen.", BOXES));
    insert(s.db, "decision", { rule_id: reviewed, version: 1, kind: "review", origin: "grant", decided_by: "person:anna@example.org", decided_by_identity: "anna@example.org", decided_at: NOW.toISOString(), reason: "geprüft", new_version: null, mode: null, classification_id: null });
    const expired = filed(s, proposal("Haken nur in Kartons zu zehn Stück versenden.", BOXES));
    insert(s.db, "proposal_expiry", { rule_id: expired, version: 1, expired_at: NOW.toISOString(), ttl_days: 14 });

    const answer = rerun(s, approval("autonomous", { scopes: { acme: { mode: "autonomous", classes: { pricing: "review" } } } }));
    expect(answer.examined).toBe(4);
    expect(answer.adopted).toEqual([]);
    expect(answer.held).toEqual({ "open-conflict": 2, "ask-dismissed": 1, "class-review:pricing": 1 });
    expect(count(s.db, "decision")).toBe(1);
    expect(s.db.prepare("SELECT count(*) FROM rule_version WHERE reason = 'policy-rerun:reclassify'").pluck().get()).toBe(0);
    expect(s.db.prepare("SELECT rule_id FROM rule_version WHERE version > 1").all()).toEqual([]);
  });

  it("criterion 3: --dry-run writes nothing, logs nothing and answers what the real run of the same page adopts", () => {
    const s = scope();
    backlog(s);
    const before = allCounts(s.db);
    const dry = rerun(s, approval("autonomous"), { dryRun: true });
    expect(allCounts(s.db)).toEqual(before);
    expect(s.logs).toEqual([]);
    expect(dry).toMatchObject({ run: null, dry_run: true, examined: 4 });
    const real = rerun(s, approval("autonomous"));
    expect({ ...dry, run: real.run, dry_run: false }).toEqual(real);
  });

  it("mode manual adopts nothing by mode and says so; the answer names the mode", () => {
    const s = scope();
    backlog(s);
    const answer = rerun(s, MANUAL);
    expect(answer).toMatchObject({ mode: "manual", adopted: [], held: { "mode-manual": 3, "exception:payment": 1 } });
    expect(count(s.db, "decision")).toBe(0);
  });

  it("counts against the daily limit with intake: one adoption, then daily-limit and one log line for the run", () => {
    const s = scope();
    backlog(s);
    const answer = rerun(s, approval("autonomous", { max_auto_per_day: 1 }));
    expect(answer.adopted).toHaveLength(1);
    expect(answer.held).toEqual({ "daily-limit": 1, "exception:payment": 1, "mode-hold:due": 1 });
    expect(s.logs.filter((line) => line.includes("approval-daily-limit"))).toHaveLength(1);
  });

  it(`reads at most ${String(TRUST_RERUN_LIMIT)} a run and names where the next one starts`, () => {
    const s = scope();
    for (let i = 0; i <= TRUST_RERUN_LIMIT; i += 1) addRule(s.db, { status: "proposed", statement: `Haken der Serie ${String(i)} vor Bestellung prüfen.`, sourceId: MAIL, quote: LEAD_TIME, timestampS: null });
    const first = rerun(s, approval("autonomous", { max_auto_per_day: 0 }));
    expect(first.examined).toBe(TRUST_RERUN_LIMIT);
    expect(first.next_after).not.toBeNull();
    const second = rerun(s, approval("autonomous", { max_auto_per_day: 0 }), { after: first.next_after ?? 0 });
    expect(second).toMatchObject({ examined: 1, next_after: null });
  });
});

describe("approval rerun: review and security of #404 PR 2", () => {
  const RELATED = { relations: [{ kind: "customer", name: "Muster GmbH", ref: null }], keywords: ["haken"] };

  it("R2: an adoption earlier in the page turns a later proposal into contra-overlap; the dry run says so too", () => {
    const s = scope();
    const first = filed(s, proposal("Für die Muster GmbH Haken immer einzeln verpacken.", LEAD_TIME, RELATED));
    filed(s, proposal("Für die Muster GmbH Haken nur im Sammelkarton liefern.", BOXES, RELATED));
    const dry = rerun(s, approval("autonomous"), { dryRun: true });
    expect(dry).toMatchObject({ adopted: [`rule/${first}@3`], held: { "exception:contradiction": 1 } });
    const real = rerun(s, approval("autonomous"));
    expect({ ...dry, run: real.run, dry_run: false }).toEqual(real);
  });

  it("S1: a proposal filed while the quality gate held adoptions stays with a person after the gate turned green", () => {
    const s = scope();
    const red: QualityGatePort = { isBlocked: () => false, adoptionPaused: () => true, proactivePaused: () => false, red: () => [] };
    filed(s, proposal("Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.", LEAD_TIME), red);
    expect(s.db.prepare("SELECT exceptions FROM classification").pluck().get()).toBe('["quality-gate"]');
    expect(rerun(s, approval("autonomous"))).toMatchObject({ adopted: [], held: { "exception:quality-gate": 1 } });
    expect(count(s.db, "decision")).toBe(0);
  });

  it("security review: a person's dismissal holds the adoption by mode also after a newer source version", () => {
    const s = scope();
    const id = filed(s, proposal("Vor Bestellungen schwarzer Haken die Lieferzeit abfragen.", LEAD_TIME));
    const asked = openAsk(s.db, { ruleId: id, version: 1, askedBy: "agent:1", kind: "agent", reason: "Brauche die Regel für das Angebot", now: NOW, zone: "Europe/Berlin" });
    if (!asked.ok) throw new Error(JSON.stringify(asked.refusal));
    expect(dismissAsk(s.db, asked.ask.id, "person:anna@example.org", NOW.toISOString())).toBe(true);
    const later = new Date(NOW.getTime() + 60_000);
    const raw = mailRequest({ text: `${TEXT}\nNachtrag: gilt ab sofort.`, attachments: [] });
    const stored = storeSource(s.db, SourceRequest.parse({ ...raw, source: { ...(raw.source as object), auth: { from: "einkauf@example.org", authentication_results: [TRUSTED] } } }), { feeder: "service:1", now: later });
    if (!stored.ok) throw new Error(stored.conflict);
    // The grounds see the dismissal lifted by the newer version (§17.3 1a); the mode does not.
    expect(dismissedByPerson(s.db, id)).toBe(false);
    expect(rerun(s, approval("autonomous"))).toMatchObject({ adopted: [], held: { "ask-dismissed": 1 } });
  });

  it("R4, security review S2: the dry run hands a silent log to the release of waiting links; the real run the runtime's", () => {
    const s = scope();
    backlog(s);
    const given: (string | undefined)[] = [];
    const runtimeLog = jsonLogger((line) => s.logs.push(line), () => NOW);
    const release: ReleaseLinks = (db, ref, at, quiet) => {
      const log = quiet ?? runtimeLog;
      given.push(quiet === undefined ? "runtime" : "quiet");
      log.info("release-probe", { ref });
      releaseLinksAt(db, { approval: approval("autonomous"), scope: "acme", now: at, zone: "Europe/Berlin", log }, ref);
    };
    rerun(s, approval("autonomous"), { dryRun: true, release });
    expect(given).toEqual(["quiet", "quiet"]);
    expect(s.logs).toEqual([]);
    rerun(s, approval("autonomous"), { release });
    expect(given.slice(2)).toEqual(["runtime", "runtime"]);
    expect(s.logs.filter((line) => line.includes("release-probe"))).toHaveLength(2);
  });

  it("D482: a judgement of a waiting link that costs the dry run its transaction ends the run; the link keeps waiting", () => {
    const s = scope();
    const { leadTime } = backlog(s);
    const store = seedEntity(s.db, { name: "Lager Nord", status: "active" });
    const log = jsonLogger(() => undefined, () => NOW);
    const graph = { db: s.db, scope: "acme", allowedScopes: new Set(["acme"]), graph: GraphConfig.parse({ entity_types: [...DEFAULT_ENTITY_TYPES] }), zone: "Europe/Berlin", publicUrl: "https://groundnote.example.org", now: NOW, actor: { grantId: "service:1", channel: "mcp" as const, canRead: true } };
    const waiting = intakeLink(graph, { from_ref: `rule/${leadTime}`, to_ref: `entity/${store}`, type: "concerns", confidence: 0.9, reason: "named in the text" }, { approval: approval("autonomous"), log });
    expect(waiting).toMatchObject({ adoption: "review", reasons: ["end-unconfirmed"] });
    const release: ReleaseLinks = (db, ref, at, quiet) => {
      releaseLinksAt(db, { approval: approval("autonomous"), scope: "acme", now: at, zone: "Europe/Berlin", log: quiet ?? log }, ref);
    };
    const before = allCounts(s.db);
    expect(rerun(s, approval("autonomous"), { dryRun: true, release }).adopted).toContain(`rule/${leadTime}@3`);
    expect(allCounts(s.db)).toEqual(before);
    // No real fault hits a read here, so this acts out what SQLite does on an I/O error: it rolls back all, then it throws.
    const prepare = s.db.prepare.bind(s.db);
    const spy = vi.spyOn(s.db, "prepare").mockImplementation((sql: string) => {
      if (!sql.startsWith("SELECT from_ref, to_ref, type, confidence, reason, evidence FROM link")) return prepare(sql);
      s.db.exec("ROLLBACK");
      throw new Database.SqliteError("disk I/O error", "SQLITE_IOERR_READ");
    });
    let error: unknown;
    try {
      rerun(s, approval("autonomous"), { dryRun: true, release });
    } catch (thrown) {
      error = thrown;
    } finally {
      spy.mockRestore();
    }
    expect(allCounts(s.db)).toEqual(before);
    expect(error).toMatchObject({ code: "SQLITE_IOERR_READ" });
  });
});

describe("approval rerun: the held proposals' current reasons (#404 way B, D464)", () => {
  const total = (counts: Record<string, number>): number => Object.values(counts).reduce((a, b) => a + b, 0);
  const RED: QualityGatePort = { isBlocked: () => false, adoptionPaused: () => true, proactivePaused: () => false, red: () => [] };

  /** A commitment with a due date whose stored classification is an older ruleset's: held as `uncertain` for a digit run. */
  function heldUnderOldRuleset(s: Scope, stored: { exceptions?: string; patterns?: string; detector?: string } = {}): string {
    const debtor = `entity/${seedEntity(s.db, { name: "Lager Nord", type: "department" })}`;
    const id = addRule(s.db, {
      status: "proposed",
      kind: "commitment",
      statement: "Das Lager Nord schickt die Liste der Kartongrößen.",
      sourceId: MAIL,
      quote: DEADLINE,
      timestampS: null,
      details: { debtor, creditor: null, due: "2026-12-01", due_basis: "stated", state: "open" },
    });
    insert(s.db, "classification", {
      rule_id: id,
      version: 1,
      ruleset: "r1",
      mode: "manual",
      classes: "[]",
      exceptions: '["uncertain"]',
      patterns: '["digit-run"]',
      detector: "[]",
      sender: "internal",
      sender_basis: "internal-domain",
      model: null,
      outcome: "review",
      reasons: '["exception:uncertain"]',
      basis: "exception:uncertain",
      classified_at: NOW.toISOString(),
      ...stored,
    });
    return id;
  }

  it("counts the exceptions of the current ruleset: a proposal held as uncertain under the old one counts without it", () => {
    const s = scope();
    const old = heldUnderOldRuleset(s);
    const before = allCounts(s.db);
    const dry = rerun(s, approval("autonomous"), { dryRun: true });
    expect(allCounts(s.db)).toEqual(before);
    expect(s.logs).toEqual([]);
    expect(dry.held).toEqual({ "mode-hold:due": 1 });
    expect(dry.held_exceptions).toEqual({});
    expect(dry.held_without_exception).toBe(1);
    expect(dry.held_patterns).toEqual({ "due@P": 1 });
    // D489: the held proposal gets a copy with the current classification, outcome review, and no adoption.
    rerun(s, approval("autonomous"));
    expect(s.db.prepare("SELECT version, exceptions, outcome FROM classification WHERE rule_id = ? ORDER BY id").all(old)).toEqual([
      { version: 1, exceptions: '["uncertain"]', outcome: "review" },
      { version: 2, exceptions: "[]", outcome: "review" },
    ]);
    expect(s.db.prepare("SELECT version, status, reason FROM current_version WHERE rule_id = ?").get(old)).toEqual({ version: 2, status: "proposed", reason: "policy-rerun:reclassify" });
    expect(s.db.prepare("SELECT count(*) FROM decision WHERE rule_id = ?").pluck().get(old)).toBe(0);
  });

  it("D489: a held copy is written once; a second run with the same classification writes nothing", () => {
    const s = scope();
    const old = heldUnderOldRuleset(s);
    s.db.prepare("INSERT INTO quote_supported (rule_id, rule_version, source_version, judged_at) VALUES (?, 1, 1, ?)").run(old, NOW.toISOString());
    rerun(s, approval("autonomous"));
    const after = allCounts(s.db);
    rerun(s, approval("autonomous"));
    expect(allCounts(s.db)).toEqual({ ...after, approval_rerun: (after.approval_rerun ?? 0) + 1 });
    // The judge's verdict on the same text goes with the copy, so the trust grounds still read it.
    expect(s.db.prepare("SELECT rule_version, source_version FROM quote_supported WHERE rule_id = ? ORDER BY rule_version").all(old)).toEqual([
      { rule_version: 1, source_version: 1 },
      { rule_version: 2, source_version: 1 },
    ]);
  });

  it("D489: the dry run writes no held copy", () => {
    const s = scope();
    const old = heldUnderOldRuleset(s);
    const before = allCounts(s.db);
    rerun(s, approval("autonomous"), { dryRun: true });
    expect(allCounts(s.db)).toEqual(before);
    expect(s.db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(old)).toBe(1);
  });

  it("D489: a person's dismissed ask keeps the stored classification as the person saw it", () => {
    const s = scope();
    const old = heldUnderOldRuleset(s);
    const asked = openAsk(s.db, { ruleId: old, version: 1, askedBy: "agent:1", kind: "agent", reason: "Brauche die Regel für das Angebot", now: NOW, zone: "Europe/Berlin" });
    if (!asked.ok) throw new Error(JSON.stringify(asked.refusal));
    expect(dismissAsk(s.db, asked.ask.id, "person:anna@example.org", NOW.toISOString())).toBe(true);
    rerun(s, approval("autonomous"));
    expect(s.db.prepare("SELECT count(*) FROM classification WHERE rule_id = ?").pluck().get(old)).toBe(1);
    expect(dismissedByPerson(s.db, old)).toBe(true);
  });

  it("D489, review R1: a quote-support the rejudge lifted stays lifted on the copy, and a second run writes no copy", () => {
    const s = scope();
    const old = heldUnderOldRuleset(s, { exceptions: '["quote-support","uncertain"]' });
    recordRejudge(s.db, { ruleId: old, ruleVersion: 1, sourceVersion: 1, windowFrom: "excerpt", verdict: "supported", at: NOW });
    expect(quoteSupportLifted(s.db, old)).toBe(true);
    rerun(s, approval("autonomous"));
    expect(quoteSupportLifted(s.db, old)).toBe(true);
    expect(s.db.prepare("SELECT version, exceptions FROM classification WHERE rule_id = ? ORDER BY id").all(old)).toEqual([
      { version: 1, exceptions: '["quote-support","uncertain"]' },
      { version: 2, exceptions: "[]" },
    ]);
    // The carried answer is no judge call: the rejudge's daily limit counts it once.
    expect(rejudgedSince(s.db, new Date(NOW.getTime() - 1000))).toBe(1);
    rerun(s, approval("autonomous"));
    expect(s.db.prepare("SELECT version FROM current_version WHERE rule_id = ?").pluck().get(old)).toBe(2);
  });

  it("D489, review R2: the copy keeps the embedding of the same text and its search rows", () => {
    const s = scope();
    const old = heldUnderOldRuleset(s);
    const seq = s.db.prepare("SELECT seq FROM rule WHERE id = ?").pluck().get(old) as number;
    s.db.prepare("INSERT INTO vec_rule (seq, version, model, dims, text_sha256, vector, embedded_at) VALUES (?, 1, 'm', 2, ?, ?, ?)").run(seq, "a".repeat(64), Buffer.alloc(8), NOW.toISOString());
    rerun(s, approval("autonomous"));
    expect(s.db.prepare("SELECT version, model, dims, text_sha256 FROM vec_rule WHERE seq = ?").all(seq)).toEqual([{ version: 2, model: "m", dims: 2, text_sha256: "a".repeat(64) }]);
    expect(s.db.prepare("SELECT count(*) FROM rule_fts WHERE rowid = ?").pluck().get(seq)).toBe(1);
  });

  it("D489, review R4: a proposal held for injection under the old classification is in the default view after the rerun", () => {
    const s = scope();
    const old = heldUnderOldRuleset(s, { exceptions: '["injection"]', patterns: "[]", detector: '["exfiltration@excerpt"]' });
    expect(heldFromDefaultView(s.db, old, 1)).toBe(true);
    rerun(s, approval("autonomous"));
    expect(heldFromDefaultView(s.db, old, 2)).toBe(false);
  });

  it("the counts add up to held, ids and numbers only; the real run counts the same and writes only the held copy of D489", () => {
    const s = scope();
    backlog(s);
    heldUnderOldRuleset(s);
    const dry = rerun(s, approval("autonomous"), { dryRun: true });
    expect(dry.held).toEqual({ "exception:payment": 1, "mode-hold:due": 2 });
    // The payment proposal raises both, and counts under each.
    expect(dry.held_exceptions).toEqual({ payment: 1, uncertain: 1 });
    expect(dry.held_without_exception).toBe(2);
    // One count per held proposal: those held for an exception raise at least that one, the others none.
    const forException = Object.entries(dry.held).filter(([basis]) => basis.startsWith("exception:"));
    expect(total(Object.fromEntries(forException)) + dry.held_without_exception).toBe(total(dry.held));
    for (const [basis, n] of forException) expect(dry.held_exceptions[basis.slice("exception:".length)]).toBeGreaterThanOrEqual(n);
    expect(total(dry.held)).toBe(dry.examined - dry.adopted.length);
    for (const id of Object.keys(dry.held_patterns)) expect(id).toMatch(/^[a-z0-9:@-]+$/i);
    const real = rerun(s, approval("autonomous"));
    expect({ ...dry, run: real.run, dry_run: false }).toEqual(real);
    // Two adoptions and the held copy of the proposal classified under the old ruleset (D489).
    expect(s.db.prepare("SELECT count(*) FROM rule_version WHERE reason = 'policy-rerun:reclassify'").pluck().get()).toBe(3);
  });

  it("every exception of one proposal counts, not only the first", () => {
    const s = scope();
    filed(s, proposal("Zahlungen für Haken gehen auf das bekannte Konto.", PAYMENT), RED);
    const dry = rerun(s, approval("autonomous"), { dryRun: true });
    expect(dry.held).toEqual({ "exception:payment": 1 });
    expect(dry.held_exceptions).toEqual({ payment: 1, uncertain: 1, "quality-gate": 1 });
    expect(dry.held_without_exception).toBe(0);
  });

  it("review R4: a dismissed proposal is held as ask-dismissed and still counts its exceptions, outside the sum of exception bases", () => {
    const s = scope();
    const id = filed(s, proposal("Zahlungen für Haken gehen auf das bekannte Konto.", PAYMENT));
    const asked = openAsk(s.db, { ruleId: id, version: 1, askedBy: "agent:1", kind: "agent", reason: "Brauche die Regel für das Angebot", now: NOW, zone: "Europe/Berlin" });
    if (!asked.ok) throw new Error(JSON.stringify(asked.refusal));
    expect(dismissAsk(s.db, asked.ask.id, "person:anna@example.org", NOW.toISOString())).toBe(true);
    const dry = rerun(s, approval("autonomous"), { dryRun: true });
    expect(dry.held).toEqual({ "ask-dismissed": 1 });
    expect(dry.held_exceptions).toEqual({ payment: 1, uncertain: 1 });
    expect(dry.held_without_exception).toBe(0);
  });
});
