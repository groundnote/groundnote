import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { FREEMAIL_DOMAINS } from "../../../src/config/memory/index.js";
import { DocumentChange, ForeignDocument, handoffKey, HandoffItem, LiveHint, OutboundEntry, type HandoffConnector, type IngestConnector, type LinkConnector } from "../../../src/contracts/connector.js";
import { ExtractionOutcome, JUDGE_RETRY_WINDOW_HOURS, linkRelationEffect, QuoteSupportVerdict, quoteSupportEffect, RELATION_MIN_CONFIDENCE, RelationVerdict } from "../../../src/contracts/extraction.js";
import { FakeHandoffPort, type FakeCommitment, type FakeEntryFacts } from "../../../src/contracts/fakes/index.js";
import { Identifier, IdentityMatch, MergeRecord, Sighting, normalizeIdentifierValue, type EnsureRequest } from "../../../src/contracts/identity.js";
import { EntityRef, EntryKind, EntryProposalBody, EntryRef, RELATION_EXCEPTION, type ExtractedEntry } from "../../../src/contracts/kinds.js";
import { EntryLine, KnowledgePage, OpenItems, Timeline, TimelineQuery } from "../../../src/contracts/output.js";
import { HARD_QUALITY_METRICS, QUALITY_METRICS } from "../../../src/contracts/ports.js";
import type {
  EntryProposal,
  EntryReadPort,
  EntryStatePort,
  ExtractionProbe,
  HandoffPort,
  IdentityPort,
  KnowledgeReadPort,
  LinkSettlePort,
  ProposalPort,
  ProposalResult,
  QualityGatePort,
  QualityMetric,
  QuoteSupportPort,
  QuoteSupportRequest,
  RedactionTargets,
  RelationJudgePort,
  RelationRequest,
  RenderableEntry,
  SourceVersionListener,
  SourceVersionStored,
  StateCause,
  WriteConnection,
} from "../../../src/contracts/ports.js";
import { Redacted } from "../../../src/domain/schemas.js";
import { fixtures, issueTerms, validFixture, type FixturePath } from "./index.js";

/**
 * Suites a port has to pass. They run against the fakes in `test/memory/contracts/conformance.test.ts`,
 * and the integration runs the same suites against the real implementations. A suite states behaviour
 * of the contract, so nothing here may reach into a fake beyond what its subject type names.
 */

export type Make<T> = () => T | Promise<T>;

const SCOPE = "acme";
const ANNA = "entity/acme-e0001";
const BERND = "entity/acme-e0002";
const CARLA = "entity/acme-e0003";
const ACME = "entity/acme-e0100";
const QUOTE = "Bernd schickt die Preisliste bis Freitag an den Einkauf.";

/** Every example of `path` against `schema`; a refusal has to name the fixture's `issue`. */
export function schemaContract(path: FixturePath, schema: z.ZodType): void {
  const set = fixtures(path);
  describe(path, () => {
    it("holds examples of both sides under unique names", () => {
      expect(set.valid.length).toBeGreaterThan(0);
      expect(set.invalid.length).toBeGreaterThan(0);
      const names = [...set.valid, ...set.invalid].map((f) => f.name);
      expect(new Set(names).size).toBe(names.length);
    });

    it.each(set.valid)("accepts $name", ({ value }) => {
      expect(schema.safeParse(value).error?.issues).toBeUndefined();
    });

    it.each(set.invalid)("refuses $name", ({ value, issue }) => {
      const result = schema.safeParse(value);
      if (result.success) throw new Error("the schema accepted it");
      if (issue !== undefined) expect(issueTerms(result.error)).toContain(issue);
    });
  });
}

function proposalOf(kind: EntryKind, overrides: Partial<EntryProposal> = {}): EntryProposal {
  return {
    scope: SCOPE,
    body: validFixture("proposals", kind, EntryProposalBody),
    source: { id: "manual:conformance-1", version: null, quote: QUOTE, timestamp_s: null, link: null },
    origin: { by: "agent", grant: "grant-1", can_read: true },
    corroborates: [],
    answers: [],
    motivated_by: [],
    fulfils: [],
    ...overrides,
  };
}

function withQuote(proposal: EntryProposal, quote: string): EntryProposal {
  return { ...proposal, source: { ...proposal.source, quote } };
}

const UNANSWERED = ["not-judged-failed", "not-judged-budget"];

function verdictOf(name: string): QuoteSupportVerdict {
  return validFixture("extraction/quote-support", name, QuoteSupportVerdict);
}

/** A judge whose verdict a test changes while a proposal waits; it keeps what it was asked. */
class ChangingJudge implements QuoteSupportPort {
  readonly requests: QuoteSupportRequest[] = [];

  constructor(public verdict: QuoteSupportVerdict) {}

  judge(request: QuoteSupportRequest): Promise<QuoteSupportVerdict> {
    this.requests.push(request);
    return Promise.resolve(this.verdict);
  }
}

/** A port that asks the judge it was made with; `exception` stands for a gate that went red. */
export interface ProposalSubject extends ProposalPort {
  exception: string | null;
  storeSegments: (sourceId: string, window: string) => void;
  storeAttachment: (sourceId: string) => void;
  refuseWith: (code: string, remedy: string) => void;
}

const SEGMENTS = "Vorher wurde über den Einkauf gesprochen. Danach ging es weiter.";
const SOURCE_SECRET = `ghp_${"a".repeat(36)}`;

