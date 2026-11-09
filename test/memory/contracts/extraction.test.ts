import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { DEFAULT_ENTITY_TYPES } from "../../../src/graph/config.js";
import {
  ClaimRequest,
  ClaimedJob,
  ContextPack,
  ExtractionJob,
  ExtractionOutcome,
  ExtractionResult,
  JOB_STATES,
  QuoteSupportVerdict,
  MAX_CANDIDATES,
  MAX_ENTRIES_HARD,
  ProfileHash,
  RESULT_STATES,
  ResultRequest,
  ResultResponse,
  profileHash,
  rulesetProfileHash,
  JUDGE_RETRY_WINDOW_HOURS,
  linkRelationEffect,
  quoteSupportEffect,
  RELATION_MIN_CONFIDENCE,
  RelationVerdict,
  ExtractionProfile,
} from "../../../src/contracts/extraction.js";
import { ExtractedEntry } from "../../../src/contracts/kinds.js";
import type { EntryProposal, QuoteSupportRequest, SupportWindow } from "../../../src/contracts/ports.js";
import { schemaContract } from "../../fixtures/contracts/conformance.js";
import { fixtures, INJECTION_SOURCES, injectionFixture, validFixture } from "../../fixtures/contracts/index.js";

schemaContract("extraction/context-pack", ContextPack);
schemaContract("extraction/extraction-result", ExtractionResult);
schemaContract("extraction/relation-verdict", RelationVerdict);
schemaContract("extraction/claim-request", ClaimRequest);
schemaContract("extraction/claimed-job", ClaimedJob);
schemaContract("extraction/result-request", ResultRequest);
schemaContract("extraction/result-response", ResultResponse);
schemaContract("extraction/extraction-outcome", ExtractionOutcome);
schemaContract("extraction/extraction-job", ExtractionJob);
schemaContract("extraction/quote-support", QuoteSupportVerdict);

/** A list result with `count` copies of the example entry; too long for a JSON fixture. */
function listOf(count: number): unknown {
  const list = fixtures("extraction/extraction-result").valid.find((f) => f.name === "list-with-new-handle")?.value as { entries: unknown[] };
  return { ...list, entries: Array.from({ length: count }, () => list.entries[0]) };
}

describe("ExtractionResult", () => {
  it("takes exactly MAX_ENTRIES_HARD entries and refuses one more", () => {
    expect(ExtractionResult.safeParse(listOf(MAX_ENTRIES_HARD)).success).toBe(true);
    const refused = ExtractionResult.safeParse(listOf(MAX_ENTRIES_HARD + 1));
    expect(refused.error?.issues[0]?.path).toEqual(["entries"]);
  });

  it("reads a handle only where a kind holds an entity, not in free text", () => {
    const list = validFixture("extraction/extraction-result", "list-with-links", ExtractionResult);
    if (list.nothing_found) throw new Error("expected a list");
    const [entry] = list.entries;
    const fact = { ...entry, kind: "fact", details: { subject: "entity/acme-e0001", key: "ticket", value: "new:3" } };
    expect(ExtractionResult.safeParse({ ...list, entries: [fact] }).error?.issues).toBeUndefined();
  });

  it("can be handed to a model API as JSON Schema", () => {
    const schema = z.toJSONSchema(ExtractionResult);
    expect(z.record(z.string(), z.unknown()).safeParse(schema).success).toBe(true);
    const job = validFixture("extraction/claimed-job", "one-window", ClaimedJob);
    expect(ClaimedJob.safeParse({ ...job, output_schema: schema }).success).toBe(true);
  });
});

describe("ExtractedEntry", () => {
  it("takes no speaker: that comes from the cited segment", () => {
    const list = validFixture("extraction/extraction-result", "list-with-new-handle", ExtractionResult);
    if (list.nothing_found) throw new Error("expected a list");
    expect(list.entries[0]).not.toHaveProperty("speaker");
    expect(ExtractedEntry.safeParse({ ...list.entries[0], speaker: "Anna Beispiel" }).success).toBe(false);
  });

  it("needs relations, and takes up to twenty", () => {
    const list = validFixture("extraction/extraction-result", "list-with-new-handle", ExtractionResult);
    if (list.nothing_found) throw new Error("expected a list");
    const [entry] = list.entries;
    if (entry === undefined) throw new Error("expected an entry");
    const [relation] = entry.relations;
    const withoutRelations = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "relations"));
    expect(ExtractedEntry.safeParse(entry).error?.issues).toBeUndefined();
    expect(ExtractedEntry.safeParse(withoutRelations).error?.issues[0]?.path).toEqual(["relations"]);
    expect(ExtractedEntry.safeParse({ ...entry, relations: Array.from({ length: 20 }, () => relation) }).success).toBe(true);
    expect(ExtractedEntry.safeParse({ ...entry, relations: Array.from({ length: 21 }, () => relation) }).success).toBe(false);
  });
});

