import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { FakeQuoteSupportPort } from "../../../src/contracts/fakes/index.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { decide, writeEntryState } from "../../../src/decision/decide.js";
import { expireProposals } from "../../../src/decision/policy/expire.js";
import { DECIDE_STRUCTURE } from "../identity/support.js";
import { normaliseWording, statementKey } from "../../../src/domain/kinds/same-statement.js";
import { scopeFacts } from "../../../src/quality/facts.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { rulePage } from "../../../src/approval/queries.js";
import { insert, jamieSource, NOW, type Stores } from "../../support/db.js";
import { closeAll, kindsPort, kindsScope, SETTINGS } from "./fixture.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

/** Three invented mails of "Beispiel Energie GmbH"; each says the same thing twice in other words of its text. */
const MAILS = [
  ["mail:energie-1", "Ihr Abschlag wird per Lastschrift eingezogen.", "Wie gewohnt gilt: Ihr Abschlag wird per Lastschrift eingezogen"],
  ["mail:energie-2", "Ihre Kundennummer lautet 4711-0815.", "Zur Erinnerung: Ihre Kundennummer lautet 4711-0815"],
  ["mail:energie-3", "Die Kündigungsfrist beträgt einen Monat.", "Bitte beachten Sie: Die Kündigungsfrist beträgt einen Monat"],
] as const;

function seedMail(db: Db, id: string, texts: readonly string[]): void {
  // A mail's stored text is its excerpt; the quote check reads nothing else (src/domain/quote-check.ts).
  insert(db, "source", jamieSource({ id, kind: "mail", title: "Ihre Abrechnung", sender: "service@beispiel-energie.example", excerpt: texts.join("\n\n") }));
}

function note(sourceId: string, quote: string, statement: string, by: "extraction" | "agent" = "extraction"): EntryProposal {
  return {
    scope: "acme",
    body: { ...validFixture("proposals", "note", EntryProposalBody), statement, supersedes: null },
    source: { id: sourceId, version: 1, quote, timestamp_s: null, link: null },
    origin: by === "extraction" ? { by: "extraction", job: "acme-j0001", profile_hash: "p1" } : { by: "agent", grant: "grant-1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };
}

function setup(): { db: Db; port: ReturnType<typeof kindsPort>; logs: string[] } {
  const db = kindsScope(opened);
  for (const [id, first, second] of MAILS) seedMail(db, id, [first, second]);
  const logs: string[] = [];
  return { db, logs, port: kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, logs }) };
}

describe("statementKey (D437)", () => {
  const body = { relations: [], details: null, expires_on: null };
  it("normalises wording but keeps numbers", () => {
    expect(normaliseWording(" Ihr  Abschlag „wird“ eingezogen. ")).toBe('ihr abschlag "wird" eingezogen');
    expect(statementKey("note", { ...body, statement: "Kundennummer 4711." })).toBe(statementKey("note", { ...body, statement: "kundennummer 4711" }));
    expect(statementKey("note", { ...body, statement: "Kundennummer 4711" })).not.toBe(statementKey("note", { ...body, statement: "Kundennummer 4712" }));
  });
  it("answers null when a key field of the kind is missing", () => {
    expect(statementKey("commitment", { ...body, statement: "Zahlung bis Freitag" })).toBeNull();
  });
});

