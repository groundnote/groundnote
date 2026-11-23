import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import type { QuoteSupportVerdict } from "../../../src/contracts/extraction.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal, QuoteSupportPort, QuoteSupportRequest } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { rejudgeQuotes, type RejudgeDeps } from "../../../src/decision/policy/quote-rejudge.js";
import { storeAndRefresh } from "../../../src/decision/policy/source-refresh.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import { quoteSupportLifted, REJUDGE_DAILY_LIMIT } from "../../../src/domain/quote-rejudge.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { supportAskCost } from "../../../src/extraction/support.js";
import { jsonLogger } from "../../../src/log.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { NOW, type Stores } from "../../support/db.js";
import { closeAll, kindsPort, kindsScope, SETTINGS } from "../../memory/kinds/fixture.js";

// D470 (#434 part B): the approval rejudge asks the quote-support judge again for the open proposals that carry the kept
// exception `quote-support`, with the window of D467. A `supported` for the current versions lifts the exception; an
// attachment stays held, the live judge goes first, a day holds 500 calls and half the grant's cap is the live judge's.
// Mail, statements and attachment are invented.

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const MAIL = "mail:<abc@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen.";
const SECOND = "Für die Ösen gilt eine Mindestmenge von zehn Stück.";
const LISTED = "Die Preisliste gilt bis Ende März für alle Haken.";
const TRUSTED = "mx.example.org; dmarc=pass header.from=example.org";
const AUTH = { from: "einkauf@example.org", authentication_results: [TRUSTED] };

function mail(text: string): SourceRequest {
  const raw = mailRequest({ text, attachments: [{ filename: "liste.pdf", media_type: "application/pdf", size: 1024, external: "paperless:12", text: LISTED, text_origin: "ocr" }] });
  return SourceRequest.parse({ ...raw, source: { ...(raw.source as object), auth: AUTH } });
}

