import { afterEach, describe, expect, it } from "vitest";
import { autoStructure } from "../../src/approval/policy-queries.js";
import { ApprovalConfig } from "../../src/config/approval.js";
import { confirmedName } from "../../src/graph/confirmed-name.js";
import { createEntity, updateEntity } from "../../src/graph/entities.js";
import { loadEntity } from "../../src/graph/read.js";
import { jsonLogger } from "../../src/log.js";
import { bulkConfirm } from "../../src/structure/bulk.js";
import { mergeEntities, splitEntity } from "../../src/structure/merge.js";
import { decideMoveRequest } from "../../src/structure/move-requests.js";
import { intakeCreate, intakeMove, intakeUpdate, type IntakeDeps } from "../../src/structure/policy/intake.js";
import { structureError, targetOf, type ReviewRequest, type Target } from "../../src/structure/request.js";
import { archiveEntity, reviewStructure, type StructureContext } from "../../src/structure/review.js";
import { closeStores, insert } from "../support/db.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";

/** `review.via` and the confirmed name (architecture.md §16.4, §16.13 3a). Invented data. */

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

interface Setup extends GraphFixture {
  intake: IntakeDeps;
  plain: StructureContext;
  sealed: StructureContext;
  root: string;
}

function setup(): Setup {
  const f = graphFixture();
  fixtures.push(f);
  const approval = ApprovalConfig.parse({ mode: "autonomous", subtree_max_nodes: 3 });
  const log = jsonLogger(() => undefined);
  const plain: StructureContext = { scope: "acme", grantId: "person:7", identity: "anna@example.org", now: f.deps.now, zone: "Europe/Berlin", maxDepth: f.deps.graph.max_depth, approval, sealedScope: false, log };
  return { ...f, intake: { approval, log }, plain, sealed: { ...plain, sealedScope: true }, root: seedEntity(f.db, { name: "Stammhaus", type: "organisation", status: "active" }) };
}

function target(ref: string): Target {
  const parsed = targetOf(ref);
  if (parsed === null) throw new Error(ref);
  return parsed;
}

function review(s: Setup, ref: string, context: StructureContext, verdict: ReviewRequest["verdict"] = "confirm") {
  return reviewStructure(s.db, target(ref), { target: ref, verdict, ...(verdict === "confirm" ? {} : { reason: "nicht so" }) }, context, "single");
}

function current(s: Setup, id: string): string {
  const row = loadEntity(s.db, id);
  if (row === undefined) throw new Error(id);
  return `entity/${id}@${String(row.version)}`;
}

/** A person's single confirm of what waits on the entity. */
function confirmNow(s: Setup, id: string): void {
  const result = review(s, current(s, id), s.plain);
  if (!result.ok) throw new Error(result.error.code);
}

function created(s: Setup, name: string, parent: string | null, type = "department"): string {
  return createEntity(s.deps, { type, name, parent_id: parent }).entity.id;
}

function rename(s: Setup, id: string, name: string): void {
  updateEntity(s.deps, { id, name, reason: "neuer Name" });
}

function vias(s: Setup, like: string): { target: string; via: string | null }[] {
  return s.db.prepare("SELECT target, via FROM review WHERE target LIKE ? ORDER BY seq").all(like) as { target: string; via: string | null }[];
}

function reviewRow(seq: number, ref: string, verdict: string, via: string | null): Parameters<typeof insert>[2] {
  return { seq, id: `acme-r${String(seq).padStart(4, "0")}`, target: ref, verdict, decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: "2026-11-05T09:00:00Z", reason: verdict === "confirm" ? null : "nein", new_version: null, via };
}

/** An entity under `root` with a confirmed name, a policy-adopted change of its aliases and a held move to another place. */
function heldMove(s: Setup): { id: string; request: string } {
  const id = created(s, "Vertrieb", s.root);
  confirmNow(s, id);
  for (const n of [1, 2, 3]) created(s, `Team ${String(n)}`, id);
  const place = created(s, "Zielbereich", s.root);
  confirmNow(s, place);
  intakeUpdate(s.deps, { id, aliases_add: ["VT"], reason: "Kurzform in Mails", force: false }, s.intake);
  const request = intakeMove(s.deps, { id, parent_id: place, reason: "Umzug" }, s.intake).request?.id;
  if (request === undefined) throw new Error("move not held");
  return { id, request };
}

