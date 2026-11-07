import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { AT_PRECISION, DETAILS, DETAIL_ENTITY_FIELDS, DETAIL_TEXT_FIELDS, ENTRY_KINDS, EXTRACTED_DETAILS, EntryProposalBody, MEMORY_EXCEPTIONS, PROPOSED_DETAILS, READING_ORIGINS, Reading, StoredReading, REQUIRED_DETAILS, parseDetails, MEMORY_LINK_ENDS, RELATION_EXCEPTION, RELATION_JUDGED_LINKS, type MemoryLinkType } from "../../../src/contracts/kinds.js";
import { COMPUTED_TYPES, LINK_TYPES, PROPOSABLE_TYPES } from "../../../src/graph/link-types.js";
import { schemaContract } from "../../fixtures/contracts/conformance.js";
import { fixtures, issueTerms, kindFixtures, SHAPES, type Shape } from "../../fixtures/contracts/index.js";

const SHAPE_NAMES = Object.keys(SHAPES) as Shape[];

describe("the kind maps", () => {
  it.each([
    ["DETAILS", DETAILS],
    ["PROPOSED_DETAILS", PROPOSED_DETAILS],
    ["EXTRACTED_DETAILS", EXTRACTED_DETAILS],
    ["REQUIRED_DETAILS", REQUIRED_DETAILS],
  ])("%s covers ENTRY_KINDS exactly", (_name, map) => {
    expect(Object.keys(map).sort()).toEqual([...ENTRY_KINDS].sort());
  });

  it("REQUIRED_DETAILS names the required fields of docs/memory.md §3", () => {
    expect(REQUIRED_DETAILS).toEqual({
      rule: [],
      note: [],
      fact: ["subject"],
      resolution: ["subjects", "decided_by", "rationale_state"],
      commitment: ["debtor", "due", "due_basis", "state"],
      question: ["state"],
      trait: ["person", "self_stated"],
      event: ["occurred", "precision"],
    });
  });

  it("DETAIL_TEXT_FIELDS names the free text of each kind", () => {
    expect(Object.keys(DETAIL_TEXT_FIELDS).sort()).toEqual([...ENTRY_KINDS].sort());
    expect(DETAIL_TEXT_FIELDS).toEqual({
      rule: [],
      note: [],
      fact: ["value"],
      resolution: ["rationale", "rationale_quote", "alternatives"],
      commitment: [],
      question: [],
      trait: ["value"],
      event: [],
    });
  });

  it.each(ENTRY_KINDS)("every text field of %s exists in its stored details", (kind) => {
    const stored = kindFixtures(kind).valid.find((f) => f.shape === "stored")?.value;
    for (const field of DETAIL_TEXT_FIELDS[kind]) expect(stored).toHaveProperty(field);
  });

  it("DETAIL_ENTITY_FIELDS names where each kind holds an entity", () => {
    expect(Object.keys(DETAIL_ENTITY_FIELDS).sort()).toEqual([...ENTRY_KINDS].sort());
    for (const kind of ENTRY_KINDS) {
      const stored = kindFixtures(kind).valid.find((f) => f.shape === "stored")?.value;
      for (const field of DETAIL_ENTITY_FIELDS[kind]) expect(stored).toHaveProperty(field);
      expect(DETAIL_ENTITY_FIELDS[kind].filter((field) => DETAIL_TEXT_FIELDS[kind].includes(field))).toEqual([]);
    }
  });

  it("lists eight kinds", () => {
    expect(ENTRY_KINDS).toHaveLength(8);
  });
});

describe.each(ENTRY_KINDS)("details of kind %s", (kind) => {
  const set = kindFixtures(kind);

  it("has an example of every shape", () => {
    expect(new Set(set.valid.map((f) => f.shape))).toEqual(new Set(SHAPE_NAMES));
  });

  it("has a refusal for every required field", () => {
    const names = set.invalid.map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(REQUIRED_DETAILS[kind].map((field) => `missing-${field}`)));
    for (const field of REQUIRED_DETAILS[kind]) {
      const fixture = set.invalid.find((f) => f.name === `missing-${field}`);
      expect(fixture?.value).toBeTypeOf("object");
      expect(fixture?.value).not.toHaveProperty(field);
    }
  });

  it.each(set.valid)("accepts $name", ({ shape, value }) => {
    expect(SHAPES[shape][kind].safeParse(value).error?.issues).toBeUndefined();
  });

  it.each(set.invalid)("refuses $name", ({ shape = "stored", value, issue }) => {
    const result = SHAPES[shape][kind].safeParse(value);
    expect(result.success).toBe(false);
    if (issue !== undefined) expect(issueTerms(result.error as z.ZodError)).toContain(issue);
  });

  it("parseDetails reads the stored shape", () => {
    const stored = set.valid.find((f) => f.shape === "stored");
    expect(parseDetails(kind, stored?.value).success).toBe(true);
    const refused = set.invalid.filter((f) => f.shape === undefined || f.shape === "stored");
    expect(refused.length).toBeGreaterThan(0);
    for (const fixture of refused) expect(parseDetails(kind, fixture.value).success).toBe(false);
  });
});

