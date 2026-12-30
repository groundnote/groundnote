import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { rulePage } from "../../../src/approval/queries.js";
import { classificationSection } from "../../../src/approval/policy-views.js";
import { rulePageView, type Viewer } from "../../../src/approval/views.js";
import { FakeQuoteSupportPort } from "../../../src/contracts/fakes/index.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal, ProposalResult, QualityGatePort } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { decide } from "../../../src/decision/decide.js";
import { rerunApproval } from "../../../src/decision/policy/approval-rerun.js";
import { classifyRow } from "../../../src/decision/policy/trust-refresh.js";
import { attestStandingDiscard, standingCallDiscarder } from "../../../src/decision/standing-discard.js";
import { absorbCorroborating } from "../../../src/domain/kinds/proposal-port.js";
import type { StoredRow } from "../../../src/domain/kinds/stored-request.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import { scopeFacts } from "../../../src/quality/facts.js";
import { DEFAULT_OPTIONS } from "../../../src/search/lexical/options.js";
import { mailRequest } from "../../domain/sources-fixtures.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { addRule } from "../../search/support.js";
import { NOW, type Stores } from "../../support/db.js";
import { DECIDE_STRUCTURE } from "../identity/support.js";
import { closeAll, intakeContext, kindsPort, kindsScope, SETTINGS } from "./fixture.js";

/*
 * S17 of D502: a statement one of whose relations fell away for its kind (D501) is never adopted without a person, since
 * nothing else tells it from the same words about another customer. Everything here is invented.
 */

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

const MAIL = "mail:<abc@example.org>";
const OTHER = "mail:<def@example.org>";
const QUOTE = "Die schwarzen Haken werden ab sofort einzeln verpackt geliefert.";
/** Another line of both mails, without a word in common: a quote counts in the search for duplicates too. */
const LINE = "Montags kommt Karton vom Lager Nord.";
const STATEMENT = "Schwarze Haken werden einzeln verpackt geliefert.";
const AUTONOMOUS = ApprovalConfig.parse({ mode: "autonomous", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });
const MANUAL = ApprovalConfig.parse({ ...AUTONOMOUS, mode: "manual" });
const VIEWER: Viewer = { identity: "anna@example.org", csrf: "invented-csrf", canSignOut: false, canRedact: () => false, zone: "Europe/Berlin", today: "2026-11-05", grantLabel: (id) => id };

/** A scope with two internal, authenticated mails, which the autonomous mode adopts from. */
function scope(): Db {
  const db = kindsScope(opened);
  for (const id of [MAIL, OTHER]) {
    const raw = mailRequest({ text: `${QUOTE}\n${LINE}`, attachments: [] });
    const auth = { from: "einkauf@example.org", authentication_results: ["mx.example.org; dmarc=pass header.from=example.org"] };
    const stored = storeSource(db, SourceRequest.parse({ ...raw, source: { ...(raw.source as object), id, thread: id, auth } }), { feeder: "service:1", now: NOW });
    if (!stored.ok) throw new Error(stored.conflict);
  }
  return db;
}

function note(dropped: number, more: { source?: string; quote?: string; body?: Record<string, unknown> } = {}): EntryProposal {
  return {
    scope: "acme",
    body: EntryProposalBody.parse({ ...validFixture("proposals", "note", EntryProposalBody), statement: STATEMENT, relations: [], keywords: ["haken"], supersedes: null, ...more.body }),
    source: { id: more.source ?? MAIL, version: 1, quote: more.quote ?? QUOTE, timestamp_s: null, link: null },
    origin: { by: "extraction", job: "acme-j0001", profile_hash: "p1" },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
    ...(dropped === 0 ? {} : { relations_dropped: dropped }),
  };
}

