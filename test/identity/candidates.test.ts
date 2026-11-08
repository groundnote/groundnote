import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { IdentityConfig } from "../../src/config/memory/identity.js";
import { mergeCandidates, type MergeCluster } from "../../src/identity/candidates.js";
import { insertIdentifier } from "../../src/identity/store.js";
import { dismissCluster, mergeEntities, splitEntity } from "../../src/structure/merge.js";
import { seedEntity } from "../graph/support.js";
import { closeIdentityFixtures, holdIdentifier, identityWorld, type IdentityWorld } from "../memory/identity/support.js";
import { insert, jamieSource, ruleRow, version } from "../support/db.js";
import { countCalls, cpuClock } from "../support/work-counters.js";

/*
 * Merge proposals (docs/memory/entity-merge.md D381–D383): practice test 3 had one person 28 times, a company 7 times
 * under `partner` and `organisation`, and nothing merged, because the page offered only pairs of one type among
 * pending entities.
 */

afterEach(closeIdentityFixtures);

function world(): IdentityWorld & { db: Db } {
  const w = identityWorld();
  return { ...w, db: w.open("acme") };
}

const clustersOf = (db: Db): MergeCluster[] => mergeCandidates(db, IdentityConfig.parse({}));
const ids = (cluster: MergeCluster | undefined): string[] => (cluster?.members.map((m) => m.id) ?? []).sort();