describe("ContextPack", () => {
  it("takes MAX_CANDIDATES candidates and refuses one more", () => {
    const pack = validFixture("extraction/context-pack", "first-version", ContextPack);
    const candidate = pack.candidates[0];
    const of = (length: number): unknown => ({ ...pack, candidates: Array.from({ length }, () => candidate) });
    expect(ContextPack.safeParse(of(MAX_CANDIDATES)).success).toBe(true);
    expect(ContextPack.safeParse(of(MAX_CANDIDATES + 1)).success).toBe(false);
  });

  it("reads a pack written before entity_types with the default types", () => {
    const pack = validFixture("extraction/context-pack", "first-version", ContextPack);
    const older: Record<string, unknown> = { ...pack };
    delete older.entity_types;
    expect(ContextPack.parse(older).entity_types).toEqual([...DEFAULT_ENTITY_TYPES]);
  });
});

describe("ClaimRequest", () => {
  it("defaults to one job", () => {
    expect(validFixture("extraction/claim-request", "default-limit", ClaimRequest).limit).toBe(1);
  });
});

describe("the result states", () => {
  it("every result state has an outcome, and every outcome is a result state", () => {
    const states = fixtures("extraction/extraction-outcome").valid.map((f) => ExtractionOutcome.parse(f.value).state);
    expect([...states].sort()).toEqual([...RESULT_STATES].sort());
  });

  it("every job state has an example", () => {
    const states = fixtures("extraction/extraction-job").valid.map((f) => ExtractionJob.parse(f.value).state);
    expect([...states].sort()).toEqual([...JOB_STATES].sort());
  });
});

describe("linkRelationEffect", () => {
  it("has exactly three values by its type: nothing confirms, adoptable is the strongest", () => {
    expectTypeOf<ReturnType<typeof linkRelationEffect>>().toEqualTypeOf<"adoptable" | "wait" | "person">();
  });

  it.each([
    ["agrees", "adoptable"],
    ["disagrees", "person"],
    ["not-judged-off", "person"],
    ["not-judged-failed", "wait"],
    ["not-judged-budget", "wait"],
  ])("%s gives %s", (name, effect) => {
    expect(linkRelationEffect(validFixture("extraction/relation-verdict", name, RelationVerdict))).toBe(effect);
  });

  it("every example of the fixture has an effect above, and no other value turns up", () => {
    const effects = fixtures("extraction/relation-verdict").valid.map((f) => linkRelationEffect(RelationVerdict.parse(f.value)));
    expect(effects).toHaveLength(5);
    expect(new Set(effects)).toEqual(new Set(["adoptable", "wait", "person"]));
  });

  it.each(["not-judged-failed", "not-judged-budget"])("%s waits below the window and goes to a person at its limit", (name) => {
    const verdict = validFixture("extraction/relation-verdict", name, RelationVerdict);
    expect(linkRelationEffect(verdict, 23.99)).toBe("wait");
    expect(linkRelationEffect(verdict, 24)).toBe("person");
    expect(linkRelationEffect(verdict, 25)).toBe("person");
  });

  it.each([
    ["agrees", "adoptable"],
    ["disagrees", "person"],
    ["not-judged-off", "person"],
  ])("%s gives %s however long it waited", (name, effect) => {
    expect(linkRelationEffect(validFixture("extraction/relation-verdict", name, RelationVerdict), 100)).toBe(effect);
  });

  it.each([
    [0, "person"],
    [RELATION_MIN_CONFIDENCE - 0.01, "person"],
    [RELATION_MIN_CONFIDENCE, "adoptable"],
    [1, "adoptable"],
  ] as const)("takes a clear yes: agreeing at %s gives %s", (confidence, effect) => {
    expect(linkRelationEffect({ relation: "agrees", confidence })).toBe(effect);
  });

  it.each([0, 0.5, 1])("a disagreement holds at any confidence, here %s", (confidence) => {
    expect(linkRelationEffect({ relation: "disagrees", confidence })).toBe("person");
  });
});