const idOf = (result: ProposalResult): string => {
  if (!("ref" in result)) throw new Error(JSON.stringify(result));
  return result.ref.replace(/^rule\//u, "").replace(/@\d+$/u, "");
};
const statusOf = (db: Db, id: string): unknown => db.prepare("SELECT status FROM current_version WHERE rule_id = ?").pluck().get(id);
const classified = (db: Db, id: string): { exceptions: string[]; patterns: string[] } => {
  const row = db.prepare("SELECT exceptions, patterns FROM classification WHERE rule_id = ? ORDER BY id DESC").get(id) as { exceptions: string; patterns: string };
  return { exceptions: JSON.parse(row.exceptions) as string[], patterns: JSON.parse(row.patterns) as string[] };
};
const confirm = (db: Db, id: string): void => {
  const done = decide(db, id, { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE });
  if (!done.ok) throw new Error(done.error.code);
};
const port = (db: Db, approval = AUTONOMOUS, supportOn = false): ReturnType<typeof kindsPort> => kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn, approval });

describe("a statement with a relation left out goes to a person (S17)", () => {
  it("is held as uncertain with the count, where the same statement without one is adopted", async () => {
    const whole = scope();
    expect(await port(whole).propose(note(0))).toMatchObject({ outcome: "created", status: "confirmed", exception: null });
    const db = scope();
    const result = await port(db).propose(note(2));
    expect(result).toMatchObject({ outcome: "created", status: "proposed", exception: "uncertain" });
    expect(classified(db, idOf(result))).toEqual({ exceptions: ["uncertain"], patterns: ["relations-dropped:2"] });
  });

  it("does not wait for the judge, whose `supported` would leave nothing that names the count", async () => {
    const db = scope();
    const judge = new FakeQuoteSupportPort();
    const judged = kindsPort({ db, judge, supportOn: true, approval: AUTONOMOUS });
    expect(await judged.propose(note(0, { source: OTHER, quote: LINE, body: { statement: "Karton kommt montags vom Lager Nord.", keywords: ["lager"] } }))).toMatchObject({ outcome: "waiting" });
    const result = await judged.propose(note(1));
    expect(result).toMatchObject({ outcome: "created", status: "proposed", exception: "uncertain" });
    expect(db.prepare("SELECT count(*) FROM proposal_wait WHERE rule_id = ?").pluck().get(idOf(result))).toBe(0);
    expect(judge.requests).toEqual([]);
  });

  it("keeps the count beside the doubt of a classification that failed", async () => {
    const db = scope();
    const gate: QualityGatePort = {
      isBlocked: () => {
        throw new Error("gate unreadable");
      },
      adoptionPaused: () => false,
      proactivePaused: () => false,
      red: () => [],
    };
    const result = await kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, approval: AUTONOMOUS, gate }).propose(note(1));
    expect(classified(db, idOf(result))).toEqual({ exceptions: ["uncertain"], patterns: ["classifier-error", "relations-dropped:1"] });
  });

  it("stays with a person when the approval rerun or a follow-up classifies it again", async () => {
    const db = scope();
    const manual = port(db, MANUAL);
    const whole = idOf(await manual.propose(note(0, { source: OTHER, quote: LINE, body: { statement: "Karton kommt montags vom Lager Nord.", keywords: ["lager"] } })));
    const cut = idOf(await manual.propose(note(3)));
    const { now, search, approval, feeders, release, agentEmails, log } = intakeContext("service:policy", true, AUTONOMOUS);
    const context = { now, search, approval, feeders, release, agentEmails, log, absorb: absorbCorroborating };
    const row = db.prepare("SELECT * FROM current_version WHERE rule_id = ?").get(cut) as StoredRow;
    expect(classifyRow(db, "acme", row, context, [])).toMatchObject({ exceptions: ["uncertain"], patterns: ["relations-dropped:3"] });
    const answer = rerunApproval(db, "acme", context, { after: 0, dryRun: false, startedBy: "ops" });
    expect(answer).toMatchObject({ held: { "exception:uncertain": 1 }, held_patterns: { "relations-dropped:3": 1 } });
    expect([statusOf(db, whole), statusOf(db, cut)]).toEqual(["confirmed", "proposed"]);
  });
});

