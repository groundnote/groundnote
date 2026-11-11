import { afterEach, describe, expect, it } from "vitest";
import { ApprovalConfig, type Mode } from "../../src/config/approval.js";
import type { GraphWriteDeps } from "../../src/graph/deps.js";
import { jsonLogger } from "../../src/log.js";
import { pendingStructure } from "../../src/structure/pending.js";
import { intakeCreate, intakeLink, type IntakeDeps } from "../../src/structure/policy/intake.js";
import { targetOf } from "../../src/structure/request.js";
import { reviewStructure, type StructureContext } from "../../src/structure/review.js";
import { closeStores } from "../support/db.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";

/** docs/structure-adoption.md §6: what one grant may adopt a day, beside what the scope may. */

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

const A = "service:1";
const B = "service:2";
const DAY_MS = 86_400_000;
/** Far apart, so that no name is ever a duplicate of another. */
const NAMES = ["Vertrieb", "Einkauf", "Produktion", "Lager", "Recht", "Service", "Personal", "Finanzen", "Marketing", "Forschung"];

interface Setup extends GraphFixture {
  intake: IntakeDeps;
  logs: string[];
  root: string;
  person: StructureContext;
  names: string[];
}

function setup(extra: Partial<ApprovalConfig> = {}, mode: Mode = "autonomous"): Setup {
  const f = graphFixture();
  fixtures.push(f);
  const logs: string[] = [];
  const approval = ApprovalConfig.parse({ mode, ...extra });
  const log = jsonLogger((line) => logs.push(line));
  const person: StructureContext = { scope: "acme", grantId: "person:7", identity: "anna@example.org", now: f.deps.now, zone: "Europe/Berlin", maxDepth: f.deps.graph.max_depth, approval, sealedScope: false, log };
  return { ...f, intake: { approval, log }, logs, person, root: seedEntity(f.db, { name: "Stammhaus", type: "organisation", status: "active" }), names: [...NAMES] };
}

const asGrant = (s: Setup, grant: string, day = 0): GraphWriteDeps => ({ ...s.deps, now: new Date(s.deps.now.getTime() + day * DAY_MS), actor: { ...s.deps.actor, grantId: grant } });

function write(s: Setup, grant: string, day = 0, parent: string | null = s.root) {
  const name = s.names.shift();
  if (name === undefined) throw new Error("out of names");
  return intakeCreate(asGrant(s, grant, day), { type: parent === null ? "organisation" : "department", name, parent_id: parent, aliases: [] }, s.intake);
}

function link(s: Setup, grant: string, to: string, day = 0) {
  return intakeLink(asGrant(s, grant, day), { from_ref: `entity/${s.root}`, to_ref: `entity/${to}`, type: "concerns", confidence: 0.9, reason: "named in the text" }, s.intake);
}

function confirm(s: Setup, target: string) {
  const parsed = targetOf(target);
  if (parsed === null) throw new Error(target);
  return reviewStructure(s.db, parsed, { target, verdict: "confirm" }, s.person, "single");
}

const adopted = (s: Setup): string[] => (s.db.prepare("SELECT target FROM structure_adoption ORDER BY id").all() as { target: string }[]).map((row) => row.target);
const judgements = (s: Setup, target: string): number => (s.db.prepare("SELECT count(*) AS n FROM structure_classification WHERE target = ?").get(target) as { n: number }).n;
const limitLogs = (s: Setup): { limit?: string; count?: number; scope?: string }[] => s.logs.filter((line) => line.includes("structure-daily-limit")).map((line) => JSON.parse(line) as { limit?: string; count?: number; scope?: string });