describe("AT_PRECISION", () => {
  it.each([
    ["instant", "2026-03-12T09:00:00.000Z", "2026-03-12"],
    ["day", "2026-03-12", "2026-03"],
    ["month", "2026-03", "2026-13"],
  ] as const)("%s takes its own form only", (precision, fits, misses) => {
    expect(AT_PRECISION[precision].safeParse(fits).success).toBe(true);
    expect(AT_PRECISION[precision].safeParse(misses).success).toBe(false);
  });
});

schemaContract("proposals", EntryProposalBody);
schemaContract("reading", Reading);
schemaContract("stored-reading", StoredReading);

describe("the exceptions", () => {
  it("holds quote-support beside the older two", () => {
    expect([...MEMORY_EXCEPTIONS].sort()).toEqual(["quality-gate", "quote-support", "volume"]);
  });
});

describe("the reading origins", () => {
  it.each(READING_ORIGINS)("takes %s", (origin) => {
    const stored = { context: { value: "Einkauf von acme, Absprache im März.", origin }, questions: null, applies_when: null };
    expect(StoredReading.safeParse(stored).success).toBe(true);
  });
});

describe("the link types", () => {
  it.each(Object.keys(MEMORY_LINK_ENDS))("%s of this phase is a link type of the graph", (type) => {
    expect(LINK_TYPES).toContain(type);
  });

  it.each(RELATION_JUDGED_LINKS)("%s is judged, has ends and can be proposed", (type) => {
    expect(LINK_TYPES).toContain(type);
    expect(Object.keys(MEMORY_LINK_ENDS)).toContain(type);
    expect(PROPOSABLE_TYPES).toContain(type);
  });

  it("judges exactly the links that steer answers, and not the computed handoff", () => {
    expect([...RELATION_JUDGED_LINKS].sort()).toEqual(["answers", "corroborates", "fulfils", "motivated_by"]);
    expect(RELATION_JUDGED_LINKS).not.toContain("handed_off_as");
    expectTypeOf<(typeof RELATION_JUDGED_LINKS)[number]>().toExtend<MemoryLinkType>();
  });

  it("calls the exception of the relation verdict by its own name, apart from those of an entry", () => {
    expect(RELATION_EXCEPTION).toBe("relation-support");
    expect(MEMORY_EXCEPTIONS).not.toContain(RELATION_EXCEPTION);
  });

  it.each(["corroborates", "answers", "motivated_by", "fulfils"] as const)("%s can be proposed", (type) => {
    expect(PROPOSABLE_TYPES).toContain(type);
  });

  it("handed_off_as is computed, never proposed", () => {
    expect(COMPUTED_TYPES).toContain("handed_off_as");
    expect(PROPOSABLE_TYPES).not.toContain("handed_off_as");
  });

  it("no type is both, and the list is the two together", () => {
    expect(PROPOSABLE_TYPES.filter((type) => (COMPUTED_TYPES as readonly string[]).includes(type))).toEqual([]);
    expect(LINK_TYPES).toEqual([...PROPOSABLE_TYPES, ...COMPUTED_TYPES]);
  });
});

describe("proposals", () => {
  it("may come without reading fields, and with them", () => {
    const parsed = fixtures("proposals").valid.map((f) => EntryProposalBody.parse(f.value));
    expect(parsed.some((body) => body.reading === null)).toBe(true);
    expect(parsed.some((body) => body.reading !== null)).toBe(true);
  });

  it("hold one example of every kind", () => {
    expect(fixtures("proposals").valid.map((f) => f.name).sort()).toEqual([...ENTRY_KINDS].sort());
    for (const f of fixtures("proposals").valid) expect(EntryProposalBody.parse(f.value).kind).toBe(f.name);
  });

  it("hold at most twenty relations, like an extracted entry", () => {
    const body = EntryProposalBody.parse(fixtures("proposals").valid.find((f) => f.name === "rule")?.value);
    const [relation] = body.relations;
    const of = (length: number): unknown => ({ ...body, relations: Array.from({ length }, () => relation) });
    expect(EntryProposalBody.safeParse(of(20)).success).toBe(true);
    expect(EntryProposalBody.safeParse(of(21)).success).toBe(false);
  });
});