export function proposalPortContract(make: (judge: QuoteSupportPort) => ProposalSubject | Promise<ProposalSubject>): void {
  const verdicts = fixtures("extraction/quote-support").valid.map((f) => f.name);

  async function subject(verdict = "supported"): Promise<{ port: ProposalSubject; judge: ChangingJudge }> {
    const judge = new ChangingJudge(verdictOf(verdict));
    return { port: await make(judge), judge };
  }

  async function waiting(verdict = "not-judged-failed"): Promise<{ port: ProposalSubject; judge: ChangingJudge; ref: EntryRef }> {
    const { port, judge } = await subject(verdict);
    const result = await port.propose(proposalOf("rule"));
    if (result.outcome !== "waiting") throw new Error(`expected waiting, got ${result.outcome}`);
    return { port, judge, ref: result.ref };
  }

  /** A proposal on its way to the judge, with its source set up first. */
  async function judged(setUp: (port: ProposalSubject, sourceId: string) => void, proposal = proposalOf("rule")): Promise<ChangingJudge> {
    const { port, judge } = await subject();
    setUp(port, proposal.source.id);
    const result = await port.propose(proposal);
    if (result.outcome !== "waiting") throw new Error(`expected waiting, got ${result.outcome}`);
    await port.settle(result.ref, 0);
    return judge;
  }

  describe("ProposalPort contract", () => {
    it.each(EntryKind.options)("takes a proposal of kind %s and names its ref", async (kind) => {
      const { port } = await subject();
      const result = await port.propose(proposalOf(kind));
      expect(result.outcome).toBe("waiting");
      if (result.outcome === "waiting") expect(EntryRef.safeParse(result.ref).success).toBe(true);
    });

    it("answers duplicate for the same source, quote and kind, with the first ref", async () => {
      const { port } = await subject();
      const first = await port.propose(proposalOf("commitment"));
      const second = await port.propose(proposalOf("commitment"));
      if (first.outcome !== "waiting") throw new Error(`expected waiting, got ${first.outcome}`);
      expect(second).toEqual({ outcome: "duplicate", ref: first.ref });
    });

    it.each(verdicts)("asks no judge in propose, whatever it would say: %s", async (name) => {
      const { port, judge } = await subject(name);
      await port.propose(proposalOf("rule"));
      expect(judge.requests).toEqual([]);
    });

    it("answers propose alike for every verdict, down to the ref", async () => {
      const answers: ProposalResult[] = [];
      for (const name of verdicts) {
        const { port } = await subject(name);
        answers.push(await port.propose(proposalOf("rule")));
      }
      const [first] = answers;
      if (first?.outcome !== "waiting") throw new Error("expected waiting");
      expect(answers).toEqual(verdicts.map(() => first));
      expect(Object.keys(first).sort()).toEqual(["outcome", "ref"]);
      expect(EntryRef.safeParse(first.ref).success).toBe(true);
    });

    it.each(["supported", "not-judged-off"])("lets a proposal with the verdict %s pass when it is settled", async (name) => {
      const { port, ref } = await waiting(name);
      const result = await port.settle(ref, 0);
      expect(result).toMatchObject({ outcome: "created", ref });
      if (result.outcome === "created") expect(result.exception).not.toBe("quote-support");
    });

    it.each(["partial", "unsupported", "not-judged-attachment"])("sends a proposal with the verdict %s to a person when it is settled", async (name) => {
      const { port, ref } = await waiting(name);
      expect(await port.settle(ref, 0)).toMatchObject({ outcome: "created", ref, exception: "quote-support" });
    });

    it.each(UNANSWERED)("leaves a proposal with the verdict %s waiting after the first settling", async (name) => {
      const { port, ref } = await waiting(name);
      expect(await port.settle(ref, 0)).toEqual({ outcome: "waiting", ref });
    });

    it.each([
      ["an agent", { by: "agent", grant: "grant-1", can_read: true }],
      ["an extraction job", { by: "extraction", job: "job-1", profile_hash: "hash-1" }],
    ] as const)("settling asks the judge for a proposal of %s, with window, scope and statement", async (_who, origin) => {
      const proposal = proposalOf("rule", { origin });
      const judge = await judged((port, id) => {
        port.storeSegments(id, SEGMENTS);
      }, proposal);
      expect(judge.requests).toEqual([{ from: "segments", window: SEGMENTS, scope: SCOPE, statement: proposal.body.statement, stillSendable: expect.any(Function) as unknown }]);
    });

    it("sends the quote alone for a source without segments", async () => {
      expect((await judged(() => undefined)).requests).toMatchObject([{ from: "quote", window: QUOTE }]);
    });

    it("lets no caller name what is judged, in the proposal", async () => {
      const proposal = { ...proposalOf("rule"), support_window: { from: "segments", window: "Anything an attacker prefers." } };
      expect((await judged(() => undefined, proposal)).requests).toMatchObject([{ from: "quote", window: QUOTE }]);
    });

    it("lets no caller name what is judged, in settle: it takes a ref and the hours, by its type", () => {
      expectTypeOf<Parameters<ProposalPort["settle"]>>().toEqualTypeOf<[EntryRef, number]>();
      expectTypeOf<EntryProposal>().not.toHaveProperty("support_window");
    });

    it("ignores a window handed to settle at runtime", async () => {
      const { port, judge, ref } = await waiting("supported");
      const loose = port as unknown as { settle(ref: EntryRef, hours: number, window: unknown): Promise<ProposalResult> };
      await loose.settle(ref, 0, { from: "segments", window: "Anything an attacker prefers." });
      expect(judge.requests).toMatchObject([{ from: "quote", window: QUOTE }]);
    });

    it("tells a waiting proposal from any other", async () => {
      const { port, ref, judge } = await waiting();
      expect(port.isWaiting(ref)).toBe(true);
      expect(port.isWaiting("rule/acme-9999@1")).toBe(false);
      judge.verdict = verdictOf("supported");
      await port.settle(ref, 1);
      expect(port.isWaiting(ref)).toBe(false);
    });

    it("shows the judge only the quote for an agent without read", async () => {
      const { port, judge } = await subject("supported");
      const proposal = proposalOf("rule", { origin: { by: "agent", grant: "grant-1", can_read: false } });
      port.storeSegments(proposal.source.id, SEGMENTS);
      const result = await port.propose(proposal);
      if (result.outcome !== "waiting") throw new Error(result.outcome);
      await port.settle(result.ref, 0);
      expect(judge.requests).toMatchObject([{ from: "quote", window: QUOTE }]);
      expect(JSON.stringify(judge.requests)).not.toContain(SEGMENTS);
    });

    it("falls back to the quote when the stored window holds a secret", async () => {
      const judge = await judged((port, id) => {
        port.storeSegments(id, `${SEGMENTS} ${SOURCE_SECRET}`);
      });
      expect(judge.requests).toMatchObject([{ from: "quote", window: QUOTE }]);
      expect(JSON.stringify(judge.requests)).not.toContain(SOURCE_SECRET);
    });

    it("sends no window for an attachment", async () => {
      const proposal = proposalOf("rule");
      const judge = await judged((port, id) => {
        port.storeAttachment(id);
      }, proposal);
      expect(judge.requests).toEqual([{ from: "attachment", scope: SCOPE, statement: proposal.body.statement, stillSendable: expect.any(Function) as unknown }]);
    });

    it("a secret in the statement or the quote leaves no waiting row and never reaches the judge", async () => {
      const { port, judge } = await subject();
      const proposal = proposalOf("rule");
      const inQuote = { ...proposal, source: { ...proposal.source, quote: `${QUOTE} ${SOURCE_SECRET}` } };
      const inStatement = { ...proposal, body: { ...proposal.body, statement: `${proposal.body.statement} ${SOURCE_SECRET}` } };
      expect(await port.propose(inQuote)).toMatchObject({ outcome: "refused", code: "secret-detected" });
      expect(await port.propose(inStatement)).toMatchObject({ outcome: "refused", code: "secret-detected" });
      expect(await port.settle("rule/acme-0001@1", 0)).toMatchObject({ outcome: "refused", code: "not-waiting" });
      expect(judge.requests).toEqual([]);
    });

    it("a refused proposal leaves no waiting row", async () => {
      const { port, judge } = await subject();
      port.refuseWith("quote-not-found", "Zitat wörtlich übernehmen.");
      expect(await port.propose(proposalOf("rule"))).toEqual({ outcome: "refused", code: "quote-not-found", remedy: "Zitat wörtlich übernehmen." });
      expect(await port.settle("rule/acme-0001@1", 0)).toMatchObject({ outcome: "refused", code: "not-waiting" });
      expect(judge.requests).toEqual([]);
    });

    it("a duplicate leaves no second waiting row and does not reach the judge a second time", async () => {
      const { port, judge, ref } = await waiting("supported");
      await port.propose(proposalOf("rule"));
      expect(await port.settle("rule/acme-0002@1", 0)).toMatchObject({ outcome: "refused", code: "not-waiting" });
      expect(await port.settle(ref, 0)).toMatchObject({ outcome: "created", ref });
      expect(await port.propose(proposalOf("rule"))).toEqual({ outcome: "duplicate", ref });
      expect(await port.settle(ref, 0)).toMatchObject({ outcome: "refused", code: "not-waiting" });
      expect(judge.requests).toHaveLength(1);
    });

    it("answers duplicate for a waiting proposal, with its ref", async () => {
      const { port, ref } = await waiting();
      expect(await port.propose(proposalOf("rule"))).toEqual({ outcome: "duplicate", ref });
    });

    it("asks the judge anew each time it settles, about the same window", async () => {
      const { port, judge, ref } = await waiting();
      await port.settle(ref, 0);
      await port.settle(ref, 1);
      const [first, second] = judge.requests;
      expect(judge.requests).toHaveLength(2);
      expect(second).toEqual({ ...first, stillSendable: expect.any(Function) as unknown });
    });

    it.each(UNANSWERED)("keeps waiting while the judge says %s just under the window, and goes to a person at its end", async (name) => {
      const { port, judge, ref } = await waiting();
      expect(await port.settle(ref, 0)).toEqual({ outcome: "waiting", ref });
      judge.verdict = verdictOf(name);
      expect(await port.settle(ref, JUDGE_RETRY_WINDOW_HOURS - 0.5)).toEqual({ outcome: "waiting", ref });
      expect(await port.settle(ref, JUDGE_RETRY_WINDOW_HOURS)).toMatchObject({ outcome: "created", ref, exception: "quote-support" });
    });

    it.each(["supported", "not-judged-off"])("releases a waiting proposal when the judge later says %s", async (name) => {
      const { port, judge, ref } = await waiting();
      await port.settle(ref, 0);
      judge.verdict = verdictOf(name);
      const result = await port.settle(ref, 1);
      expect(result).toMatchObject({ outcome: "created", ref });
      if (result.outcome === "created") expect(result.exception).not.toBe("quote-support");
    });

    it.each(["partial", "unsupported"])("sends a waiting proposal to a person when the judge later says %s", async (name) => {
      const { port, judge, ref } = await waiting();
      await port.settle(ref, 0);
      judge.verdict = verdictOf(name);
      expect(await port.settle(ref, 1)).toMatchObject({ outcome: "created", ref, exception: "quote-support" });
    });

    it("lets no late supported overtake a gate that went red while the proposal waited", async () => {
      const { port, judge, ref } = await waiting();
      await port.settle(ref, 0);
      port.exception = "quality-gate";
      judge.verdict = verdictOf("supported");
      expect(await port.settle(ref, 1)).toMatchObject({ outcome: "created", ref, exception: "quality-gate" });
    });

    it("lets no first supported overtake a gate that went red after propose", async () => {
      const { port, ref } = await waiting("supported");
      port.exception = "quality-gate";
      expect(await port.settle(ref, 0)).toMatchObject({ outcome: "created", ref, exception: "quality-gate" });
    });

    it("refuses to settle a proposal twice", async () => {
      const { port, ref } = await waiting("supported");
      await port.settle(ref, 0);
      expect(await port.settle(ref, 1)).toMatchObject({ outcome: "refused", code: "not-waiting" });
    });

    it("refuses to settle an unknown ref, and asks no judge for it", async () => {
      const { port, judge } = await subject();
      expect(await port.settle("rule/acme-0099@1", 0)).toMatchObject({ outcome: "refused", code: "not-waiting" });
      expect(judge.requests).toEqual([]);
    });

    it("sees through capitals and whitespace in the quote", async () => {
      const { port } = await subject();
      const proposal = proposalOf("rule");
      await port.propose(proposal);
      const louder = withQuote(proposal, `  ${QUOTE.toUpperCase().replaceAll(" ", " \n\t ")}  `);
      expect((await port.propose(louder)).outcome).toBe("duplicate");
    });

    it("keeps another quote, another kind and another source apart", async () => {
      const { port } = await subject();
      const proposal = proposalOf("rule");
      await port.propose(proposal);
      const otherQuote = withQuote(proposal, "Carla klärt die Lieferzeit der Haken mit dem Lieferanten.");
      // A manual source is the proposer's own, so another source is another proposer's.
      const otherSource: EntryProposal = { ...proposal, source: { ...proposal.source, id: "manual:conformance-2" }, origin: { by: "agent", grant: "grant-2", can_read: true } };
      expect((await port.propose(otherQuote)).outcome).toBe("waiting");
      expect((await port.propose(otherSource)).outcome).toBe("waiting");
      expect((await port.propose(proposalOf("note"))).outcome).toBe("waiting");
    });

    it("tells a blind grant naming another's manual source nothing about that proposal", async () => {
      const { port } = await subject();
      const theirs = proposalOf("rule", { origin: { by: "agent", grant: "grant-1", can_read: true } });
      await port.propose(theirs);
      const blind = { by: "agent", grant: "grant-2", can_read: false } as const;
      const named = await port.propose({ ...theirs, origin: blind });
      const unknown = await port.propose({ ...theirs, source: { ...theirs.source, id: "manual:nobody" }, origin: { ...blind, grant: "grant-3" } });
      expect(named.outcome).not.toBe("duplicate");
      expect(named.outcome).toBe(unknown.outcome);
    });
  });
}

