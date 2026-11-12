import { afterEach, describe, expect, it } from "vitest";
import { FakeQuoteSupportPort } from "../../../src/contracts/fakes/index.js";
import { EntryProposalBody } from "../../../src/contracts/kinds.js";
import type { EntryProposal } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { normaliseWording, statementKey } from "../../../src/domain/kinds/same-statement.js";
import { scopeFacts } from "../../../src/quality/facts.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { insert, jamieSource, type Stores } from "../../support/db.js";
import { closeAll, kindsPort, kindsScope } from "./fixture.js";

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
    origin: by === "extraction" ? { by: "extraction", job: "acme-j0001" } : { by: "agent", grant: "grant-1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  } as EntryProposal;
}

function setup(): { db: Db; port: ReturnType<typeof kindsPort> } {
  const db = kindsScope(opened);
  for (const [id, first, second] of MAILS) seedMail(db, id, [first, second]);
  return { db, port: kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false }) };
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
  it("files no second proposal and keeps the new quote as evidence of the head", async () => {
    const { db, port } = setup();
    const [id, first, second] = MAILS[0];
    const head = await port.propose(note(id, first, "Der Abschlag wird per Lastschrift eingezogen."));
    expect(head).toMatchObject({ outcome: "created" });
    const again = await port.propose(note(id, second, "der Abschlag wird per Lastschrift eingezogen"));
    expect(again).toEqual({ outcome: "duplicate", ref: head.outcome === "created" ? head.ref : "", match: "statement" });
    expect(db.prepare("SELECT count(*) FROM proposal_key WHERE source_id = ?").pluck().get(id)).toBe(2);
    expect(await port.propose(note(id, second, "Der Abschlag wird per Lastschrift eingezogen."))).toMatchObject({ outcome: "duplicate" });
    expect(await port.propose(note(id, second, "Der Abschlag wird per Lastschrift eingezogen."))).not.toHaveProperty("match");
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
    const repeats = scopeFacts(db).repeats();
    return {
      created: results.filter((r) => r.outcome === "created").length,
      same: repeats.same_source.numerator,
      other: repeats.other_source.numerator,
      proposals: repeats.same_source.denominator,
    };
  }

  it("before D437: only the quote key held, so every second quote of a mail was filed again", async () => {
    // The agent origin takes exactly the path the extraction took before D437: the `proposal_key` lookup and nothing else.
    expect(await series("agent")).toEqual({ created: 9, same: 3, other: 3, proposals: 9 });
  });

  it("after D437: no repeat of the same source is filed, the other source keeps its own proposal", async () => {
    expect(await series("extraction")).toEqual({ created: 6, same: 0, other: 3, proposals: 6 });
  });
});
