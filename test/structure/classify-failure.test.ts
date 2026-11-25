import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { jsonLogger } from "../../src/log.js";
import type * as Classify from "../../src/structure/policy/classify.js";
import { pendingStructure } from "../../src/structure/pending.js";
import { intakeCreate, intakeLink } from "../../src/structure/policy/intake.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";
import { closeStores } from "../support/db.js";

/** `lose`: the failure costs the caller its transaction, as a full disk, an I/O error or no memory does. */
const failing = vi.hoisted(() => {
  const state = {
    lose: false,
    broken: (db: { exec: (sql: string) => unknown }): never => {
      if (state.lose) db.exec("ROLLBACK");
      throw new TypeError("broken");
    },
  };
  return state;
});

vi.mock("../../src/structure/policy/classify.js", async (original) => ({
  ...(await original<typeof Classify>()),
  classifyLink: failing.broken,
  reclassify: failing.broken,
}));

const fixtures: GraphFixture[] = [];
afterEach(() => {
  failing.lose = false;
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

describe("a classification that fails (docs/structure-adoption.md §3)", () => {
  it("adopts nothing and keeps the write; the log has the name only", () => {
    const f = graphFixture();
    fixtures.push(f);
    const logs: string[] = [];
    const a = seedEntity(f.db, { name: "Vertrieb", status: "active" });
    const b = seedEntity(f.db, { name: "Einkauf", status: "active" });
    const linked = intakeLink(
      f.deps,
      { from_ref: `entity/${a}`, to_ref: `entity/${b}`, type: "concerns", confidence: 0.9, reason: "named in the text" },
      { approval: ApprovalConfig.parse({ mode: "autonomous" }), log: jsonLogger((line) => logs.push(line)) },
    );
    expect(linked).toMatchObject({ created: true, adoption: "review", reasons: ["uncertain"] });
    expect(pendingStructure(f.db).filter((i) => i.kind === "link")).toHaveLength(1);
    expect(logs.join("")).toContain('"name":"TypeError"');
    expect(logs.join("")).not.toContain("named in the text");
  });

  it("D482: one that costs the write its transaction ends it; no classification of a link that is not there is stored", () => {
    const f = graphFixture();
    fixtures.push(f);
    const a = seedEntity(f.db, { name: "Vertrieb", status: "active" });
    const b = seedEntity(f.db, { name: "Einkauf", status: "active" });
    const count = (table: string): unknown => f.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
    failing.lose = true;
    let error: unknown;
    try {
      intakeLink(
        f.deps,
        { from_ref: `entity/${a}`, to_ref: `entity/${b}`, type: "concerns", confidence: 0.9, reason: "named in the text" },
        { approval: ApprovalConfig.parse({ mode: "autonomous" }), log: jsonLogger(() => undefined) },
      );
    } catch (thrown) {
      error = thrown;
    }
    expect([count("link"), count("structure_classification")]).toEqual([0, 0]);
    expect(error).toMatchObject({ message: "broken" });
  });

  it("a waiting item whose judgement fails goes to a person, and holds up no write", () => {
    const f = graphFixture();
    fixtures.push(f);
    const logs: string[] = [];
    const intake = { approval: ApprovalConfig.parse({ mode: "autonomous", max_auto_structure_per_day: 2 }), log: jsonLogger((line) => logs.push(line)) };
    const root = seedEntity(f.db, { name: "Stammhaus", status: "active" });
    const create = (deps: typeof f.deps, name: string) => intakeCreate(deps, { type: "department", name, parent_id: root, aliases: [] }, intake);
    create(f.deps, "Vertrieb");
    create(f.deps, "Einkauf");
    const held = create(f.deps, "Lager");
    expect(held.reasons).toEqual(["daily-limit"]);
    const next = create({ ...f.deps, now: new Date("2026-11-06T09:00:00Z") }, "Service");
    expect(next.adoption).toBe("auto");
    expect(f.db.prepare("SELECT outcome, basis FROM structure_classification WHERE target = ? ORDER BY id DESC LIMIT 1").get(held.entity.ref)).toEqual({
      outcome: "review",
      basis: "exception:uncertain",
    });
    expect(logs.join("")).toContain("structure-classify-error");
  });
});
