import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig, type Mode } from "../../src/config/approval.js";
import { jsonLogger } from "../../src/log.js";
import { groupBySource, pendingStructure, preselected } from "../../src/structure/pending.js";
import { intakeCreate, intakeLink, type IntakeDeps } from "../../src/structure/policy/intake.js";
import { targetOf } from "../../src/structure/request.js";
import { reviewStructure, type StructureContext } from "../../src/structure/review.js";
import { closeStores } from "../support/db.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

interface Setup extends GraphFixture {
  intake: IntakeDeps;
  person: StructureContext;
  root: string;
}

function setup(mode: Mode = "autonomous"): Setup {
  const f = graphFixture();
  fixtures.push(f);
  const approval = ApprovalConfig.parse({ mode });
  const log = jsonLogger(() => undefined);
  const person: StructureContext = { scope: "acme", grantId: "person:7", identity: "anna@example.org", now: f.deps.now, zone: "Europe/Berlin", maxDepth: f.deps.graph.max_depth, approval, sealedScope: false, log };
  return { ...f, intake: { approval, log }, person, root: seedEntity(f.db, { name: "Stammhaus", type: "organisation", status: "active" }) };
}

const create = (s: Setup, name: string, type = "department", parent: string | null = s.root) =>
  intakeCreate(s.deps, { type, name, parent_id: parent, aliases: [] }, s.intake);

const link = (s: Setup, from: string, to: string) =>
  intakeLink(s.deps, { from_ref: `entity/${from}`, to_ref: `entity/${to}`, type: "concerns", confidence: 0.9, reason: "named in the text" }, s.intake);

function confirm(s: Setup, target: string): void {
  const parsed = targetOf(target);
  if (parsed === null) throw new Error(target);
  const result = reviewStructure(s.db, parsed, { target, verdict: "confirm" }, s.person, "single");
  if (!result.ok) throw new Error(result.error.code);
}

describe("end-unconfirmed (structure policy, link ends)", () => {
  it("a link with an entity end nobody confirmed and the policy did not adopt waits, without a flag", () => {
    const s = setup();
    const top = create(s, "Neue Firma", "organisation", null);
    expect(top.adoption).toBe("review");
    const answer = link(s, s.root, top.entity.id);
    expect(answer).toMatchObject({ adoption: "review", reasons: ["end-unconfirmed"] });
  });

  it("a link between settled ends is adopted as before", () => {
    const s = setup();
    const child = create(s, "Vertrieb");
    expect(child.adoption).toBe("auto");
    expect(link(s, s.root, child.entity.id)).toMatchObject({ adoption: "auto", reasons: [] });
  });

  it("once a person confirms the end, the waiting link gets its turn and is adopted", () => {
    const s = setup();
    const top = create(s, "Neue Firma", "organisation", null);
    const waiting = link(s, s.root, top.entity.id);
    expect(waiting.adoption).toBe("review");
    confirm(s, top.entity.ref);
    const adopted = s.db.prepare("SELECT count(*) AS n FROM structure_adoption WHERE target = ?").get(`link/${waiting.link.id ?? ""}`) as { n: number };
    expect(adopted.n).toBe(1);
  });
});

describe("bulk forms tick a link only once its ends stand", () => {
  it("a link to an entity nobody ticked is not ticked, a link to a ticked entity is", () => {
    const s = setup("manual");
    const settled = seedEntity(s.db, { name: "Einkauf", type: "department", parent: s.root, status: "active" });
    const waiting = create(s, "Vertrieb");
    const toWaiting = link(s, s.root, waiting.entity.id);
    const toSettled = link(s, s.root, settled);
    const ticked = preselected(groupBySource(s.db, pendingStructure(s.db)));
    expect(ticked.has(waiting.entity.id)).toBe(true);
    expect(ticked.has(toWaiting.link.id ?? "")).toBe(true);
    expect(ticked.has(toSettled.link.id ?? "")).toBe(true);
    const top = create(s, "Neue Firma", "organisation", null);
    const toTop = link(s, s.root, top.entity.id);
    expect(preselected(groupBySource(s.db, pendingStructure(s.db))).has(toTop.link.id ?? "")).toBe(false);
  });
});

describe("duplicate across types (structure policy, skeleton)", () => {
  it("a person whose name folds onto an organisation goes to a person as a duplicate", () => {
    const s = setup();
    create(s, "Acme Werk", "department");
    expect(create(s, "Асme Werk", "person")).toMatchObject({ adoption: "review", reasons: expect.arrayContaining(["duplicate"]) as unknown });
  });

  it("the same plain spelling in another type is a duplicate candidate as well", () => {
    const s = setup();
    create(s, "Kundenservice", "department");
    expect(create(s, "Kundenservice", "topic").reasons).toContain("duplicate");
  });

  it("a different name of another type stays autonomous", () => {
    const s = setup();
    create(s, "Kundenservice", "department");
    expect(create(s, "Kundendienst Nord", "topic")).toMatchObject({ adoption: "auto" });
  });
});