function scopeWithMail(): Db {
  const db = kindsScope(opened);
  const stored = storeSource(db, mail(`${QUOTE}\n\n${SECOND}`), { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  return db;
}

const CONFIG = ApprovalConfig.parse({ mode: "classified", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });

/** The fixture's extraction grant (`kindsPort`); an agent proposes under another grant (S1). */
const EXTRACTION = "service:extraction";
const BY_EXTRACTION = { by: "extraction", job: "acme-j0001", profile_hash: "p1" } as const;
const BY_AGENT = { by: "agent", grant: "service:1", can_read: true } as const;

function entryProposal(quote: string, statement?: string, origin: EntryProposal["origin"] = BY_EXTRACTION): EntryProposal {
  const body = EntryProposalBody.parse(validFixture("proposals", "fact", EntryProposalBody));
  return {
    scope: "acme",
    // A fact with a key is the same statement by subject, key and value (D437): another value is another statement.
    body: statement === undefined ? body : EntryProposalBody.parse({ ...body, statement, details: { ...(body.details as Record<string, unknown>), value: statement } }),
    source: { id: MAIL, version: 1, quote, timestamp_s: null, link: null },
    origin,
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };
}

/** A statement per quote, so the extraction's proposals of one job are no duplicates; the first keeps the fixture's. */
const STATEMENTS: Readonly<Record<string, string | undefined>> = {
  [SECOND]: "Für Ösen gilt eine Mindestmenge von zehn Stück.",
  [LISTED]: "Die Preisliste für Haken gilt bis Ende März.",
};

/** A proposal the live judge held for `quote-support`; its rule id. */
async function held(db: Db, quote: string, verdict: QuoteSupportVerdict = { support: "unsupported", confidence: 0.9 }, origin: EntryProposal["origin"] = BY_EXTRACTION): Promise<string> {
  const port = kindsPort({ db, judge: { judge: () => Promise.resolve(verdict) }, approval: CONFIG });
  const waiting = await port.propose(entryProposal(quote, STATEMENTS[quote], origin));
  if (waiting.outcome !== "waiting") throw new Error(waiting.outcome);
  expect(await port.settle(waiting.ref, 0)).toMatchObject({ outcome: "created", status: "proposed", exception: "quote-support" });
  return db.prepare("SELECT rule_id FROM current_version ORDER BY rule_id DESC LIMIT 1").pluck().get() as string;
}

interface Judge extends QuoteSupportPort {
  asked: QuoteSupportRequest[];
}

function judgeOf(verdict: QuoteSupportVerdict): Judge {
  const asked: QuoteSupportRequest[] = [];
  return {
    asked,
    judge: (request) => {
      asked.push(request);
      return Promise.resolve(verdict);
    },
  };
}

const SUPPORTED = { support: "supported", confidence: 0.8 } as const;

function deps(judge: QuoteSupportPort, over: Partial<RejudgeDeps> = {}): RejudgeDeps {
  return {
    approval: CONFIG,
    judge,
    supportOn: () => true,
    budgetShare: () => 0.1,
    askCost: (window, statement) => supportAskCost("jev-1.14.0", window, statement),
    extractionGrant: EXTRACTION,
    now: () => NOW,
    ...over,
  };
}

const count = (db: Db, table: string): number => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

function rerun(db: Db) {
  return rerunApproval(db, "acme", { now: NOW, search: SETTINGS, approval: CONFIG, feeders: [], release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW), absorb: absorbCorroborating }, { after: 0, dryRun: false, startedBy: "ops" });
}

describe("the approval rejudge (D470)", () => {
  it("a supported answer for the current versions lifts quote-support; the rejudge adopts nothing and writes no ground", async () => {
    const db = scopeWithMail();
    const rule = await held(db, QUOTE);
    const judge = judgeOf(SUPPORTED);
    const answer = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false });
    expect(answer).toMatchObject({ examined: 1, judged: 1, halted: null, held: {}, windows: { context: 1, quote: 0, attachment: 0 }, judged_today: 1, next_after: null });
    expect(answer.supported).toEqual([`rule/${rule}@1`]);
    // The window of D467: the whole mail as context, not the quote alone.
    expect(judge.asked).toHaveLength(1);
    expect(judge.asked[0]).toMatchObject({ from: "excerpt", scope: "acme" });
    const asked = judge.asked[0];
    expect(asked !== undefined && asked.from !== "attachment" ? asked.window : "").toContain(SECOND);
    expect(answer.estimate.calls).toBe(1);
    expect(answer.estimate.usd).toBeCloseTo(answer.estimate.input_tokens * 42e-9, 12);
    expect(quoteSupportLifted(db, rule)).toBe(true);
    expect(count(db, "quote_supported") + count(db, "decision")).toBe(0);
    expect(db.prepare("SELECT halted, examined, judged, supported FROM quote_rejudge_run").all()).toEqual([{ halted: null, examined: 1, judged: 1, supported: 1 }]);
    // Only now does a later rerun read the proposal without the exception.
    const after = rerun(db);
    expect(after.held_exceptions["quote-support"]).toBeUndefined();
    expect(after.held["exception:quote-support"]).toBeUndefined();
    // A second run finds nothing left to ask.
    expect(await rejudgeQuotes(db, "acme", deps(judgeOf(SUPPORTED)), { after: 0, dryRun: false })).toMatchObject({ examined: 0, judged: 0 });
  });

  it("an answer other than supported keeps the exception and is stored per source version", async () => {
    const db = scopeWithMail();
    const rule = await held(db, QUOTE);
    const answer = await rejudgeQuotes(db, "acme", deps(judgeOf({ support: "partial", confidence: 0.4 })), { after: 0, dryRun: false });
    expect(answer).toMatchObject({ examined: 1, judged: 1, supported: [], held: { partial: 1 } });
    expect(quoteSupportLifted(db, rule)).toBe(false);
    expect(db.prepare("SELECT rule_id, rule_version, source_version, window_from, verdict FROM quote_rejudge").all()).toEqual([{ rule_id: rule, rule_version: 1, source_version: 1, window_from: "excerpt", verdict: "partial" }]);
    expect(rerun(db).held["exception:quote-support"]).toBe(1);
  });

  it("a dry run calls no judge and stores nothing; it names the windows and what their asks would cost", async () => {
    const db = scopeWithMail();
    await held(db, QUOTE);
    await held(db, LISTED, { support: "not-judged", reason: "attachment" });
    const judge: QuoteSupportPort = { judge: () => Promise.reject(new Error("the dry run must not ask")) };
    const answer = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: true });
    expect(answer).toMatchObject({ run: null, dry_run: true, examined: 2, judged: 0, supported: [], held: { attachment: 1 }, windows: { context: 1, quote: 0, attachment: 1 }, halted: null });
    expect(answer.estimate.calls).toBe(1);
    expect(answer.estimate.input_tokens).toBeGreaterThan(0);
    expect(answer.estimate.usd).toBeCloseTo(answer.estimate.input_tokens * 42e-9, 12);
    expect(count(db, "quote_rejudge") + count(db, "quote_rejudge_run")).toBe(0);
  });

  it("an attachment quote is never judged and stays held (D414)", async () => {
    const db = scopeWithMail();
    const rule = await held(db, LISTED, { support: "not-judged", reason: "attachment" });
    const judge = judgeOf(SUPPORTED);
    const answer = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false });
    expect(answer).toMatchObject({ examined: 1, judged: 0, held: { attachment: 1 }, windows: { attachment: 1 }, halted: null });
    expect(judge.asked).toEqual([]);
    expect(quoteSupportLifted(db, rule)).toBe(false);
    expect(count(db, "quote_rejudge")).toBe(0);
  });

  it("a new source version makes an earlier supported answer ineffective", async () => {
    const db = scopeWithMail();
    const rule = await held(db, QUOTE);
    await rejudgeQuotes(db, "acme", deps(judgeOf(SUPPORTED)), { after: 0, dryRun: false });
    expect(quoteSupportLifted(db, rule)).toBe(true);
    const stored = storeAndRefresh(db, mail(`${QUOTE}\n\n${SECOND}\nNachtrag: gilt auch für die Ösen.`), { feeder: "service:1", now: NOW, search: SETTINGS, approval: CONFIG, release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW) });
    if (!stored.ok) throw new Error(stored.conflict);
    expect(quoteSupportLifted(db, rule)).toBe(false);
    expect(db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(rule)).toBe("proposed");
    expect(count(db, "decision")).toBe(0);
    // The rejudge asks again for the new version.
    const again = await rejudgeQuotes(db, "acme", deps(judgeOf(SUPPORTED)), { after: 0, dryRun: false });
    expect(again).toMatchObject({ examined: 1, judged: 1, supported: [`rule/${rule}@1`] });
    expect(db.prepare("SELECT source_version FROM quote_rejudge ORDER BY seq").pluck().all()).toEqual([1, 2]);
  });
});