describe("KindsProposalPort: the same statement from the same source (D437)", () => {
  it("refuses a further quote its source does not hold and counts it nowhere (S15)", async () => {
    const { db, port } = setup();
    const [id, first] = MAILS[0];
    const head = await port.propose(note(id, first, "Der Abschlag wird per Lastschrift eingezogen."));
    if (head.outcome !== "created") throw new Error("head expected");
    const invented = await port.propose(note(id, "Der Abschlag wird ab sofort per Lastschrift eingezogen", "Der Abschlag wird per Lastschrift eingezogen."));
    expect(invented).toMatchObject({ outcome: "refused", code: "quote-not-found" });
    expect(db.prepare("SELECT count(*) FROM proposal_key WHERE source_id = ?").pluck().get(id)).toBe(1);
    const ruleId = head.ref.replace(/^rule\//u, "").replace(/@\d+$/u, "");
    expect(rulePage(db, "acme", ruleId, SETTINGS, NOW)?.furtherEvidence).toBe(0);
  });

  it("files no second proposal and keeps the new quote as evidence of the head", async () => {
    const { db, port, logs } = setup();
    const [id, first, second] = MAILS[0];
    const head = await port.propose(note(id, first, "Der Abschlag wird per Lastschrift eingezogen."));
    expect(head).toMatchObject({ outcome: "created" });
    const again = await port.propose(note(id, second, "der Abschlag wird per Lastschrift eingezogen"));
    expect(again).toEqual({ outcome: "duplicate", ref: head.outcome === "created" ? head.ref : "", match: "statement" });
    expect(db.prepare("SELECT count(*) FROM proposal_key WHERE source_id = ?").pluck().get(id)).toBe(2);
    const lines = logs.filter((line) => line.includes('"proposal-same-statement"'));
    expect(lines).toHaveLength(1);
    // The source id of a mail is its Message-ID, which the sender chooses (D119): ref and job only.
    expect(lines[0]).toContain('"job":"acme-j0001"');
    expect(lines[0]).toContain(head.outcome === "created" ? head.ref : "");
    expect(logs.join("\n")).not.toContain("energie-1");
    expect(logs.join("\n")).not.toContain("Lastschrift");
    expect(await port.propose(note(id, second, "Der Abschlag wird per Lastschrift eingezogen."))).toMatchObject({ outcome: "duplicate" });
    expect(await port.propose(note(id, second, "Der Abschlag wird per Lastschrift eingezogen."))).not.toHaveProperty("match");
  });

  it("shows the further evidence on the approval page of the head", async () => {
    const { db, port } = setup();
    const [id, first, second] = MAILS[0];
    const head = await port.propose(note(id, first, "Der Abschlag wird per Lastschrift eingezogen."));
    if (head.outcome !== "created") throw new Error(head.outcome);
    const ruleId = head.ref.replace(/^rule\//, "").replace(/@\d+$/, "");
    expect(rulePage(db, "acme", ruleId, SETTINGS, NOW)?.furtherEvidence).toBe(0);
    await port.propose(note(id, second, "Der Abschlag wird per Lastschrift eingezogen."));
    expect(rulePage(db, "acme", ruleId, SETTINGS, NOW)?.furtherEvidence).toBe(1);
  });

  it("never matches a head in another scope", async () => {
    const one = setup();
    const other = setup();
    const [id, first, second] = MAILS[1];
    await one.port.propose(note(id, first, "Die Kundennummer lautet 4711-0815."));
    expect(await other.port.propose(note(id, second, "Die Kundennummer lautet 4711-0815."))).toMatchObject({ outcome: "created" });
  });

  it("keeps the same statement of another speaker of the source as a proposal of its own", async () => {
    const { port } = setup();
    const [id, first, second] = MAILS[0];
    const spoken = (quote: string, speaker: string): EntryProposal => {
      const p = note(id, quote, "Der Abschlag wird per Lastschrift eingezogen.");
      return { ...p, body: { ...p.body, speaker } };
    };
    const head = await port.propose(spoken(first, "Sprecher 1"));
    expect(head).toMatchObject({ outcome: "created" });
    // A transcript is untrusted: a second speaker repeating a claim is no evidence that the first one made it.
    expect(await port.propose(spoken(second, "Sprecher 2"))).toMatchObject({ outcome: "created" });
    expect(await port.propose(spoken("Wie gewohnt gilt: Ihr Abschlag wird per Lastschrift", "Sprecher 1"))).toEqual({ outcome: "duplicate", ref: head.outcome === "created" ? head.ref : "", match: "statement" });
  });

  it("matches the same statement of an attachment, whose speaker is null", async () => {
    const { port } = setup();
    const [id, first, second] = MAILS[0];
    const unspoken = (quote: string): EntryProposal => {
      const p = note(id, quote, "Der Abschlag wird per Lastschrift eingezogen.");
      return { ...p, body: { ...p.body, speaker: null } };
    };
    const head = await port.propose(unspoken(first));
    expect(head).toMatchObject({ outcome: "created" });
    expect(await port.propose(unspoken(second))).toEqual({ outcome: "duplicate", ref: head.outcome === "created" ? head.ref : "", match: "statement" });
  });

  it("files an agent's proposal of the same statement (D351)", async () => {
    const { port } = setup();
    const [id, first, second] = MAILS[2];
    await port.propose(note(id, first, "Die Kündigungsfrist beträgt einen Monat."));
    expect(await port.propose(note(id, second, "Die Kündigungsfrist beträgt einen Monat.", "agent"))).toMatchObject({ outcome: "created" });
  });
});

describe("KindsProposalPort: the same statement from another source corroborates its head (V8, architecture.md §17.4)", () => {
  const STATEMENT = "Der Abschlag wird per Lastschrift eingezogen.";
  const COPY = "mail:energie-4";
  const QUOTE = "Ihr Abschlag wird per Lastschrift eingezogen.";
  const idOf = (ref: string): string => ref.replace(/^rule\//u, "").replace(/@\d+$/u, "");

  function withCopy(approval?: ApprovalConfig): { db: Db; port: ReturnType<typeof kindsPort>; logs: string[] } {
    const db = kindsScope(opened);
    for (const [id, first, second] of MAILS) seedMail(db, id, [first, second]);
    seedMail(db, COPY, [QUOTE]);
    const logs: string[] = [];
    return { db, logs, port: kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, logs, ...(approval === undefined ? {} : { approval }) }) };
  }

  /** Files `proposal` and has a person confirm it; answers the head's current ref. */
  async function confirmedHead(w: { db: Db; port: ReturnType<typeof kindsPort> }, proposal: EntryProposal): Promise<string> {
    const head = await w.port.propose(proposal);
    if (head.outcome !== "created" && head.outcome !== "waiting") throw new Error(head.outcome);
    const id = idOf(head.ref);
    const decided = decide(w.db, id, { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE });
    if (!decided.ok) throw new Error("confirm failed");
    return `rule/${id}@${String(w.db.prepare("SELECT version FROM current_version WHERE rule_id = ? AND status = 'confirmed'").pluck().get(id))}`;
  }

  it("files no second entry for a confirmed head: a code-written link, the key, a duplicate on the next run", async () => {
    const w = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    const current = await confirmedHead(w, note(MAILS[0][0], MAILS[0][1], STATEMENT));
    const rules = w.db.prepare("SELECT count(*) FROM rule").pluck().get();
    expect(await w.port.propose(note(COPY, QUOTE, STATEMENT))).toEqual({ outcome: "corroborated", ref: current, link: expect.stringMatching(/^acme-l\d+$/u) as string });
    expect(w.db.prepare("SELECT count(*) FROM rule").pluck().get()).toBe(rules);
    expect(w.db.prepare("SELECT from_ref, to_ref, type, origin, created_by, evidence FROM link WHERE type = 'corroborates'").all()).toEqual([
      { from_ref: `source/${COPY}`, to_ref: `rule/${idOf(current)}`, type: "corroborates", origin: "deterministic", created_by: "code", evidence: null },
    ]);
    expect(await w.port.propose(note(COPY, QUOTE, STATEMENT))).toEqual({ outcome: "duplicate", ref: current });
    expect(w.logs.some((line) => line.includes('"proposal-corroborated"'))).toBe(true);
  });

  it("refuses a quote the other source does not hold and writes nothing", async () => {
    const w = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    const { db, port } = w;
    await confirmedHead(w, note(MAILS[0][0], MAILS[0][1], STATEMENT));
    expect(await port.propose(note(COPY, "Ihr Abschlag wird ab sofort per Lastschrift eingezogen", STATEMENT))).toMatchObject({ outcome: "refused", code: "quote-not-found" });
    expect(db.prepare("SELECT count(*) FROM link WHERE type = 'corroborates'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM proposal_key WHERE source_id = ?").pluck().get(COPY)).toBe(0);
  });

  it("files a proposal of its own for an agent (D351) and for another wording", async () => {
    const agent = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    await confirmedHead(agent, note(MAILS[0][0], MAILS[0][1], STATEMENT));
    expect(await agent.port.propose(note(COPY, QUOTE, STATEMENT, "agent"))).toMatchObject({ outcome: "created" });
    const worded = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    await confirmedHead(worded, note(MAILS[0][0], MAILS[0][1], STATEMENT));
    expect(await worded.port.propose(note(COPY, QUOTE, "Der Abschlag wird monatlich per Lastschrift eingezogen."))).toMatchObject({ outcome: "created" });
  });

  it("does not corroborate a redacted head or a head whose source is redacted", async () => {
    for (const target of ["rule", "source"] as const) {
      const w = withCopy(ApprovalConfig.parse({ mode: "manual" }));
      const current = await confirmedHead(w, note(MAILS[0][0], MAILS[0][1], STATEMENT));
      const ref = target === "rule" ? `rule/${idOf(current)}` : `source/${MAILS[0][0]}`;
      insert(w.db, "redaction", { seq: 1, id: "acme-t0001", target: ref, category: "other", decided_by: "person:1", decided_by_identity: "anna@example.org", redacted_at: NOW.toISOString() });
      expect(await w.port.propose(note(COPY, QUOTE, STATEMENT))).toMatchObject({ outcome: "created" });
    }
  });

  it("security S1: a head a person later rejects or retracts does not swallow the other source's statement", async () => {
    const { db, port } = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    expect(await port.propose(note(MAILS[0][0], MAILS[0][1], STATEMENT))).toMatchObject({ outcome: "created" });
    const context = { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE };
    // An open proposal is no head: it may be the suspicious one a person will reject.
    expect(await port.propose(note(COPY, QUOTE, STATEMENT))).toMatchObject({ outcome: "created" });
    expect(db.prepare("SELECT count(*) FROM link WHERE type = 'corroborates'").pluck().get()).toBe(0);

    const other = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    const id = idOf(await confirmedHead(other, note(MAILS[0][0], MAILS[0][1], STATEMENT)));
    expect(await other.port.propose(note(COPY, QUOTE, STATEMENT))).toMatchObject({ outcome: "corroborated" });
    expect(decide(other.db, id, { decision: "revoke", version: 2, reason: "nicht mehr gültig", valid_until: "2026-12-31" }, context).ok).toBe(true);
    // The next run of the other source releases its key and ends its link, so its statement is filed on its own.
    expect(await other.port.propose(note(COPY, QUOTE, STATEMENT))).toMatchObject({ outcome: "created" });
    expect(other.db.prepare("SELECT count(*) FROM link WHERE type = 'corroborates' AND valid_to IS NULL").pluck().get()).toBe(0);

    // The same once the head's source is redacted after the corroboration (review round 2).
    const hidden = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    await confirmedHead(hidden, note(MAILS[0][0], MAILS[0][1], STATEMENT));
    expect(await hidden.port.propose(note(COPY, QUOTE, STATEMENT))).toMatchObject({ outcome: "corroborated" });
    insert(hidden.db, "redaction", { seq: 1, id: "acme-t0001", target: `source/${MAILS[0][0]}`, category: "other", decided_by: "person:1", decided_by_identity: "anna@example.org", redacted_at: NOW.toISOString() });
    expect(await hidden.port.propose(note(COPY, QUOTE, STATEMENT))).toMatchObject({ outcome: "created" });
  });

  it("review R1: where the proposal waits for the judge, it is filed and waits; no link counts unjudged", async () => {
    const db = kindsScope(opened);
    seedMail(db, MAILS[0][0], [MAILS[0][1]]);
    seedMail(db, COPY, [QUOTE]);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: true, approval: ApprovalConfig.parse({ mode: "manual" }) });
    await confirmedHead({ db, port }, note(MAILS[0][0], MAILS[0][1], STATEMENT));
    expect(await port.propose(note(COPY, QUOTE, STATEMENT))).toMatchObject({ outcome: "waiting" });
    expect(db.prepare("SELECT count(*) FROM link WHERE type = 'corroborates'").pluck().get()).toBe(0);
  });

  it("review R3: does not corroborate for a proposal that supersedes", async () => {
    const w = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    const current = await confirmedHead(w, note(MAILS[0][0], MAILS[0][1], STATEMENT));
    const replacing = note(COPY, QUOTE, STATEMENT);
    expect(await w.port.propose({ ...replacing, body: { ...replacing.body, supersedes: current } })).not.toMatchObject({ outcome: "corroborated" });
  });

  it("review R3: a settled duty is no head for the next one of the same wording", async () => {
    const { db, port } = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    const fixture = validFixture("proposals", "commitment", EntryProposalBody);
    const duty = (sourceId: string, quote: string): EntryProposal => {
      const p = note(sourceId, quote, "Der Abschlag von 84 Euro ist fällig.");
      return { ...p, body: EntryProposalBody.parse({ ...fixture, statement: "Der Abschlag von 84 Euro ist fällig.", supersedes: null, details: { ...(fixture.details as object), due: "2026-10-15" } }) };
    };
    const october = await port.propose(duty(MAILS[0][0], MAILS[0][1]));
    if (october.outcome !== "created") throw new Error(october.outcome);
    const id = idOf(october.ref);
    expect(decide(db, id, { decision: "confirm", version: 1 }, { grantId: "person:1", identity: "anna@example.org", now: NOW, lexical: SETTINGS.lexical, structure: DECIDE_STRUCTURE }).ok).toBe(true);
    const stored = JSON.parse(String(db.prepare("SELECT details FROM current_version WHERE rule_id = ?").pluck().get(id))) as Record<string, unknown>;
    expect(writeEntryState(db, id, { details: JSON.stringify({ ...stored, state: "done" }), reason: "paid", changedBy: "person:1" }, { now: NOW, lexical: SETTINGS.lexical })).toMatchObject({ ok: true });
    expect(await port.propose(duty(COPY, QUOTE))).toMatchObject({ outcome: "created" });
  });

  it("keeps each month's duty of the series: another `due` is a new commitment, the same one corroborates", async () => {
    const w = withCopy(ApprovalConfig.parse({ mode: "manual" }));
    seedMail(w.db, "mail:energie-5", [QUOTE]);
    const fixture = validFixture("proposals", "commitment", EntryProposalBody);
    const duty = (sourceId: string, quote: string, due: string): EntryProposal => {
      const p = note(sourceId, quote, "Der Abschlag von 84 Euro ist fällig.");
      return { ...p, body: EntryProposalBody.parse({ ...fixture, statement: "Der Abschlag von 84 Euro ist fällig.", supersedes: null, details: { ...(fixture.details as object), due } }) };
    };
    const october = await confirmedHead(w, duty(MAILS[0][0], MAILS[0][1], "2026-10-15"));
    expect(await w.port.propose(duty(COPY, QUOTE, "2026-11-15"))).toMatchObject({ outcome: "created" });
    expect(await w.port.propose(duty("mail:energie-5", QUOTE, "2026-10-15"))).toMatchObject({ outcome: "corroborated", ref: october });
  });
});

