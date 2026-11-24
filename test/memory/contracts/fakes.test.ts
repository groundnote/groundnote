import { describe, expect, expectTypeOf, it } from "vitest";
import { HandoffItem, ForeignDocument, DocumentChange, LiveHint, OutboundEntry, type HandoffConnector, type IngestConnector, type LinkConnector } from "../../../src/contracts/connector.js";
import { ContextPack, ExtractionResult, RELATION_MIN_CONFIDENCE, type ExtractionModel, type ExtractionRunner } from "../../../src/contracts/extraction.js";
import {
  FakeEntryReadPort,
  FakeEntryStatePort,
  FakeExtractionModel,
  FakeExtractionProbe,
  FakeExtractionRunner,
  FakeHandoffConnector,
  FakeHandoffPort,
  FakeIdentityPort,
  FakeIngestConnector,
  FakeKnowledgeReadPort,
  FakeLinkConnector,
  FakeLinkSettlePort,
  FakeProposalPort,
  FakeQualityGate,
  FakeQuoteSupportPort,
  FakeRedactionTargets,
  FakeRelationJudge,
  FakeSourceVersionListener,
  fakeKindRenderers,
} from "../../../src/contracts/fakes/index.js";
import { IdentityConfig } from "../../../src/config/memory/index.js";
import { REDACTION_COLUMNS } from "../../../src/db/redaction-columns.js";
import { IdentityMatch, Sighting } from "../../../src/contracts/identity.js";
import { ENTRY_KINDS, EntryProposalBody, RELATION_EXCEPTION, Reading } from "../../../src/contracts/kinds.js";
import { EntryLine, KnowledgePage, OpenItems, Timeline } from "../../../src/contracts/output.js";
import type {
  EntryProposal,
  EntryReadPort,
  EntryStatePort,
  ExtractionProbe,
  HandoffPort,
  IdentityPort,
  KindRenderers,
  KnowledgeReadPort,
  ProposalPort,
  QualityGatePort,
  QuoteSupportPort,
  RedactionTargets,
  RelationJudgePort,
  RelationRequest,
  RenderableEntry,
  SourceVersionListener,
  StateCause,
  WriteConnection,
} from "../../../src/contracts/ports.js";
import { validFixture } from "../../fixtures/contracts/index.js";

const COMMITMENT = "rule/acme-0001@1";

function item(): HandoffItem {
  return validFixture("connector/handoff-item", "with-due", HandoffItem);
}

function page(ref: string, text: readonly string[] = ["Erster Absatz.", "Zweiter Absatz."]): { ref: string; title: string; edited_at: string; text: readonly string[] } {
  return { ref, title: `Seite ${ref}`, edited_at: "2026-03-12T09:00:00.000Z", text };
}

async function changesOf(connector: IngestConnector, cursor: string | null): Promise<string[]> {
  const cursors: string[] = [];
  for await (const change of connector.changes(cursor)) cursors.push(DocumentChange.parse(change).next_cursor);
  return cursors;
}

describe("every fake implements its contract", () => {
  it("at the type level", () => {
    expectTypeOf<FakeProposalPort>().toExtend<ProposalPort>();
    expectTypeOf<FakeIdentityPort>().toExtend<IdentityPort>();
    expectTypeOf<FakeHandoffPort>().toExtend<HandoffPort>();
    expectTypeOf<FakeQualityGate>().toExtend<QualityGatePort>();
    expectTypeOf<FakeRedactionTargets>().toExtend<RedactionTargets>();
    expectTypeOf<FakeRelationJudge>().toExtend<RelationJudgePort>();
    expectTypeOf<FakeIngestConnector>().toExtend<IngestConnector>();
    expectTypeOf<FakeLinkConnector>().toExtend<LinkConnector>();
    expectTypeOf<FakeHandoffConnector>().toExtend<HandoffConnector>();
    expectTypeOf<FakeExtractionModel>().toExtend<ExtractionModel>();
    expectTypeOf<FakeExtractionRunner>().toExtend<ExtractionRunner>();
    expectTypeOf<FakeEntryStatePort>().toExtend<EntryStatePort>();
    expectTypeOf<FakeEntryReadPort>().toExtend<EntryReadPort>();
    expectTypeOf<FakeKnowledgeReadPort>().toExtend<KnowledgeReadPort>();
    expectTypeOf<FakeExtractionProbe>().toExtend<ExtractionProbe>();
    expectTypeOf<FakeSourceVersionListener>().toExtend<SourceVersionListener>();
    expectTypeOf<FakeQuoteSupportPort>().toExtend<QuoteSupportPort>();
    expectTypeOf(fakeKindRenderers()).toExtend<KindRenderers>();
  });
});