describe("the rejudge's budget and the live judge's precedence (D470, E-037 option A)", () => {
  it(`halts at ${String(REJUDGE_DAILY_LIMIT)} judge calls of the scope in the UTC day, before a call`, async () => {
    const db = scopeWithMail();
    const first = await held(db, QUOTE);
    const second = await held(db, SECOND);
    // `failed` answers are asked again (S2), so they may stand many times for one pair; each counts as a call.
    const insert = db.prepare("INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at) VALUES (?, 1, 1, 'excerpt', 'failed', ?)");
    for (let i = 0; i < REJUDGE_DAILY_LIMIT - 2; i += 1) insert.run(first, NOW.toISOString());
    // A call of the day before does not count.
    insert.run(first, new Date(NOW.getTime() - 86_400_000).toISOString());
    // The dry run caps its estimate at the 2 calls the day has left and names nothing else (R6).
    expect(await rejudgeQuotes(db, "acme", deps(judgeOf(SUPPORTED)), { after: 0, dryRun: true })).toMatchObject({ examined: 2, estimate: { calls: 2 }, halted: null });
    insert.run(first, NOW.toISOString());
    // One call left: the dry run counts one ask and names the halt the real run meets at the second (R6).
    expect(await rejudgeQuotes(db, "acme", deps(judgeOf(SUPPORTED)), { after: 0, dryRun: true })).toMatchObject({ examined: 2, estimate: { calls: 1 }, halted: "daily-limit" });
    const judge = judgeOf({ support: "unsupported", confidence: 0.9 });
    const run = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false });
    expect(run).toMatchObject({ examined: 1, judged: 1, judged_today: REJUDGE_DAILY_LIMIT, halted: "daily-limit", skipped: 1 });
    expect(judge.asked).toHaveLength(1);
    const firstSeq = db.prepare("SELECT seq FROM rule WHERE id = ?").pluck().get(first) as number;
    expect(run.next_after).toBe(firstSeq);
    expect(quoteSupportLifted(db, second)).toBe(false);
    expect(db.prepare("SELECT halted FROM quote_rejudge_run ORDER BY id").pluck().all()).toEqual(["daily-limit"]);
    // Nothing is left for the day: the dry run counts no ask.
    expect(await rejudgeQuotes(db, "acme", deps(judge), { after: firstSeq, dryRun: true })).toMatchObject({ examined: 1, estimate: { calls: 0 }, halted: "daily-limit" });
  });

  it("halts once the grant service:quote-support has spent half its monthly cap", async () => {
    const db = scopeWithMail();
    await held(db, QUOTE);
    const judge = judgeOf(SUPPORTED);
    expect(await rejudgeQuotes(db, "acme", deps(judge, { budgetShare: () => 0.5 }), { after: 0, dryRun: false })).toMatchObject({ judged: 0, halted: "budget-half", budget_share: 0.5 });
    expect(judge.asked).toEqual([]);
    expect(await rejudgeQuotes(db, "acme", deps(judge, { budgetShare: () => 0.49 }), { after: 0, dryRun: false })).toMatchObject({ judged: 1, halted: null });
  });

  it("the live judge goes first: a proposal waiting for it halts the rejudge before its call", async () => {
    const db = scopeWithMail();
    await held(db, QUOTE);
    const port = kindsPort({ db, judge: judgeOf(SUPPORTED), approval: CONFIG });
    const waiting = await port.propose(entryProposal(SECOND, "Für Ösen gilt eine Mindestmenge."));
    expect(waiting.outcome).toBe("waiting");
    const judge = judgeOf(SUPPORTED);
    const answer = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false });
    expect(answer).toMatchObject({ examined: 0, judged: 0, halted: "judge-pending" });
    expect(judge.asked).toEqual([]);
  });

  it("a cap the judge's stage refuses halts with budget and stores no answer; a use switched off halts with support-off", async () => {
    const db = scopeWithMail();
    const rule = await held(db, QUOTE);
    const refused = await rejudgeQuotes(db, "acme", deps(judgeOf({ support: "not-judged", reason: "budget" })), { after: 0, dryRun: false });
    expect(refused).toMatchObject({ judged: 0, halted: "budget", held: { budget: 1 } });
    expect(count(db, "quote_rejudge")).toBe(0);
    const judge = judgeOf(SUPPORTED);
    expect(await rejudgeQuotes(db, "acme", deps(judge, { supportOn: () => false }), { after: 0, dryRun: false })).toMatchObject({ examined: 0, halted: "support-off", skipped: 1 });
    expect(judge.asked).toEqual([]);
    expect(quoteSupportLifted(db, rule)).toBe(false);
  });
});