describe("every writer sets its own via", () => {
  it("single, bulk, move and copy", () => {
    const s = setup();
    const single = created(s, "Einkauf", s.root);
    confirmNow(s, single);
    expect(vias(s, `entity/${single}@%`)).toEqual([{ target: `entity/${single}@1`, via: "single" }]);

    const bulk = created(s, "Lager", s.root);
    expect(bulkConfirm(s.db, [target(`entity/${bulk}@1`)], s.plain).ok).toBe(true);
    expect(vias(s, `entity/${bulk}@%`)).toEqual([{ target: `entity/${bulk}@1`, via: "bulk" }]);

    const moved = heldMove(s);
    expect(decideMoveRequest(s.db, moved.request, { verdict: "apply", subtree_size: 4 }, s.plain).ok).toBe(true);
    expect(vias(s, `entity/${moved.id}@%`).map((r) => r.via)).toEqual(["single", "move"]);

    const from = created(s, "Anna Beispiel", null, "person");
    const into = created(s, "Anna B.", null, "person");
    const other = created(s, "Bernd Muster", null, "person");
    for (const id of [from, into, other]) confirmNow(s, id);
    insert(s.db, "link", { follows_proposal: 0, seq: 1, id: "acme-l0001", from_ref: `entity/${from}`, to_ref: `entity/${other}`, type: "concerns", origin: "proposed", confidence: 0.9, reason: "im Termin genannt", evidence: null, valid_from: "2026-11-01T10:00:00.000Z", valid_to: null, created_at: "2026-11-01T10:00:00.000Z", created_by: "service:1" });
    expect(review(s, "link/acme-l0001", s.plain).ok).toBe(true);
    expect(mergeEntities(s.db, { from, into, reason: "dieselbe Person" }, s.plain).ok).toBe(true);
    const copies = s.db.prepare("SELECT target, verdict FROM review WHERE via = 'copy'").all() as { target: string; verdict: string }[];
    expect(copies).toEqual([{ target: expect.stringMatching(/^link\//) as string, verdict: "confirm" }]);
    expect(confirmedName(s.db, into)?.version).toBe(1);
  });
});

describe("the migration's trigger and CHECK", () => {
  it("refuses via null, an unknown via and copy on an entity", () => {
    const s = setup();
    expect(() => insert(s.db, "review", reviewRow(1, "link/acme-l0009", "confirm", null))).toThrow(/review-via-missing/);
    expect(() => insert(s.db, "review", reviewRow(1, "link/acme-l0009", "confirm", "agent"))).toThrow(/CHECK constraint failed/);
    expect(() => insert(s.db, "review", reviewRow(1, "entity/acme-e0009@1", "confirm", "copy"))).toThrow(/review-copy-not-link/);
  });

  it("admits a second row only as a single confirm after a bulk or move confirm", () => {
    const s = setup();
    insert(s.db, "review", reviewRow(1, "entity/acme-e0009@1", "confirm", "bulk"));
    expect(() => insert(s.db, "review", reviewRow(2, "entity/acme-e0009@1", "confirm", "move"))).toThrow(/already-decided/);
    expect(() => insert(s.db, "review", reviewRow(2, "entity/acme-e0009@1", "revert", "single"))).toThrow(/already-decided/);
    insert(s.db, "review", reviewRow(2, "entity/acme-e0009@1", "confirm", "single"));
    expect(() => insert(s.db, "review", reviewRow(3, "entity/acme-e0009@1", "confirm", "single"))).toThrow(/already-decided|UNIQUE/);
    insert(s.db, "review", reviewRow(3, "entity/acme-e0008@1", "confirm", "single"));
    expect(() => insert(s.db, "review", reviewRow(4, "entity/acme-e0008@1", "confirm", "single"))).toThrow(/already-decided|UNIQUE/);
    insert(s.db, "review", reviewRow(4, "link/acme-l0009", "confirm", "move"));
    expect(() => insert(s.db, "review", reviewRow(5, "link/acme-l0009", "reject", "single"))).toThrow(/already-decided/);
  });

  it("the code answers already-decided before the trigger fires", () => {
    const s = setup();
    const id = created(s, "Einkauf", s.root);
    confirmNow(s, id);
    const ref = current(s, id);
    expect(review(s, ref, s.sealed).ok).toBe(true);
    expect(review(s, ref, s.sealed)).toMatchObject({ ok: false, error: { code: "already-decided", status: 409 } });
  });
});

describe("the confirmed name", () => {
  it("A, then B, then A again gives the third confirmation's version", () => {
    const s = setup();
    const id = created(s, "Alpha", s.root);
    confirmNow(s, id);
    rename(s, id, "Beta");
    confirmNow(s, id);
    rename(s, id, "Alpha");
    confirmNow(s, id);
    expect(confirmedName(s.db, id)).toMatchObject({ version: 4, name: "Alpha", aliases: [], decidedBy: "person:7" });
  });

  it("an adopted, pending, revert or archive version is never a confirmed name", () => {
    const s = setup();
    const adopted = intakeCreate(s.deps, { type: "department", name: "Adoptiert", parent_id: s.root, aliases: [] }, s.intake).entity.id;
    expect(confirmedName(s.db, adopted)).toBeNull();
    const id = created(s, "Alpha", s.root);
    expect(confirmedName(s.db, id), "pending").toBeNull();
    confirmNow(s, id);
    rename(s, id, "Beta");
    expect(confirmedName(s.db, id)?.name, "pending rename").toBe("Alpha");
    expect(review(s, current(s, id), s.plain, "revert").ok).toBe(true);
    expect(confirmedName(s.db, id)?.version, "revert").toBe(1);
    expect(archiveEntity(s.db, id, { version: loadEntity(s.db, id)?.version ?? 0, cascade: false, reason: "aufgelöst" }, s.plain).ok).toBe(true);
    expect(confirmedName(s.db, id)?.version, "archive").toBe(1);
    expect(review(s, current(s, id), s.sealed), "an archived entity takes no name").toMatchObject({ ok: false, error: { code: "already-decided" } });
  });

  it("a split leaves no confirmed name, and a single confirm of the revived version gives one", () => {
    const s = setup();
    const from = created(s, "Anna Beispiel", null, "person");
    const into = created(s, "Anna B.", null, "person");
    confirmNow(s, from);
    confirmNow(s, into);
    expect(mergeEntities(s.db, { from, into, reason: "dieselbe Person" }, s.sealed).ok).toBe(true);
    const split = splitEntity(s.db, { from, reason: "doch zwei Personen" }, s.sealed);
    expect(split.ok).toBe(true);
    expect(confirmedName(s.db, from)).toBeNull();
    const revived = current(s, from);
    expect(review(s, revived, s.plain), "outside a sealed scope as before").toMatchObject({ ok: false, error: { code: "already-decided" } });
    expect(review(s, revived, s.sealed)).toMatchObject({ ok: true, value: { target: revived, status: "active", refs: [revived] } });
    expect(confirmedName(s.db, from)).toMatchObject({ version: loadEntity(s.db, from)?.version, name: "Anna Beispiel" });
  });
});

describe("name-unconfirmed (C1: only in a sealed scope)", () => {
  it("bulk and move refuse an entity whose confirmed name differs, and a single confirm clears it", () => {
    const s = setup();
    const moved = heldMove(s);
    expect(confirmedName(s.db, moved.id)?.aliases).toEqual([]);
    const ref = current(s, moved.id);
    expect(bulkConfirm(s.db, [target(ref)], s.sealed)).toMatchObject({ ok: false, error: { code: "name-unconfirmed", status: 409, current: ref } });
    expect(decideMoveRequest(s.db, moved.request, { verdict: "apply", subtree_size: 4 }, s.sealed)).toMatchObject({ ok: false, error: { code: "name-unconfirmed" } });
    expect(review(s, ref, s.sealed).ok).toBe(true);
    expect(confirmedName(s.db, moved.id)?.aliases).toEqual(["VT"]);
    expect(decideMoveRequest(s.db, moved.request, { verdict: "apply", subtree_size: 4 }, s.sealed).ok).toBe(true);
  });

  it("a single confirm of the current version after its bulk confirm is admitted once", () => {
    const s = setup();
    const id = created(s, "Lager", s.root);
    confirmNow(s, id);
    intakeUpdate(s.deps, { id, aliases_add: ["LG"], reason: "Kurzform", force: false }, s.intake);
    const ref = current(s, id);
    expect(bulkConfirm(s.db, [target(ref)], s.plain).ok).toBe(true);
    expect(confirmedName(s.db, id)?.aliases, "bulk never confirms").toEqual([]);
    expect(review(s, ref, s.sealed)).toMatchObject({ ok: true, value: { target: ref, refs: [ref] } });
    expect(vias(s, ref)).toEqual([{ target: ref, via: "bulk" }, { target: ref, via: "single" }]);
    expect(confirmedName(s.db, id)).toMatchObject({ version: loadEntity(s.db, id)?.version, aliases: ["LG"] });
    expect(review(s, ref, s.sealed)).toMatchObject({ ok: false, error: { code: "already-decided" } });
    const shown = autoStructure(s.db, "2026-11-01", "Europe/Berlin").filter((row) => row.target === ref);
    expect(shown.map((row) => row.state), "/approval/auto shows the adoption once").toEqual(["person-confirmed"]);
  });

  it("a single confirm after an old confirm with via null or after a move confirm, never after a copy", () => {
    const s = setup();
    const id = created(s, "Lager", s.root);
    confirmNow(s, id);
    const ref = current(s, id);
    s.db.exec("DROP TRIGGER review_via_set");
    insert(s.db, "review", reviewRow(90, ref, "confirm", null));
    expect(review(s, ref, s.sealed)).toMatchObject({ ok: true, value: { target: ref } });
    expect(vias(s, ref).map((r) => r.via)).toEqual([null, "single"]);

    const moved = heldMove(s);
    intakeUpdate(s.deps, { id: moved.id, aliases_add: ["VK"], reason: "Kurzform", force: false }, s.intake);
    expect(review(s, current(s, moved.id), s.sealed).ok).toBe(true);
    expect(decideMoveRequest(s.db, moved.request, { verdict: "apply", subtree_size: 4 }, s.sealed).ok).toBe(true);
    const after = current(s, moved.id);
    expect(review(s, after, s.sealed)).toMatchObject({ ok: true, value: { target: after } });
    expect(vias(s, after).map((r) => r.via)).toEqual(["move", "single"]);

    insert(s.db, "review", reviewRow(900, "link/acme-l0009", "confirm", "copy"));
    expect(() => insert(s.db, "review", reviewRow(901, "link/acme-l0009", "confirm", "single"))).toThrow(/already-decided/);
  });

  it("a scope outside sealed.scopes answers review, bulk and move as before", () => {
    const s = setup();
    const moved = heldMove(s);
    const ref = current(s, moved.id);
    expect(bulkConfirm(s.db, [target(ref)], s.plain).ok).toBe(true);
    expect(review(s, ref, s.plain)).toMatchObject({ ok: false, error: { code: "already-decided" } });
    expect(decideMoveRequest(s.db, moved.request, { verdict: "apply", subtree_size: 4 }, s.plain).ok).toBe(true);
    const fresh = created(s, "Einkauf", s.root);
    confirmNow(s, fresh);
    expect(review(s, current(s, fresh), s.plain)).toMatchObject({ ok: false, error: { code: "already-decided" } });
  });

  it("the error contract", () => {
    expect(structureError("name-unconfirmed", { current: "entity/acme-e0001@2" })).toEqual({
      status: 409,
      code: "name-unconfirmed",
      remedy: "Confirm the entity on its own first.",
      current: "entity/acme-e0001@2",
    });
  });
});