describe("FakeProposalPort", () => {
  const proposal: EntryProposal = {
    scope: "acme",
    body: validFixture("proposals", "rule", EntryProposalBody),
    source: { id: "manual:1", version: null, quote: "Wir bestellen nur noch über den Einkauf.", timestamp_s: null, link: null },
    origin: { by: "agent", grant: "grant-1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  };

  it("sees a duplicate through capitals and whitespace in the quote", async () => {
    const port = new FakeProposalPort();
    const first = await port.propose(proposal);
    const quote = "  WIR bestellen   nur noch\n\tüber den EINKAUF. ";
    const second = await port.propose({ ...proposal, source: { ...proposal.source, quote } });
    expect(first).toMatchObject({ outcome: "created", ref: "rule/acme-0001@1", status: "proposed", exception: null });
    expect(second).toEqual({ outcome: "duplicate", ref: "rule/acme-0001@1" });
    expect(port.proposals).toHaveLength(1);
  });

  it("names the exception that sends a proposal to a person", async () => {
    const port = new FakeProposalPort();
    port.exception = "volume";
    expect(await port.propose(proposal)).toMatchObject({ outcome: "created", exception: "volume" });
  });

  it("refuses with the remedy it was given and keeps nothing", async () => {
    const port = new FakeProposalPort();
    port.refuseWith("quote-not-found", "Zitat wörtlich übernehmen.");
    expect(await port.propose(proposal)).toEqual({ outcome: "refused", code: "quote-not-found", remedy: "Zitat wörtlich übernehmen." });
    expect(port.proposals).toEqual([]);
  });
});

describe("FakeIdentityPort", () => {
  const sighting = (overrides: Partial<Sighting>): Sighting => Sighting.parse({ ...validFixture("identity/sighting", "authenticated-address", Sighting), display_name: null, ...overrides });

  it("takes a freemail domain of the config as well", async () => {
    const port = new FakeIdentityPort(IdentityConfig.parse({ freemail_domains: ["mail.example.org"] }));
    port.addOrganisation("mail.example.org", "entity/acme-e0100", "Mail GmbH");
    const match = IdentityMatch.parse(await port.resolve("acme", [sighting({ value: "anna@mail.example.org" })]));
    expect(match.organisation).toBeNull();
    expect(match.person.stage).toBe("none");
  });

  it("creates entities in the scope it is asked for", async () => {
    const port = new FakeIdentityPort();
    expect(await port.resolve("beta", [sighting({ value: "neu@example.org" })])).toEqual({ organisation: null, person: { stage: "none", created: "entity/beta-e9001" } });
  });

  it("creates nothing at stage pending: the next new entity is the first", async () => {
    const port = new FakeIdentityPort();
    const address = { kind: "email", system: null, value: "anna@example.org" } as const;
    port.add("entity/acme-e0001", "Anna Beispiel", [address], "proposed");
    await port.resolve("acme", [sighting({ value: address.value })]);
    expect(await port.resolve("acme", [sighting({ value: "neu@example.org" })])).toMatchObject({ person: { stage: "none", created: "entity/acme-e9001" } });
  });

  it("add with origin proposed keeps the row, unlinked", async () => {
    const port = new FakeIdentityPort();
    const address = { kind: "email", system: null, value: "anna@example.org" } as const;
    port.add("entity/acme-e0001", "Anna Beispiel", [address], "proposed");
    expect((await port.identifiersOf("acme", "entity/acme-e0001")).map((i) => i.origin)).toEqual(["proposed"]);
  });
});

describe("FakeHandoffPort", () => {
  it("creates once and logs the outbound row", async () => {
    const connector = new FakeHandoffConnector();
    const port = new FakeHandoffPort(connector);
    port.add(COMMITMENT, { item: item(), confirmed: true, open: true });
    expect(await port.outbound("acme", COMMITMENT)).toBeNull();
    expect(await port.handoff("acme", COMMITMENT)).toEqual({ outcome: "created", external_ref: "task-1" });
    expect(OutboundEntry.parse(await port.outbound("acme", COMMITMENT))).toMatchObject({ state: "created", external_ref: "task-1", attempts: 1 });
    expect(connector.created).toHaveLength(1);
  });

  it("a lost answer creates no second task on the retry", async () => {
    const connector = new FakeHandoffConnector();
    const port = new FakeHandoffPort(connector);
    port.add(COMMITMENT, { item: item(), confirmed: true, open: true });
    connector.loseNextAnswer();
    await expect(port.handoff("acme", COMMITMENT)).rejects.toThrow("answer lost");
    expect(OutboundEntry.parse(await port.outbound("acme", COMMITMENT))).toMatchObject({ state: "pending", external_ref: null, attempts: 1 });
    expect(await port.handoff("acme", COMMITMENT)).toEqual({ outcome: "already-there", external_ref: "task-1" });
    expect(connector.created).toHaveLength(1);
    expect(OutboundEntry.parse(await port.outbound("acme", COMMITMENT))).toMatchObject({ state: "created", external_ref: "task-1", attempts: 2 });
  });

  it("after a report answers already-there and creates nothing", async () => {
    const connector = new FakeHandoffConnector();
    const port = new FakeHandoffPort(connector);
    port.add(COMMITMENT, { item: item(), confirmed: true, open: true });
    await port.report("acme", COMMITMENT, { system: "clickup", ref: "task-77" });
    expect(await port.handoff("acme", COMMITMENT)).toEqual({ outcome: "already-there", external_ref: "task-77" });
    expect(connector.created).toEqual([]);
  });

  it.each([
    ["without a version", "rule/acme-0001"],
    ["of another version", "rule/acme-0001@2"],
  ])("a report %s still stands for the commitment", async (_case, reported) => {
    const connector = new FakeHandoffConnector();
    const port = new FakeHandoffPort(connector);
    port.add(COMMITMENT, { item: item(), confirmed: true, open: true });
    await port.report("acme", reported, { system: "clickup", ref: "task-77" });
    expect(await port.handoff("acme", COMMITMENT)).toEqual({ outcome: "already-there", external_ref: "task-77" });
    expect(connector.created).toEqual([]);
  });

  it.each([
    ["not-confirmed", { confirmed: false, open: true }],
    ["not-open", { confirmed: true, open: false }],
  ] as const)("refuses with %s", async (code, state) => {
    const connector = new FakeHandoffConnector();
    const port = new FakeHandoffPort(connector);
    port.add(COMMITMENT, { item: item(), ...state });
    expect(await port.handoff("acme", COMMITMENT)).toEqual({ outcome: "refused", code });
    expect(connector.created).toEqual([]);
    expect(await port.outbound("acme", COMMITMENT)).toBeNull();
  });

  it("refuses an unknown commitment as unconfirmed", async () => {
    expect(await new FakeHandoffPort(new FakeHandoffConnector()).handoff("acme", COMMITMENT)).toEqual({ outcome: "refused", code: "not-confirmed" });
  });

  it("without a target says no-target", async () => {
    const port = new FakeHandoffPort(null);
    port.add(COMMITMENT, { item: item(), confirmed: true, open: true });
    expect(await port.handoff("acme", COMMITMENT)).toEqual({ outcome: "refused", code: "no-target" });
  });

  it("keeps reports and status changes for the decision path", async () => {
    const port = new FakeHandoffPort(null);
    const event = { system: "clickup", external_ref: "task-1", change: { field: "status", value: "erledigt" }, at: "2026-03-12T09:00:00.000Z" } as const;
    await port.report("acme", COMMITMENT, { system: "clickup", ref: "task-1" });
    await port.statusChanged("acme", event);
    expect(port.reports).toEqual([{ scope: "acme", commitment: COMMITMENT, external: { system: "clickup", ref: "task-1" } }]);
    expect(port.events).toEqual([{ scope: "acme", event }]);
  });
});

describe("FakeIngestConnector", () => {
  it("shows a change in `changes` without any event", async () => {
    const connector = new FakeIngestConnector("notion");
    connector.put(page("page-1"));
    const seen: string[] = [];
    for await (const change of connector.changes(null)) seen.push(change.ref);
    expect(seen).toEqual(["page-1"]);
  });

  it("continues after a cursor, oldest first, and repeats nothing", async () => {
    const connector = new FakeIngestConnector();
    connector.put(page("page-1"));
    connector.put(page("page-2"));
    const first = await changesOf(connector, null);
    connector.put(page("page-3"));
    expect(first).toEqual(["1", "2"]);
    expect(await changesOf(connector, first.at(-1) ?? null)).toEqual(["3"]);
    expect(await changesOf(connector, "3")).toEqual([]);
  });

  it("fetches a valid document with the hash of its text", async () => {
    const connector = new FakeIngestConnector("notion");
    connector.put(page("page-1"));
    const before = ForeignDocument.parse(await connector.fetch("page-1"));
    expect(before.id).toBe("notion:page-1");
    expect(before.segments.map((s) => s.n)).toEqual([1, 2]);
    connector.put(page("page-1", ["Erster Absatz, geändert."]));
    const after = ForeignDocument.parse(await connector.fetch("page-1"));
    expect(after.fulltext_sha256).not.toBe(before.fulltext_sha256);
  });

  it("answers gone for a deleted page and lists the deletion", async () => {
    const connector = new FakeIngestConnector();
    connector.put(page("page-1"));
    connector.remove("page-1", "2026-03-13T09:00:00.000Z");
    expect(await connector.fetch("page-1")).toEqual({ gone: true });
    expect(await changesOf(connector, "1")).toEqual(["2"]);
  });

  it("answers gone for a page it never had", async () => {
    expect(await new FakeIngestConnector().fetch("page-9")).toEqual({ gone: true });
  });

  it("verifyEvent refuses a false signature and returns refs only", async () => {
    const connector = new FakeIngestConnector();
    const body = new TextEncoder().encode(JSON.stringify({ refs: ["page-1"], content: "Fremder Text" }));
    await expect(connector.verifyEvent({ headers: new Headers({ "x-fake-signature": "forged" }), body })).rejects.toThrow("invalid signature");
    await expect(connector.verifyEvent({ headers: new Headers(), body })).rejects.toThrow("invalid signature");
    expect(await connector.verifyEvent({ headers: new Headers({ "x-fake-signature": "valid" }), body })).toEqual(["page-1"]);
  });
});

describe("FakeLinkConnector", () => {
  it("recognises its format only, and hints validly", () => {
    const connector = new FakeLinkConnector();
    expect(connector.parseRef("fake-12")).toBe("fake-12");
    expect(connector.parseRef("https://example.org/fake-12")).toBeNull();
    expect(LiveHint.safeParse(connector.liveHint("fake-12")).success).toBe(true);
  });
});

describe("FakeQualityGate", () => {
  it("is green until told otherwise", () => {
    const gate = new FakeQualityGate();
    expect(gate.isBlocked("acme", "commitment")).toBe(false);
    expect(gate.proactivePaused("acme")).toBe(false);
    expect(gate.red("acme")).toEqual([]);
  });

  it("blocks the kind of the scope only", () => {
    const gate = new FakeQualityGate();
    gate.block("acme", "commitment", "capture_precision");
    expect(gate.isBlocked("acme", "commitment")).toBe(true);
    expect(gate.isBlocked("acme", "fact")).toBe(false);
    expect(gate.isBlocked("beta", "commitment")).toBe(false);
    expect(gate.red("acme")).toEqual(["capture_precision"]);
  });

  it("`green` lifts every block of the scope without another step", () => {
    const gate = new FakeQualityGate();
    gate.block("acme", "commitment", "capture_precision");
    gate.block("acme", "fact", "capture_recall_other");
    gate.pauseProactive("acme", "false_alarms_proactive");
    gate.block("acme-2", "fact", "capture_precision");
    gate.green("acme");
    expect(gate.isBlocked("acme", "commitment")).toBe(false);
    expect(gate.isBlocked("acme", "fact")).toBe(false);
    expect(gate.proactivePaused("acme")).toBe(false);
    expect(gate.red("acme")).toEqual([]);
    expect(gate.isBlocked("acme-2", "fact")).toBe(true);
  });
});

describe("FakeExtractionModel", () => {
  it("answers from its list, keeps the prompts and fails when it runs dry", async () => {
    const model = new FakeExtractionModel(['{"nothing_found":true}']);
    const prompt = { system: "Rahmen.", user: "Text." };
    const { text, usage } = await model.complete(prompt);
    expect(text).toBe('{"nothing_found":true}');
    expect(usage.cost_usd).toBeNull();
    expect(model.prompts).toEqual([prompt]);
    await expect(model.complete(prompt)).rejects.toThrow("no output left");
  });
});

describe("FakeExtractionRunner", () => {
  it("delivers up to its limit until nothing is left", async () => {
    const runner = new FakeExtractionRunner(3);
    expect(await runner.tick(2)).toBe(2);
    expect(await runner.tick(2)).toBe(1);
    expect(await runner.tick(2)).toBe(0);
    expect(runner.ticks).toEqual([2, 2, 2]);
  });
});

describe("FakeExtractionProbe", () => {
  const pack = validFixture("extraction/context-pack", "first-version", ContextPack);

  it("keeps the pack and says empty without entries", async () => {
    const probe = new FakeExtractionProbe();
    expect(await probe.extract(pack)).toEqual({ outcome: { state: "empty" }, entries: [] });
    expect(probe.packs).toEqual([pack]);
  });

  it("answers with the entries it was given", async () => {
    const list = validFixture("extraction/extraction-result", "list-with-new-handle", ExtractionResult);
    if (list.nothing_found) throw new Error("expected a list");
    expect(await new FakeExtractionProbe(list.entries).extract(pack)).toEqual({ outcome: { state: "done", entries: 1 }, entries: list.entries });
  });
});

describe("FakeSourceVersionListener", () => {
  const tx: WriteConnection = {
    prepare: () => {
      throw new Error("the fake writes nothing");
    },
  };
  const event = { scope: "acme", source_id: "mail:<m1@example.org>", version: 1, extract: true };

  it("holds one job per version, however often it is told", () => {
    const listener = new FakeSourceVersionListener();
    listener.stored(tx, event);
    listener.stored(tx, event);
    expect(listener.jobs).toEqual([event]);
  });

  it("keeps versions, sources and scopes apart", () => {
    const listener = new FakeSourceVersionListener();
    listener.stored(tx, event);
    listener.stored(tx, { ...event, version: 2 });
    listener.stored(tx, { ...event, source_id: "mail:<m2@example.org>" });
    listener.stored(tx, { ...event, scope: "beta" });
    expect(listener.jobs).toHaveLength(4);
  });

  it("keeps a version whose connector does not extract: its job ends as skipped", () => {
    const listener = new FakeSourceVersionListener();
    listener.stored(tx, { ...event, extract: false });
    expect(listener.jobs).toEqual([{ ...event, extract: false }]);
  });
});

describe("FakeEntryStatePort", () => {
  const ref = "rule/acme-0001@1";
  const source: StateCause = { by: "source", ref: "source/mail:<m1@example.org>", quote: "Die Preisliste ist beim Einkauf angekommen." };

  it("records a change and its cause", async () => {
    const port = new FakeEntryStatePort();
    expect(await port.setCommitmentState("acme", ref, "done", source)).toEqual({ outcome: "changed", ref });
    expect(port.changes).toEqual([{ scope: "acme", ref, state: "done", cause: source }]);
  });

  it("answers unchanged for the same state and keeps scopes apart", async () => {
    const port = new FakeEntryStatePort();
    await port.setQuestionState("acme", ref, "dropped", source);
    expect(await port.setQuestionState("acme", ref, "dropped", source)).toEqual({ outcome: "unchanged", ref });
    expect(await port.setQuestionState("beta", ref, "dropped", source)).toEqual({ outcome: "changed", ref });
  });

  it("an answer names the entry that answers", async () => {
    const port = new FakeEntryStatePort();
    await port.answerQuestion("acme", ref, "rule/acme-0002@1", source);
    expect(port.changes.at(-1)?.state).toBe("answered:rule/acme-0002@1");
  });

  it("marks a handoff once", async () => {
    const port = new FakeEntryStatePort();
    const mark = { system: "clickup", ref: "task-1" };
    expect(await port.markHandedOff("acme", ref, mark)).toEqual({ outcome: "changed", ref });
    expect(await port.markHandedOff("acme", ref, mark)).toEqual({ outcome: "unchanged", ref });
  });

  it("a person is a proven occasion", async () => {
    expect((await new FakeEntryStatePort().setCommitmentState("acme", ref, "dropped", { by: "person", grant: "grant-1" })).outcome).toBe("changed");
  });

  it.each<[string, StateCause]>([
    ["a source without a quote", { by: "source", ref: "source/mail:<m1@example.org>", quote: "" }],
    ["an event of a commitment never handed off", { by: "event", system: "clickup", external_ref: "task-1", at: "2026-03-12T09:00:00.000Z" }],
  ])("refuses %s, as its contract says", async (_case, cause) => {
    const port = new FakeEntryStatePort();
    expect((await port.setCommitmentState("acme", ref, "done", cause)).outcome).toBe("refused");
    expect(port.changes).toEqual([]);
  });
});

describe("FakeEntryReadPort", () => {
  const line = validFixture("output/entry-line", "confirmed", EntryLine);
  const entry = (overrides: Partial<EntryLine>): RenderableEntry => ({ line: { ...line, ...overrides }, details: null, reading: null, speaker: null, sourceTitle: null });
  const confirmed = entry({ ref: "rule/acme-0001@1", kind: "rule" });
  const proposed = entry({ ref: "rule/acme-0002@1", kind: "note", origin: "proposed" });
  const filter = { scope: "acme", includeProposed: false, limit: 10 };

  function port(): FakeEntryReadPort {
    const read = new FakeEntryReadPort();
    read.add("acme", confirmed);
    read.add("acme", proposed);
    read.add("beta", entry({ ref: "rule/beta-0001@1", kind: "rule" }));
    return read;
  }

  it("shows a scope its own entries, a proposed one only on request", async () => {
    expect(await port().list(filter)).toEqual([confirmed]);
    expect(await port().list({ ...filter, includeProposed: true })).toEqual([confirmed, proposed]);
  });

  it("filters by kind and keeps to the limit", async () => {
    expect(await port().list({ ...filter, includeProposed: true, kinds: ["note"] })).toEqual([proposed]);
    expect(await port().list({ ...filter, includeProposed: true, limit: 1 })).toEqual([confirmed]);
  });

  it("gets by ref within the scope", async () => {
    expect(await port().get("acme", "rule/acme-0001@1")).toEqual(confirmed);
    expect(await port().get("beta", "rule/acme-0001@1")).toBeNull();
  });
});

describe("FakeKnowledgeReadPort", () => {
  const items = validFixture("output/open-items", "nothing", OpenItems);
  const page = validFixture("output/knowledge-page", "page", KnowledgePage);
  const history = validFixture("output/timeline", "mixed", Timeline);

  it("answers with the page of the scope, and null without one", async () => {
    const port = new FakeKnowledgeReadPort(items, history);
    expect(await port.page("acme", page.entity)).toBeNull();
    port.putPage("acme", page);
    expect(await port.page("acme", page.entity)).toEqual(page);
    expect(await port.page("beta", page.entity)).toBeNull();
  });

  it("answers open items", async () => {
    const port: KnowledgeReadPort = new FakeKnowledgeReadPort(items, history);
    expect(await port.open({ scope: "acme" })).toEqual(items);
  });

  it("answers the timeline it was given", async () => {
    const port: KnowledgeReadPort = new FakeKnowledgeReadPort(items, history);
    expect(await port.timeline("acme", { entity: "acme-e0001", limit: 10 }, "default")).toEqual(history);
  });
});

describe("FakeRelationJudge", () => {
  const request: RelationRequest = {
    scope: "acme",
    link_type: "answers",
    from: { ref: "rule/acme-0003@1", statement: "Die Lieferzeit beträgt zwei Wochen." },
    to: { ref: "rule/acme-0002@1", statement: "Wie lang ist die Lieferzeit?" },
    stillSendable: () => true,
  };

  it("agrees unless a test says otherwise, and keeps every request", async () => {
    const judge = new FakeRelationJudge();
    expect(await judge.judge(request)).toEqual({ relation: "agrees", confidence: 0.9 });
    expect(judge.requests).toEqual([request]);
  });

  it("answers the verdict it was given", async () => {
    const verdict = { relation: "not-judged", reason: "budget" } as const;
    expect(await new FakeRelationJudge(verdict).judge(request)).toEqual(verdict);
  });
});

describe("FakeRedactionTargets", () => {
  it("returns the tables and the derived targets it was given", () => {
    const derived = [{ table: "knowledge_page", keys: { entity: "entity_id" } }];
    const targets = new FakeRedactionTargets(REDACTION_COLUMNS, derived);
    expect(targets.tables()).toBe(REDACTION_COLUMNS);
    expect(targets.derived()).toBe(derived);
  });

  it("has neither by default", () => {
    expect(new FakeRedactionTargets().tables()).toEqual([]);
    expect(new FakeRedactionTargets().derived()).toEqual([]);
  });
});

describe("FakeQuoteSupportPort", () => {
  const request = { scope: "acme", from: "segments" as const, window: "Bernd: Mache ich bis Freitag.", statement: "Bernd schickt die Preisliste.", reading: validFixture("reading", "with-condition", Reading), stillSendable: () => true };

  it("sends nothing out while off: no request is kept", async () => {
    const port = new FakeQuoteSupportPort();
    await port.judge(request);
    expect(port.requests).toEqual([]);
  });

  it("answers the verdict it was given once on, and keeps the request", async () => {
    const port = new FakeQuoteSupportPort({ support: "unsupported", confidence: 0.2 });
    port.switchOn("acme");
    expect(await port.judge(request)).toEqual({ support: "unsupported", confidence: 0.2 });
    expect(port.requests).toEqual([request]);
  });
});

describe("fakeKindRenderers", () => {
  it("has a renderer for every kind, which shows that it ran", () => {
    const renderers = fakeKindRenderers();
    const line = validFixture("output/entry-line", "confirmed", EntryLine);
    for (const kind of ENTRY_KINDS) {
      expect(renderers[kind].kind).toBe(kind);
      expect(renderers[kind].label()).toBe(kind);
      expect(renderers[kind].line({ line, details: null, reading: null, speaker: null, sourceTitle: null })).toBe(`[${kind}] ${line.statement}`);
    }
  });
});

describe("settling decides anew", () => {
  const failed = { support: "not-judged", reason: "failed" } as const;
  const supported = { support: "supported", confidence: 0.9 } as const;
  const proposal = {
    scope: "acme",
    body: { kind: "rule", statement: "Wir bestellen nur noch über den Einkauf." },
    source: { id: "manual:settle-1", version: null, quote: "a quote", timestamp_s: null, link: null },
    origin: { by: "extraction", job: "job-1", profile_hash: "hash" },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
  } as unknown as EntryProposal;

  /** A proposal that waits, and a way to change what the judge will say. */
  async function waiting(): Promise<{ port: FakeProposalPort; ref: string; judge: FakeQuoteSupportPort }> {
    const judge = new FakeQuoteSupportPort(failed);
    judge.switchOn("acme");
    const port = new FakeProposalPort(judge, () => false, () => true);
    const first = await port.propose(proposal);
    if (first.outcome !== "waiting") throw new Error(first.outcome);
    return { port, ref: first.ref, judge };
  }

  it("lets no late verdict overtake a gate that went red while the proposal waited", async () => {
    const { port, ref, judge } = await waiting();
    port.exception = "quality-gate";
    judge.verdict = supported;
    expect(await port.settle(ref, 1)).toMatchObject({ outcome: "created", exception: "quality-gate" });
  });

  it("keeps waiting, then releases on a late supported", async () => {
    const { port, ref, judge } = await waiting();
    expect(await port.settle(ref, 1)).toEqual({ outcome: "waiting", ref });
    judge.verdict = supported;
    expect(await port.settle(ref, 2)).toMatchObject({ outcome: "created", exception: null });
  });

  it("sends a late partial to a person", async () => {
    const { port, ref, judge } = await waiting();
    judge.verdict = { support: "partial", confidence: 0.5 };
    expect(await port.settle(ref, 2)).toMatchObject({ outcome: "created", exception: "quote-support" });
  });

  it("sends it to a person after 24 hours without an answer", async () => {
    const { port, ref } = await waiting();
    expect(await port.settle(ref, 24)).toMatchObject({ outcome: "created", exception: "quote-support" });
  });

  it("takes an attachment to a person where the check is on, and asks nothing outside", async () => {
    const judge = new FakeQuoteSupportPort(supported);
    judge.switchOn("acme");
    const port = new FakeProposalPort(judge, () => false, () => true);
    port.storeAttachment(proposal.source.id);
    const first = await port.propose(proposal);
    if (first.outcome !== "waiting") throw new Error(first.outcome);
    expect(await port.settle(first.ref, 0)).toMatchObject({ outcome: "created", exception: "quote-support" });
    expect(judge.requests).toEqual([]);
  });

  it("holds nothing back for an attachment where the check is off", async () => {
    const port = new FakeProposalPort(new FakeQuoteSupportPort(supported));
    port.storeAttachment(proposal.source.id);
    expect(await port.propose(proposal)).toMatchObject({ outcome: "created", exception: null });
  });

  it("is off by default: nothing is switched on, nothing is held", async () => {
    expect(await new FakeProposalPort().propose(proposal)).toMatchObject({ outcome: "created", exception: null });
  });

  it("without the support use answers created, asks no judge, and nothing waits", async () => {
    const judge = new FakeQuoteSupportPort({ support: "unsupported", confidence: 0.2 });
    judge.switchOn("acme");
    const port = new FakeProposalPort(judge, () => false, () => false);
    const first = await port.propose(proposal);
    if (first.outcome !== "created") throw new Error(first.outcome);
    expect(first.exception).toBeNull();
    expect(judge.requests).toEqual([]);
    expect(await port.settle(first.ref, 0)).toMatchObject({ outcome: "refused", code: "not-waiting" });
  });

  it("switches the use per scope", async () => {
    const port = new FakeProposalPort(new FakeQuoteSupportPort(supported), () => false, (scope) => scope === "acme");
    expect((await port.propose(proposal)).outcome).toBe("waiting");
    expect((await port.propose({ ...proposal, scope: "beta" })).outcome).toBe("created");
  });

  it("asks the judge in settle and not before, the first time with 0 hours", async () => {
    const { port, ref, judge } = await waiting();
    expect(judge.requests).toEqual([]);
    expect(await port.settle(ref, 0)).toEqual({ outcome: "waiting", ref });
    expect(judge.requests).toHaveLength(1);
  });

  it("lets no agreeing relation verdict overtake a gate on a link", async () => {
    const port = new FakeLinkSettlePort();
    port.hold("acme", "link-1");
    port.exception = "quality-gate";
    expect(await port.settle("acme", "link-1", { relation: "agrees", confidence: 0.9 }, 0)).toEqual({ outcome: "person", exception: "quality-gate" });
  });

  it("sends a link with an unconfirmed end to a person, even on a clear yes", async () => {
    const port = new FakeLinkSettlePort();
    port.hold("acme", "link-1");
    port.loseEligibility("acme", "link-1");
    expect(await port.settle("acme", "link-1", { relation: "agrees", confidence: 0.99 }, 0)).toEqual({ outcome: "person", exception: RELATION_EXCEPTION });
  });

  it("takes the ends of a held link for confirmed unless told otherwise", async () => {
    const port = new FakeLinkSettlePort();
    port.hold("acme", "link-1");
    port.hold("acme", "link-2");
    for (const link of ["link-1", "link-2"]) {
      expect(await port.settle("acme", link, { relation: "agrees", confidence: 0.9 }, 0)).toEqual({ outcome: "adopted" });
    }
  });

  it("adopts a held link on a clear yes, and on nothing less", async () => {
    const port = new FakeLinkSettlePort();
    port.hold("acme", "a");
    port.hold("acme", "b");
    port.hold("acme", "c");
    expect(await port.settle("acme", "a", { relation: "agrees", confidence: RELATION_MIN_CONFIDENCE }, 0)).toEqual({ outcome: "adopted" });
    expect(await port.settle("acme", "b", { relation: "agrees", confidence: 0.79 }, 0)).toEqual({ outcome: "person", exception: RELATION_EXCEPTION });
    expect(await port.settle("acme", "c", { relation: "not-judged", reason: "budget" }, 1)).toEqual({ outcome: "waiting" });
    expect(await port.settle("acme", "d", { relation: "agrees", confidence: 0.9 }, 0)).toEqual({ outcome: "refused", code: "not-waiting" });
    expect(await port.settle("beta", "c", { relation: "agrees", confidence: 0.9 }, 0)).toEqual({ outcome: "refused", code: "not-waiting" });
  });
});
