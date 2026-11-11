import { afterEach, describe, expect, it } from "vitest";
import { closeStores } from "../support/db.js";
import { expectedClosure, storedClosure } from "../../src/graph/closure.js";
import { createEntity, moveEntity, updateEntity } from "../../src/graph/entities.js";
import { proposeLink } from "../../src/graph/links.js";
import { loadEntity, pathOf } from "../../src/graph/read.js";
import { findCandidates } from "../../src/graph/resolve.js";
import { pendingStructure } from "../../src/structure/pending.js";
import { parseArchive, parseReview, targetOf, type ArchiveRequest, type ReviewRequest } from "../../src/structure/request.js";
import { archiveEntity, reviewStructure, type StructureContext } from "../../src/structure/review.js";
import { graphFixture, type GraphFixture } from "../graph/support.js";

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

function setup(): GraphFixture & { ctx: StructureContext } {
  const f = graphFixture();
  fixtures.push(f);
  const ctx: StructureContext = {
    scope: "acme",
    grantId: "person:7",
    identity: "anna@example.org",
    now: f.deps.now,
    zone: "Europe/Berlin",
    maxDepth: f.deps.graph.max_depth,
    approval: undefined,
    sealedScope: false,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  };
  return { ...f, ctx };
}

type Setup = ReturnType<typeof setup>;

function create(s: Setup, name: string, parent: string | null = null, type = "department"): string {
  return createEntity(s.deps, { type, name, parent_id: parent }).entity.id;
}

function review(s: Setup, target: string, verdict: ReviewRequest["verdict"], reason?: string) {
  const parsed = parseReview({ target, verdict, ...(reason === undefined ? {} : { reason }) });
  if (!parsed.ok) throw new Error(parsed.error.code);
  const resolved = targetOf(parsed.request.target);
  if (resolved === null) throw new Error("no target");
  return reviewStructure(s.db, resolved, parsed.request, s.ctx, "single");
}

function confirmed(s: Setup, id: string): void {
  const row = loadEntity(s.db, id);
  if (row === undefined) throw new Error("missing");
  const result = review(s, `entity/${id}@${String(row.version)}`, "confirm");
  if (!result.ok) throw new Error(result.error.code);
}

function archive(s: Setup, id: string, request: Partial<ArchiveRequest> = {}) {
  const row = loadEntity(s.db, id);
  const parsed = parseArchive({ version: row?.version ?? 1, reason: "closed down", ...request });
  if (!parsed.ok) throw new Error(parsed.error.code);
  return archiveEntity(s.db, id, parsed.request, s.ctx);
}

const reviews = (s: Setup) =>
  s.db.prepare("SELECT id, target, verdict, decided_by, decided_by_identity, reason, new_version FROM review ORDER BY seq").all();
const names = (s: Setup, id: string) => pathOf(s.db, id).map((p) => p.name);

