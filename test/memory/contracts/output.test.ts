import { describe, expect, expectTypeOf, it } from "vitest";
import { AutonomyMeasure, EntryLine, KNOWLEDGE_SECTIONS, KnowledgePage, KnowledgeQuery, OpenItems, OpenQuery, SOURCE_KINDS, Timeline, TimelineQuery } from "../../../src/contracts/output.js";
import { HARD_QUALITY_METRICS, QUALITY_METRICS, REPORTED_METRICS, type QualityMetric } from "../../../src/contracts/ports.js";
import { schemaContract } from "../../fixtures/contracts/conformance.js";
import { validFixture } from "../../fixtures/contracts/index.js";

schemaContract("output/autonomy-measure", AutonomyMeasure);
schemaContract("output/entry-line", EntryLine);
schemaContract("output/knowledge-page", KnowledgePage);
schemaContract("output/timeline", Timeline);
schemaContract("output/open-items", OpenItems);
schemaContract("output/knowledge-query", KnowledgeQuery);
schemaContract("output/timeline-query", TimelineQuery);
schemaContract("output/open-query", OpenQuery);

describe("EntryLine", () => {
  it("keeps a ref without `@n` out, so no statement lacks its wording", () => {
    const line = validFixture("output/entry-line", "confirmed", EntryLine);
    expect(EntryLine.safeParse({ ...line, ref: "rule/acme-0001" }).success).toBe(false);
    expect(EntryLine.safeParse({ ...line, ref: "rule/acme-0001@7" }).success).toBe(true);
  });

  it.each(SOURCE_KINDS)("takes source kind %s", (source_kind) => {
    const line = validFixture("output/entry-line", "confirmed", EntryLine);
    expect(EntryLine.safeParse({ ...line, source_kind }).success).toBe(true);
  });
});

describe("AutonomyMeasure", () => {
  it("has no rate without proposals", () => {
    expect(validFixture("output/autonomy-measure", "no-proposals", AutonomyMeasure).rate).toBeNull();
  });

  it("is reported and blocks nothing: it is no metric of the gate, at runtime or by type", () => {
    expect(REPORTED_METRICS).toContain("autonomy_rate");
    expect(QUALITY_METRICS).not.toContain("autonomy_rate");
    expectTypeOf<"autonomy_rate">().not.toExtend<QualityMetric>();
  });
});

describe("the metrics of the gate", () => {
  it("no reported metric can turn the gate red", () => {
    expect(QUALITY_METRICS.filter((metric) => (REPORTED_METRICS as readonly string[]).includes(metric))).toEqual([]);
  });

  it("the hard ones are metrics of the gate, and not all of them", () => {
    expect(QUALITY_METRICS).toEqual(expect.arrayContaining([...HARD_QUALITY_METRICS]));
    expect(HARD_QUALITY_METRICS.length).toBeGreaterThan(0);
    expect(HARD_QUALITY_METRICS.length).toBeLessThan(QUALITY_METRICS.length);
  });
});

describe("the queries", () => {
  it("read a limit from a query string as a number", () => {
    expect(validFixture("output/knowledge-query", "limit-as-string", KnowledgeQuery).limit).toBe(50);
    expect(validFixture("output/timeline-query", "limit-as-string", TimelineQuery).limit).toBe(500);
    expect(validFixture("output/open-query", "limit-as-string", OpenQuery).limit).toBe(20);
  });
});

describe("OpenItems", () => {
  it("shows a proposal as a citable line", () => {
    const [proposal] = validFixture("output/open-items", "everything", OpenItems).proposals.items;
    expect(EntryLine.safeParse(proposal?.line).success).toBe(true);
    expect(proposal?.line.origin).toBe("proposed");
  });
});

describe("KnowledgePage", () => {
  it("has one page per section, in the listed set", () => {
    const page = validFixture("output/knowledge-page", "page", KnowledgePage);
    expect(Object.keys(page.sections).sort()).toEqual([...KNOWLEDGE_SECTIONS].sort());
  });

  it("the schema holds the sections in display order, notes among them", () => {
    expect(Object.keys(KnowledgePage.shape.sections.shape)).toEqual([...KNOWLEDGE_SECTIONS]);
    expect(KNOWLEDGE_SECTIONS).toContain("notes");
  });
});
