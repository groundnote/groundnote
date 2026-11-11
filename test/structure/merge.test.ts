import { afterEach, describe, expect, it } from "vitest";
import { MergeRecord, SplitRecord } from "../../src/contracts/identity.js";
import type { Db } from "../../src/db/connection.js";
import { entityPath } from "../../src/graph/read.js";
import { resolveEntity } from "../../src/graph/resolve.js";
import { activeOf, insertIdentifier } from "../../src/identity/store.js";
import { seedEntity } from "../graph/support.js";
import { tombstone } from "../support/redaction.js";
import { dismissCluster, mergeBatch, mergeEntities, mergeHistory, splitEntity } from "../../src/structure/merge.js";
import { insert, NOW } from "../support/db.js";
import { closeIdentityFixtures, holdIdentifier, identityWorld, seedAt, type IdentityWorld } from "../memory/identity/support.js";

afterEach(closeIdentityFixtures);

const ANNA = "acme-e0001";
const ANNA_B = "acme-e0002";
const BERND = "acme-e0003";
const RULE_SOURCE = "jamie:merge-1";

interface Setup extends IdentityWorld {
  db: Db;
}

function setup(): Setup {
  const world = identityWorld();
  const db = world.open("acme");
  seedAt(db, `entity/${ANNA}`, "Anna Beispiel", "person");
  seedAt(db, `entity/${ANNA_B}`, "Anna B.", "person");
  seedAt(db, `entity/${BERND}`, "Bernd Muster", "person");
  holdIdentifier(db, "acme", ANNA, { kind: "email", system: null, value: "anna@example.org" }, "deterministic");
  holdIdentifier(db, "acme", ANNA_B, { kind: "aad_object_id", system: null, value: "aad-anna" }, "deterministic");
  insert(db, "source", { id: RULE_SOURCE, kind: "jamie", title: "Termin", occurred_at: "2026-11-01T09:00:00Z", sender: null, thread: null, link: null, excerpt: null, fulltext_sha256: "a".repeat(64), fetched_at: "2026-11-01T09:00:00Z", feeder: "service:1" });
  return { ...world, db };
}

