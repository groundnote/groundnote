import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../../src/config/approval.js";
import { FakeQuoteSupportPort } from "../../../src/contracts/fakes/index.js";
import { EntryProposalBody, type EntryKind } from "../../../src/contracts/kinds.js";
import type { EntryProposal, ProposalResult } from "../../../src/contracts/ports.js";
import type { Db } from "../../../src/db/connection.js";
import { expireProposals } from "../../../src/decision/policy/expire.js";
import { classifyLink } from "../../../src/structure/policy/classify.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { insert, NOW, type Stores } from "../../support/db.js";
import { closeAll, kindsPort, kindsScope } from "./fixture.js";

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

function proposalOf(kind: EntryKind, quote: string, links: Partial<Pick<EntryProposal, "answers">> = {}): EntryProposal {
  return {
    scope: "acme",
    body: validFixture("proposals", kind, EntryProposalBody),
    source: { id: "manual:links-1", version: null, quote, timestamp_s: null, link: null },
    origin: { by: "agent", grant: "grant-1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
    ...links,
  };
}

function refOf(result: ProposalResult): string {
  if (result.outcome === "refused") throw new Error(`refused: ${result.code}`);
  return result.ref;
}

const versionless = (ref: string): string => ref.replace(/@\d+$/, "");

function linksFrom(db: Db, from: string): { type: string; to_ref: string }[] {
  return db.prepare("SELECT type, to_ref FROM link WHERE from_ref = ? AND valid_to IS NULL").all(from) as { type: string; to_ref: string }[];
}

/** `EntryProposal.answers` (src/contracts/ports.ts): the link is created together with the proposal. */
describe("KindsProposalPort links of a proposal", () => {
  it("files the answers link of a proposal that intake took", async () => {
    const db = kindsScope(opened);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    const answer = refOf(await port.propose(proposalOf("fact", "Die Wartung übernimmt Acme.", { answers: [question] })));
    expect(linksFrom(db, versionless(answer))).toEqual([{ type: "answers", to_ref: versionless(question) }]);
  });

  it("files the answers link of a proposal that waited for the judge", async () => {
    const db = kindsScope(opened);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: true });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    await port.settle(question, 0);
    const waiting = await port.propose(proposalOf("fact", "Die Wartung übernimmt Acme.", { answers: [question] }));
    expect(waiting.outcome).toBe("waiting");
    await port.settle(refOf(waiting), 0);
    expect(linksFrom(db, versionless(refOf(waiting)))).toEqual([{ type: "answers", to_ref: versionless(question) }]);
  });
});

const MANUAL = ApprovalConfig.parse({ mode: "manual", internal_senders: ["example.org"], authserv_ids: ["mx.example.org"] });

function openLinks(db: Db, from: string): { type: string; to_ref: string; confidence: number | null; follows_proposal: number; evidence: string }[] {
  return db
    .prepare("SELECT type, to_ref, confidence, follows_proposal, evidence FROM link WHERE from_ref = ? AND valid_to IS NULL ORDER BY seq")
    .all(from) as { type: string; to_ref: string; confidence: number | null; follows_proposal: number; evidence: string }[];
}

/** Another question with its own statement, corroborating `question`: a twin statement would be held as a contradiction and never expire. */
function secondQuestion(question: string): EntryProposal {
  const base = proposalOf("question", "Wer macht eigentlich die Wartung?");
  return { ...base, body: { ...base.body, statement: "Wer macht die Wartung der Pumpe im Keller?" }, corroborates: [question] };
}

