import { describe, expect, it } from "vitest";
import { createEntity } from "../../src/graph/entities.js";
import { normalize } from "../../src/graph/normalize.js";
import { listLinks, proposeLink } from "../../src/graph/links.js";
import { findCandidates, resolveEntity, scoreString } from "../../src/graph/resolve.js";
import { closeStores, insert } from "../support/db.js";
import { tombstone } from "../support/redaction.js";
import { graphFixture } from "./support.js";

const match = (q: string, name: string): string => scoreString(normalize(q), normalize(name), false).match;

describe("typo rule: edits stay inside tokens", () => {
  it("does not take names that differ in a whole token for typos", () => {
    expect(match("Division North", "Division South")).not.toBe("typo");
    expect(match("Team A", "Team B")).not.toBe("typo");
    expect(match("Abteilung A", "Abteilung AB")).not.toBe("typo");
    expect(match("Haus Nord", "Haus Ost")).not.toBe("typo");
    expect(scoreString(normalize("Division North"), normalize("Division South"), false).score).toBeLessThan(0.85);
  });

  it("keeps real typos inside tokens, across several tokens and in spacing", () => {
    expect(match("Vetrieb Nord", "Vertrieb Nord")).toBe("typo");
    expect(match("Vertireb Nord", "Vertrieb Nord")).toBe("typo");
    expect(match("Vetrieb Nrod", "Vertrieb Nord")).toBe("typo");
    expect(match("Division Noth", "Division North")).toBe("typo");
    expect(match("Vertriebnord", "Vertrieb Nord")).toBe("typo");
    expect(match("Fliale 12", "Filiale 12")).toBe("typo");
    expect(match("Filiale 13", "Filiale 12")).not.toBe("typo");
  });

  it("lets a sibling that differs in a whole token be created, and still refuses a typo duplicate", () => {
    const f = graphFixture();
    const org = createEntity(f.deps, { type: "organisation", name: "Müller Holding", parent_id: null }).entity.id;
    createEntity(f.deps, { type: "department", name: "Division North", parent_id: org });
    const south = createEntity(f.deps, { type: "department", name: "Division South", parent_id: org });
    expect(south.overridden).toEqual([]);
    expect(resolveEntity(f.deps, { q: "Division South" }).candidates.map((c) => c.match)).toEqual(["exact", "similar"]);
    expect(() => createEntity(f.deps, { type: "department", name: "Divison North", parent_id: org })).toThrow("duplicate-candidate");
    closeStores(f.stores);
  });
});