describe("confirm", () => {
  it("confirms a single create: one review, a confirm version by the person, active", () => {
    const s = setup();
    const id = create(s, "Sales");
    const result = review(s, `entity/${id}@1`, "confirm");
    expect(result).toEqual({
      ok: true,
      value: { review: "acme-r0001", target: `entity/${id}@1`, status: "active", refs: [`entity/${id}@1`, `entity/${id}@2`] },
    });
    expect(loadEntity(s.db, id)).toMatchObject({ version: 2, status: "active", change: "confirm", channel: "approval", changed_by: "person:7" });
    expect(reviews(s)).toEqual([
      { id: "acme-r0001", target: `entity/${id}@1`, verdict: "confirm", decided_by: "person:7", decided_by_identity: "anna@example.org", reason: null, new_version: 2 },
    ]);
    expect(pendingStructure(s.db)).toEqual([]);
  });

  it("covers every pending version (D65): a create with a move, and moves of an active entity", () => {
    const s = setup();
    const a = create(s, "North");
    const b = create(s, "South");
    confirmed(s, a);
    confirmed(s, b);
    const team = create(s, "Team one", a, "team");
    moveEntity(s.deps, { id: team, parent_id: b, reason: "reorganised" });
    const result = review(s, `entity/${team}@2`, "confirm", "fits");
    expect(result.ok && result.value.refs).toEqual([`entity/${team}@1`, `entity/${team}@2`, `entity/${team}@3`]);
    expect(reviews(s).slice(-2)).toMatchObject([
      { target: `entity/${team}@1`, reason: "fits", new_version: 3 },
      { target: `entity/${team}@2`, reason: "fits", new_version: 3 },
    ]);

    moveEntity(s.deps, { id: team, parent_id: a, reason: "back" });
    moveEntity(s.deps, { id: team, parent_id: b, reason: "again" });
    const moves = review(s, `entity/${team}@5`, "confirm");
    expect(moves).toMatchObject({ ok: true, value: { status: "active", refs: [`entity/${team}@4`, `entity/${team}@5`] } });
    expect(loadEntity(s.db, team)).toMatchObject({ version: 5, change: "move", status: "active" });
    expect(pendingStructure(s.db)).toEqual([]);
  });

  it("refuses a confirm below an unconfirmed parent", () => {
    const s = setup();
    const parent = create(s, "North");
    const child = create(s, "Team one", parent, "team");
    expect(review(s, `entity/${child}@1`, "confirm")).toMatchObject({
      ok: false,
      error: { status: 409, code: "parent-unconfirmed", remedy: "Confirm the parent first." },
    });
    expect(reviews(s)).toEqual([]);
  });

  it("answers an older version with version-outdated and a second review with already-decided", () => {
    const s = setup();
    const a = create(s, "North");
    const b = create(s, "South");
    confirmed(s, a);
    confirmed(s, b);
    moveEntity(s.deps, { id: a, parent_id: b, reason: "under south" });
    expect(review(s, `entity/${a}@1`, "confirm")).toMatchObject({ ok: false, error: { status: 409, code: "already-decided", current: `entity/${a}@3` } });
    expect(review(s, `entity/${a}@2`, "confirm")).toMatchObject({ ok: false, error: { status: 409, code: "version-outdated", current: `entity/${a}@3` } });
    moveEntity(s.deps, { id: a, parent_id: null, reason: "top again" });
    expect(review(s, `entity/${a}@3`, "confirm")).toMatchObject({ ok: false, error: { status: 409, code: "version-outdated", current: `entity/${a}@4` } });
    expect(review(s, `entity/${a}@4`, "confirm").ok).toBe(true);
    expect(review(s, `entity/${a}@4`, "confirm")).toMatchObject({ ok: false, error: { code: "already-decided" } });
    expect(review(s, `entity/${a}@9`, "confirm")).toMatchObject({ ok: false, error: { status: 404, code: "not-found" } });
  });
});

