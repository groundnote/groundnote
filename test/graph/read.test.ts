import { describe, expect, it } from "vitest";
import { expectedClosure, rebuildClosure, storedClosure } from "../../src/graph/closure.js";
import { GraphError } from "../../src/graph/errors.js";
import { listLinks, openOn } from "../../src/graph/links.js";
import { normalize } from "../../src/graph/normalize.js";
import { entityPath } from "../../src/graph/read.js";
import { resolveEntity } from "../../src/graph/resolve.js";
import { entityTree } from "../../src/graph/tree.js";
import { closeStores, insert, jamieSource, ruleRow, version } from "../support/db.js";
import { graphFixture, seedEntity, seedMove, type GraphFixture } from "./support.js";

function graphError(fn: () => unknown): GraphError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GraphError) return error;
    throw error;
  }
  throw new Error("expected a GraphError");
}

/** organisation › head of division › 7 departments › team › project › customer › object */
function hierarchy(f: GraphFixture): Record<string, string> {
  const db = f.db;
  const org = seedEntity(db, { name: "Müller Holding GmbH", type: "organisation", status: "active" });
  const division = seedEntity(db, { name: "Head of Division North", type: "department", parent: org, status: "active" });
  const names = ["Vertrieb Nord", "Einkauf", "Logistik", "Service", "Montage", "Planung", "Buchhaltung"];
  const departments = names.map((name) =>
    seedEntity(db, { name, parent: division, ...(name === "Einkauf" ? { aliases: ["EK"] } : {}) }),
  );
  const sales = departments[0] ?? "";
  const team = seedEntity(db, { name: "Team Hamburg", type: "team", parent: sales });
  const project = seedEntity(db, { name: "Rollout 2027", type: "project", parent: team });
  const customer = seedEntity(db, { name: "Bäckerei Schmidt KG", type: "customer", parent: project });
  const object = seedEntity(db, { name: "Filiale Altona", type: "object", parent: customer });
  return { org, division, sales, team, project, customer, object };
}

describe("normalize", () => {
  it.each([
    ["Müller GmbH", "mueller"],
    ["Mueller", "mueller"],
    ["  Vertrieb–Nord  ", "vertrieb nord"],
    ["Café Ŝtraße", "cafe strasse"],
    ["ACME GmbH & Co. KG", "acme"],
    ["GmbH", "gmbh"],
    ["Ｆｕｌｌ　Width", "full width"],
  ])("%s → %s", (input, expected) => {
    expect(normalize(input)).toBe(expected);
  });
});