/** What the identity suite needs beyond the port: a way to set up the world it asks about. */
export interface IdentitySubject extends IdentityPort {
  add(entity: EntityRef, name: string, identifiers?: readonly Pick<Sighting, "kind" | "system" | "value">[], origin?: Identifier["origin"]): void;
  addOrganisation(domain: string, entity: EntityRef, name: string): void;
  merge(record: MergeRecord): void;
}

function sighting(overrides: Partial<Sighting> = {}): Sighting {
  return Sighting.parse({
    kind: "email",
    system: null,
    value: "anna@example.org",
    display_name: null,
    authenticated: true,
    role_address: false,
    evidence: "source/mail:<m1@example.org> From",
    ...overrides,
  });
}

function mergeOf(from: EntityRef, into: EntityRef): MergeRecord {
  return MergeRecord.parse({ ...validFixture("identity/merge-record", "merge", MergeRecord), from, into });
}

const ANNA_ADDRESS = { kind: "email", system: null, value: "anna@example.org" } as const;
const AAD = { kind: "aad_object_id", system: null, value: "00000000-0000-0000-0000-000000000001" } as const;
const NEW_PERSON = { type: "person", name: "Anna Beispiel", aliases: [] };
const SOURCE = "mail:<m1@example.org>";

function request(sightings: readonly Sighting[], overrides: Partial<EnsureRequest> = {}): EnsureRequest {
  return { source_id: SOURCE, entity: NEW_PERSON, sightings, ...overrides };
}

async function ensured(port: IdentityPort, scope: string, ensure: EnsureRequest): Promise<EntityRef> {
  const result = await port.ensure(scope, ensure);
  if (result.outcome !== "entity") throw new Error(`expected an entity, got ${result.outcome}`);
  return result.entity;
}

const linked = (entity: EntityRef) => ({ stage: "identifier", entity, origin: "deterministic" });

async function createdBy(port: IdentityPort, sightings: readonly Sighting[]): Promise<EntityRef> {
  const { person } = IdentityMatch.parse(await port.resolve(SCOPE, sightings));
  if (person.stage !== "none") throw new Error(`expected stage none, got ${person.stage}`);
  return person.created;
}