describe("the same words are not the same statement once a relation is left out (S17)", () => {
  it("a confirmed rule of the same customer and a shared keyword: without its relation the new statement shows no conflict, so a person decides", async () => {
    const customer = { kind: "customer", name: "Acme", ref: "entity/acme-e0100" };
    const against = async (relations: unknown[], dropped: number): Promise<{ result: ProposalResult; found: { exceptions: string[]; patterns: string[] } }> => {
      const db = scope();
      addRule(db, { status: "confirmed", statement: "Acme bekommt alles lose im Karton.", keywords: ["haken"], relations: [customer], sourceId: OTHER, quote: LINE, timestampS: null });
      const result = await port(db).propose(note(dropped, { body: { kind: "rule", relations } }));
      return { result, found: classified(db, idOf(result)) };
    };
    expect((await against([customer], 0)).found).toEqual({ exceptions: ["contradiction"], patterns: ["contra-overlap"] });
    expect((await against([], 0)).result).toMatchObject({ status: "confirmed" });
    const { result, found } = await against([], 1);
    expect(result).toMatchObject({ outcome: "created", status: "proposed", exception: "uncertain" });
    expect(found).toEqual({ exceptions: ["uncertain"], patterns: ["relations-dropped:1"] });
  });

  it.each([["the new statement", 0, 1], ["the confirmed rule", 1, 0], ["both", 1, 1]] as const)("does not corroborate another source's rule where %s lost one", async (_, first, second) => {
    const db = scope();
    const filing = port(db, MANUAL);
    confirm(db, idOf(await filing.propose(note(first))));
    expect(await filing.propose(note(second, { source: OTHER }))).toMatchObject({ outcome: "created", status: "proposed" });
    expect(db.prepare("SELECT count(*) FROM link WHERE type = 'corroborates'").pluck().get()).toBe(0);
  });

  it.each([["the new statement", 0, 1], ["the filed one", 1, 0], ["both", 1, 1]] as const)("files a second quote of the same source on its own where %s lost one", async (_, first, second) => {
    const db = scope();
    const filing = port(db, MANUAL);
    const one = idOf(await filing.propose(note(first)));
    const again = await filing.propose({ ...note(second), source: { ...note(second).source, quote: "schwarzen Haken werden ab sofort einzeln verpackt" } });
    expect(again).toMatchObject({ outcome: "created" });
    expect(idOf(again)).not.toBe(one);
    expect(scopeFacts(db, "service:extraction").repeats().same_source).toEqual({ numerator: 0, denominator: 2 });
  });

  it("the standing discard policy drops no statement as the repeat of one that lost a relation", async () => {
    const discard = standingCallDiscarder({ lexical: DEFAULT_OPTIONS, approval: MANUAL, attesterActive: () => true });
    const run = async (dropped: number): Promise<ProposalResult> => {
      const db = scope();
      confirm(db, idOf(await port(db, MANUAL).propose(note(dropped))));
      const attested = attestStandingDiscard(db, "acme", { grantId: "person:1", identity: "anna@example.org", agentEmails: new Set(), via: "cli" }, { scope: "acme", hits: ["duplicate"] }, { now: NOW, decides: () => true });
      if (!attested.ok) throw new Error(attested.error.code);
      // An agent's proposal: the extraction's would corroborate the confirmed rule instead.
      const agent: EntryProposal = { ...note(0, { source: OTHER }), origin: { by: "agent", grant: "grant-1", can_read: true } };
      return kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, approval: MANUAL, discard }).propose(agent);
    };
    expect(await run(0)).toMatchObject({ status: "rejected" });
    expect(await run(1)).toMatchObject({ status: "proposed", exception: "contradiction" });
  });
});

describe("the approval page names the number, never the kind (S17)", () => {
  const page = async (db: Db, id: string): Promise<string> => {
    const read = rulePage(db, "acme", id, SETTINGS, NOW);
    if (read === undefined) throw new Error("no page");
    return String(await rulePageView(VIEWER, read, null, undefined, classificationSection(read.classification, VIEWER.zone)));
  };

  it("beside the decision, in the singular and the plural, and only where one fell away", async () => {
    for (const [dropped, text] of [[1, "1 relation was left out: its kind is not among the configured relation kinds."], [2, "2 relations were left out: their kinds are not among the configured relation kinds."]] as const) {
      const db = scope();
      const shown = await page(db, idOf(await port(db).propose(note(dropped))));
      expect(shown).toContain(text);
      expect(shown.indexOf(text)).toBeLessThan(shown.indexOf("Confirm rule</button>"));
    }
    const db = scope();
    expect(await page(db, idOf(await port(db, MANUAL).propose(note(0))))).not.toContain("left out");
  });
});
