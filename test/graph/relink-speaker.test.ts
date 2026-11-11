import { afterEach, describe, expect, it } from "vitest";
import { copyLinkRow, relinkSpeaker } from "../../src/graph/links.js";
import { countedLinks } from "../../src/search/graph-links.js";
import { insert, NOW } from "../support/db.js";
import { approval, closeRefreshers, FEEDER, refresher, type Refresher } from "../decision/policy/refresh-fixture.js";
import { seedEntity } from "./support.js";

afterEach(closeRefreshers);

interface Fixture {
  r: Refresher;
  rule: string;
}

function fixture(): Fixture {
  const r = refresher(approval("manual"));
  return { r, rule: r.propose() };
}

function link(f: Fixture, entity: string, type: string, origin: "deterministic" | "proposed" | "human" = "proposed", from = `rule/${f.rule}`): string {
  const { seq } = f.r.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM link").get() as { seq: number };
  const id = `acme-l${String(seq).padStart(4, "0")}`;
  insert(f.r.db, "link", {
    follows_proposal: 0,
    seq,
    id,
    from_ref: from,
    to_ref: `entity/${entity}`,
    type,
    origin,
    confidence: origin === "proposed" ? 0.9 : null,
    reason: origin === "deterministic" ? null : "der Name fällt im Zitat",
    evidence: null,
    valid_from: "2026-11-01T10:00:00.000Z",
    valid_to: null,
    created_at: "2026-11-01T10:00:00.000Z",
    created_by: origin === "deterministic" ? "code" : "person:1",
  });
  return id;
}

function judge(f: Fixture, id: string, verdict: "confirm" | "reject"): void {
  const { seq } = f.r.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM review").get() as { seq: number };
  insert(f.r.db, "review", { via: "single",
    seq,
    id: `acme-r${String(seq).padStart(4, "0")}`,
    target: `link/${id}`,
    verdict,
    decided_by: "person:1",
    decided_by_identity: "anna@example.org",
    decided_at: "2026-11-02T10:00:00Z",
    reason: verdict === "reject" ? "gehört nicht zu dieser Regel" : null,
    new_version: null,
  });
}

/** What a bundle reads: open today and above the scope's minimum for proposed links. */
const view = (minConfidence: number | null) => ({ scope: "acme", day: "2026-11-05", zone: "Europe/Berlin", minConfidence });

const relink = (f: Fixture, from: string | null, to: string | null) =>
  relinkSpeaker({ db: f.r.db, scope: "acme", now: NOW }, { ruleId: f.rule, from, to, evidence: "source/jamie:m-7@2", actor: FEEDER });

const links = (f: Fixture) =>
  f.r.db.prepare("SELECT id, to_ref, type, origin, confidence, created_by, reason, evidence, valid_to FROM link ORDER BY seq").all() as {
    id: string;
    to_ref: string;
    type: string;
    origin: string;
    confidence: number | null;
    created_by: string;
    reason: string | null;
    evidence: string | null;
    valid_to: string | null;
  }[];

const entityCount = (f: Fixture): number => (f.r.db.prepare("SELECT count(*) AS n FROM entity").get() as { n: number }).n;

const person = (f: Fixture, name: string, extra: { aliases?: string[]; status?: "active" | "unconfirmed"; type?: string } = {}): string =>
  seedEntity(f.r.db, { name, type: "person", status: "active", ...extra });