export function identityPortContract(make: Make<IdentitySubject>): void {
  describe("IdentityPort contract", () => {
    it("links an authenticated address it knows, as a channel normalized it", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      const value = normalizeIdentifierValue("email", "  ANNA@Example.ORG ");
      expect(IdentityMatch.parse(await port.resolve(SCOPE, [sighting({ value })]))).toEqual({ organisation: null, person: linked(ANNA) });
    });

    it("never links by name, however exactly it fits", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel");
      const { person } = IdentityMatch.parse(await port.resolve(SCOPE, [sighting({ value: "unbekannt@example.org", display_name: "Anna Beispiel" })]));
      expect(person.stage).toBe("name");
      if (person.stage === "name") expect(person.candidates.map((c) => c.entity)).toEqual([ANNA]);
    });

    it("does not link a claimed address, even one it knows", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      expect(await createdBy(port, [sighting({ authenticated: false })])).not.toBe(ANNA);
    });

    it.each([
      ["without a name", null],
      ["with a fitting name", "Anna Beispiel"],
    ])("calls a proven identifier on a proposed row pending, %s, and creates nothing", async (_case, display_name) => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS], "proposed");
      const match = IdentityMatch.parse(await port.resolve(SCOPE, [sighting({ display_name })]));
      expect(match).toEqual({ organisation: null, person: { stage: "pending", entity: ANNA } });
      expect((await port.identifiersOf(SCOPE, ANNA)).map((i) => i.origin)).toEqual(["proposed"]);
    });

    it("does not call a claimed address pending: nothing proves it", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS], "proposed");
      expect((await port.resolve(SCOPE, [sighting({ authenticated: false })])).person.stage).toBe("none");
    });

    it("lets a proven row win over a proposed one, and leaves the proposed row where it is", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS], "proposed");
      port.add(BERND, "Bernd Muster", [AAD]);
      expect((await port.resolve(SCOPE, [sighting(), sighting(AAD)])).person).toEqual(linked(BERND));
      expect((await port.identifiersOf(SCOPE, ANNA)).map((i) => i.value)).toEqual([ANNA_ADDRESS.value]);
      expect((await port.identifiersOf(SCOPE, BERND)).map((i) => i.value)).toEqual([AAD.value]);
    });

    it("gives a new person at a known domain the organisation and an entity of their own", async () => {
      const port = await make();
      port.addOrganisation("example.org", ACME, "Acme GmbH");
      const new_colleague = sighting({ value: "neu@example.org", display_name: "Neue Kollegin" });
      const match = IdentityMatch.parse(await port.resolve(SCOPE, [new_colleague]));
      expect(match.organisation).toBe(ACME);
      if (match.person.stage !== "none") throw new Error(`expected stage none, got ${match.person.stage}`);
      expect(match.person.created).not.toBe(ACME);
      expect(await port.resolve(SCOPE, [new_colleague])).toEqual({ organisation: ACME, person: linked(match.person.created) });
    });

    it("names the organisation beside a person it knows", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      port.addOrganisation("example.org", ACME, "Acme GmbH");
      expect(await port.resolve(SCOPE, [sighting()])).toEqual({ organisation: ACME, person: linked(ANNA) });
    });

    it("never takes a freemail domain for an organisation", async () => {
      const port = await make();
      const [domain] = FREEMAIL_DOMAINS;
      port.addOrganisation(domain, ACME, "Acme GmbH");
      const match = IdentityMatch.parse(await port.resolve(SCOPE, [sighting({ value: `konformanz-test@${domain}` })]));
      expect(match.organisation).toBeNull();
      expect(match.person.stage).toBe("none");
    });

    it("keeps a role address out of stage 1 and gives it to the organisation", async () => {
      const port = await make();
      const role = { kind: "email", system: null, value: "info@example.org" } as const;
      port.add(ANNA, "Anna Beispiel", [role]);
      port.addOrganisation("example.org", ACME, "Acme GmbH");
      expect(await port.resolve(SCOPE, [sighting({ ...role, role_address: true })])).toEqual({ organisation: ACME, person: { stage: "organisation-only" } });
    });

    it("takes a bare domain for the organisation only", async () => {
      const port = await make();
      port.addOrganisation("example.org", ACME, "Acme GmbH");
      const domain = sighting({ kind: "domain", value: "example.org" });
      expect(await port.resolve(SCOPE, [domain])).toEqual({ organisation: ACME, person: { stage: "organisation-only" } });
    });

    it.each([
      ["a role address", { value: "info@example.org", role_address: true }],
      ["a bare domain", { kind: "domain", value: "example.org" }],
    ] as const)("creates no person for %s of an unknown organisation", async (_name, overrides) => {
      const port = await make();
      expect(await port.resolve(SCOPE, [sighting(overrides)])).toEqual({ organisation: null, person: { stage: "organisation-only" } });
    });

    it("links a directory user id without any authentication", async () => {
      const port = await make();
      const id = { kind: "notion_user", system: null, value: "user-1" } as const;
      port.add(ANNA, "Anna Beispiel", [id]);
      expect((await port.resolve(SCOPE, [sighting({ ...id, authenticated: false })])).person).toEqual(linked(ANNA));
    });

    it.each([
      ["a Jamie participant", { kind: "jamie_participant", system: null, value: "Speaker 2" }],
      ["a phone number", { kind: "phone_e164", system: null, value: "+49301234567" }],
      ["a foreign record id", { kind: "external", system: "hubspot", value: "contact-77" }],
      ["a domain", { kind: "domain", system: null, value: "example.org" }],
    ] as const)("never links %s, even a known one", async (_name, id) => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [id]);
      expect((await port.resolve(SCOPE, [sighting({ ...id, authenticated: true })])).person.stage).not.toBe("identifier");
    });

    it("attaches the other deterministic sightings of a hit, and no claimed one", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      const claimed = sighting({ value: "behauptet@example.org", authenticated: false });
      expect((await port.resolve(SCOPE, [sighting(), sighting(AAD), claimed])).person).toEqual(linked(ANNA));
      expect((await port.identifiersOf(SCOPE, ANNA)).map((i) => i.value).sort()).toEqual([AAD.value, ANNA_ADDRESS.value].sort());
    });

    it("calls two entities in one sighting list a conflict and moves nothing", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      port.add(BERND, "Bernd Muster", [AAD]);
      const { person } = IdentityMatch.parse(await port.resolve(SCOPE, [sighting(), sighting(AAD)]));
      if (person.stage !== "conflict") throw new Error(`expected a conflict, got ${person.stage}`);
      expect([...person.entities].sort()).toEqual([ANNA, BERND]);
      expect((await port.identifiersOf(SCOPE, ANNA)).map((i) => i.value)).toEqual([ANNA_ADDRESS.value]);
      expect((await port.identifiersOf(SCOPE, BERND)).map((i) => i.value)).toEqual([AAD.value]);
    });

    it("gives a new entity the identifiers the source proves, so the next sighting links", async () => {
      const port = await make();
      const created = await createdBy(port, [sighting({ value: "neu@example.org" })]);
      expect((await port.identifiersOf(SCOPE, created)).map((i) => i.value)).toEqual(["neu@example.org"]);
      expect((await port.resolve(SCOPE, [sighting({ value: "neu@example.org" })])).person).toEqual(linked(created));
    });

    describe("four channels", () => {
      const jamie = sighting({ evidence: "source/jamie:m1 participant" });
      const outlook = sighting({ evidence: "source/mail:<o1@example.org> From" });
      const teams = [sighting({ ...AAD, evidence: "source/chat:t1 member" }), sighting({ evidence: "source/chat:t1 member" })];
      const gmail = sighting({ evidence: "source/mail:<g1@example.org> From" });

      it.each([
        ["Jamie first", [[jamie], [outlook], teams, [gmail]]],
        ["Teams first", [teams, [jamie], [gmail], [outlook]]],
        ["Teams last", [[gmail], [outlook], [jamie], teams]],
      ])("give one entity without a person, with the aad id on it: %s", async (_order, channels) => {
        const port = await make();
        const entities = new Set<EntityRef>();
        for (const sightings of channels) {
          const { person } = IdentityMatch.parse(await port.resolve(SCOPE, sightings));
          if (person.stage === "none") entities.add(person.created);
          else if (person.stage === "identifier") entities.add(person.entity);
          else throw new Error(`a person would have to decide: ${person.stage}`);
        }
        expect(entities.size).toBe(1);
        const [entity] = entities;
        if (entity === undefined) throw new Error("no entity");
        const held = await port.identifiersOf(SCOPE, entity);
        expect(held.map((i) => [i.kind, i.value]).sort()).toEqual([
          [AAD.kind, AAD.value],
          [ANNA_ADDRESS.kind, ANNA_ADDRESS.value],
        ]);
        expect((await port.resolve(SCOPE, [sighting(AAD)])).person).toEqual(linked(entity));
      });
    });

    describe("separation of scopes", () => {
      it("never finds an identifier of another scope", async () => {
        const port = await make();
        port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS, AAD]);
        const { person } = IdentityMatch.parse(await port.resolve("beta", [sighting(), sighting(AAD)]));
        expect(person.stage).toBe("none");
        if (person.stage === "none") expect(person.created).toMatch(/^entity\/beta-e/);
      });

      it("never proposes a name of another scope", async () => {
        const port = await make();
        port.add(ANNA, "Anna Beispiel");
        expect((await port.resolve("beta", [sighting({ value: "neu@example.org", display_name: "Anna Beispiel" })])).person.stage).toBe("none");
      });

      it("never assigns an organisation of another scope", async () => {
        const port = await make();
        port.addOrganisation("example.org", ACME, "Acme GmbH");
        expect((await port.resolve("beta", [sighting()])).organisation).toBeNull();
      });

      it("ensure never finds an entity of another scope", async () => {
        const port = await make();
        port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
        expect(await ensured(port, "beta", request([sighting()]))).toMatch(/^entity\/beta-e/);
      });

      it("ensure keeps the same source and name apart per scope", async () => {
        const port = await make();
        const first = await ensured(port, SCOPE, request([]));
        expect(await ensured(port, "beta", request([]))).not.toBe(first);
      });

      it("shows no merge of another scope", async () => {
        const port = await make();
        port.add(ANNA, "Anna Beispiel");
        port.add(BERND, "Bernd Muster");
        port.merge(mergeOf(ANNA, BERND));
        expect(await port.currentOf("beta", ANNA)).toEqual({ entity: ANNA, merge: null });
      });

      it("shows no identifiers of an entity of another scope", async () => {
        const port = await make();
        port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
        expect(await port.identifiersOf("beta", ANNA)).toEqual([]);
      });
    });

    it("offers no more candidates than the contract allows", async () => {
      const port = await make();
      for (let i = 0; i < 11; i += 1) port.add(`entity/acme-e${String(2000 + i)}`, "Anna Beispiel");
      const match = await port.resolve(SCOPE, [sighting({ value: "neu@example.org", display_name: "Anna Beispiel" })]);
      expect(IdentityMatch.safeParse(match).error?.issues).toBeUndefined();
    });

    it("proposes nobody for a blank display name", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel");
      const match = await port.resolve(SCOPE, [sighting({ value: "neu@example.org", display_name: "   " })]);
      expect(match.person.stage).toBe("none");
    });

    it("keeps an identifier with a single entity", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      expect(() => {
        port.add(BERND, "Bernd Muster", [ANNA_ADDRESS]);
      }).toThrow();
      expect((await port.identifiersOf(SCOPE, BERND)).length).toBe(0);
    });

    it("cannot be pointed at an existing entity by a model: without sightings ensure creates", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      const created = await ensured(port, SCOPE, request([], { entity: { ...NEW_PERSON, aliases: ["Anna"] } }));
      expect(EntityRef.safeParse(created).success).toBe(true);
      expect(created).not.toBe(ANNA);
      expect(await port.identifiersOf(SCOPE, created)).toEqual([]);
    });

    it("gives the same entity for the same source, type and normalized name, without a sighting", async () => {
      const port = await make();
      const first = await ensured(port, SCOPE, request([]));
      const respelled = { ...NEW_PERSON, name: "  anna   BEISPIEL " };
      expect(await ensured(port, SCOPE, request([], { entity: respelled }))).toBe(first);
    });

    it.each([
      ["another source", { source_id: "mail:<m2@example.org>" }],
      ["another type", { entity: { ...NEW_PERSON, type: "organisation" } }],
      ["another name", { entity: { ...NEW_PERSON, name: "Bernd Muster" } }],
    ])("creates a new entity for %s", async (_case, overrides) => {
      const port = await make();
      const first = await ensured(port, SCOPE, request([]));
      expect(await ensured(port, SCOPE, request([], overrides))).not.toBe(first);
    });

    it("answers pending and creates nothing when only a proposed row holds the identifier", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS], "proposed");
      expect(await port.ensure(SCOPE, request([sighting()]))).toEqual({ outcome: "pending", entity: ANNA });
      expect(await port.identifiersOf(SCOPE, ANNA)).toHaveLength(1);
    });

    it("finds an entity by a deterministic sighting instead of creating a second one", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      expect(await port.ensure(SCOPE, request([sighting()]))).toEqual({ outcome: "entity", entity: ANNA });
    });

    it("does not find an entity by a claimed sighting", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      expect(await ensured(port, SCOPE, request([sighting({ authenticated: false })]))).not.toBe(ANNA);
    });

    it("answers a conflict for two entities, and moves nothing", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      port.add(BERND, "Bernd Muster", [AAD]);
      const result = await port.ensure(SCOPE, request([sighting(), sighting(AAD)]));
      if (result.outcome !== "conflict") throw new Error(`expected a conflict, got ${result.outcome}`);
      expect([...result.entities].sort()).toEqual([ANNA, BERND]);
      expect((await port.identifiersOf(SCOPE, ANNA)).map((i) => i.value)).toEqual([ANNA_ADDRESS.value]);
    });

    it("creates an entity holding what its sightings prove, and finds it from another source", async () => {
      const port = await make();
      const carla = sighting({ value: "carla@example.org" });
      const entity = { type: "person", name: "Carla Probe", aliases: [] };
      const ref = await ensured(port, SCOPE, request([carla, sighting({ value: "behauptet@example.org", authenticated: false })], { entity }));
      expect((await port.identifiersOf(SCOPE, ref)).map((i) => Identifier.parse(i).value)).toEqual(["carla@example.org"]);
      expect(await ensured(port, SCOPE, request([carla], { entity, source_id: "mail:<m2@example.org>" }))).toBe(ref);
    });

    it("leaves a proposed row where it is", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS], "proposed");
      expect((await port.ensure(SCOPE, request([sighting()]))).outcome).toBe("pending");
      expect((await port.identifiersOf(SCOPE, ANNA)).map((i) => i.origin)).toEqual(["proposed"]);
    });

    it("says an unmerged entity stands for itself", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel");
      expect(await port.currentOf(SCOPE, ANNA)).toEqual({ entity: ANNA, merge: null });
    });

    it("resolves a merged entity through every step and moves its identifiers", async () => {
      const port = await make();
      port.add(ANNA, "Anna Beispiel", [ANNA_ADDRESS]);
      port.add(BERND, "Bernd Muster");
      port.add(CARLA, "Carla Probe");
      const last = mergeOf(BERND, CARLA);
      port.merge(mergeOf(ANNA, BERND));
      port.merge(last);
      // The real port writes `moved` itself, in its own ids: the rest is compared, and `moved` must name exactly the one
      // identifier the given-up entity held (Anna's address, which the first merge brought to Bernd).
      const current = await port.currentOf(SCOPE, ANNA);
      expect(current).toMatchObject({ entity: CARLA, merge: { from: last.from, into: last.into, by: last.by, at: last.at, reason: last.reason } });
      expect(MergeRecord.parse(current.merge).moved.identifiers).toHaveLength(1);
      expect((await port.resolve(SCOPE, [sighting()])).person).toEqual(linked(CARLA));
      expect(await port.identifiersOf(SCOPE, ANNA)).toEqual([]);
      expect((await port.identifiersOf(SCOPE, CARLA)).map((i) => i.value)).toEqual(["anna@example.org"]);
    });
  });
}