describe("merge clusters (D382)", () => {
  it("joins 28 name twins of one person into one proposal, confirmed ones included", () => {
    const { db } = world();
    const twins = Array.from({ length: 28 }, (_, i) => seedEntity(db, { name: i % 2 === 0 ? "Rita Muster" : "rita  muster", type: "person", status: i === 5 ? "active" : "unconfirmed" }));
    seedEntity(db, { name: "Rolf Muster", type: "person" });
    const clusters = clustersOf(db);
    expect(clusters).toHaveLength(1);
    expect(ids(clusters[0])).toEqual([...twins].sort());
    expect(clusters[0]?.members[0]?.id).toBe(twins[5]);
    expect(clusters[0]?.types).toEqual(["person"]);
  });

  it("joins case and alias variants of a company under two types, and prefers the member with the most statements", () => {
    const { db } = world();
    const a = seedEntity(db, { name: "SpotEnergy", type: "partner", aliases: ["SE"] });
    const b = seedEntity(db, { name: "spotenergy", type: "partner" });
    const c = seedEntity(db, { name: "SPOTENERGY", type: "organisation" });
    const d = seedEntity(db, { name: "SE", type: "organisation" });
    insert(db, "source", jamieSource({ id: "jamie:c1" }));
    insert(db, "rule", ruleRow(1));
    insert(db, "rule_version", version({ rule_id: "acme-0001", kind: "fact", source_id: "jamie:c1", details: JSON.stringify({ subject: `entity/${c}`, key: null, value: null }) }));
    const [cluster] = clustersOf(db);
    expect(ids(cluster)).toEqual([a, b, c, d].sort());
    expect(cluster?.types).toEqual(["organisation", "partner"]);
    expect(cluster?.members[0]).toMatchObject({ id: c, statements: 1, examples: ["rule/acme-0001@1"] });
    expect(cluster?.members.find((m) => m.id === d)?.signal).toBe("alias");
  });

  it("preselects a member with children as the target, because a merge can never give it up", () => {
    const { db } = world();
    const busy = seedEntity(db, { name: "Halle Nord", type: "organisation" });
    seedEntity(db, { name: "Halle Nord", type: "organisation", status: "active" });
    seedEntity(db, { name: "Tor 1", type: "object", parent: busy });
    expect(clustersOf(db)[0]?.members[0]).toMatchObject({ id: busy, children: 1 });
  });

  it("never joins a person with a non-person, names under two parents, or two legal forms", () => {
    const { db } = world();
    seedEntity(db, { name: "Haken", type: "person" });
    seedEntity(db, { name: "Haken", type: "organisation" });
    const north = seedEntity(db, { name: "North", type: "organisation" });
    const south = seedEntity(db, { name: "South", type: "organisation" });
    seedEntity(db, { name: "Sales", type: "department", parent: north });
    seedEntity(db, { name: "Sales", type: "department", parent: south });
    seedEntity(db, { name: "Acme GmbH", type: "organisation" });
    seedEntity(db, { name: "Acme AG", type: "organisation" });
    expect(clustersOf(db)).toEqual([]);
    const plain = seedEntity(db, { name: "Acme", type: "organisation" });
    const [cluster] = clustersOf(db);
    expect(cluster?.members.map((m) => m.id)).toContain(plain);
    expect(cluster?.legalForms).toEqual(["ag", "gmbh"]);
  });

  it("joins two non-persons whose web domain and role address agree", () => {
    const w = world();
    const a = seedEntity(w.db, { name: "Spot GmbH", type: "organisation", status: "active" });
    const b = seedEntity(w.db, { name: "SME Messstellen", type: "partner", status: "active" });
    holdIdentifier(w.db, "acme", a, { kind: "domain", system: null, value: "spot.example" }, "deterministic");
    insertIdentifier(w.db, "acme", new Date("2026-11-01T10:00:00Z"), { entityId: b, kind: "email", system: null, value: "info@spot.example", roleAddress: true, origin: "deterministic", evidence: "source/test", displayName: null, createdBy: "code" });
    const [cluster] = clustersOf(w.db);
    expect(ids(cluster)).toEqual([a, b].sort());
    expect(cluster?.members.every((m) => m.signal === "identifier")).toBe(true);
  });

  it("never joins two companies over a freemail address", () => {
    const w = world();
    const a = seedEntity(w.db, { name: "Fliesen Kurz", type: "supplier", status: "active" });
    const b = seedEntity(w.db, { name: "Dach Lang", type: "supplier", status: "active" });
    for (const [entityId, value] of [[a, "info@gmx.de"], [b, "kontakt@gmx.de"]] as const) {
      insertIdentifier(w.db, "acme", new Date("2026-11-01T10:00:00Z"), { entityId, kind: "email", system: null, value, roleAddress: true, origin: "deterministic", evidence: "source/test", displayName: null, createdBy: "code" });
    }
    expect(clustersOf(w.db)).toEqual([]);
  });

  it("counts a statement on a merged entity for the target it was merged into", () => {
    const w = world();
    const keep = seedEntity(w.db, { name: "Lager Süd", type: "object", status: "active" });
    const gone = seedEntity(w.db, { name: "Lager Süd", type: "object", status: "active" });
    const twin = seedEntity(w.db, { name: "Lager Süd", type: "object", status: "active" });
    insert(w.db, "source", jamieSource({ id: "jamie:c2" }));
    for (const [seq, entity] of [[1, gone], [2, gone], [3, twin]] as const) {
      insert(w.db, "rule", ruleRow(seq));
      insert(w.db, "rule_version", version({ rule_id: `acme-${String(seq).padStart(4, "0")}`, kind: "fact", source_id: "jamie:c2", details: JSON.stringify({ subject: `entity/${entity}`, key: null, value: null }) }));
    }
    expect(mergeEntities(w.db, { from: gone, into: keep, reason: "one store" }, w.person).ok).toBe(true);
    expect(clustersOf(w.db)[0]?.members.map((m) => [m.id, m.statements])).toEqual([[keep, 2], [twin, 1]]);
  });

  it("does not offer again what a person said is not one or split, and marks a set that a new twin joins", () => {
    const w = world();
    const a = seedEntity(w.db, { name: "Lager", type: "object", status: "active" });
    const b = seedEntity(w.db, { name: "Lager", type: "object", status: "active" });
    expect(dismissCluster(w.db, [a, b], w.person).ok).toBe(true);
    expect(clustersOf(w.db)).toEqual([]);
    const c = seedEntity(w.db, { name: "Lager", type: "object" });
    const [cluster] = clustersOf(w.db);
    expect(ids(cluster)).toEqual([a, b, c].sort());
    expect(cluster?.dismissed).toEqual([[a, b].sort()]);

    const x = seedEntity(w.db, { name: "Halle", type: "object", status: "active" });
    const y = seedEntity(w.db, { name: "Halle", type: "object", status: "active" });
    expect(mergeEntities(w.db, { from: y, into: x, reason: "one hall" }, w.person).ok).toBe(true);
    expect(clustersOf(w.db).some((cl) => ids(cl).includes(x))).toBe(false);
    expect(splitEntity(w.db, { from: y, reason: "two halls" }, w.person).ok).toBe(true);
    expect(clustersOf(w.db).some((cl) => ids(cl).includes(x))).toBe(false);
  });

  it("grows linearly with a group anyone could fill with one name and one alias (security review)", () => {
    const work = (n: number): number => {
      const { db } = world();
      db.transaction(() => {
        for (let i = 0; i < n; i++) seedEntity(db, { name: i % 4 === 0 ? `Name ${String(i)}` : "Same Name", type: i % 2 === 0 ? "person" : "organisation", aliases: ["acme"] });
      })();
      return countCalls([[Map.prototype, "get"], [Set.prototype, "has"]], () => clustersOf(db));
    };
    const [small, large] = [work(400), work(800)];
    expect(large / small).toBeLessThan(2.5);
  });

  it("grows linearly with the statements that name one entity, which incoming proposals can fill", () => {
    const cpu = (n: number): number => {
      const { db } = world();
      const target = seedEntity(db, { name: "Halle West", type: "object" });
      seedEntity(db, { name: "Halle West", type: "object" });
      insert(db, "source", jamieSource({ id: "jamie:many" }));
      db.transaction(() => {
        for (let seq = 1; seq <= n; seq++) {
          insert(db, "rule", ruleRow(seq));
          insert(db, "rule_version", version({ rule_id: `acme-${String(seq).padStart(4, "0")}`, kind: "fact", source_id: "jamie:many", details: JSON.stringify({ subject: `entity/${target}`, key: null, value: null }) }));
        }
      })();
      const clock = cpuClock();
      expect(clustersOf(db)[0]?.members[0]?.statements).toBe(n);
      return clock();
    };
    cpu(500);
    const [small, large] = [cpu(2000), cpu(8000)];
    expect(large / Math.max(small, 1)).toBeLessThan(9);
  });

  it("stays inside one scope file: the same names in two scopes give each scope only its own ids", () => {
    const w = world();
    const beta = w.open("beta");
    const a = seedEntity(w.db, { name: "Rita Muster", type: "person" });
    const b = seedEntity(w.db, { name: "Rita Muster", type: "person" });
    const c = seedEntity(beta, { name: "Rita Muster", type: "person" }, "beta");
    const d = seedEntity(beta, { name: "Rita Muster", type: "person" }, "beta");
    expect(ids(clustersOf(w.db)[0])).toEqual([a, b].sort());
    expect(ids(clustersOf(beta)[0])).toEqual([c, d].sort());
    expect(dismissCluster(w.db, [a, c], w.person)).toMatchObject({ ok: false, error: { code: "not-found" } });
  });
});