describe("entity_resolve", () => {
  it("matches name, alias, typo, transposition, initials, token order, legal form and umlaut spelling", () => {
    const f = graphFixture();
    const ids = hierarchy(f);
    const best = (q: string, type?: string) => resolveEntity(f.deps, { q, type }).candidates[0];
    expect(best("Mueller Holding")).toMatchObject({ id: ids.org, match: "exact", score: 1 });
    expect(best("Müller Holding AG")).toMatchObject({ id: ids.org, match: "exact" });
    expect(best("EK")).toMatchObject({ name: "Einkauf", match: "alias", score: 1 });
    expect(best("Vetrieb Nord")).toMatchObject({ id: ids.sales, match: "typo", score: 0.9 });
    expect(best("Vertireb Nord")).toMatchObject({ id: ids.sales, match: "typo" });
    expect(best("VN")).toMatchObject({ id: ids.sales, match: "initials", score: 0.85 });
    expect(best("Nord Vertrieb")).toMatchObject({ id: ids.sales, match: "tokens", score: 0.95 });
    expect(best("Baeckerei Schmidt")).toMatchObject({ id: ids.customer, match: "exact" });
    const result = resolveEntity(f.deps, { q: "Vetrieb Nord" });
    expect(result.path.map((p) => p.name)).toEqual(["Müller Holding GmbH", "Head of Division North", "Vertrieb Nord"]);
    expect(result.candidates[0]?.path).toEqual(["Müller Holding GmbH", "Head of Division North", "Vertrieb Nord"]);
    expect(result.next.map((n) => n.tool)).toEqual(["entity_path", "entity_create"]);
    expect(resolveEntity(f.deps, { q: "Einkauf" }).next.map((n) => n.tool)).toEqual(["entity_path", "link_propose"]);
    expect(best("Vertrieb Nord", "customer")).toBeUndefined();
    closeStores(f.stores);
  });

  it("keeps Nord below the duplicate threshold of Nordwest, excludes archived, returns at most five ordered", () => {
    const f = graphFixture();
    seedEntity(f.db, { name: "Nordwest" });
    const nord = resolveEntity(f.deps, { q: "Nord" }).candidates;
    expect(nord.every((c) => c.score < 0.85)).toBe(true);
    seedEntity(f.db, { name: "Filiale 12" });
    expect(resolveEntity(f.deps, { q: "Filiale 13" }).candidates[0]?.match).toBe("similar");
    expect(resolveEntity(f.deps, { q: "Fliale 12" }).candidates[0]?.match).toBe("typo");
    const archived = seedEntity(f.db, { name: "Lager" });
    insert(f.db, "entity_version", {
      id: archived, version: 2, type: "department", name: "Lager", aliases: "[]", parent_id: null, status: "archived",
      valid_from: "2026-11-01", valid_to: "2026-11-05", evidence: null, change: "archive", channel: "approval",
      changed_by: "person:1", changed_at: "2026-11-05T10:00:00Z", reason: "closed",
    });
    expect(resolveEntity(f.deps, { q: "Lager" }).candidates).toEqual([]);
    for (const name of ["Lagerhalle 1", "Lagerhalle 2", "Lagerhalle 3", "Lagerhalle 4", "Lagerhalle 5", "Lagerhalle 6"]) {
      seedEntity(f.db, { name, status: name.endsWith("6") ? "active" : "unconfirmed" });
    }
    const many = resolveEntity(f.deps, { q: "Lagerhalle" }).candidates;
    expect(many).toHaveLength(5);
    expect(many[0]?.name).toBe("Lagerhalle 6");
    expect([...many].sort((a, b) => b.score - a.score)).toEqual(many);
    expect(graphError(() => resolveEntity(f.deps, { q: "!!!" })).code).toBe("validation-failed");
    closeStores(f.stores);
  });
});

describe("path and tree over depth 7 with 7 siblings", () => {
  it("returns the path root first and the versions with parent paths", () => {
    const f = graphFixture();
    const ids = hierarchy(f);
    const result = entityPath(f.deps, { id: ids.object ?? "" });
    expect(result.path.map((p) => p.type)).toEqual(["organisation", "department", "department", "team", "project", "customer", "object"]);
    expect(result.entity).toMatchObject({ id: ids.object, status: "unconfirmed", pending: true });
    expect(result.entity.approval_url).toBe(`https://groundnote.example.org/approval/structure?scope=acme#${ids.object ?? ""}`);
    expect(result.versions[0]?.parent_path).toHaveLength(6);
    expect(graphError(() => entityPath(f.deps, { id: "acme-e0999" })).code).toBe("not-found");
    expect(graphError(() => entityPath(f.deps, { id: "beta-e0001" })).code).toBe("scope-mismatch");
    expect(graphError(() => entityPath(f.deps, { id: "gamma-e0001" })).code).toBe("scope-not-allowed");
    closeStores(f.stores);
  });

  it("shows 7 children at depth 1, level counts and hidden children at depth 3, depth 4 refused", () => {
    const f = graphFixture();
    const ids = hierarchy(f);
    const one = entityTree(f.deps, { id: ids.division });
    expect(one.nodes).toHaveLength(7);
    expect(one.nodes.find((n) => n.name === "Vertrieb Nord")).toMatchObject({ children: 1, hidden_children: 1 });
    expect(one.path.map((p) => p.name)).toEqual(["Müller Holding GmbH", "Head of Division North"]);
    expect(one.next[0]?.tool).toBe("entity_tree");
    const three = entityTree(f.deps, { id: ids.division, depth: 3 });
    expect(three.levels).toEqual([
      { depth: 1, total: 7, shown: 7 },
      { depth: 2, total: 1, shown: 1 },
      { depth: 3, total: 1, shown: 1 },
    ]);
    expect(three.nodes.find((n) => n.name === "Vertrieb Nord")).toMatchObject({ hidden_children: 0 });
    expect(three.nodes.find((n) => n.depth === 3)).toMatchObject({ name: "Rollout 2027", children: 1, hidden_children: 1 });
    const top = entityTree(f.deps, { depth: 2 });
    expect(top.root).toBeNull();
    expect(top.nodes.map((n) => n.name)).toEqual(["Müller Holding GmbH", "Head of Division North"]);
    const limit = graphError(() => entityTree(f.deps, { id: ids.division, depth: 4 }));
    expect(limit.body).toMatchObject({ error: "depth-limit", limit: 3 });
    expect(limit.status).toBe(400);
    closeStores(f.stores);
  });

  it("pages 60 children by 50", () => {
    const f = graphFixture();
    const root = seedEntity(f.db, { name: "Root", type: "organisation" });
    for (let i = 1; i <= 60; i++) seedEntity(f.db, { name: `Child ${String(i).padStart(2, "0")}`, parent: root });
    const first = entityTree(f.deps, { id: root });
    expect(first).toMatchObject({ page: 1, pages: 2 });
    expect(first.nodes).toHaveLength(50);
    expect(first.next.some((n) => n.why.includes("next page 2"))).toBe(true);
    const second = entityTree(f.deps, { id: root, page: 2 });
    expect(second.nodes.map((n) => n.name)).toEqual(Array.from({ length: 10 }, (_, i) => `Child ${String(51 + i)}`));
    expect(second.levels).toEqual([{ depth: 1, total: 60, shown: 10 }]);
    closeStores(f.stores);
  });
});