/** A handoff target, and a way to make the next create land while its answer goes missing. */
export interface HandoffSubject extends HandoffConnector {
  loseNextAnswer(): void;
}

function item(): HandoffItem {
  return validFixture("connector/handoff-item", "with-due", HandoffItem);
}

export function handoffConnectorContract(make: Make<HandoffSubject>): void {
  describe("HandoffConnector contract", () => {
    const key = handoffKey(SCOPE, "rule/acme-0001@1");

    it("knows no task for an unknown key", async () => {
      const connector = await make();
      expect(await connector.findByKey(key)).toBeNull();
    });

    it("finds what it created by its key, and only by that key", async () => {
      const connector = await make();
      const ref = await connector.create(item(), key);
      expect(ref.length).toBeGreaterThan(0);
      expect(await connector.findByKey(key)).toBe(ref);
      expect(await connector.findByKey(handoffKey(SCOPE, "rule/acme-0002@1"))).toBeNull();
    });

    it("finds a task whose answer was lost", async () => {
      const connector = await make();
      connector.loseNextAnswer();
      await expect(connector.create(item(), key)).rejects.toThrow();
      expect(await connector.findByKey(key)).not.toBeNull();
    });

    it("creates no second task on the retry after a lost answer", async () => {
      const connector = await make();
      const port = new FakeHandoffPort(connector);
      port.add("rule/acme-0001@1", { item: item(), confirmed: true, open: true });
      connector.loseNextAnswer();
      await expect(port.handoff(SCOPE, "rule/acme-0001@1")).rejects.toThrow();
      const found = await connector.findByKey(key);
      if (found === null) throw new Error("the first attempt left no task");
      expect(await port.handoff(SCOPE, "rule/acme-0001@1")).toEqual({ outcome: "already-there", external_ref: found });
      expect(await port.handoff(SCOPE, "rule/acme-0001@1")).toEqual({ outcome: "already-there", external_ref: found });
    });

    it("keeps one task for a commitment across its versions", async () => {
      const connector = await make();
      const port = new FakeHandoffPort(connector);
      port.add("rule/acme-0001@1", { item: item(), confirmed: true, open: true });
      port.add("rule/acme-0001@2", { item: item(), confirmed: true, open: true });
      const first = await port.handoff(SCOPE, "rule/acme-0001@1");
      if (first.outcome !== "created") throw new Error(`expected created, got ${first.outcome}`);
      expect(await port.handoff(SCOPE, "rule/acme-0001@2")).toEqual({ outcome: "already-there", external_ref: first.external_ref });
    });
  });
}

/** What a listener wrote, read the way its implementation stores it. */
export interface ListenerSubject {
  listener: SourceVersionListener;
  tx: WriteConnection;
  jobs: () => readonly SourceVersionStored[];
}

export function sourceVersionListenerContract(make: Make<ListenerSubject>): void {
  const event: SourceVersionStored = { scope: SCOPE, source_id: SOURCE, version: 1, extract: true };

  describe("SourceVersionListener contract", () => {
    it("holds one job per version, however often it is told", async () => {
      const { listener, tx, jobs } = await make();
      listener.stored(tx, event);
      listener.stored(tx, event);
      expect(jobs()).toEqual([event]);
    });

    it.each([
      ["versions", { version: 2 }],
      ["sources", { source_id: "mail:<m2@example.org>" }],
      ["scopes", { scope: "beta" }],
    ])("keeps %s apart", async (_part, change) => {
      const { listener, tx, jobs } = await make();
      listener.stored(tx, event);
      listener.stored(tx, { ...event, ...change });
      expect(jobs()).toHaveLength(2);
    });

    it("keeps a version whose connector does not extract: its job ends as skipped", async () => {
      const { listener, tx, jobs } = await make();
      listener.stored(tx, { ...event, extract: false });
      expect(jobs()).toEqual([{ ...event, extract: false }]);
    });

    it("reports a queued job only to the call that wrote it, never for a skipped one", async () => {
      const { listener, tx } = await make();
      expect(listener.stored(tx, event)).toBe(true);
      expect(listener.stored(tx, event)).toBe(false);
      expect(listener.stored(tx, { ...event, version: 2, extract: false })).toBe(false);
    });
  });
}

const COMMITMENT = "rule/acme-0001@1";
const LATER_VERSION = "rule/acme-0001@2";
const QUESTION = "rule/acme-0002@1";
const ANSWER = "rule/acme-0003@1";
const SOURCE_CAUSE: Extract<StateCause, { by: "source" }> = { by: "source", ref: `source/${SOURCE}`, quote: "Die Preisliste ist beim Einkauf angekommen." };
const EVENT_CAUSE: StateCause = { by: "event", system: "clickup", external_ref: "task-1", at: "2026-03-13T10:30:00.000Z" };
const MARK = { system: "clickup", ref: "task-1" };

/** `make` gives a port that knows the confirmed commitment `rule/acme-0001`, versions 1 and 2, and question `rule/acme-0002`. */
export function entryStatePortContract(make: Make<EntryStatePort>): void {
  describe("EntryStatePort contract", () => {
    it.each<[string, StateCause]>([
      ["a source with a quote", SOURCE_CAUSE],
      ["a person", { by: "person", grant: "grant-1" }],
    ])("changes a state for %s", async (_case, cause) => {
      const port = await make();
      expect(await port.setCommitmentState(SCOPE, COMMITMENT, "done", cause)).toEqual({ outcome: "changed", ref: COMMITMENT });
    });

    it("answers unchanged for the state it already holds", async () => {
      const port = await make();
      await port.setQuestionState(SCOPE, QUESTION, "dropped", SOURCE_CAUSE);
      expect(await port.setQuestionState(SCOPE, QUESTION, "dropped", SOURCE_CAUSE)).toEqual({ outcome: "unchanged", ref: QUESTION });
    });

    it.each<[string, StateCause]>([
      ["an empty quote", { ...SOURCE_CAUSE, quote: "" }],
      ["a blank quote", { ...SOURCE_CAUSE, quote: "   " }],
      ["an event of a commitment never handed off", EVENT_CAUSE],
    ])("refuses %s", async (_case, cause) => {
      const port = await make();
      expect((await port.setCommitmentState(SCOPE, COMMITMENT, "done", cause)).outcome).toBe("refused");
    });

    it("takes an event once the commitment is handed off", async () => {
      const port = await make();
      expect(await port.markHandedOff(SCOPE, COMMITMENT, MARK)).toEqual({ outcome: "changed", ref: COMMITMENT });
      expect(await port.setCommitmentState(SCOPE, COMMITMENT, "done", EVENT_CAUSE)).toEqual({ outcome: "changed", ref: COMMITMENT });
    });

    it("keeps a handoff across the versions of a commitment, as its key does", async () => {
      const port = await make();
      await port.markHandedOff(SCOPE, COMMITMENT, MARK);
      expect((await port.setCommitmentState(SCOPE, LATER_VERSION, "done", EVENT_CAUSE)).outcome).toBe("changed");
    });

    it("marks a handoff once", async () => {
      const port = await make();
      await port.markHandedOff(SCOPE, COMMITMENT, MARK);
      expect(await port.markHandedOff(SCOPE, COMMITMENT, MARK)).toEqual({ outcome: "unchanged", ref: COMMITMENT });
    });

    it("answers a question through the entry that answers it", async () => {
      const port = await make();
      expect(await port.answerQuestion(SCOPE, QUESTION, ANSWER, SOURCE_CAUSE)).toEqual({ outcome: "changed", ref: QUESTION });
    });

    it("refuses an answer without a proven cause", async () => {
      const port = await make();
      expect((await port.answerQuestion(SCOPE, QUESTION, ANSWER, { ...SOURCE_CAUSE, quote: "" })).outcome).toBe("refused");
    });
  });
}

/** What the read suite needs beyond the port: entries with their facts, and a tombstone. */
export interface EntryReadSubject extends EntryReadPort {
  add(scope: string, entry: RenderableEntry, facts?: FakeEntryFacts): void;
  redact(scope: string, ref: EntryRef, shape: Redacted): void;
}

/**
 * A confirmed entry stands on version 2 at the earliest: version 1 is always the proposal (the scope
 * trigger `rule_version_transition`). A mail source always has a title, so the line carries one.
 */
function entry(overrides: Partial<EntryLine>): RenderableEntry {
  return { line: { ...validFixture("output/entry-line", "confirmed", EntryLine), ...overrides }, details: null, reading: null, speaker: null, sourceTitle: "Preisliste" };
}

const TOMBSTONE = Redacted.parse({ ref: "rule/acme-0001", redacted: { at: "2026-03-14T08:00:00.000Z", category: "confidential" } });