describe("duplicates_against_store on the Beispiel Energie series (D437)", () => {
  const statements = ["Der Abschlag wird per Lastschrift eingezogen.", "Die Kundennummer lautet 4711-0815.", "Die Kündigungsfrist beträgt einen Monat."];

  /** Each mail extracted twice under other quotes, and its first sentence once more in a copy of the mail (another source). */
  async function series(by: "extraction" | "agent"): Promise<{ created: number; same: number; other: number; proposals: number }> {
    const { db, port } = setup();
    for (const [id, first] of MAILS) seedMail(db, `${id}-copy`, [first]);
    const results = [];
    for (const [i, [id, first, second]] of MAILS.entries()) {
      const statement = statements[i] ?? "";
      results.push(await port.propose(note(id, first, statement, by)));
      results.push(await port.propose(note(id, second, statement, by)));
      results.push(await port.propose(note(`${id}-copy`, first, statement, by)));
    }
    const repeats = scopeFacts(db, "service:extraction").repeats();
    return {
      created: results.filter((r) => r.outcome === "created").length,
      same: repeats.same_source.numerator,
      other: repeats.other_source.numerator,
      proposals: repeats.same_source.denominator,
    };
  }

  it("the agent path compares only the quote key: it files every second quote again and counts as no repeat (D351)", async () => {
    // For comparison: an agent's proposal takes only the `proposal_key` lookup, the path of the extraction before D437.
    expect(await series("agent")).toEqual({ created: 9, same: 0, other: 0, proposals: 0 });
  });

  it("after D437: no repeat of the same source is filed; the other source keeps its own proposal while the head is open (V8)", async () => {
    expect(await series("extraction")).toEqual({ created: 6, same: 0, other: 3, proposals: 6 });
  });

  it("does not count a wanted successor of an expired proposal (D393) as a repeat", async () => {
    const { db, port } = setup();
    const [id, first] = MAILS[0];
    const proposal = note(id, first, statements[0] ?? "");
    await port.propose(proposal);
    expect(expireProposals(db, ApprovalConfig.parse({ mode: "autonomous" }), new Date(NOW.getTime() + 15 * 86_400_000))).toBe(1);
    expect(await port.propose(proposal)).toMatchObject({ outcome: "created" });
    expect(scopeFacts(db, "service:extraction").repeats()).toEqual({ same_source: { numerator: 0, denominator: 1 }, other_source: { numerator: 0, denominator: 1 } });
  });
});