describe("the limit of a grant", () => {
  it("holds a grant at its limit while another adopts on", () => {
    const s = setup({ max_auto_structure_per_grant_per_day: 2 });
    expect(write(s, A).adoption).toBe("auto");
    expect(write(s, A).adoption).toBe("auto");
    const held = write(s, A);
    expect(held).toMatchObject({ adoption: "review", reasons: ["daily-limit"], marking: null });
    expect(write(s, B)).toMatchObject({ adoption: "auto", reasons: [] });
    expect(s.db.prepare("SELECT basis FROM structure_classification WHERE target = ? ORDER BY id DESC LIMIT 1").get(held.entity.ref)).toEqual({ basis: "daily-limit" });
  });

  it("counts links with the entities", () => {
    const s = setup({ max_auto_structure_per_grant_per_day: 2 });
    const entity = write(s, A);
    expect(link(s, A, entity.entity.id).adoption).toBe("auto");
    const other = write(s, B);
    expect(link(s, A, other.entity.id)).toMatchObject({ adoption: "review", reasons: ["daily-limit"] });
  });

  it("leaves the limit of the scope as it was", () => {
    const s = setup({ max_auto_structure_per_day: 2, max_auto_structure_per_grant_per_day: 50 });
    expect(write(s, A).adoption).toBe("auto");
    expect(write(s, B).adoption).toBe("auto");
    expect(write(s, B)).toMatchObject({ adoption: "review", reasons: ["daily-limit"] });
    expect(limitLogs(s)).toEqual([expect.objectContaining({ scope: "acme", count: 2, limit: "scope" })]);
  });

  it("logs once a day which limit it was, without the grant", () => {
    const s = setup({ max_auto_structure_per_grant_per_day: 1 });
    write(s, A);
    write(s, A);
    write(s, A);
    expect(limitLogs(s)).toEqual([expect.objectContaining({ scope: "acme", count: 1, limit: "grant" })]);
    expect(s.logs.join("")).not.toContain(A);
  });

  it("a queue does not run off under another grant's writes, and next day it does", () => {
    const s = setup({ max_auto_structure_per_grant_per_day: 1 });
    write(s, A);
    const held = write(s, A);
    expect(judgements(s, held.entity.ref)).toBe(1);
    write(s, B);
    expect(adopted(s)).not.toContain(held.entity.ref);
    // Skipped, not judged again: a full queue costs no rows.
    expect(judgements(s, held.entity.ref)).toBe(1);
    write(s, B, 1);
    expect(adopted(s)).toContain(held.entity.ref);
  });

  it("a backfill of one grant runs off at its limit a day", () => {
    const s = setup({ max_auto_structure_per_grant_per_day: 2 });
    for (let i = 0; i < 6; i += 1) write(s, A);
    const ofA = (): number => adopted(s).length;
    expect(ofA()).toBe(2);
    write(s, B, 1);
    expect(ofA()).toBe(5);
    write(s, B, 2);
    expect(ofA()).toBe(8);
    expect(pendingStructure(s.db)).toEqual([]);
  });

  it("a child of a confirmed parent goes to the queue when its grant is spent, and is not lost", () => {
    const s = setup({ max_auto_structure_per_grant_per_day: 1 });
    const top = write(s, A, 0, null);
    const first = write(s, A, 0, top.entity.id);
    const second = write(s, A, 0, top.entity.id);
    expect(first.reasons).toEqual(["parent-unconfirmed"]);
    expect(confirm(s, top.entity.ref).ok).toBe(true);
    expect(adopted(s)).toEqual([first.entity.ref]);
    expect(pendingStructure(s.db).map((item) => [item.id, item.waits.reasons])).toEqual([[second.entity.id, ["daily-limit"]]]);
    expect(s.db.prepare("SELECT count(*) AS n FROM structure_release").get()).toEqual({ n: 0 });
    expect(limitLogs(s)).toEqual([expect.objectContaining({ limit: "grant" })]);
    write(s, B, 1);
    expect(adopted(s)).toContain(second.entity.ref);
  });

  it("a full head of one grant holds nothing behind it back, and costs no rows", () => {
    const s = setup({ max_auto_structure_per_grant_per_day: 1 });
    const insert = s.db.prepare("INSERT INTO structure_classification (target, ruleset, mode, exceptions, detector, outcome, reasons, basis, classified_at) VALUES (?, 's2', 'autonomous', '[]', '[]', 'review', '[\"daily-limit\"]', 'daily-limit', '2026-11-05T12:00:00Z')");
    // Seeded rows are by `person:1`, the fixture's grant, at its limit from the start.
    write(s, "person:1");
    const heads = Array.from({ length: 600 }, (_, i) => `entity/${seedEntity(s.db, { name: `Kopf ${String(i)}`, parent: s.root })}@1`);
    for (const head of heads) insert.run(head);
    write(s, B);
    const behind = write(s, B);
    expect(behind.reasons).toEqual(["daily-limit"]);
    const before = adopted(s).length;
    const rowsBefore = (s.db.prepare("SELECT count(*) AS n FROM structure_classification").get() as { n: number }).n;
    expect(write(s, "person:1", 1).adoption).toBe("auto");
    // The same day: one for the write, one for what stood behind the head, and nothing of the grant at its limit.
    expect(adopted(s).slice(before)).toEqual([expect.any(String), behind.entity.ref]);
    expect(adopted(s).filter((target) => heads.includes(target))).toEqual([]);
    // The write and the one judgement: the head was passed over without a row each.
    expect((s.db.prepare("SELECT count(*) AS n FROM structure_classification").get() as { n: number }).n).toBe(rowsBefore + 2);
  });
});