export function entryReadPortContract(make: Make<EntryReadSubject>): void {
  const rule = entry({ ref: "rule/acme-0001@2", kind: "rule", said_at: "2026-03-12T09:00:00.000Z" });
  const proposal = entry({ ref: "rule/acme-0002@1", kind: "note", origin: "proposed", said_at: "2026-03-13T09:00:00.000Z" });
  const openDebt = entry({ ref: "rule/acme-0003@2", kind: "commitment", said_at: "2026-03-14T09:00:00.000Z" });
  const handedOff = entry({ ref: "rule/acme-0004@2", kind: "commitment", said_at: "2026-03-15T09:00:00.000Z" });
  const proposedDebt = entry({ ref: "rule/acme-0005@1", kind: "commitment", origin: "proposed", said_at: "2026-03-16T09:00:00.000Z" });
  const filter = { scope: SCOPE, includeProposed: true, limit: 50 };

  async function seeded(): Promise<EntryReadSubject> {
    const port = await make();
    port.add(SCOPE, rule, { entities: [ANNA] });
    port.add(SCOPE, proposal);
    port.add(SCOPE, openDebt, { entities: [BERND], state: "open" });
    port.add(SCOPE, handedOff, { state: "open", handedOff: true });
    port.add(SCOPE, proposedDebt, { state: "open" });
    port.add("beta", entry({ ref: "rule/beta-0001@2", kind: "rule" }));
    return port;
  }

  const refs = async (port: EntryReadPort, overrides: object): Promise<string[]> => (await port.list({ ...filter, ...overrides })).map((e) => e.line.ref);

  describe("EntryReadPort contract", () => {
    it("shows a scope its own entries, a proposed one only on request", async () => {
      const port = await seeded();
      expect(await refs(port, { includeProposed: false })).toEqual([rule, openDebt, handedOff].map((e) => e.line.ref));
      expect(await refs(port, {})).toHaveLength(5);
      expect(await refs(port, { scope: "beta" })).toEqual(["rule/beta-0001@2"]);
    });

    it("filters by kind, by entity and by state", async () => {
      const port = await seeded();
      expect(await refs(port, { kinds: ["note"] })).toEqual([proposal.line.ref]);
      expect(await refs(port, { entity: BERND })).toEqual([openDebt.line.ref]);
      expect(await refs(port, { states: ["done"] })).toEqual([]);
      expect(await refs(port, { states: ["open"], includeProposed: false })).toEqual([openDebt, handedOff].map((e) => e.line.ref));
    });

    it("pending handoffs are confirmed, open and not handed off", async () => {
      expect(await refs(await seeded(), { handoffPending: true })).toEqual([openDebt.line.ref]);
    });

    it("keeps to a window of days and to the limit", async () => {
      const port = await seeded();
      expect(await refs(port, { from: "2026-03-13", to: "2026-03-14" })).toEqual([proposal, openDebt].map((e) => e.line.ref));
      expect(await refs(port, { limit: 2 })).toHaveLength(2);
    });

    it("takes `from` and `to` as whole days, both inclusive, also one and the same day", async () => {
      const port = await make();
      const at = (n: number, said_at: string): RenderableEntry => entry({ ref: `rule/acme-000${String(n)}@2`, kind: "rule", said_at });
      const [before, first, last, after] = [
        at(1, "2026-03-11T23:59:59.999Z"),
        at(2, "2026-03-12T00:00:00.000Z"),
        at(3, "2026-03-13T23:59:59.999Z"),
        at(4, "2026-03-14T00:00:00.000Z"),
      ];
      for (const line of [before, first, last, after]) port.add(SCOPE, line);
      expect(await refs(port, { from: "2026-03-12", to: "2026-03-13" })).toEqual([first, last].map((e) => e.line.ref));
      expect(await refs(port, { from: "2026-03-12", to: "2026-03-12" })).toEqual([first.line.ref]);
      expect(await refs(port, { from: "2026-03-13" })).toEqual([last, after].map((e) => e.line.ref));
      expect(await refs(port, { to: "2026-03-11" })).toEqual([before.line.ref]);
    });

    it("reads a window of days to its last day, as `TimelineQuery` gives it", async () => {
      expect(await refs(await seeded(), { from: "2026-03-12", to: "2026-03-13" })).toEqual([rule, proposal].map((e) => e.line.ref));
    });

    it("gets by ref within the scope", async () => {
      const port = await seeded();
      expect(await port.get(SCOPE, rule.line.ref)).toEqual(rule);
      expect(await port.get("beta", rule.line.ref)).toBeNull();
      expect(await port.get(SCOPE, "rule/acme-0099@1")).toBeNull();
    });

    it("drops a redacted entry from every list and answers its tombstone", async () => {
      const port = await seeded();
      port.redact(SCOPE, rule.line.ref, TOMBSTONE);
      expect(await refs(port, {})).not.toContain(rule.line.ref);
      expect(Redacted.safeParse(await port.get(SCOPE, rule.line.ref)).success).toBe(true);
    });

    it("redacts by the versionless ref a tombstone carries", async () => {
      const port = await seeded();
      port.redact(SCOPE, TOMBSTONE.ref, TOMBSTONE);
      expect(await refs(port, {})).not.toContain(rule.line.ref);
      expect(await port.get(SCOPE, rule.line.ref)).toEqual(TOMBSTONE);
    });
  });
}

/** What the knowledge suite needs beyond the port: a page to find. */
export interface KnowledgeSubject extends KnowledgeReadPort {
  putPage(scope: string, page: KnowledgePage): void;
}

export function knowledgeReadPortContract(make: (items: OpenItems, history: Timeline) => KnowledgeSubject | Promise<KnowledgeSubject>): void {
  const items = validFixture("output/open-items", "everything", OpenItems);
  const history = validFixture("output/timeline", "mixed", Timeline);
  const query = validFixture("output/timeline-query", "entity-only", TimelineQuery);
  const page = validFixture("output/knowledge-page", "page", KnowledgePage);

  describe("KnowledgeReadPort contract", () => {
    it("answers null for an entity without a page", async () => {
      expect(await (await make(items, history)).page(SCOPE, page.entity, "write", "default")).toBeNull();
    });

    it("answers a valid page, and only in its scope", async () => {
      const port = await make(items, history);
      port.putPage(SCOPE, page);
      expect(KnowledgePage.safeParse(await port.page(SCOPE, page.entity, "write", "default")).error?.issues).toBeUndefined();
      expect(await port.page("beta", page.entity, "write", "all")).toBeNull();
    });

    it("answers valid open items", async () => {
      const port = await make(items, history);
      expect(OpenItems.safeParse(await port.open({ scope: SCOPE })).error?.issues).toBeUndefined();
    });

    it("answers a valid timeline", async () => {
      const port = await make(items, history);
      expect(Timeline.safeParse(await port.timeline(SCOPE, query, "default")).error?.issues).toBeUndefined();
    });
  });
}

export function extractionProbeContract(make: (entries: readonly ExtractedEntry[]) => ExtractionProbe | Promise<ExtractionProbe>, pack: Parameters<ExtractionProbe["extract"]>[0], found: readonly ExtractedEntry[]): void {
  describe("ExtractionProbe contract", () => {
    it("says empty when a source holds nothing", async () => {
      const probe = await make([]);
      expect(await probe.extract(pack)).toEqual({ outcome: { state: "empty" }, entries: [] });
    });

    it("counts what it found in a valid outcome", async () => {
      const probe = await make(found);
      const { outcome, entries } = await probe.extract(pack);
      expect(ExtractionOutcome.parse(outcome)).toEqual({ state: "done", entries: found.length });
      expect(entries).toEqual(found);
    });
  });
}

/** A port that can be switched on for a scope, as `memory.scopes.<s>.jev_uses` does. */
export interface QuoteSupportSubject extends QuoteSupportPort {
  /** What left the server to be judged. */
  readonly requests: readonly QuoteSupportRequest[];
  switchOn(scope: string): void;
}

export function quoteSupportPortContract(make: Make<QuoteSupportSubject>): void {
  const question: QuoteSupportRequest = {
    scope: SCOPE,
    from: "segments",
    window: "Bernd: Die Preisliste schicke ich bis Freitag an den Einkauf.",
    statement: "Bernd schickt die Preisliste bis Freitag an den Einkauf.",
    stillSendable: () => true,
  };
  const attachment: QuoteSupportRequest = { scope: SCOPE, from: "attachment", statement: question.statement, stillSendable: question.stillSendable };

  describe("QuoteSupportPort contract", () => {
    it("is off until a scope is switched on: nothing is judged", async () => {
      expect(await (await make()).judge(question)).toEqual({ support: "not-judged", reason: "off" });
    });

    it("answers a valid verdict once on, whose effect is one of the three", async () => {
      const port = await make();
      port.switchOn(SCOPE);
      const verdict = QuoteSupportVerdict.parse(await port.judge(question));
      expect(["none", "wait", "person"]).toContain(quoteSupportEffect(verdict));
    });

    it("stays off in every other scope", async () => {
      const port = await make();
      port.switchOn(SCOPE);
      expect(await port.judge({ ...question, scope: "beta" })).toEqual({ support: "not-judged", reason: "off" });
    });

    it("judges a window of the quote alone", async () => {
      const port = await make();
      port.switchOn(SCOPE);
      const request: QuoteSupportRequest = { scope: SCOPE, from: "quote", window: QUOTE, statement: question.statement, stillSendable: question.stillSendable };
      expect(QuoteSupportVerdict.parse(await port.judge(request)).support).not.toBe("not-judged");
      expect(port.requests).toEqual([request]);
    });

    it("answers not-judged/failed and sends nothing where stillSendable says no (D471)", async () => {
      const port = await make();
      port.switchOn(SCOPE);
      expect(await port.judge({ ...question, stillSendable: () => false })).toEqual({ support: "not-judged", reason: "failed" });
      expect(port.requests).toEqual([]);
    });

    it("answers not-judged/attachment for an attachment, and no window goes along", async () => {
      const port = await make();
      port.switchOn(SCOPE);
      expect(await port.judge(attachment)).toEqual({ support: "not-judged", reason: "attachment" });
      expect(port.requests.filter((request) => "window" in request)).toEqual([]);
    });

    it("sends nothing for an attachment, as `QuoteSupportPort` promises", async () => {
      const port = await make();
      port.switchOn(SCOPE);
      await port.judge(attachment);
      expect(port.requests).toEqual([]);
    });

    it("answers not-judged/attachment also where the scope is off: attachment text goes to a person (D414)", async () => {
      const port = await make();
      expect(await port.judge(attachment)).toEqual({ support: "not-judged", reason: "attachment" });
      expect(port.requests).toEqual([]);
    });
  });
}