describe("quote_rejudge and quote_rejudge_run are append-only (D470)", () => {
  it("refuses UPDATE and DELETE and an answer outside the enum", async () => {
    const db = scopeWithMail();
    const rule = await held(db, QUOTE);
    await rejudgeQuotes(db, "acme", deps(judgeOf({ support: "unsupported", confidence: 0.9 })), { after: 0, dryRun: false });
    expect(() => db.prepare("UPDATE quote_rejudge SET verdict = 'supported'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM quote_rejudge").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE quote_rejudge_run SET halted = NULL").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM quote_rejudge_run").run()).toThrow(/append-only/);
    expect(() => db.prepare("INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at) VALUES (?, 1, 1, 'excerpt', 'maybe', ?)").run(rule, NOW.toISOString())).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at) VALUES (?, 1, 1, 'attachment', 'supported', ?)").run(rule, NOW.toISOString())).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at) VALUES ('acme-9999', 1, 1, 'excerpt', 'supported', ?)").run(NOW.toISOString())).toThrow(/FOREIGN KEY/);
    // S2: one final answer per rule and source version; `failed` may stand beside it.
    expect(() => db.prepare("INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at) VALUES (?, 1, 1, 'excerpt', 'supported', ?)").run(rule, NOW.toISOString())).toThrow(/UNIQUE/);
    db.prepare("INSERT INTO quote_rejudge (rule_id, rule_version, source_version, window_from, verdict, judged_at) VALUES (?, 1, 1, 'excerpt', 'failed', ?)").run(rule, NOW.toISOString());
    expect(db.prepare("SELECT verdict FROM quote_rejudge ORDER BY seq").pluck().all()).toEqual(["unsupported", "failed"]);
  });
});