describe("KindsProposalPort links that fall away or end (D416)", () => {
  it("drops a link the graph refuses, keeps the proposal and logs numbers only", async () => {
    const db = kindsScope(opened);
    const logs: string[] = [];
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, logs });
    const commitment = refOf(await port.propose(proposalOf("commitment", "Acme liefert bis Freitag die Pumpe.")));
    const quote = "Die Wartung übernimmt ab sofort Acme.";
    const result = await port.propose({ ...proposalOf("fact", quote), fulfils: [commitment], answers: ["rule/acme-9999", "rule/beta-0001@1"] });
    expect(result).toMatchObject({ outcome: "created", links_dropped: 3 });
    expect(linksFrom(db, versionless(refOf(result)))).toEqual([]);
    const line = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "proposal-links" || l.msg === "proposal-links");
    expect(line).toMatchObject({ filed: 0, dropped: 3, causes: "end-unknown:1, scope:1, end-kind:1", cut: 0 });
    expect(logs.join("\n")).not.toContain("Wartung");
    expect(logs.join("\n")).not.toContain("acme-9999");
  });

  it("drops the link of a manual quote under 10 characters (reason-short)", async () => {
    const db = kindsScope(opened);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    const result = await port.propose(proposalOf("fact", "Acme.", { answers: [question] }));
    expect(result).toMatchObject({ outcome: "created", links_dropped: 1 });
    expect(linksFrom(db, versionless(refOf(result)))).toEqual([]);
  });

  it("cuts a long quote at a space with a visible ellipsis and logs the cut", async () => {
    const db = kindsScope(opened);
    const logs: string[] = [];
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, logs });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    const quote = `Die Wartung übernimmt Acme. ${"Danach folgt die Prüfung der Anlage. ".repeat(40)}`.trim();
    expect(quote.length).toBeGreaterThan(1400);
    const answer = refOf(await port.propose(proposalOf("fact", quote, { answers: [question] })));
    const [link] = openLinks(db, versionless(answer));
    expect(link?.evidence.length).toBeLessThanOrEqual(1000);
    const head = link?.evidence.slice(0, -1) ?? "x";
    expect(link?.evidence.endsWith("…")).toBe(true);
    expect(quote.startsWith(head)).toBe(true);
    expect(quote[head.length]).toBe(" ");
    expect(logs.some((l) => l.includes('"cut":1'))).toBe(true);
  });

  it("files the link once, without a number and marked; it waits for its end like any link (D309)", async () => {
    const db = kindsScope(opened);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    const answer = refOf(await port.propose(proposalOf("fact", "Die Wartung übernimmt Acme.", { answers: [question, question] })));
    expect(openLinks(db, versionless(answer))).toEqual([{ type: "answers", to_ref: versionless(question), confidence: null, follows_proposal: 1, evidence: "Die Wartung übernimmt Acme." }]);
    const waits = db.prepare("SELECT c.exceptions FROM structure_classification c JOIN link l ON c.target = 'link/' || l.id WHERE l.from_ref = ?").pluck().all(versionless(answer));
    expect(waits).toEqual(['["end-unconfirmed"]']);
  });

  it("rolls the proposal back when filing a link fails for another reason", async () => {
    const db = kindsScope(opened);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    const failing = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, links: () => { throw new Error("disk"); } });
    await expect(async () => failing.propose(proposalOf("fact", "Die Wartung übernimmt Acme.", { answers: [question] }))).rejects.toThrow("disk");
    expect(db.prepare("SELECT count(*) FROM proposal_key").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM rule").pluck().get()).toBe(1);
  });

  it("ends the links that followed an expired proposal, and only those", async () => {
    const db = kindsScope(opened);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, approval: MANUAL });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    const answer = versionless(refOf(await port.propose(secondQuestion(question))));
    insert(db, "link", {
      follows_proposal: 0, seq: 2, id: "acme-l0002", from_ref: answer, to_ref: "entity/acme-e0001", type: "concerns", origin: "proposed", confidence: 0.9,
      reason: "nennt die Person", evidence: null, valid_from: NOW.toISOString(), valid_to: null, created_at: NOW.toISOString(), created_by: "grant-1",
    });
    expect(openLinks(db, answer).map((l) => l.type)).toEqual(["corroborates", "concerns"]);
    expect(expireProposals(db, MANUAL, new Date(NOW.getTime() + 15 * 86_400_000))).toBe(2);
    expect(openLinks(db, answer).map((l) => l.type)).toEqual(["concerns"]);
  });

  it("ends the links that followed a proposal its successor replaced", async () => {
    const db = kindsScope(opened);
    const port = kindsPort({ db, judge: new FakeQuoteSupportPort(), supportOn: false, approval: MANUAL });
    const question = refOf(await port.propose(proposalOf("question", "Wer übernimmt die Wartung?")));
    const again = secondQuestion(question);
    const first = versionless(refOf(await port.propose(again)));
    expireProposals(db, MANUAL, new Date(NOW.getTime() + 15 * 86_400_000));
    const second = versionless(refOf(await port.propose(again)));
    expect(second).not.toBe(first);
    expect(db.prepare("SELECT by_rule_id FROM proposal_replaced WHERE rule_id = ?").pluck().get(first.replace("rule/", ""))).toBe(second.replace("rule/", ""));
    expect(openLinks(db, first)).toEqual([]);
    expect(openLinks(db, second).map((l) => l.type)).toEqual(["corroborates"]);
  });
});

describe("classifyLink without a number (D416)", () => {
  it("null raises no uncertain, 0.3 does", () => {
    const db = kindsScope(opened);
    const facts = { from: "entity/acme-e0001", to: "entity/acme-e0002", type: "related", reason: "beide in der Mail genannt", evidence: null };
    expect(classifyLink(db, { ...facts, confidence: null }).exceptions).not.toContain("uncertain");
    expect(classifyLink(db, { ...facts, confidence: 0.3 }).exceptions).toContain("uncertain");
  });
});