let linkSeq = 0;
function link(s: Setup, from: string, to: string, type = "concerns", verdict: "confirm" | "reject" | null = null): string {
  linkSeq = (s.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM link").get() as { n: number }).n;
  const id = `acme-l${String(linkSeq).padStart(4, "0")}`;
  insert(s.db, "link", {
    follows_proposal: 0,
    seq: linkSeq,
    id,
    from_ref: from,
    to_ref: to,
    type,
    origin: "proposed",
    confidence: 0.9,
    reason: "named in the meeting",
    evidence: null,
    valid_from: "2026-11-01T10:00:00.000Z",
    valid_to: null,
    created_at: "2026-11-01T10:00:00.000Z",
    created_by: "service:1",
  });
  if (verdict !== null) {
    const { n } = s.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS n FROM review").get() as { n: number };
    insert(s.db, "review", { via: "single", seq: n, id: `acme-r${String(n).padStart(4, "0")}`, target: `link/${id}`, verdict, decided_by: "person:1", decided_by_identity: "anna@example.org", decided_at: "2026-11-02T10:00:00Z", reason: verdict === "reject" ? "no" : null, new_version: null });
  }
  return id;
}

/** What a reader sees of an entity: its open links with their standing, and its identifiers. */
function picture(s: Setup, id: string): { links: string[]; identifiers: string[] } {
  const ref = `entity/${id}`;
  const links = s.db
    .prepare(
      `SELECT l.from_ref, l.type, l.to_ref, l.origin, (SELECT verdict FROM review r WHERE r.target = 'link/' || l.id) AS verdict
         FROM link l WHERE (l.from_ref = @ref OR l.to_ref = @ref) AND l.valid_to IS NULL ORDER BY l.from_ref, l.type, l.to_ref`,
    )
    .all({ ref }) as { from_ref: string; type: string; to_ref: string; origin: string; verdict: string | null }[];
  return {
    links: links.map((l) => `${l.from_ref} ${l.type} ${l.to_ref} ${l.origin} ${l.verdict ?? "-"}`),
    identifiers: activeOf(s.db, id).map((i) => `${i.kind}:${i.value ?? ""}`),
  };
}

/** An archive a person wrote, as the approval page does. */
function seedArchive(s: Setup, id: string): void {
  const row = s.db.prepare("SELECT * FROM entity_current WHERE id = ?").get(id) as Record<string, unknown> & { version: number };
  insert(s.db, "entity_version", { ...row, version: row.version + 1, status: "archived", valid_to: "2026-11-05", change: "archive", channel: "approval", changed_by: "person:1", changed_at: NOW.toISOString(), reason: "gone" });
}

const merge = (s: Setup, from = ANNA_B, into = ANNA) => mergeEntities(s.db, { from, into, reason: "the same person in two channels" }, s.person);

describe("merge (docs/memory.md §4)", () => {
  it("moves identifiers and links with their standing, archives the given-up entity and records exactly that", () => {
    const s = setup();
    link(s, `source/${RULE_SOURCE}`, `entity/${ANNA_B}`, "mentions", "confirm");
    link(s, `entity/${ANNA_B}`, `entity/${BERND}`, "related");
    link(s, `source/${RULE_SOURCE}`, `entity/${ANNA_B}`, "concerns", "reject");
    const done = merge(s);
    if (!done.ok) throw new Error(done.error.code);
    const record = MergeRecord.parse(done.value.record);
    expect(record).toMatchObject({ from: `entity/${ANNA_B}`, into: `entity/${ANNA}`, by: "person:7", reason: "the same person in two channels" });
    expect(record.moved.identifiers).toHaveLength(1);
    expect(record.moved.links).toHaveLength(3);
    expect(picture(s, ANNA)).toEqual({
      links: [
        `entity/${ANNA} related entity/${BERND} proposed -`,
        `source/${RULE_SOURCE} concerns entity/${ANNA} proposed reject`,
        `source/${RULE_SOURCE} mentions entity/${ANNA} proposed confirm`,
      ],
      identifiers: ["email:anna@example.org", "aad_object_id:aad-anna"],
    });
    expect(picture(s, ANNA_B)).toEqual({ links: [], identifiers: [] });
    expect(s.db.prepare("SELECT status, change, channel FROM entity_current WHERE id = ?").get(ANNA_B)).toEqual({ status: "archived", change: "archive", channel: "approval" });
  });

  it("the old name and the old id still lead to the target", async () => {
    const s = setup();
    merge(s);
    const found = resolveEntity({ ...s.f.deps, db: s.db }, { q: "Anna B." });
    expect(found.candidates[0]).toMatchObject({ id: ANNA, merged_from: ["Anna B."] });
    expect(await s.port.currentOf("acme", `entity/${ANNA_B}`)).toMatchObject({ entity: `entity/${ANNA}`, merge: { from: `entity/${ANNA_B}` } });
    expect((await s.port.resolve("acme", [{ kind: "aad_object_id", system: null, value: "aad-anna", display_name: null, authenticated: true, role_address: false, evidence: "source/x" }])).person).toEqual({
      stage: "identifier",
      entity: `entity/${ANNA}`,
      origin: "deterministic",
    });
  });

  it.each([
    ["the same entity", ANNA, ANNA, "same-entity"],
    ["two types", ANNA, "acme-e0004", "type-mismatch"],
    ["an unknown entity", "acme-e0099", ANNA, "not-found"],
  ])("refuses %s", (_case, from, into, code) => {
    const s = setup();
    seedAt(s.db, "entity/acme-e0004", "Acme", "organisation");
    const done = mergeEntities(s.db, { from, into, reason: "test" }, s.person);
    expect(done).toMatchObject({ ok: false, error: { code } });
  });

  it("merges across types only on a person's explicit choice; the target keeps its type and a split restores the other (D383)", () => {
    const s = setup();
    const partner = seedEntity(s.db, { name: "Spot Energy", type: "partner", status: "active" });
    const org = seedEntity(s.db, { name: "Spot Energy", type: "organisation", status: "active" });
    expect(mergeEntities(s.db, { from: org, into: partner, reason: "one company" }, s.person)).toMatchObject({ ok: false, error: { code: "type-mismatch" } });
    expect(mergeEntities(s.db, { from: ANNA, into: partner, reason: "never", acrossTypes: true }, s.person)).toMatchObject({ ok: false, error: { code: "type-mismatch" } });
    expect(mergeEntities(s.db, { from: org, into: partner, reason: "one company", acrossTypes: true }, s.person).ok).toBe(true);
    const typeOf = (id: string) => s.db.prepare("SELECT type, status FROM entity_current WHERE id = ?").get(id);
    expect([typeOf(partner), typeOf(org)]).toEqual([{ type: "partner", status: "active" }, { type: "organisation", status: "archived" }]);
    expect(splitEntity(s.db, { from: org, reason: "two companies" }, s.person).ok).toBe(true);
    expect(typeOf(org)).toEqual({ type: "organisation", status: "active" });
  });

  it("splits every merge of a cluster of name twins, each back beside the others it stood with (D386)", () => {
    const s = setup();
    const [a, b, c] = [1, 2, 3].map(() => seedEntity(s.db, { name: "Lager", type: "object", status: "active" })) as [string, string, string];
    expect(mergeBatch(s.db, [b, c].map((from) => ({ from, into: a, reason: "one store" })), s.person).ok).toBe(true);
    const later = { ...s.person, now: new Date(NOW.getTime() + 60_000) };
    expect(splitEntity(s.db, { from: b, reason: "two stores" }, later)).toMatchObject({ ok: true });
    expect(splitEntity(s.db, { from: c, reason: "three stores" }, later)).toMatchObject({ ok: true });
    const d = seedEntity(s.db, { name: "Lager", type: "object", status: "active" });
    expect(mergeEntities(s.db, { from: d, into: a, reason: "one store" }, later).ok).toBe(true);
    // a twin made after that merge did not stand beside it
    const e = "acme-e0099";
    insert(s.db, "entity", { seq: 99, id: e, scope: "acme", created_at: new Date(NOW.getTime() + 90_000).toISOString(), created_by: "agent" });
    insert(s.db, "entity_version", { id: e, version: 1, type: "object", name: "Lager", aliases: "[]", parent_id: null, status: "unconfirmed", valid_from: "2026-11-01", valid_to: null, evidence: null, change: "create", channel: "mcp", changed_by: "person:1", changed_at: new Date(NOW.getTime() + 90_000).toISOString(), reason: "later twin" });
    expect(splitEntity(s.db, { from: d, reason: "four stores" }, { ...s.person, now: new Date(NOW.getTime() + 120_000) })).toMatchObject({ ok: false, error: { code: "duplicate-candidate", current: `entity/${e}` } });
  });

  it("a person's not-one names 2 to 51 different entities of the file and is never changed", () => {
    const s = setup();
    expect(dismissCluster(s.db, [ANNA], s.person)).toMatchObject({ ok: false, error: { code: "dismissal-size" } });
    expect(dismissCluster(s.db, [ANNA, ANNA], s.person)).toMatchObject({ ok: false, error: { code: "dismissal-size" } });
    expect(dismissCluster(s.db, [ANNA, "acme-e0099"], s.person)).toMatchObject({ ok: false, error: { code: "not-found" } });
    tombstone(s.db, `entity/${BERND}`);
    expect(dismissCluster(s.db, [ANNA, BERND], s.person)).toMatchObject({ ok: false, error: { code: "redacted" } });
    const done = dismissCluster(s.db, [ANNA_B, ANNA], s.person);
    expect(done).toMatchObject({ ok: true, value: { id: "acme-d0001" } });
    expect(s.db.prepare("SELECT members, decided_by FROM entity_merge_dismissal").get()).toEqual({ members: JSON.stringify([ANNA, ANNA_B]), decided_by: "person:7" });
    expect(() => s.db.prepare("UPDATE entity_merge_dismissal SET members = '[]'").run()).toThrow(/append-only/);
    expect(() => s.db.prepare("DELETE FROM entity_merge_dismissal").run()).toThrow(/append-only/);
    expect(() => s.db.prepare(`INSERT INTO entity_merge_dismissal (seq, id, members, decided_by, decided_by_identity, decided_at) VALUES (2, 'acme-d0002', '["${ANNA}","beta-e0001"]', 'person:7', 'a@example.org', '2026-11-08T10:00:00Z')`).run()).toThrow(/dismissal-member-unknown/);
    expect(() => s.db.prepare(`INSERT INTO entity_merge_dismissal (seq, id, members, decided_by, decided_by_identity, decided_at) VALUES (2, 'beta-d0002', '["${ANNA}","${BERND}"]', 'person:7', 'a@example.org', '2026-11-08T10:00:00Z')`).run()).toThrow(/dismissal-id-not-in-scope/);
  });

  it("refuses an entity with live children until they are gone, then a merged one", () => {
    const s = setup();
    const child = seedEntity(s.db, { name: "Annas Team", type: "department", parent: ANNA_B });
    expect(merge(s)).toMatchObject({ ok: false, error: { code: "has-children" } });
    expect(s.db.prepare("SELECT count(*) AS n FROM entity_identifier WHERE valid_until IS NOT NULL").get()).toEqual({ n: 0 });
    seedArchive(s, child);
    expect(merge(s).ok).toBe(true);
    expect(merge(s)).toMatchObject({ ok: false, error: { code: "archived" } });
    expect(mergeEntities(s.db, { from: ANNA, into: BERND, reason: " " }, s.person)).toMatchObject({ ok: false, error: { code: "reason-missing" } });
  });

  it("refuses when the target holds the same link with another decision, and changes nothing", () => {
    const s = setup();
    link(s, `source/${RULE_SOURCE}`, `entity/${ANNA_B}`, "mentions", "confirm");
    const twin = link(s, `source/${RULE_SOURCE}`, `entity/${ANNA}`, "mentions", "reject");
    const before = { anna: picture(s, ANNA), annaB: picture(s, ANNA_B) };
    expect(merge(s)).toMatchObject({ ok: false, error: { code: "link-conflict", current: `link/${twin}` } });
    expect({ anna: picture(s, ANNA), annaB: picture(s, ANNA_B) }).toEqual(before);
  });

  it("an adoption by the policy counts as a standing: a twin nobody decided at the target is a conflict", () => {
    const s = setup();
    const adopted = link(s, `source/${RULE_SOURCE}`, `entity/${ANNA_B}`, "mentions");
    s.db
      .prepare("INSERT INTO structure_classification (target, ruleset, mode, exceptions, detector, outcome, reasons, basis, classified_at) VALUES (?, 's1', 'autonomous', '[]', '[]', 'auto', '[]', 'mode-autonomous', ?)")
      .run(`link/${adopted}`, NOW.toISOString());
    const { id } = s.db.prepare("SELECT max(id) AS id FROM structure_classification").get() as { id: number };
    s.db.prepare("INSERT INTO structure_adoption (target, classification_id, mode, decided_by, decided_at) VALUES (?, ?, 'autonomous', 'policy@s1', ?)").run(`link/${adopted}`, id, NOW.toISOString());
    const twin = link(s, `source/${RULE_SOURCE}`, `entity/${ANNA}`, "mentions");
    expect(merge(s)).toMatchObject({ ok: false, error: { code: "link-conflict", current: `link/${twin}` } });
  });

  it("an open link nobody decided keeps its classification on the copy", () => {
    const s = setup();
    const open = link(s, `entity/${ANNA_B}`, `entity/${BERND}`, "related");
    s.db
      .prepare("INSERT INTO structure_classification (target, ruleset, mode, exceptions, detector, outcome, reasons, basis, classified_at) VALUES (?, 's1', 'autonomous', '[\"uncertain\"]', '[]', 'review', '[\"uncertain\"]', 'policy', ?)")
      .run(`link/${open}`, NOW.toISOString());
    const done = merge(s);
    if (!done.ok) throw new Error(done.error.code);
    const copy = done.value.record.moved.links[0]?.split(">")[1] ?? "";
    expect(s.db.prepare("SELECT exceptions, outcome FROM structure_classification WHERE target = ?").get(`link/${copy}`)).toEqual({ exceptions: '["uncertain"]', outcome: "review" });
  });

  it("a batch is all or none", () => {
    const s = setup();
    const before = picture(s, ANNA);
    const done = mergeBatch(s.db, [{ from: ANNA_B, into: ANNA, reason: "one" }, { from: BERND, into: BERND, reason: "two" }], s.person);
    expect(done).toMatchObject({ ok: false, error: { code: "same-entity" } });
    expect(picture(s, ANNA)).toEqual(before);
    expect(s.db.prepare("SELECT count(*) AS n FROM entity_merge").get()).toEqual({ n: 0 });
  });
  it("the entity's path names what it stands for now and the identifiers it holds", () => {
    const s = setup();
    const deps = { ...s.f.deps, db: s.db };
    expect(entityPath(deps, { id: ANNA_B })).toMatchObject({ merged_into: null, identifiers: [{ kind: "aad_object_id", value: "aad-anna" }] });
    merge(s);
    expect(entityPath(deps, { id: ANNA_B })).toMatchObject({ merged_into: `entity/${ANNA}`, identifiers: [] });
    expect(entityPath(deps, { id: ANNA }).identifiers.map((i) => i.value).sort()).toEqual(["aad-anna", "anna@example.org"]);
  });
});

describe("redaction", () => {
  it("a link to a deleted source stays where it was and stops nothing; no reason of a person reaches a version", () => {
    const s = setup();
    const kept = link(s, `source/${RULE_SOURCE}`, `entity/${ANNA_B}`, "mentions");
    tombstone(s.db, `source/${RULE_SOURCE}`);
    const done = merge(s);
    if (!done.ok) throw new Error(done.error.code);
    expect(done.value.record.moved.links).toEqual([]);
    expect(s.db.prepare("SELECT valid_to FROM link WHERE id = ?").get(kept)).toEqual({ valid_to: null });
    const reasons = s.db.prepare("SELECT reason FROM entity_version WHERE id = ? ORDER BY version").pluck().all(ANNA_B) as string[];
    expect(reasons.at(-1)).toBe(`merged into ${ANNA} (acme-m0001)`);
    expect(reasons.join(" ")).not.toContain("the same person");
  });

  it("a split names a moved link that was deleted since, and writes nothing of it", () => {
    const s = setup();
    link(s, `entity/${ANNA_B}`, `entity/${BERND}`, "related");
    merge(s);
    const copy = (s.db.prepare("SELECT id FROM link WHERE valid_to IS NULL AND type = 'related'").get() as { id: string }).id;
    tombstone(s.db, `link/${copy}`);
    const done = splitEntity(s.db, { from: ANNA_B, reason: "two people" }, s.person);
    if (!done.ok) throw new Error(done.error.code);
    expect(done.value.record.undecided.links).toHaveLength(1);
    expect(picture(s, ANNA_B).links).toEqual([]);
  });
});

describe("split", () => {
  it("a merge followed by a split leaves the same state for both entities", () => {
    const s = setup();
    link(s, `source/${RULE_SOURCE}`, `entity/${ANNA_B}`, "mentions", "confirm");
    link(s, `entity/${ANNA_B}`, `entity/${BERND}`, "related");
    link(s, `source/${RULE_SOURCE}`, `entity/${ANNA}`, "mentions", "confirm");
    link(s, `entity/${ANNA_B}`, `entity/${ANNA}`, "same_as");
    const before = { anna: picture(s, ANNA), annaB: picture(s, ANNA_B), bernd: picture(s, BERND) };
    expect(merge(s).ok).toBe(true);
    const done = splitEntity(s.db, { from: ANNA_B, reason: "two different people after all" }, { ...s.person, now: new Date(NOW.getTime() + 60_000) });
    if (!done.ok) throw new Error(done.error.code);
    expect(SplitRecord.parse(done.value.record).undecided).toEqual({ identifiers: [], links: [] });
    const sameAs = (p: { links: string[]; identifiers: string[] }) => ({ ...p, links: p.links.filter((l) => !l.includes(" same_as ")) });
    expect({ anna: picture(s, ANNA), annaB: picture(s, ANNA_B), bernd: picture(s, BERND) }).toEqual({ anna: sameAs(before.anna), annaB: sameAs(before.annaB), bernd: before.bernd });
    expect(s.db.prepare("SELECT status FROM entity_current WHERE id = ?").get(ANNA_B)).toEqual({ status: "active" });
    expect(mergeHistory(s.db, ANNA_B)).toMatchObject({ merges: [{ from: `entity/${ANNA_B}` }], splits: [{ by: "person:7" }] });
  });

  it("what reached the target after the merge stays there and is named for a person", () => {
    const s = setup();
    merge(s);
    const later = new Date(NOW.getTime() + 60_000);
    const after = insertIdentifier(s.db, "acme", new Date(NOW.getTime() + 30_000), { entityId: ANNA, kind: "notion_user", system: null, value: "notion-1", roleAddress: false, origin: "deterministic", evidence: "source/x", displayName: null, createdBy: "code" });
    const done = splitEntity(s.db, { from: ANNA_B, reason: "two people" }, { ...s.person, now: later });
    if (!done.ok) throw new Error(done.error.code);
    expect(done.value.record.moved_back.identifiers).toHaveLength(1);
    expect(done.value.record.undecided.identifiers).toEqual([after]);
    expect(picture(s, ANNA).identifiers).toEqual(["email:anna@example.org", "notion_user:notion-1"]);
    expect(picture(s, ANNA_B).identifiers).toEqual(["aad_object_id:aad-anna"]);
  });

  it("refuses an entity without an open merge, and a second split", () => {
    const s = setup();
    expect(splitEntity(s.db, { from: ANNA_B, reason: "no" }, s.person)).toMatchObject({ ok: false, error: { code: "not-merged" } });
    merge(s);
    expect(splitEntity(s.db, { from: ANNA_B, reason: "yes" }, s.person).ok).toBe(true);
    expect(splitEntity(s.db, { from: ANNA_B, reason: "again" }, s.person)).toMatchObject({ ok: false, error: { code: "not-merged" } });
  });
});