describe("relinkSpeaker (docs/feeders.md §13.5)", () => {
  it.each<[string, "deterministic" | "human" | "proposed", boolean]>([
    ["a link of the code", "deterministic", false],
    ["a person's link", "human", false],
    ["a proposed link a person confirmed", "proposed", true],
  ])("%s: the old link ends, a new deterministic link of the same type opens", (_, origin, confirmed) => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const neu = person(f, "Anna Beispiel");
    const id = link(f, old, "concerns", origin);
    if (confirmed) judge(f, id, "confirm");
    expect(relink(f, "Bob Gast", "Anna Beispiel")).toEqual([
      { entity: old, action: "closed" },
      { entity: neu, action: "opened" },
    ]);
    expect(links(f)).toEqual([
      expect.objectContaining({ to_ref: `entity/${old}`, type: "concerns", origin, valid_to: NOW.toISOString() }),
      expect.objectContaining({
        to_ref: `entity/${neu}`,
        type: "concerns",
        origin: "deterministic",
        created_by: "code",
        reason: "source-refresh:speaker",
        evidence: "source/jamie:m-7@2",
        valid_to: null,
      }),
    ]);
  });

  it("a proposed link no person judged: the new one stays proposed, same confidence, open for review", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const neu = person(f, "Anna Beispiel");
    link(f, old, "concerns");
    expect(relink(f, "Bob Gast", "Anna Beispiel")).toEqual([
      { entity: old, action: "closed" },
      { entity: neu, action: "opened" },
    ]);
    expect(links(f)[1]).toMatchObject({
      to_ref: `entity/${neu}`,
      type: "concerns",
      origin: "proposed",
      confidence: 0.9,
      created_by: FEEDER,
      reason: "source-refresh:speaker",
      evidence: "source/jamie:m-7@2",
      valid_to: null,
    });
    expect(f.r.db.prepare("SELECT count(*) AS n FROM review").get()).toEqual({ n: 0 });
    const counted = (minConfidence: number | null) => countedLinks(f.r.db, `rule/${f.rule}`, ["concerns"], view(minConfidence));
    expect(counted(null)).toEqual([]);
    expect(counted(0.5).map((c) => [c.other, c.proposed])).toEqual([[`entity/${neu}`, true]]);
  });

  it("a link a person rejected: not touched, not replaced, no entry; without the verdict the same call moves it", () => {
    const rejected = fixture();
    const old = person(rejected, "Bob Gast");
    person(rejected, "Anna Beispiel");
    const id = link(rejected, old, "concerns");
    judge(rejected, id, "reject");
    const before = links(rejected);
    expect(relink(rejected, "Bob Gast", "Anna Beispiel")).toEqual([]);
    expect(links(rejected)).toEqual(before);
    expect(before[0]?.valid_to).toBeNull();
    for (const minConfidence of [null, 0.1]) {
      expect(countedLinks(rejected.r.db, `rule/${rejected.rule}`, ["concerns"], view(minConfidence))).toEqual([]);
    }

    const unjudged = fixture();
    const other = person(unjudged, "Bob Gast");
    const neu = person(unjudged, "Anna Beispiel");
    link(unjudged, other, "concerns");
    expect(relink(unjudged, "Bob Gast", "Anna Beispiel").map((e) => [e.entity, e.action])).toEqual([[other, "closed"], [neu, "opened"]]);
  });

  it("a rejected link beside an unjudged one: only the unjudged one moves, and an unknown name is no unresolved for the rejected", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    judge(f, link(f, old, "concerns"), "reject");
    link(f, old, "mentions");
    expect(relink(f, "Bob Gast", "Niemand Bekanntes")).toEqual([
      { entity: old, action: "closed" },
      { entity: old, action: "unresolved" },
    ]);
    expect(links(f).map((l) => [l.type, l.valid_to === null])).toEqual([["concerns", true], ["mentions", false]]);
  });

  it("a rejected link to the new person is not revived and not doubled by a confirmed one", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const neu = person(f, "Anna Beispiel");
    link(f, old, "concerns", "human");
    judge(f, link(f, neu, "concerns"), "reject");
    expect(relink(f, "Bob Gast", "Anna Beispiel")).toEqual([{ entity: old, action: "closed" }]);
    expect(countedLinks(f.r.db, `rule/${f.rule}`, ["concerns"], view(0.1))).toEqual([]);
  });

  it("no hit: the link ends, unresolved, nothing opens and no entity is created", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    link(f, old, "mentions");
    const entities = entityCount(f);
    expect(relink(f, "Bob Gast", "Niemand Bekanntes")).toEqual([
      { entity: old, action: "closed" },
      { entity: old, action: "unresolved" },
    ]);
    expect(links(f)).toHaveLength(1);
    expect(entityCount(f)).toBe(entities);
  });

  it("two hits: unresolved, never the first match", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    person(f, "Anna Beispiel");
    person(f, "Anna Beispiel", { aliases: ["A. Beispiel"] });
    link(f, old, "belongs_to");
    expect(relink(f, "Bob Gast", "Anna Beispiel").at(-1)).toEqual({ entity: old, action: "unresolved" });
    expect(links(f)).toHaveLength(1);
  });

  it("an alias finds the new person, and an alias of the old one closes its link", () => {
    const f = fixture();
    const old = person(f, "Robert Gast", { aliases: ["Bob Gast"] });
    const neu = person(f, "Anna Beispiel", { aliases: ["Anna B."] });
    link(f, old, "concerns");
    expect(relink(f, "Bob Gast", "Anna B.")).toEqual([
      { entity: old, action: "closed" },
      { entity: neu, action: "opened" },
    ]);
  });

  it("nothing fuzzy: a typo of the new name is unresolved", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    person(f, "Anna Beispiel");
    link(f, old, "concerns");
    expect(relink(f, "Bob Gast", "Anna Beispeil").at(-1)).toEqual({ entity: old, action: "unresolved" });
  });

  it("an archived person is no hit", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const archived = person(f, "Anna Beispiel");
    insert(f.r.db, "entity_version", {
      id: archived,
      version: 3,
      type: "person",
      name: "Anna Beispiel",
      aliases: "[]",
      parent_id: null,
      status: "archived",
      valid_from: "2026-11-01",
      valid_to: "2026-11-02",
      evidence: null,
      changed_at: "2026-11-02T10:00:00Z",
      reason: "ausgeschieden",
      change: "archive",
      channel: "approval",
      changed_by: "person:1",
    });
    link(f, old, "concerns");
    expect(relink(f, "Bob Gast", "Anna Beispiel").at(-1)).toEqual({ entity: old, action: "unresolved" });
  });

  it("an existing open link is not doubled", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const neu = person(f, "Anna Beispiel");
    link(f, old, "concerns");
    link(f, neu, "concerns");
    expect(relink(f, "Bob Gast", "Anna Beispiel")).toEqual([{ entity: old, action: "closed" }]);
    expect(links(f).filter((l) => l.valid_to === null)).toHaveLength(1);
  });

  it("only concerns, belongs_to and mentions: contradicts and same_as stay", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    person(f, "Anna Beispiel");
    for (const type of ["concerns", "belongs_to", "mentions", "contradicts", "same_as"]) link(f, old, type);
    const closed = relink(f, "Bob Gast", "Anna Beispiel").filter((e) => e.action === "closed");
    expect(closed).toHaveLength(3);
    expect(links(f).filter((l) => l.valid_to === null && l.to_ref === `entity/${old}`).map((l) => l.type)).toEqual(["contradicts", "same_as"]);
  });

  it("only a person of that name: another name, another type and another rule keep their links", () => {
    const f = fixture();
    const other = person(f, "Carla Dritte");
    const team = seedEntity(f.r.db, { name: "Bob Gast", type: "department", status: "active" });
    link(f, other, "concerns");
    link(f, team, "concerns");
    const second = f.r.propose({ statement: "Vor Bestellungen die Lieferzeit bei Haken klären." });
    const old = person(f, "Bob Gast");
    link(f, old, "concerns", "proposed", `rule/${second}`);
    expect(relink(f, "Bob Gast", "Carla Dritte")).toEqual([]);
    expect(links(f).every((l) => l.valid_to === null)).toBe(true);
  });

  it("a rule without such a link gets none, also when the new person exists", () => {
    const f = fixture();
    person(f, "Anna Beispiel");
    expect(relink(f, "Bob Gast", "Anna Beispiel")).toEqual([]);
    expect(relink(f, null, "Anna Beispiel")).toEqual([]);
    expect(links(f)).toEqual([]);
  });

  it("no new speaker: the link ends and nothing is unresolved", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    link(f, old, "concerns");
    expect(relink(f, "Bob Gast", null)).toEqual([{ entity: old, action: "closed" }]);
  });

  it("valid_to is set once: a second call leaves the ended link alone, and the trigger refuses a second end", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const id = link(f, old, "concerns");
    relink(f, "Bob Gast", "Anna Beispiel");
    const ended = links(f).find((l) => l.id === id)?.valid_to;
    expect(relink(f, "Bob Gast", "Anna Beispiel")).toEqual([]);
    expect(links(f).find((l) => l.id === id)?.valid_to).toBe(ended);
    expect(() => f.r.db.prepare("UPDATE link SET valid_to = ? WHERE id = ?").run("2026-12-01T00:00:00.000Z", id)).toThrow(/append-only/);
  });

  it("the old link keeps its review row", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const id = link(f, old, "concerns");
    judge(f, id, "confirm");
    relink(f, "Bob Gast", "Anna Beispiel");
    expect(f.r.db.prepare("SELECT target FROM review").all()).toEqual([{ target: `link/${id}` }]);
  });

  it.each<[string, string, string]>([
    ["a Cyrillic speaker folds onto a Latin person", "Bob Gast", "Аnna Bеispiel"],
    ["a Latin speaker folds onto a look-alike person", "Аnna Bеispiel", "Anna Beispiel"],
  ])("%s: the new link stays proposed below every threshold, whatever the old one had", (_, name, speaker) => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const neu = person(f, name === "Bob Gast" ? "Anna Beispiel" : name);
    judge(f, link(f, old, "concerns", "proposed"), "confirm");
    expect(relink(f, "Bob Gast", speaker)).toEqual([
      { entity: old, action: "closed" },
      { entity: neu, action: "opened" },
    ]);
    expect(links(f)[1]).toMatchObject({ to_ref: `entity/${neu}`, origin: "proposed", confidence: 0.3, created_by: FEEDER, valid_to: null });
    expect(countedLinks(f.r.db, `rule/${f.rule}`, ["concerns"], view(0.5))).toEqual([]);
  });

  it("a link that followed a proposal keeps its marker and no number on a look-alike match and in a merge copy (D416)", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    const neu = person(f, "Аnna Bеispiel");
    insert(f.r.db, "link", {
      follows_proposal: 1, seq: 1, id: "acme-l0001", from_ref: `rule/${f.rule}`, to_ref: `entity/${old}`, type: "concerns", origin: "proposed", confidence: null,
      reason: "der Name fällt im Zitat", evidence: null, valid_from: "2026-11-01T10:00:00.000Z", valid_to: null, created_at: "2026-11-01T10:00:00.000Z", created_by: "service:extraction",
    });
    expect(relink(f, "Bob Gast", "Аnna Bеispiel")).toEqual([
      { entity: old, action: "closed" },
      { entity: neu, action: "opened" },
    ]);
    expect(f.r.db.prepare("SELECT origin, confidence, follows_proposal FROM link WHERE to_ref = ?").get(`entity/${neu}`)).toEqual({ origin: "proposed", confidence: null, follows_proposal: 1 });
    const row = f.r.db.prepare("SELECT * FROM link WHERE id = 'acme-l0001'").get() as Parameters<typeof copyLinkRow>[2];
    const copy = copyLinkRow(f.r.db, "acme", row, { from: `rule/${f.rule}`, to: `entity/${person(f, "Carla Gast")}` });
    expect(f.r.db.prepare("SELECT confidence, follows_proposal FROM link WHERE id = ?").get(copy)).toEqual({ confidence: null, follows_proposal: 1 });
  });

  it("a deterministic link to a look-alike match stays proposed too: the code never vouches for a folded name", () => {
    const f = fixture();
    const old = person(f, "Bob Gast");
    person(f, "Anna Beispiel");
    link(f, old, "mentions", "deterministic");
    relink(f, "Bob Gast", "Anna Bеispiel");
    expect(links(f)[1]).toMatchObject({ origin: "proposed", confidence: 0.3 });
  });
});