describe("closure", () => {
  it("equals rebuildClosure after 200 random moves", () => {
    const f = graphFixture({ max_depth: 64 });
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push(seedEntity(f.db, { name: `N${String(i)}`, parent: i === 0 ? null : (ids[Math.floor(i / 3)] ?? null) }));
    let seed = 42;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    let moves = 0;
    while (moves < 200) {
      const id = ids[random(ids.length)] ?? "";
      const target = random(5) === 0 ? null : (ids[random(ids.length)] ?? null);
      const inside = target !== null && f.db.prepare("SELECT 1 FROM entity_closure WHERE ancestor_id = ? AND descendant_id = ?").get(id, target) !== undefined;
      if (inside) {
        expect(() => { seedMove(f.db, id, target); }).toThrow(/cycle|CHECK/);
        continue;
      }
      seedMove(f.db, id, target);
      moves++;
      expect(storedClosure(f.db)).toEqual(expectedClosure(f.db));
    }
    const before = storedClosure(f.db);
    rebuildClosure(f.db);
    expect(storedClosure(f.db)).toEqual(before);
    closeStores(f.stores);
  });
});

describe("openOn (docs/graph.md §4 Validity)", () => {
  const zone = "Europe/Berlin";
  it("counts calendar days in the instance zone, not instants", () => {
    // 23:30 UTC on 5 Nov is 00:30 CET on 6 Nov: written on the 6th in the instance zone.
    const late = { valid_from: "2026-11-05T23:30:00Z", valid_to: null };
    expect(openOn(late, "2026-11-05", zone)).toBe(false);
    expect(openOn(late, "2026-11-06", zone)).toBe(true);
    // Written later on the target day still counts on that day.
    expect(openOn({ valid_from: "2026-11-06T22:59:00Z", valid_to: null }, "2026-11-06", zone)).toBe(true);
  });

  it("ends a link after the day of valid_to", () => {
    const ended = { valid_from: "2026-11-01T08:00:00Z", valid_to: "2026-11-05T23:30:00Z" };
    expect(openOn(ended, "2026-11-05", zone)).toBe(true);
    expect(openOn(ended, "2026-11-06", zone)).toBe(false);
  });
});