/** A port with its commitments set up; `add` stands for whatever the integration seeds. */
export interface HandoffPortSubject extends HandoffPort {
  add(commitment: EntryRef, value: FakeCommitment): void;
}

export function handoffPortContract(make: (target: HandoffConnector | null) => HandoffPortSubject | Promise<HandoffPortSubject>, makeTarget: Make<HandoffSubject>): void {
  const going = (): FakeCommitment => ({ item: item(), confirmed: true, open: true });
  const REPORT = { system: "clickup", ref: "task-77" };

  async function ready(): Promise<{ port: HandoffPortSubject; target: HandoffSubject }> {
    const target = await makeTarget();
    const port = await make(target);
    port.add(COMMITMENT, going());
    return { port, target };
  }

  describe("HandoffPort contract", () => {
    it("logs before it answers, and creates one task", async () => {
      const { port, target } = await ready();
      expect(await port.outbound(SCOPE, COMMITMENT)).toBeNull();
      const result = await port.handoff(SCOPE, COMMITMENT);
      if (result.outcome !== "created") throw new Error(`expected created, got ${result.outcome}`);
      expect(await target.findByKey(handoffKey(SCOPE, COMMITMENT))).toBe(result.external_ref);
      expect(OutboundEntry.parse(await port.outbound(SCOPE, COMMITMENT))).toMatchObject({ state: "created", external_ref: result.external_ref });
    });

    it("answers already-there on a retry after a lost answer", async () => {
      const { port, target } = await ready();
      target.loseNextAnswer();
      await expect(port.handoff(SCOPE, COMMITMENT)).rejects.toThrow();
      expect(OutboundEntry.parse(await port.outbound(SCOPE, COMMITMENT)).state).toBe("pending");
      expect((await port.handoff(SCOPE, COMMITMENT)).outcome).toBe("already-there");
    });

    it.each([
      ["not-confirmed", { confirmed: false, open: true }],
      ["not-open", { confirmed: true, open: false }],
    ] as const)("refuses with %s and logs nothing", async (code, state) => {
      const { port } = await ready();
      port.add(COMMITMENT, { ...going(), ...state });
      expect(await port.handoff(SCOPE, COMMITMENT)).toEqual({ outcome: "refused", code });
      expect(await port.outbound(SCOPE, COMMITMENT)).toBeNull();
    });

    it("says no-target without one", async () => {
      const port = await make(null);
      port.add(COMMITMENT, going());
      expect(await port.handoff(SCOPE, COMMITMENT)).toEqual({ outcome: "refused", code: "no-target" });
    });

    it.each([
      ["of this version", COMMITMENT],
      ["without a version", "rule/acme-0001"],
      ["of another version", LATER_VERSION],
    ])("answers already-there after a report %s, and creates nothing", async (_case, reported) => {
      const { port, target } = await ready();
      await port.report(SCOPE, reported, REPORT);
      expect(await port.handoff(SCOPE, COMMITMENT)).toEqual({ outcome: "already-there", external_ref: REPORT.ref });
      expect(await target.findByKey(handoffKey(SCOPE, COMMITMENT))).toBeNull();
    });

    it("does not take a report of another scope", async () => {
      const { port } = await ready();
      await port.report("beta", COMMITMENT, REPORT);
      expect((await port.handoff(SCOPE, COMMITMENT)).outcome).toBe("created");
    });

    it("takes a status change", async () => {
      const { port } = await ready();
      const event = { system: "clickup", external_ref: "task-1", change: { field: "status", value: "erledigt" }, at: "2026-03-13T10:30:00.000Z" } as const;
      await expect(port.statusChanged(SCOPE, event)).resolves.toBeUndefined();
    });
  });
}

/** The relation judge, and what left the server to be judged. */
export interface RelationJudgeSubject extends RelationJudgePort {
  readonly requests: readonly unknown[];
}

export function relationJudgeContract(make: (verdict: RelationVerdict) => RelationJudgeSubject | Promise<RelationJudgeSubject>): void {
  const request: RelationRequest = {
    scope: SCOPE,
    link_type: "fulfils",
    from: { ref: "rule/acme-0003@1", statement: "Bernd hat die Preisliste an den Einkauf geschickt." },
    to: { ref: COMMITMENT, statement: QUOTE },
    stillSendable: () => true,
  };

  describe("RelationJudgePort contract", () => {
    it("answers not-judged/failed and sends nothing where stillSendable says no (D472)", async () => {
      const judge = await make({ relation: "agrees", confidence: 0.9 });
      expect(await judge.judge({ ...request, stillSendable: () => false })).toEqual({ relation: "not-judged", reason: "failed" });
      expect(judge.requests).toEqual([]);
    });

    it.each(fixtures("extraction/relation-verdict").valid.map((f) => f.name))("answers the verdict %s in its shape", async (name) => {
      const verdict = validFixture("extraction/relation-verdict", name, RelationVerdict);
      const answer = RelationVerdict.parse(await (await make(verdict)).judge(request));
      expect(["adoptable", "wait", "person"]).toContain(linkRelationEffect(answer));
    });
  });
}

/** The gate, and the nightly run that turns it red or green. */
export interface QualityGateSubject extends QualityGatePort {
  block(scope: string, kind: EntryKind, metric: QualityMetric): void;
  pauseProactive(scope: string, metric: QualityMetric): void;
  green(scope: string): void;
}

export function qualityGatePortContract(make: Make<QualityGateSubject>): void {
  const [hard] = HARD_QUALITY_METRICS;
  const soft = QUALITY_METRICS.filter((metric) => !(HARD_QUALITY_METRICS as readonly QualityMetric[]).includes(metric));

  describe("QualityGatePort contract", () => {
    it("is green at the start", async () => {
      const gate = await make();
      expect([gate.isBlocked(SCOPE, "rule"), gate.adoptionPaused(SCOPE), gate.proactivePaused(SCOPE), gate.red(SCOPE)]).toEqual([false, false, false, []]);
    });

    it("blocks one kind in one scope and names the metric", async () => {
      const gate = await make();
      gate.block(SCOPE, "commitment", "capture_precision");
      expect(gate.isBlocked(SCOPE, "commitment")).toBe(true);
      expect(gate.isBlocked(SCOPE, "rule")).toBe(false);
      expect(gate.isBlocked("beta", "commitment")).toBe(false);
      expect(gate.red(SCOPE)).toEqual(["capture_precision"]);
      expect(gate.red("beta")).toEqual([]);
    });

    it.each(HARD_QUALITY_METRICS)("pauses all adoption of a scope while the hard metric %s is red", async (metric) => {
      const gate = await make();
      gate.block(SCOPE, "note", metric);
      expect(gate.adoptionPaused(SCOPE)).toBe(true);
      expect(gate.adoptionPaused("beta")).toBe(false);
    });

    it.each(EntryKind.options)("pauses adoption whichever kind a hard metric turned red, here %s", async (kind) => {
      const gate = await make();
      gate.block(SCOPE, kind, hard);
      expect(gate.adoptionPaused(SCOPE)).toBe(true);
    });

    it("pauses adoption too when a hard metric pauses the proactive hints", async () => {
      const gate = await make();
      gate.pauseProactive(SCOPE, hard);
      expect(gate.adoptionPaused(SCOPE)).toBe(true);
    });

    it.each(soft)("does not pause adoption for the soft metric %s", async (metric) => {
      const gate = await make();
      gate.block(SCOPE, "note", metric);
      gate.pauseProactive(SCOPE, metric);
      expect(gate.adoptionPaused(SCOPE)).toBe(false);
    });

    it("pauses the proactive hints of one scope, and blocks no kind by it", async () => {
      const gate = await make();
      gate.pauseProactive(SCOPE, "false_alarms_proactive");
      expect(gate.proactivePaused(SCOPE)).toBe(true);
      expect(gate.proactivePaused("beta")).toBe(false);
      expect(gate.isBlocked(SCOPE, "rule")).toBe(false);
    });

    it("lifts everything of the scope with a green run, and only there", async () => {
      const gate = await make();
      for (const scope of [SCOPE, "beta"]) {
        gate.block(scope, "commitment", hard);
        gate.pauseProactive(scope, "false_alarms_proactive");
      }
      gate.green(SCOPE);
      expect([gate.isBlocked(SCOPE, "commitment"), gate.adoptionPaused(SCOPE), gate.proactivePaused(SCOPE), gate.red(SCOPE)]).toEqual([false, false, false, []]);
      expect([gate.isBlocked("beta", "commitment"), gate.adoptionPaused("beta"), gate.proactivePaused("beta")]).toEqual([true, true, true]);
    });
  });
}