describe("what the rejudge never asks for (D470, review of #443)", () => {
  it("S1: a proposal of an agent is never asked again, only counted; the extraction's is", async () => {
    const db = scopeWithMail();
    await held(db, QUOTE, undefined, BY_AGENT);
    const own = await held(db, SECOND);
    const judge = judgeOf(SUPPORTED);
    const dry = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: true });
    expect(dry).toMatchObject({ examined: 1, skipped_not_extraction: 1 });
    const answer = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false });
    expect(answer).toMatchObject({ examined: 1, judged: 1, skipped_not_extraction: 1, supported: [`rule/${own}@1`] });
    expect(judge.asked.map((request) => request.statement)).toHaveLength(1);
    expect(db.prepare("SELECT DISTINCT rule_id FROM quote_rejudge").pluck().all()).toEqual([own]);
  });

  it("S2: one final answer per rule and source version; only failed is asked again", async () => {
    const db = scopeWithMail();
    const rule = await held(db, QUOTE);
    expect(await rejudgeQuotes(db, "acme", deps(judgeOf({ support: "not-judged", reason: "failed" })), { after: 0, dryRun: false })).toMatchObject({ judged: 1, held: { failed: 1 } });
    expect(await rejudgeQuotes(db, "acme", deps(judgeOf({ support: "unsupported", confidence: 0.9 })), { after: 0, dryRun: false })).toMatchObject({ judged: 1, held: { unsupported: 1 } });
    const judge = judgeOf(SUPPORTED);
    expect(await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false })).toMatchObject({ examined: 0, judged: 0 });
    expect(judge.asked).toEqual([]);
    expect(quoteSupportLifted(db, rule)).toBe(false);
    expect(db.prepare("SELECT verdict FROM quote_rejudge ORDER BY seq").pluck().all()).toEqual(["failed", "unsupported"]);
  });

  it("R1: a proposal erased while the judge answers an earlier one is not sent to the judge", async () => {
    const db = scopeWithMail();
    const first = await held(db, QUOTE);
    const second = await held(db, SECOND);
    const asked: QuoteSupportRequest[] = [];
    const judge: QuoteSupportPort = {
      judge: (request) => {
        asked.push(request);
        if (asked.length === 1) {
          db.prepare("INSERT INTO redaction (seq, id, target, category, decided_by, decided_by_identity, redacted_at) VALUES (1, 'acme-t0001', ?, 'erasure-request', 'person:1', 'anna@example.org', ?)").run(`rule/${second}`, NOW.toISOString());
        }
        return Promise.resolve(SUPPORTED);
      },
    };
    const answer = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false });
    expect(asked).toHaveLength(1);
    expect(answer).toMatchObject({ examined: 2, judged: 1, left_selection: 1, supported: [`rule/${first}@1`] });
    expect(db.prepare("SELECT rule_id FROM quote_rejudge").pluck().all()).toEqual([first]);
  });

  it("R5: a source version that comes in while the judge answers leaves the exception in place", async () => {
    const db = scopeWithMail();
    const rule = await held(db, QUOTE);
    const judge: QuoteSupportPort = {
      judge: () => {
        const stored = storeAndRefresh(db, mail(`${QUOTE}\n\n${SECOND}\nNachtrag: gilt auch für die Ösen.`), { feeder: "service:1", now: NOW, search: SETTINGS, approval: CONFIG, release: undefined, agentEmails: new Set<string>(), log: jsonLogger(() => undefined, () => NOW) });
        if (!stored.ok) throw new Error(stored.conflict);
        return Promise.resolve(SUPPORTED);
      },
    };
    const answer = await rejudgeQuotes(db, "acme", deps(judge), { after: 0, dryRun: false });
    expect(answer).toMatchObject({ judged: 1, supported: [], held: { "version-changed": 1 } });
    expect(db.prepare("SELECT source_version, verdict FROM quote_rejudge").all()).toEqual([{ source_version: 1, verdict: "supported" }]);
    expect(quoteSupportLifted(db, rule)).toBe(false);
  });
});