describe("links (read side)", () => {
  function withRules(f: GraphFixture): void {
    insert(f.db, "source", jamieSource());
    insert(f.db, "source", jamieSource({ id: "mail:<root@x>", kind: "mail", excerpt: "root text", thread: null, fulltext_sha256: "b".repeat(64), occurred_at: "2026-03-10T09:00:00Z" }));
    insert(f.db, "source", jamieSource({ id: "mail:<reply@x>", kind: "mail", excerpt: "reply text", thread: "mail:<root@x>", fulltext_sha256: "c".repeat(64), occurred_at: "2026-03-11T09:00:00Z" }));
    insert(f.db, "source_attachment", { source_id: "mail:<reply@x>", n: 1, filename: "plan.pdf", media_type: "application/pdf", size: 10, external: null, text: null, text_origin: "none" });
    insert(f.db, "rule", ruleRow(1));
    insert(f.db, "rule_version", version());
    insert(f.db, "rule", ruleRow(2));
    insert(f.db, "rule_version", version({ rule_id: "acme-0002", supersedes: "acme-0001" }));
    insert(f.db, "rule", ruleRow(3));
    insert(f.db, "rule_version", version({ rule_id: "acme-0003" }));
    insert(f.db, "rule_version", version({ rule_id: "acme-0003", version: 2, status: "rejected", reason: "wrong" }));
  }

  function link(f: GraphFixture, seq: number, from: string, to: string, extra: Record<string, string | number | null> = {}): void {
    insert(f.db, "link", {
      follows_proposal: 0,
      seq, id: `acme-l${String(seq).padStart(4, "0")}`, from_ref: from, to_ref: to, type: "concerns", origin: "proposed",
      confidence: 0.9, reason: "named", evidence: null, valid_from: `2026-11-0${String(seq)}T08:00:00Z`, valid_to: null,
      created_at: `2026-11-0${String(seq)}T08:00:00Z`, created_by: "person:1", ...extra,
    });
  }

  it("computes thread, attachment, source and supersedes links and never shows rejected rules", () => {
    const f = graphFixture();
    withRules(f);
    const reply = listLinks(f.deps, { ref: "source/mail:<reply@x>" }).links ?? [];
    expect(reply.map((l) => [l.type, l.from_ref, l.to_ref, l.id, l.origin])).toEqual(
      expect.arrayContaining([
        ["replies_to", "source/mail:<reply@x>", "source/mail:<root@x>", null, "deterministic"],
        ["attachment_of", "attachment/mail:<reply@x>#1", "source/mail:<reply@x>", null, "deterministic"],
      ]),
    );
    const meeting = listLinks(f.deps, { ref: "source/jamie:m1" }).links ?? [];
    expect(meeting.filter((l) => l.type === "sourced_from").map((l) => l.from_ref).sort()).toEqual(["rule/acme-0001", "rule/acme-0002"]);
    const old = listLinks(f.deps, { ref: "rule/acme-0001", type: "supersedes" }).links ?? [];
    expect(old.map((l) => [l.from_ref, l.to_ref])).toEqual([["rule/acme-0002", "rule/acme-0001"]]);
    expect(graphError(() => listLinks(f.deps, { ref: "rule/acme-0003" })).code).toBe("not-found");
    expect(graphError(() => listLinks(f.deps, { ref: "source/mail:<none@x>" })).code).toBe("reference-unknown");
    closeStores(f.stores);
  });

  it("groups everything about an entity and its descendants, counted links only", () => {
    const f = graphFixture();
    withRules(f);
    const ids = hierarchy(f);
    link(f, 1, "rule/acme-0001", `entity/${ids.object ?? ""}`);
    link(f, 2, "source/mail:<reply@x>", `entity/${ids.customer ?? ""}`, { type: "belongs_to" });
    link(f, 3, "rule/acme-0002", `entity/${ids.org ?? ""}`);
    insert(f.db, "review", { via: "single", seq: 1, id: "acme-r0001", target: "link/acme-l0001", verdict: "confirm", decided_by: "person:1", decided_by_identity: "a@example.org", decided_at: "2026-11-05T09:00:00Z" });
    const strict = listLinks(f.deps, { ref: `entity/${ids.sales ?? ""}`, grouped: true });
    expect(strict.groups?.map((g) => [g.kind, g.count])).toEqual([["rule", 1]]);
    expect(strict.groups?.[0]?.entries[0]).toMatchObject({ ref: "rule/acme-0001", origin: "proposed", proposed: false, via: ids.object });
    const lenient = listLinks({ ...f.deps, graph: { ...f.deps.graph, proposed_min_confidence: 0.5 } }, { ref: `entity/${ids.sales ?? ""}`, grouped: true });
    expect(lenient.groups?.map((g) => [g.kind, g.count])).toEqual([["rule", 1], ["mail", 1]]);
    expect(lenient.groups?.[1]?.entries[0]).toMatchObject({ proposed: true, type: "belongs_to" });
    expect(strict.path.map((p) => p.name)).toEqual(["Müller Holding GmbH", "Head of Division North", "Vertrieb Nord"]);
    const flat = listLinks(f.deps, { ref: `entity/${ids.object ?? ""}` }).links ?? [];
    expect(flat.map((l) => [l.id, l.status])).toEqual([["acme-l0001", "confirmed"]]);
    closeStores(f.stores);
  });
});
