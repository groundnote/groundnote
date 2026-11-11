import { describe, expect, it } from "vitest";
import { expectedClosure, storedClosure } from "../../src/graph/closure.js";
import { createEntity, moveEntity, updateEntity, type CreateInput } from "../../src/graph/entities.js";
import { GraphError } from "../../src/graph/errors.js";
import { linkSameExternal, proposeLink } from "../../src/graph/links.js";
import { entityPath, loadEntity } from "../../src/graph/read.js";
import { closeStores, insert, jamieSource, ruleRow, version } from "../support/db.js";
import { graphFixture, type GraphFixture } from "./support.js";

function graphError(fn: () => unknown): GraphError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GraphError) return error;
    throw error;
  }
  throw new Error("expected a GraphError");
}

function create(f: GraphFixture, name: string, parent: string | null, extra: Partial<CreateInput> = {}): string {
  return createEntity(f.deps, { type: "department", name, parent_id: parent, ...extra }).entity.id;
}

function counts(f: GraphFixture): number[] {
  return ["entity", "entity_version", "entity_closure", "entity_fts", "link"].map(
    (t) => (f.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n,
  );
}

describe("entity_create", () => {
  it("creates unconfirmed with created_by per channel, path and next", () => {
    const f = graphFixture();
    const org = createEntity(f.deps, { type: "organisation", name: "Müller Holding", parent_id: null, evidence: "said in the weekly" });
    expect(org.entity).toMatchObject({ id: "acme-e0001", ref: "entity/acme-e0001@1", status: "unconfirmed", pending: true, children: 0 });
    expect(org.next.map((n) => n.tool)).toEqual(["link_propose", "entity_tree"]);
    expect(loadEntity(f.db, "acme-e0001")).toMatchObject({ created_by: "agent", change: "create", channel: "mcp", valid_from: "2026-11-05", reason: "created via mcp" });
    const api = createEntity({ ...f.deps, actor: { grantId: "service:9", channel: "api", canRead: true } }, { type: "department", name: "Einkauf", parent_id: org.entity.id });
    expect(loadEntity(f.db, api.entity.id)).toMatchObject({ created_by: "import", channel: "api", changed_by: "service:9" });
    expect(api.path.map((p) => p.name)).toEqual(["Müller Holding", "Einkauf"]);
    expect(graphError(() => create(f, "Team", null, { type: "planet" })).code).toBe("validation-failed");
    expect(graphError(() => create(f, "Team", "acme-e0099")).code).toBe("reference-unknown");
    expect(graphError(() => create(f, "Team", null, { evidence: "source/jamie:none" })).code).toBe("reference-unknown");
    closeStores(f.stores);
  });

  it("refuses duplicates via aliases and typos with candidates and paths, stores nothing; force needs a reason", () => {
    const f = graphFixture();
    const org = create(f, "Müller Holding", null, { type: "organisation" });
    create(f, "Vertrieb Nord", org, { aliases: ["VN"] });
    const before = counts(f);
    const typo = graphError(() => create(f, "Vetrieb Nord", null));
    expect(typo.status).toBe(409);
    expect(typo.body.error).toBe("duplicate-candidate");
    expect(typo.body.candidates?.[0]).toMatchObject({ name: "Vertrieb Nord", match: "typo", path: ["Müller Holding", "Vertrieb Nord"] });
    expect(typo.body.remedy).toContain("force: true");
    expect(typo.body.next[0]?.tool).toBe("entity_path");
    const alias = graphError(() => create(f, "Sales", null, { aliases: ["vn"] }));
    expect(alias.body.candidates?.[0]).toMatchObject({ match: "alias" });
    expect(counts(f)).toEqual(before);
    expect(graphError(() => create(f, "Vetrieb Nord", null, { force: true })).code).toBe("reason-missing");
    const forced = createEntity(f.deps, { type: "department", name: "Vetrieb Nord", parent_id: null, force: true, reason: "the person says it is the old spelling of a second unit" });
    expect(forced.overridden.map((c) => c.name)).toEqual(["Vertrieb Nord"]);
    expect(loadEntity(f.db, forced.entity.id)?.reason).toBe("the person says it is the old spelling of a second unit");
    const literal = graphError(() => createEntity(f.deps, { type: "department", name: "vertrieb nord", parent_id: org, force: true, reason: "different" }));
    expect(literal.body).toMatchObject({ error: "duplicate-candidate" });
    expect(literal.body.candidates?.[0]).toMatchObject({ match: "exact", score: 1 });
    expect(create(f, "Nord", null)).toMatch(/^acme-e\d{4}$/);
    expect(create(f, "Vertrieb Nord", null, { type: "project" })).toMatch(/^acme-e\d{4}$/);
    closeStores(f.stores);
  });

  it("refuses levels beyond graph.max_depth", () => {
    const f = graphFixture({ max_depth: 3 });
    const a = create(f, "Level 1", null);
    const b = create(f, "Level 2", a);
    const c = create(f, "Level 3", b);
    const limit = graphError(() => create(f, "Level 4", c));
    expect(limit.body).toMatchObject({ error: "depth-limit", limit: 3 });
    expect(limit.body.remedy).toBe("The tree may have at most 3 levels. Attach it higher or flatten a level.");
    expect(graphError(() => moveEntity(f.deps, { id: b, parent_id: create(f, "Level 6", create(f, "Level 5", null)), reason: "regroup" })).code).toBe("depth-limit");
    closeStores(f.stores);
  });
});

describe("entity_move", () => {
  it("re-parents a department with three levels below as a new version keeping history", () => {
    const f = graphFixture();
    const org = create(f, "Holding", null, { type: "organisation" });
    const north = create(f, "Nordregion", org);
    const south = create(f, "Südregion", org);
    const dept = create(f, "Logistik", north);
    const team = create(f, "Team Hafen", dept, { type: "team" });
    const project = create(f, "Kran 2027", team, { type: "project" });
    create(f, "Reederei Nord", project, { type: "customer" });
    const result = moveEntity(f.deps, { id: dept, parent_id: south, reason: "reorganisation 2026" });
    expect(result).toMatchObject({ moved: true, subtree_size: 4 });
    expect(result.previous_path.map((p) => p.name)).toEqual(["Holding", "Nordregion", "Logistik"]);
    expect(result.path.map((p) => p.name)).toEqual(["Holding", "Südregion", "Logistik"]);
    const v1 = f.db.prepare("SELECT parent_id, change FROM entity_version WHERE id = ? AND version = 1").get(dept);
    expect(v1).toEqual({ parent_id: north, change: "create" });
    const path = entityPath(f.deps, { id: dept });
    expect(path.versions.map((v) => [v.version, v.change, v.parent_path, v.reviewed])).toEqual([
      [1, "create", ["Holding", "Nordregion"], false],
      [2, "move", ["Holding", "Südregion"], false],
    ]);
    expect(storedClosure(f.db)).toEqual(expectedClosure(f.db));
    expect(entityPath(f.deps, { id: project }).path.map((p) => p.name)).toEqual(["Holding", "Südregion", "Logistik", "Team Hafen", "Kran 2027"]);
    const again = moveEntity(f.deps, { id: dept, parent_id: south, reason: "same" });
    expect(again.moved).toBe(false);
    expect(loadEntity(f.db, dept)?.version).toBe(2);
    const top = moveEntity(f.deps, { id: dept, parent_id: null, reason: "own unit" });
    expect(top.path.map((p) => p.name)).toEqual(["Logistik"]);
    expect(storedClosure(f.db)).toEqual(expectedClosure(f.db));
    closeStores(f.stores);
  });

  it("refuses cycles in code with both paths and a literal duplicate under the new parent", () => {
    const f = graphFixture();
    const a = create(f, "Alpha", null);
    const b = create(f, "Beta Unit", a);
    const c = create(f, "Gamma Unit", b);
    const cycle = graphError(() => moveEntity(f.deps, { id: a, parent_id: c, reason: "try" }));
    expect(cycle.body.error).toBe("cycle");
    expect(cycle.status).toBe(409);
    expect(cycle.body.paths?.entity.map((p) => p.name)).toEqual(["Alpha"]);
    expect(cycle.body.paths?.target.map((p) => p.name)).toEqual(["Alpha", "Beta Unit", "Gamma Unit"]);
    expect(cycle.body.remedy).toContain(`${c} lies inside the subtree of ${a}`);
    expect(graphError(() => moveEntity(f.deps, { id: a, parent_id: a, reason: "self" })).code).toBe("cycle");
    const other = create(f, "Delta", null);
    create(f, "Gamma Unit", other, { force: true, reason: "a second unit with the same name" });
    expect(graphError(() => moveEntity(f.deps, { id: c, parent_id: other, reason: "merge" })).code).toBe("duplicate-candidate");
    closeStores(f.stores);
  });
});

describe("entity_update", () => {
  it("renames and edits aliases as unreviewed agent versions with duplicate checks", () => {
    const f = graphFixture();
    const a = create(f, "Einkauf", null);
    create(f, "Vertrieb Nord", null);
    const updated = updateEntity(f.deps, { id: a, name: "Einkauf Zentral", aliases_add: ["EKZ"], reason: "new name" });
    expect(updated).toMatchObject({ updated: true, entity: { name: "Einkauf Zentral", aliases: ["EKZ"], status: "unconfirmed", pending: true } });
    expect(loadEntity(f.db, a)).toMatchObject({ version: 2, change: "update", channel: "mcp" });
    expect(updateEntity(f.deps, { id: a, aliases_remove: ["ekz"], reason: "unused" }).entity.aliases).toEqual([]);
    expect(updateEntity(f.deps, { id: a, name: "Einkauf Zentral", reason: "same" }).updated).toBe(false);
    expect(graphError(() => updateEntity(f.deps, { id: a, aliases_add: ["Vetrieb Nord"], reason: "x" })).code).toBe("duplicate-candidate");
    expect(graphError(() => updateEntity(f.deps, { id: a, aliases_remove: ["nope"], reason: "x" })).code).toBe("validation-failed");
    closeStores(f.stores);
  });
});

describe("scope boundary", () => {
  it("answers scope-mismatch for another allowed scope and scope-not-allowed for a foreign one", () => {
    const f = graphFixture();
    insert(f.db, "source", jamieSource());
    const a = create(f, "Alpha", null);
    expect(graphError(() => create(f, "Child", "beta-e0001")).body).toMatchObject({ error: "scope-mismatch" });
    expect(graphError(() => create(f, "Child", "beta-e0001")).status).toBe(422);
    expect(graphError(() => create(f, "Child", "gamma-e0001")).status).toBe(403);
    const link = { type: "belongs_to" as const, confidence: 0.7, reason: "the mail names it in the subject" };
    expect(graphError(() => proposeLink(f.deps, { ...link, from_ref: "source/jamie:m1", to_ref: "entity/beta-e0001" })).code).toBe("scope-mismatch");
    expect(graphError(() => proposeLink(f.deps, { ...link, from_ref: "rule/gamma-0001", to_ref: `entity/${a}` })).code).toBe("scope-not-allowed");
    expect(graphError(() => moveEntity(f.deps, { id: "beta-e0001", parent_id: null, reason: "x" })).code).toBe("scope-mismatch");
    closeStores(f.stores);
  });
});

describe("link_propose", () => {
  it("stores proposed links idempotently, answers a rejected one with created: false, refuses unknown and rejected ends", () => {
    const f = graphFixture({ proposed_min_confidence: 0.8 });
    insert(f.db, "source", jamieSource());
    insert(f.db, "rule", ruleRow(1));
    insert(f.db, "rule_version", version());
    insert(f.db, "rule", ruleRow(2));
    insert(f.db, "rule_version", version({ rule_id: "acme-0002" }));
    insert(f.db, "rule_version", version({ rule_id: "acme-0002", version: 2, status: "rejected", reason: "wrong" }));
    const org = create(f, "Holding", null, { type: "organisation" });
    const input = { from_ref: "source/jamie:m1", to_ref: `entity/${org}`, type: "belongs_to" as const, confidence: 0.7, reason: "the meeting is about the holding" };
    const first = proposeLink(f.deps, input);
    expect(first).toMatchObject({ created: true, counts_in_bundles: false, proposed_min_confidence: 0.8, link: { id: "acme-l0001", origin: "proposed", status: "proposed", confidence: 0.7 } });
    expect(first.path.map((p) => p.name)).toEqual(["Holding"]);
    expect(proposeLink(f.deps, input)).toMatchObject({ created: false, link: { id: "acme-l0001" } });
    insert(f.db, "review", { via: "single", seq: 1, id: "acme-r0001", target: "link/acme-l0001", verdict: "reject", decided_by: "person:1", decided_by_identity: "a@example.org", decided_at: "2026-11-05T12:00:00Z", reason: "not about it" });
    expect(proposeLink(f.deps, input)).toMatchObject({ created: false, link: { status: "rejected" }, counts_in_bundles: false });
    const strong = proposeLink(f.deps, { ...input, from_ref: "rule/acme-0001", type: "concerns", confidence: 0.9 });
    expect(strong).toMatchObject({ created: true, counts_in_bundles: true });
    expect(strong).not.toHaveProperty("proposed_min_confidence");
    expect(graphError(() => proposeLink(f.deps, { ...input, from_ref: "rule/acme-0002" })).code).toBe("not-found");
    expect(graphError(() => proposeLink(f.deps, { ...input, from_ref: "rule/acme-0009" })).code).toBe("reference-unknown");
    expect(graphError(() => proposeLink(f.deps, { ...input, from_ref: "source/mail:<x@y>" })).code).toBe("reference-unknown");
    expect(graphError(() => proposeLink(f.deps, { ...input, to_ref: input.from_ref })).code).toBe("validation-failed");
    closeStores(f.stores);
  });

  it("writes one deterministic same_as per repeated Paperless id, by code", () => {
    const f = graphFixture();
    insert(f.db, "source", jamieSource({ id: "mail:<a@x>", kind: "mail", excerpt: "a", fulltext_sha256: "b".repeat(64), fetched_at: "2026-03-01T10:00:00Z" }));
    insert(f.db, "source", jamieSource({ id: "mail:<b@x>", kind: "mail", excerpt: "b", fulltext_sha256: "c".repeat(64), fetched_at: "2026-03-02T10:00:00Z" }));
    const attachment = { media_type: "application/pdf", size: 1, text: null, text_origin: "none" };
    insert(f.db, "source_attachment", { ...attachment, source_id: "mail:<a@x>", n: 1, filename: "a.pdf", external: "paperless:7" });
    expect(linkSameExternal(f.deps, "mail:<a@x>", 1)).toBeNull();
    insert(f.db, "source_attachment", { ...attachment, source_id: "mail:<b@x>", n: 1, filename: "b.pdf", external: "paperless:7" });
    expect(linkSameExternal(f.deps, "mail:<b@x>", 1)).toBe("acme-l0001");
    expect(linkSameExternal(f.deps, "mail:<b@x>", 1)).toBe("acme-l0001");
    expect(f.db.prepare("SELECT from_ref, to_ref, type, origin, created_by FROM link").all()).toEqual([
      { from_ref: "attachment/mail:<b@x>#1", to_ref: "attachment/mail:<a@x>#1", type: "same_as", origin: "deterministic", created_by: "code" },
    ]);
    closeStores(f.stores);
  });
});
