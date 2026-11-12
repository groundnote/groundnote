import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { FakeQuoteSupportPort } from "../../../src/contracts/fakes/index.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { expireProposals } from "../../../src/decision/policy/expire.js";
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

  it("files the same statement from another source as a proposal of its own", async () => {
    const { db, port } = setup();
    seedMail(db, "mail:energie-4", ["Ihr Abschlag wird per Lastschrift eingezogen."]);
    await port.propose(note(MAILS[0][0], MAILS[0][1], "Der Abschlag wird per Lastschrift eingezogen."));
    expect(await port.propose(note("mail:energie-4", "Ihr Abschlag wird per Lastschrift eingezogen.", "Der Abschlag wird per Lastschrift eingezogen."))).toMatchObject({ outcome: "created" });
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

  it("after D437: no repeat of the same source is filed, the other source keeps its own proposal", async () => {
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