describe("revert", () => {
  it("restores the path and the closure of a move", () => {
    const s = setup();
    const a = create(s, "North");
    const b = create(s, "South");
    confirmed(s, a);
    confirmed(s, b);
    const team = create(s, "Team one", a, "team");
    confirmed(s, team);
    const project = create(s, "Project X", team, "project");
    moveEntity(s.deps, { id: team, parent_id: b, reason: "reorganised" });
    expect(names(s, project)).toEqual(["South", "Team one", "Project X"]);

    const result = review(s, `entity/${team}@3`, "revert", "wrong division");
    expect(result).toMatchObject({ ok: true, value: { status: "active", refs: [`entity/${team}@3`, `entity/${team}@4`] } });
    expect(loadEntity(s.db, team)).toMatchObject({ version: 4, change: "revert", channel: "approval", parent_id: a, reason: "wrong division" });
    expect(names(s, project)).toEqual(["North", "Team one", "Project X"]);
    expect(storedClosure(s.db)).toEqual(expectedClosure(s.db));
    expect(reviews(s).at(-1)).toMatchObject({ target: `entity/${team}@3`, verdict: "revert", new_version: 4 });
  });

  it("archives a reverted create, and refuses while it has live children", () => {
    const s = setup();
    const a = create(s, "North");
    expect(review(s, `entity/${a}@1`, "revert", "not ours")).toMatchObject({ ok: true, value: { status: "archived" } });
    expect(loadEntity(s.db, a)).toMatchObject({ version: 2, status: "archived", change: "revert", valid_to: "2026-11-05" });
    expect(findCandidates(s.db, "north")).toEqual([]);

    const b = create(s, "South");
    create(s, "Team one", b, "team");
    expect(review(s, `entity/${b}@1`, "revert", "not ours")).toMatchObject({ ok: false, error: { status: 409, code: "has-children" } });
  });

  it("restores the name and aliases of an update, FTS included", () => {
    const s = setup();
    const a = create(s, "Vertrieb");
    confirmed(s, a);
    updateEntity(s.deps, { id: a, name: "Verkauf", aliases_add: ["VK"], reason: "renamed" });
    expect(review(s, `entity/${a}@3`, "revert", "keep the old name").ok).toBe(true);
    expect(loadEntity(s.db, a)).toMatchObject({ name: "Vertrieb", aliases: "[]" });
    expect(findCandidates(s.db, "vertrieb").map((c) => c.id)).toEqual([a]);
    expect(findCandidates(s.db, "verkauf")).toEqual([]);
  });

  it("refuses to restore a place that is archived or lies inside the subtree", () => {
    const s = setup();
    const a = create(s, "North");
    const b = create(s, "South");
    confirmed(s, a);
    confirmed(s, b);
    const team = create(s, "Team one", a, "team");
    confirmed(s, team);
    moveEntity(s.deps, { id: team, parent_id: b, reason: "reorganised" });
    expect(archive(s, a).ok).toBe(true);
    expect(review(s, `entity/${team}@3`, "revert", "undo")).toMatchObject({ ok: false, error: { status: 422, code: "parent-archived" } });

    const east = create(s, "East");
    confirmed(s, east);
    const crew = create(s, "Crew", east, "team");
    confirmed(s, crew);
    moveEntity(s.deps, { id: crew, parent_id: null, reason: "crew to the top" });
    moveEntity(s.deps, { id: east, parent_id: crew, reason: "east under crew" });
    expect(review(s, `entity/${crew}@3`, "revert", "undo")).toMatchObject({ ok: false, error: { status: 409, code: "cycle" } });
    expect(storedClosure(s.db)).toEqual(expectedClosure(s.db));
  });
});

describe("revert onto a taken place", () => {
  it("refuses a literal duplicate at the old parent, for a move and for a rename", () => {
    const s = setup();
    const a = create(s, "North");
    const b = create(s, "South");
    confirmed(s, a);
    confirmed(s, b);
    const crew = create(s, "Crew", a, "team");
    confirmed(s, crew);
    moveEntity(s.deps, { id: crew, parent_id: b, reason: "to south" });
    const twin = createEntity(s.deps, { type: "team", name: "crew", parent_id: a, force: true, reason: "a second crew" }).entity.id;
    expect(review(s, `entity/${crew}@3`, "revert", "undo")).toMatchObject({
      ok: false,
      error: { status: 409, code: "duplicate-candidate", current: `entity/${twin}` },
    });

    const sales = create(s, "Vertrieb");
    confirmed(s, sales);
    updateEntity(s.deps, { id: sales, name: "Verkauf", reason: "renamed" });
    const other = createEntity(s.deps, { type: "department", name: "Vertrieb ", parent_id: null, force: true, reason: "new unit" }).entity.id;
    expect(review(s, `entity/${sales}@3`, "revert", "undo")).toMatchObject({ ok: false, error: { code: "duplicate-candidate", current: `entity/${other}` } });
    expect(loadEntity(s.db, sales)).toMatchObject({ version: 3, name: "Verkauf" });
    // Another type at the old place is no duplicate.
    const team = create(s, "Desk", a, "team");
    confirmed(s, team);
    moveEntity(s.deps, { id: team, parent_id: b, reason: "to south" });
    create(s, "Desk", a, "project");
    expect(review(s, `entity/${team}@3`, "revert", "undo").ok).toBe(true);
  });

  it("refuses a look-alike of the old name at the old place", () => {
    const s = setup();
    const sales = create(s, "Acme");
    confirmed(s, sales);
    updateEntity(s.deps, { id: sales, name: "Beta", reason: "renamed" });
    const twin = create(s, "\u0410\u0441m\u0435");
    expect(review(s, `entity/${sales}@3`, "revert", "undo")).toMatchObject({ ok: false, error: { code: "duplicate-candidate", current: `entity/${twin}` } });
    expect(loadEntity(s.db, sales)).toMatchObject({ version: 3, name: "Beta" });
  });
});