describe("people: first name against full name (P10)", () => {
  function people() {
    const f = graphFixture();
    const anna = createEntity(f.deps, { type: "person", name: "Anna", parent_id: null }).entity.id;
    return { f, anna };
  }

  it("finds the stored first name for a full name, and the stored full name for a first name", () => {
    const { f, anna } = people();
    const full = resolveEntity(f.deps, { q: "Anna Beispiel" });
    expect(full.candidates[0]).toMatchObject({ id: anna, match: "subset", score: 0.85 });
    expect(full.next.map((n) => n.tool)).toEqual(["entity_path", "link_propose"]);
    createEntity(f.deps, { type: "person", name: "Bernd Muster", parent_id: null });
    expect(resolveEntity(f.deps, { q: "Bernd" }).candidates[0]).toMatchObject({ name: "Bernd Muster", match: "subset" });
    closeStores(f.stores);
  });

  it("raises a duplicate candidate on create; two people who share only a first name stay apart", () => {
    const { f } = people();
    expect(() => createEntity(f.deps, { type: "person", name: "Anna Beispiel", parent_id: null })).toThrow("duplicate-candidate");
    createEntity(f.deps, { type: "person", name: "Carl Muster", parent_id: null });
    const other = createEntity(f.deps, { type: "person", name: "Carl Beispiel", parent_id: null });
    expect(other.overridden).toEqual([]);
    closeStores(f.stores);
  });

  it("does not apply to other types: a department is not its division", () => {
    const f = graphFixture();
    const org = createEntity(f.deps, { type: "department", name: "Vertrieb", parent_id: null }).entity.id;
    const nord = createEntity(f.deps, { type: "department", name: "Vertrieb Nord", parent_id: org });
    expect(nord.overridden).toEqual([]);
    expect(resolveEntity(f.deps, { q: "Vertrieb Nord" }).candidates.map((c) => c.match)).not.toContain("subset");
    closeStores(f.stores);
  });

  it("finds a short first name among many similar names", () => {
    const f = graphFixture();
    for (let i = 0; i < 80; i++) createEntity(f.deps, { type: "person", name: `Annabell Muster${String(i)}`, parent_id: null, force: true, reason: "test" });
    const short = createEntity(f.deps, { type: "person", name: "Anna Ziel", parent_id: null, force: true, reason: "test" }).entity.id;
    expect(resolveEntity(f.deps, { q: "Anna" }).candidates.map((c) => c.id)).toContain(short);
    closeStores(f.stores);
  });

  it("keeps the living entity when a tombstone took the survivor of a merge", () => {
    const { f, anna } = people();
    const full = createEntity(f.deps, { type: "person", name: "Anna Beispiel", parent_id: null, force: true, reason: "same person, full name" }).entity.id;
    const { link } = proposeLink(f.deps, { from_ref: `entity/${anna}`, to_ref: `entity/${full}`, type: "same_as", confidence: 0.9, reason: "same person" });
    insert(f.db, "review", { via: "single", seq: 1, id: "acme-r0001", target: `link/${link.id ?? ""}`, verdict: "confirm", decided_by: "person:1", decided_by_identity: "you@example.org", decided_at: "2026-11-06T00:00:00.000Z" });
    tombstone(f.db, `entity/${full}`);
    expect(resolveEntity(f.deps, { q: "Anna" }).candidates.map((c) => c.id)).toContain(anna);
    expect(resolveEntity(f.deps, { q: "Anna" }).candidates.find((c) => c.id === anna)?.merged_from).toBeUndefined();
    closeStores(f.stores);
  });

  it("answers the survivor once a person confirmed the merge, and only then", () => {
    const { f, anna } = people();
    const full = createEntity(f.deps, { type: "person", name: "Anna Beispiel", parent_id: null, force: true, reason: "same person, full name" }).entity.id;
    const { link } = proposeLink(f.deps, { from_ref: `entity/${anna}`, to_ref: `entity/${full}`, type: "same_as", confidence: 0.9, reason: "same person in two mails" });
    expect(resolveEntity(f.deps, { q: "Anna" }).candidates[0]?.id).toBe(anna);

    insert(f.db, "review", { via: "single", seq: 1, id: "acme-r0001", target: `link/${link.id ?? ""}`, verdict: "confirm", decided_by: "person:1", decided_by_identity: "a@example.org", decided_at: "2026-11-05T09:00:00Z" });
    const merged = resolveEntity(f.deps, { q: "Anna" }).candidates;
    expect(merged.map((c) => c.id)).toEqual([full]);
    expect(merged[0]).toMatchObject({ match: "exact", merged_from: ["Anna"] });
    closeStores(f.stores);
  });

  it("lets a merged entity keep its own name on update, and allows only one direction of same_as", () => {
    const { f, anna } = people();
    const full = createEntity(f.deps, { type: "person", name: "Anna Beispiel", parent_id: null, force: true, reason: "same person, full name" }).entity.id;
    const { link } = proposeLink(f.deps, { from_ref: `entity/${anna}`, to_ref: `entity/${full}`, type: "same_as", confidence: 0.9, reason: "same person in two mails" });
    expect(() => proposeLink(f.deps, { from_ref: `entity/${full}`, to_ref: `entity/${anna}`, type: "same_as", confidence: 0.9, reason: "same person in two mails" })).toThrow("validation-failed");
    insert(f.db, "review", { via: "single", seq: 1, id: "acme-r0001", target: `link/${link.id ?? ""}`, verdict: "confirm", decided_by: "person:1", decided_by_identity: "a@example.org", decided_at: "2026-11-05T09:00:00Z" });
    expect(findCandidates(f.db, "anna", { type: "person", exclude: new Set([anna]) }).map((c) => c.merged_from)).toEqual([undefined]);
    closeStores(f.stores);
  });

  it("lets the opposite direction through after a person rejected the first", () => {
    const { f, anna } = people();
    const full = createEntity(f.deps, { type: "person", name: "Anna Beispiel", parent_id: null, force: true, reason: "same person, full name" }).entity.id;
    const propose = (from: string, to: string) => proposeLink(f.deps, { from_ref: `entity/${from}`, to_ref: `entity/${to}`, type: "same_as", confidence: 0.9, reason: "same person in two mails" });
    const { link } = propose(anna, full);
    insert(f.db, "review", { via: "single", seq: 1, id: "acme-r0001", target: `link/${link.id ?? ""}`, verdict: "reject", decided_by: "person:1", decided_by_identity: "a@example.org", decided_at: "2026-11-05T09:00:00Z", reason: "the wrong one stays" });
    expect(propose(full, anna).created).toBe(true);
    closeStores(f.stores);
  });

  it("refuses same_as across types and between an entity and something else", () => {
    const { f, anna } = people();
    const org = createEntity(f.deps, { type: "organisation", name: "Beispiel AG", parent_id: null }).entity.id;
    const propose = (to: string) => proposeLink(f.deps, { from_ref: `entity/${anna}`, to_ref: to, type: "same_as", confidence: 0.9, reason: "they are the same one" });
    expect(() => propose(`entity/${org}`)).toThrow("validation-failed");
    closeStores(f.stores);
  });
});

describe("links of a merged entity", () => {
  it("are grouped under the survivor", () => {
    const f = graphFixture();
    const anna = createEntity(f.deps, { type: "person", name: "Anna", parent_id: null }).entity.id;
    const full = createEntity(f.deps, { type: "person", name: "Anna Beispiel", parent_id: null, force: true, reason: "same person, full name" }).entity.id;
    const { link } = proposeLink(f.deps, { from_ref: `entity/${anna}`, to_ref: `entity/${full}`, type: "same_as", confidence: 0.9, reason: "same person in two mails" });
    const topic = createEntity(f.deps, { type: "topic", name: "Lieferzeit", parent_id: null }).entity.id;
    const about = proposeLink(f.deps, { from_ref: `entity/${topic}`, to_ref: `entity/${anna}`, type: "related", confidence: 0.9, reason: "she decides on delivery times" }).link;
    for (const [seq, target] of [[1, link.id], [2, about.id]] as const) {
      insert(f.db, "review", { via: "single", seq, id: `acme-r000${String(seq)}`, target: `link/${target ?? ""}`, verdict: "confirm", decided_by: "person:1", decided_by_identity: "a@example.org", decided_at: "2026-11-05T09:00:00Z" });
    }
    const refs = (id: string) => listLinks(f.deps, { ref: `entity/${id}`, grouped: true }).groups?.flatMap((g) => g.entries.map((e) => e.ref)) ?? [];
    expect(refs(full)).toContain(`entity/${topic}`);
    closeStores(f.stores);
  });
});
