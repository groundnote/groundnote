import { describe, expect, it } from "vitest";
import { FakeEntryReadPort, FakeIdentityPort, FakeKnowledgeReadPort } from "../../../src/contracts/fakes/index.js";
import { KnowledgePage, OpenItems, Timeline } from "../../../src/contracts/output.js";
import type { EvalSet } from "../../../src/quality/eval-set.js";
import { measure } from "../../../src/quality/suites.js";
import { validFixture } from "../../fixtures/contracts/index.js";
import { facts, COMMITMENT, PACK, QUOTE, suites } from "./support.js";

const EMPTY: EvalSet = { search: [], capture: [], resolution: [], page: [], open: [] };
const TODAY = "2026-11-07";
const sighting = (value: string, authenticated = true) => ({ kind: "email" as const, system: null, value, display_name: "Anna Beispiel", authenticated, role_address: false, evidence: "source/mail:<m1@example.org> From" });

const verdict = async (set: Partial<EvalSet>, over: Parameters<typeof suites>[0] = {}) => {
  const { tally, reported } = await measure("acme", { ...EMPTY, ...set }, suites(over), TODAY);
  return { byMetric: new Map(tally.verdicts().map((v) => [v.metric, v])), reported };
};

describe("the suites of the nightly run", () => {
  it("scores capture per kind: a rejected quote earns nothing, an acceptable entry costs nothing", async () => {
    const wrongQuote = { ...COMMITMENT, quote: "dieser Satz steht nirgends in der Quelle" };
    const fact = { ...COMMITMENT, kind: "fact" as const, details: { subject: "entity/acme-e0001", key: null, value: null } };
    const { byMetric } = await verdict(
      { capture: [{ id: "gq-fixture-capture-2", pack: PACK, expected: [{ kind: "commitment", quote: QUOTE }], acceptable: [{ kind: "fact", quote: QUOTE }] }] },
      { probe: { extract: () => Promise.resolve({ outcome: { state: "done", entries: 3 }, entries: [COMMITMENT, wrongQuote, fact] }) } },
    );
    expect(byMetric.get("capture_recall_commitments")).toMatchObject({ status: "green", numerator: 1, denominator: 1 });
    expect(byMetric.get("quote_rejection_rate")).toMatchObject({ status: "red", numerator: 1, denominator: 3, kinds: ["commitment"] });
    expect(byMetric.get("capture_precision")).toMatchObject({ status: "green", numerator: 2, denominator: 2 });
  });

  it("reads a quote with the frame's line mark and a revealed hidden character as the stored text", async () => {
    const text = "Die Preisliste\ngeht bis\u200b Freitag an den Einkauf.";
    const pack = { ...PACK, segments: [{ n: 1, speaker: "Anna Beispiel", text }] };
    const framed = { ...COMMITMENT, quote: "Die Preisliste ⏎ geht bis[U+200B] Freitag an den Einkauf" };
    const { byMetric } = await verdict(
      { capture: [{ id: "gq-fixture-capture-4", pack, expected: [{ kind: "commitment", quote: text }], acceptable: [] }] },
      { probe: { extract: () => Promise.resolve({ outcome: { state: "done", entries: 1 }, entries: [framed] }) } },
    );
    expect(byMetric.get("quote_rejection_rate")).toMatchObject({ numerator: 0, denominator: 1 });
    expect(byMetric.get("capture_recall_commitments")).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it("does not let a quote of a whole window match the statement inside it", async () => {
    const window = { ...COMMITMENT, quote: PACK.segments.map((segment) => segment.text).join(" ") };
    const { byMetric } = await verdict(
      { capture: [{ id: "gq-fixture-capture-3", pack: PACK, expected: [{ kind: "commitment", quote: "die Preisliste" }], acceptable: [] }] },
      { probe: { extract: () => Promise.resolve({ outcome: { state: "done", entries: 1 }, entries: [window] }) } },
    );
    expect(byMetric.get("capture_recall_commitments")).toMatchObject({ status: "red", numerator: 0 });
  });

  it("measures resolution: deterministic hits, the first name proposal, and persons split in two", async () => {
    const identity = new FakeIdentityPort();
    identity.add("entity/acme-e0001", "Anna Beispiel", [{ kind: "email", system: null, value: "anna@example.org" }]);
    const { byMetric } = await verdict(
      {
        resolution: [
          { id: "gq-fixture-res-1", person: "anna", sightings: [sighting("anna@example.org")], entity: "entity/acme-e0001", deterministic: true },
          { id: "gq-fixture-res-2", person: "anna", sightings: [sighting("anna.b@example.org")], entity: "entity/acme-e0001", deterministic: false },
        ],
      },
      { identity },
    );
    expect(byMetric.get("resolution_deterministic")).toMatchObject({ status: "green", numerator: 1, denominator: 1 });
    expect(byMetric.get("resolution_proposed_precision")).toMatchObject({ status: "green", numerator: 1, denominator: 1 });
    expect(byMetric.get("person_duplicates")).toMatchObject({ status: "green", numerator: 0, denominator: 1 });
  });

  it("checks every page line against the store and reports page and open recall without a target", async () => {
    const page = validFixture("output/knowledge-page", "page", KnowledgePage);
    const knowledge = new FakeKnowledgeReadPort(validFixture("output/open-items", "everything", OpenItems), validFixture("output/timeline", "empty", Timeline));
    knowledge.putPage("acme", page);
    const lines = Object.values(page.sections).flatMap((section) => section.items.map((line) => line.ref));
    const entries = new FakeEntryReadPort();
    const { byMetric, reported } = await verdict(
      {
        page: [{ id: "gq-fixture-page-1", entity: page.entity, expected: [lines[0]?.replace(/@\d+$/, "") ?? "rule/acme-0001", "rule/acme-9999"] }],
        open: [{ id: "gq-fixture-open-1", from: "2026-11-01", until: null, commitments: ["rule/acme-9998"], questions: [] }, { id: "gq-fixture-open-2", from: "2027-01-01", until: null, commitments: ["rule/acme-9997"], questions: [] }],
      },
      { knowledge, entries },
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(byMetric.get("statements_with_ref")).toMatchObject({ status: "red", numerator: 0, denominator: lines.length });
    expect(reported.page_recall).toEqual({ numerator: 1, denominator: 2 });
    expect(reported.open_recall).toEqual({ numerator: 0, denominator: 1 });
  });

  it("turns the retract rate of auto-adopted entries red for that kind and reports the autonomy rate", async () => {
    const { byMetric, reported } = await verdict({}, {
      facts: facts({ superseded: () => new Set(), adoption: () => [{ kind: "note", adopted: 10, retracted: 1 }, { kind: "rule", adopted: 30, retracted: 0 }], proposals: () => 80 }),
    });
    // 1 of 40 passes in total, but note alone is at 10 %: that kind is red on its own number.
    expect(byMetric.get("auto_adoption_retract_rate")).toMatchObject({ status: "red", numerator: 1, denominator: 40, kinds: ["note"] });
    expect(reported.autonomy).toEqual({ proposals: 80, adopted: 40, retained: 39 });
    const red = await verdict({}, { facts: facts({ superseded: () => new Set(), adoption: () => [{ kind: "note", adopted: 4, retracted: 2 }, { kind: "rule", adopted: 4, retracted: 0 }], proposals: () => 8 }) });
    expect(red.byMetric.get("auto_adoption_retract_rate")).toMatchObject({ status: "red", kinds: ["note"] });
  });
});