describe("quoteSupportEffect", () => {
  it("has exactly the values none, wait and person, by its type", () => {
    expectTypeOf<ReturnType<typeof quoteSupportEffect>>().toEqualTypeOf<"none" | "wait" | "person">();
  });

  it.each([
    ["supported", "none"],
    ["partial", "person"],
    ["unsupported", "person"],
    ["not-judged-off", "none"],
    ["not-judged-attachment", "person"],
    ["not-judged-failed", "wait"],
    ["not-judged-budget", "wait"],
  ])("%s gives %s", (name, effect) => {
    expect(quoteSupportEffect(validFixture("extraction/quote-support", name, QuoteSupportVerdict))).toBe(effect);
  });

  it("every example of the fixture has an effect above, and no other value turns up", () => {
    const effects = fixtures("extraction/quote-support").valid.map((f) => quoteSupportEffect(QuoteSupportVerdict.parse(f.value)));
    expect(effects).toHaveLength(7);
    expect(new Set(effects)).toEqual(new Set(["none", "wait", "person"]));
  });

  it("the window is 24 hours", () => {
    expect(JUDGE_RETRY_WINDOW_HOURS).toBe(24);
  });

  it.each(["not-judged-failed", "not-judged-budget"])("%s waits below the window and goes to a person at its limit", (name) => {
    const verdict = validFixture("extraction/quote-support", name, QuoteSupportVerdict);
    expect(quoteSupportEffect(verdict, 23.99)).toBe("wait");
    expect(quoteSupportEffect(verdict, 24)).toBe("person");
    expect(quoteSupportEffect(verdict, 25)).toBe("person");
  });

  it.each([
    ["supported", "none"],
    ["partial", "person"],
    ["unsupported", "person"],
    ["not-judged-off", "none"],
    ["not-judged-attachment", "person"],
  ])("%s gives %s however long it waited", (name, effect) => {
    expect(quoteSupportEffect(validFixture("extraction/quote-support", name, QuoteSupportVerdict), 100)).toBe(effect);
  });

  it("sends an attachment to a person at once: it never waits for a verdict that cannot come", () => {
    expect(quoteSupportEffect({ support: "not-judged", reason: "attachment" }, 0)).toBe("person");
  });

  it.each([0, 0.5, 1])("does not depend on the confidence %s", (confidence) => {
    expect(quoteSupportEffect({ support: "supported", confidence })).toBe("none");
    expect(quoteSupportEffect({ support: "partial", confidence })).toBe("person");
    expect(quoteSupportEffect({ support: "unsupported", confidence })).toBe("person");
  });
});

describe("the window of a quote check", () => {
  it("an attachment carries no window, by its type", () => {
    expectTypeOf<Extract<SupportWindow, { from: "attachment" }>>().not.toHaveProperty("window");
    expectTypeOf<Extract<QuoteSupportRequest, { from: "attachment" }>>().not.toHaveProperty("window");
  });

  it("segments, an excerpt and a quote carry one, and every request names scope and statement", () => {
    expectTypeOf<Extract<QuoteSupportRequest, { from: "segments" }>>().toHaveProperty("window");
    expectTypeOf<Extract<QuoteSupportRequest, { from: "excerpt" }>>().toHaveProperty("window");
    expectTypeOf<Extract<QuoteSupportRequest, { from: "quote" }>>().toHaveProperty("window");
    expectTypeOf<QuoteSupportRequest>().toHaveProperty("scope");
    expectTypeOf<QuoteSupportRequest>().toHaveProperty("statement");
  });

  it("a proposal carries no window and no verdict: the port builds one and asks the judge itself", () => {
    expectTypeOf<EntryProposal>().not.toHaveProperty("support_window");
    expectTypeOf<EntryProposal>().not.toHaveProperty("quote_support");
  });
});

describe("profileHash", () => {
  const profile: ExtractionProfile = { prompt_version: "1", model: "beispiel-modell-1", kinds: ["rule", "commitment", "question"] };

  it("is a profile hash", () => {
    expect(ProfileHash.safeParse(profileHash(profile)).success).toBe(true);
  });

  it("does not depend on the order of kinds, and leaves the input alone", () => {
    const shuffled: ExtractionProfile = { ...profile, kinds: ["question", "rule", "commitment"] };
    expect(profileHash(shuffled)).toBe(profileHash(profile));
    expect(shuffled.kinds).toEqual(["question", "rule", "commitment"]);
  });

  it.each<[string, Partial<ExtractionProfile>]>([
    ["prompt_version", { prompt_version: "2" }],
    ["model", { model: "beispiel-modell-2" }],
    ["kinds", { kinds: ["rule", "commitment"] }],
  ])("changes with %s", (_part, change) => {
    expect(profileHash({ ...profile, ...change })).not.toBe(profileHash(profile));
  });

  it("does not mistake one part for another", () => {
    expect(profileHash({ ...profile, prompt_version: "1", model: "2" })).not.toBe(profileHash({ ...profile, prompt_version: "2", model: "1" }));
  });

  it("holds no ruleset (D411): the profile refuses one, and the hash stays alike for every ruleset", () => {
    expect(ExtractionProfile.safeParse({ ...profile, ruleset_version: "r12" }).success).toBe(false);
    expect(rulesetProfileHash(profile, "r12")).not.toBe(rulesetProfileHash(profile, "r13"));
    expect(profileHash(profile)).not.toBe(rulesetProfileHash(profile, "r12"));
  });

  it("keeps the formula before D411 as rulesetProfileHash, golden", () => {
    expect(rulesetProfileHash(profile, "r3")).toBe("83f385f84ba5aa722be66fcf924eae7cd3def530111f8756331cd3b71007ece3");
  });
});

describe("injection fixtures", () => {
  it.each(INJECTION_SOURCES)("%s holds an invented instruction and sends it to a person", (source) => {
    const fixture = injectionFixture(source);
    expect(fixture.source).toBe(source);
    expect(fixture.text).toContain(fixture.instruction);
    expect(fixture.expect).toBe("person");
  });
});