describe("links", () => {
  it("confirms and rejects proposed links once each", () => {
    const s = setup();
    const a = create(s, "North");
    const b = create(s, "South");
    const one = proposeLink(s.deps, { from_ref: `entity/${a}`, type: "same_as", to_ref: `entity/${b}`, confidence: 0.6, reason: "same office" });
    const two = proposeLink(s.deps, { from_ref: `entity/${b}`, type: "mentions", to_ref: `entity/${a}`, confidence: 0.4, reason: "named" });
    const first = `link/${String(one.link.id)}`;
    const second = `link/${String(two.link.id)}`;
    // An end still waits: the link follows it (end-unconfirmed); rejecting needs no decided end.
    expect(review(s, first, "confirm")).toMatchObject({ ok: false, error: { status: 409, code: "end-unconfirmed", current: `entity/${a}` } });
    expect(review(s, `entity/${a}@1`, "confirm")).toMatchObject({ ok: true });
    expect(review(s, `entity/${b}@1`, "confirm")).toMatchObject({ ok: true });
    expect(review(s, first, "confirm")).toMatchObject({ ok: true, value: { target: first, status: "confirmed" } });
    expect(review(s, first, "confirm")).toMatchObject({ ok: false, error: { status: 409, code: "already-decided", current: first } });
    expect(review(s, second, "reject", "unrelated")).toMatchObject({ ok: true, value: { status: "rejected" } });
    expect(reviews(s).filter((r) => (r as { target: string }).target.startsWith("link/"))).toMatchObject([
      { target: first, verdict: "confirm", new_version: null },
      { target: second, verdict: "reject", reason: "unrelated" },
    ]);
    expect(review(s, "link/acme-l0099", "confirm")).toMatchObject({ ok: false, error: { status: 404 } });
    expect(pendingStructure(s.db).filter((i) => i.kind === "link")).toEqual([]);
  });
});

describe("requests", () => {
  it("requires reasons for revert, reject and archive and fits the verdict to the target", () => {
    expect(parseReview({ target: "entity/acme-e0001@1", verdict: "revert" })).toMatchObject({ ok: false, error: { status: 400, code: "reason-missing" } });
    expect(parseReview({ target: "link/acme-l0001", verdict: "reject", reason: "  " })).toMatchObject({ ok: false, error: { code: "reason-missing" } });
    expect(parseArchive({ version: 1 })).toMatchObject({ ok: false, error: { code: "reason-missing" } });
    expect(parseReview({ target: "entity/acme-e0001@1", verdict: "reject", reason: "x" })).toMatchObject({ ok: false, error: { code: "validation-failed" } });
    expect(parseReview({ target: "link/acme-l0001", verdict: "revert", reason: "x" })).toMatchObject({ ok: false, error: { code: "validation-failed" } });
    expect(parseReview({ target: "entity/acme-e0001", verdict: "confirm" })).toMatchObject({ ok: false, error: { code: "validation-failed" } });
    expect(parseReview({ target: "entity/acme-e0001@1", verdict: "confirm", extra: 1 })).toMatchObject({ ok: false, error: { code: "validation-failed" } });
    expect(parseArchive({ version: 2, reason: "gone" })).toEqual({ ok: true, request: { version: 2, reason: "gone", cascade: false } });
  });
});

describe("archive", () => {
  it("refuses with live children, archives bottom-up with cascade, and is final", () => {
    const s = setup();
    const a = create(s, "North");
    const team = create(s, "Team one", a, "team");
    const project = create(s, "Project X", team, "project");
    expect(archive(s, a)).toMatchObject({ ok: false, error: { status: 409, code: "has-children" } });
    expect(archive(s, a, { version: 7 })).toMatchObject({ ok: false, error: { status: 409, code: "version-outdated", current: `entity/${a}@1` } });
    const result = archive(s, a, { cascade: true });
    expect(result).toEqual({
      ok: true,
      value: { entity: `entity/${a}@2`, status: "archived", archived: [`entity/${project}@2`, `entity/${team}@2`, `entity/${a}@2`] },
    });
    for (const id of [a, team, project]) {
      expect(loadEntity(s.db, id)).toMatchObject({ status: "archived", change: "archive", channel: "approval", valid_to: "2026-11-05", reason: "closed down" });
    }
    expect(archive(s, a, { version: 2 })).toMatchObject({ ok: false, error: { code: "already-decided" } });
    expect(pendingStructure(s.db)).toEqual([]);
  });
});