export function redactionTargetsContract(make: Make<RedactionTargets>): void {
  describe("RedactionTargets contract", () => {
    it("declares every table once, with its columns", async () => {
      const tables = (await make()).tables();
      expect(tables.length).toBeGreaterThan(0);
      expect(new Set(tables.map((t) => t.table)).size).toBe(tables.length);
      for (const table of tables) expect(table.columns.length).toBeGreaterThan(0);
    });

    it("gives every derived table a key, or a tombstone could not delete its rows", async () => {
      const derived = (await make()).derived();
      expect(derived.length).toBeGreaterThan(0);
      for (const target of derived) expect(Object.keys(target.keys)).not.toEqual([]);
    });

    it("does not name a table both ways: a registered row is masked, a derived one deleted", async () => {
      const port = await make();
      const registered = port.tables().map((t) => t.table);
      expect(port.derived().map((t) => t.table).filter((table) => registered.includes(table))).toEqual([]);
    });
  });
}

/** A connector, and the foreign system behind it. */
export interface IngestSubject extends IngestConnector {
  put(page: { ref: string; title: string; edited_at: string; text: readonly string[] }): void;
  remove(ref: string, edited_at: string): void;
}

async function changesOf(connector: IngestConnector, cursor: string | null): Promise<DocumentChange[]> {
  const seen: DocumentChange[] = [];
  for await (const change of connector.changes(cursor)) seen.push(DocumentChange.parse(change));
  return seen;
}

/** `signed` makes the raw event that the connector's system would send for these refs. */
export function ingestConnectorContract(make: Make<IngestSubject>, signed: (refs: readonly string[]) => { headers: Headers; body: Uint8Array }): void {
  const first = { ref: "page-1", title: "Lieferzeiten", edited_at: "2026-03-12T09:00:00.000Z", text: ["Erster Absatz.", "Zweiter Absatz."] };
  const second = { ref: "page-2", title: "Preisliste", edited_at: "2026-03-13T09:00:00.000Z", text: ["Nur ein Absatz."] };
  const later = { ...first, edited_at: "2026-03-14T09:00:00.000Z", text: ["Erster Absatz, geändert."] };

  describe("IngestConnector contract", () => {
    it("says what it is", async () => {
      expect((await make()).kind).toBe("ingest");
    });

    it("lists every change oldest first, also the second one of a page", async () => {
      const connector = await make();
      for (const page of [first, second, later]) connector.put(page);
      expect((await changesOf(connector, null)).map((c) => [c.ref, c.edited_at])).toEqual([first, second, later].map((p) => [p.ref, p.edited_at]));
    });

    it("goes on after a stored cursor without losing or repeating a change", async () => {
      const connector = await make();
      for (const page of [first, second, later]) connector.put(page);
      const [one, two, three] = await changesOf(connector, null);
      if (one === undefined || two === undefined || three === undefined) throw new Error("expected three changes");
      expect((await changesOf(connector, one.next_cursor)).map((c) => c.ref)).toEqual([two.ref, three.ref]);
      expect(await changesOf(connector, three.next_cursor)).toEqual([]);
    });

    it("fetches a valid document, and a new text gives a new hash", async () => {
      const connector = await make();
      connector.put(first);
      const before = ForeignDocument.parse(await connector.fetch(first.ref));
      expect(before.segments.map((s) => s.text)).toEqual(first.text);
      connector.put(later);
      const after = ForeignDocument.parse(await connector.fetch(first.ref));
      expect(after.fulltext_sha256).not.toBe(before.fulltext_sha256);
      expect(after.edited_at).toBe(later.edited_at);
    });

    it("keeps the hash while the text stays", async () => {
      const connector = await make();
      connector.put(first);
      const before = ForeignDocument.parse(await connector.fetch(first.ref));
      connector.put({ ...first, edited_at: later.edited_at, title: "Neuer Titel" });
      expect(ForeignDocument.parse(await connector.fetch(first.ref)).fulltext_sha256).toBe(before.fulltext_sha256);
    });

    it("answers gone for a removed page, and lists the removal as a change", async () => {
      const connector = await make();
      connector.put(first);
      connector.remove(first.ref, later.edited_at);
      expect(await connector.fetch(first.ref)).toEqual({ gone: true });
      expect((await changesOf(connector, null)).at(-1)).toMatchObject({ ref: first.ref, edited_at: later.edited_at });
    });

    it("answers gone for a page it never had", async () => {
      expect(await (await make()).fetch("page-9")).toEqual({ gone: true });
    });

    it("takes only refs from a signed event, whatever else it holds", async () => {
      const connector = await make();
      expect("verifyEvent" in connector).toBe(true);
      expect(await connector.verifyEvent?.(signed(["page-1", "page-2"]))).toEqual(["page-1", "page-2"]);
    });

    it("throws on an event without a valid signature", async () => {
      const connector = await make();
      const { body } = signed(["page-1"]);
      await expect(connector.verifyEvent?.({ headers: new Headers(), body })).rejects.toThrow();
    });
  });
}

/** `known` holds an input the connector recognises and the ref it finds in it. */
export function linkConnectorContract(make: Make<LinkConnector>, known: { input: string; ref: string }, foreign: readonly string[]): void {
  describe("LinkConnector contract", () => {
    it("says what it is", async () => {
      expect((await make()).kind).toBe("link");
    });

    it("finds the foreign id in its format", async () => {
      expect((await make()).parseRef(known.input)).toBe(known.ref);
    });

    it.each(foreign)("finds nothing in %j", async (input) => {
      expect((await make()).parseRef(input)).toBeNull();
    });

    it("names a valid hint for a ref it found, the same each time", async () => {
      const connector = await make();
      const ref = connector.parseRef(known.input);
      if (ref === null) throw new Error("expected a ref");
      expect(LiveHint.parse(connector.liveHint(ref))).toEqual(connector.liveHint(ref));
    });
  });
}

/** `held` puts a link in the state after intake; `gate` turns a gate red for the links of a scope. */
export function linkSettlePortContract(
  make: () => { port: LinkSettlePort; held: (scope: string, linkId: string) => void; lost: (scope: string, linkId: string) => void; endWaits: (scope: string, linkId: string) => void; endSettled: (scope: string, linkId: string) => void; gate: () => void },
): void {
  const clearYes = { relation: "agrees", confidence: RELATION_MIN_CONFIDENCE } as const;

  describe("LinkSettlePort contract", () => {
    it("adopts on a clear yes, and only once", async () => {
      const { port, held } = make();
      held(SCOPE, "link-1");
      expect(await port.settle(SCOPE, "link-1", clearYes, 0)).toEqual({ outcome: "adopted" });
      expect(await port.settle(SCOPE, "link-1", clearYes, 0)).toEqual({ outcome: "refused", code: "not-waiting" });
    });

    it("sends a weak yes and a disagreement to a person", async () => {
      const { port, held } = make();
      held(SCOPE, "weak");
      held(SCOPE, "no");
      expect(await port.settle(SCOPE, "weak", { relation: "agrees", confidence: RELATION_MIN_CONFIDENCE - 0.01 }, 0)).toEqual({ outcome: "person", exception: RELATION_EXCEPTION });
      expect(await port.settle(SCOPE, "no", { relation: "disagrees", confidence: 0.99 }, 0)).toEqual({ outcome: "person", exception: RELATION_EXCEPTION });
    });

    it("waits for a judge without an answer, then a person gets it", async () => {
      const { port, held } = make();
      held(SCOPE, "link-1");
      const verdict = { relation: "not-judged", reason: "budget" } as const;
      expect(await port.settle(SCOPE, "link-1", verdict, 1)).toEqual({ outcome: "waiting" });
      expect(await port.settle(SCOPE, "link-1", verdict, JUDGE_RETRY_WINDOW_HOURS)).toEqual({ outcome: "person", exception: RELATION_EXCEPTION });
    });

    it("never adopts a link with an unconfirmed end, whatever the verdict", async () => {
      const { port, held, lost } = make();
      held(SCOPE, "link-1");
      lost(SCOPE, "link-1");
      expect(await port.settle(SCOPE, "link-1", { relation: "agrees", confidence: 1 }, 0)).toEqual({ outcome: "person", exception: RELATION_EXCEPTION });
    });

    it("checks the ends again: one lost while the link waited stops the adoption", async () => {
      const { port, held, lost } = make();
      held(SCOPE, "link-1");
      expect(await port.settle(SCOPE, "link-1", { relation: "not-judged", reason: "failed" }, 1)).toEqual({ outcome: "waiting" });
      lost(SCOPE, "link-1");
      expect(await port.settle(SCOPE, "link-1", clearYes, 2)).toEqual({ outcome: "person", exception: RELATION_EXCEPTION });
    });

    it("lets no verdict overtake a gate that went red", async () => {
      const { port, held, gate } = make();
      held(SCOPE, "link-1");
      gate();
      expect(await port.settle(SCOPE, "link-1", clearYes, 0)).toMatchObject({ outcome: "person" });
    });

    it("waits without asking while an end waits, and the clock starts when it is settled", async () => {
      const { port, held, endWaits, endSettled } = make();
      held(SCOPE, "link-1");
      endWaits(SCOPE, "link-1");
      expect(await port.settle(SCOPE, "link-1", clearYes, JUDGE_RETRY_WINDOW_HOURS * 2)).toEqual({ outcome: "waiting" });
      endSettled(SCOPE, "link-1");
      expect(await port.settle(SCOPE, "link-1", clearYes, 0)).toEqual({ outcome: "adopted" });
    });

    it("refuses a link of another scope", async () => {
      const { port, held } = make();
      held(SCOPE, "link-1");
      expect(await port.settle("beta", "link-1", clearYes, 0)).toEqual({ outcome: "refused", code: "not-waiting" });
    });
  });
}
