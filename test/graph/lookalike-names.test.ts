import { describe, expect, it } from "vitest";
import { createEntity, moveEntity, updateEntity, type CreateInput } from "../../src/graph/entities.js";
import { GraphError } from "../../src/graph/errors.js";
import { normalize, uniqueKey } from "../../src/graph/normalize.js";
import { resolveEntity } from "../../src/graph/resolve.js";
import { closeStores } from "../support/db.js";
import { graphFixture, type GraphFixture } from "./support.js";

/** `Асmе`: Cyrillic А, с, е around a Latin m. */
const MIXED_ACME = "Асmе";
/** `Асе`: Cyrillic only, no script is mixed. */
const CYRILLIC_ACE = "Асе";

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

const FORCED = { force: true, reason: "the person says it is another one" };

describe("normalize", () => {
  it("drops invisible characters instead of splitting the word", () => {
    expect(normalize("Ac­me")).toBe("acme");
    expect(normalize("Ac​me GmbH")).toBe("acme");
    expect(normalize("‍Ac⁠me﻿")).toBe("acme");
  });

  it("folds look-alikes in whatever case", () => {
    expect(normalize(`${MIXED_ACME} GmbH`)).toBe("acme");
    expect(normalize(CYRILLIC_ACE)).toBe("ace");
    expect(normalize("АСЕ")).toBe("ace");
  });

  it("keeps what it did for umlauts, marks, legal forms and punctuation", () => {
    expect(normalize("MÜLLER & Söhne GmbH")).toBe("mueller soehne");
    expect(normalize("Straße ẞ")).toBe("strasse ss");
    expect(normalize("Café Crème")).toBe("cafe creme");
    expect(normalize("GmbH")).toBe("gmbh");
  });
});

describe("uniqueKey", () => {
  it("folds like the skeleton, ignores case and the ends, and keeps legal forms and punctuation", () => {
    expect(uniqueKey(`  ${MIXED_ACME} `)).toBe("acme");
    expect(uniqueKey("Müller")).toBe(uniqueKey("MUELLER"));
    expect(uniqueKey("Café")).toBe(uniqueKey("cafe"));
    expect(uniqueKey("Ac­me")).toBe(uniqueKey("acme"));
    expect(uniqueKey("Acme GmbH")).not.toBe(uniqueKey("Acme"));
    expect(uniqueKey("Acme, Nord")).not.toBe(uniqueKey("Acme Nord"));
  });
});

describe("entity names that only look different", () => {
  it("a mixed look-alike under another parent is a candidate, which force overrides", () => {
    const f = graphFixture();
    const north = create(f, "North", null);
    const south = create(f, "South", null);
    create(f, "Acme", north);
    const refused = graphError(() => create(f, MIXED_ACME, south));
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("duplicate-candidate");
    expect(refused.body.candidates?.[0]).toMatchObject({ name: "Acme", match: "exact", score: 1, path: ["North", "Acme"] });
    expect(create(f, MIXED_ACME, south, FORCED)).toMatch(/^acme-e\d{4}$/);
    closeStores(f.stores);
  });

  it("a mixed look-alike under the same parent is refused, force or not", () => {
    const f = graphFixture();
    const north = create(f, "North", null);
    create(f, "Acme", north);
    const refused = graphError(() => create(f, MIXED_ACME, north, FORCED));
    expect(refused.body).toMatchObject({ error: "duplicate-candidate" });
    expect(refused.body.candidates?.[0]).toMatchObject({ name: "Acme", match: "exact", score: 1 });
    closeStores(f.stores);
  });

  it("a name wholly in another script is the same name, no mixing needed", () => {
    const f = graphFixture();
    const north = create(f, "North", null);
    const south = create(f, "South", null);
    create(f, "Ace", north);
    expect(graphError(() => create(f, CYRILLIC_ACE, south)).body).toMatchObject({ error: "duplicate-candidate" });
    expect(graphError(() => create(f, CYRILLIC_ACE, north, FORCED)).body).toMatchObject({ error: "duplicate-candidate" });
    closeStores(f.stores);
  });

  it("finds an entity through its look-alike, and the other way round", () => {
    const f = graphFixture();
    const id = create(f, "Ace", null);
    expect(resolveEntity(f.deps, { q: CYRILLIC_ACE }).candidates[0]).toMatchObject({ id, match: "exact" });
    const other = create(f, "Zeta Α", null);
    expect(resolveEntity(f.deps, { q: "Zeta A" }).candidates[0]).toMatchObject({ id: other, match: "exact" });
    closeStores(f.stores);
  });

  it.each([
    ["Müller", "Mueller"],
    ["Café", "Cafe"],
    ["Acme", "Ac­me"],
    ["Acme", "Ac​me"],
  ])("under the same parent %s and %s are one name, force or not", (first, second) => {
    const f = graphFixture();
    const north = create(f, "North", null);
    create(f, first, north);
    expect(graphError(() => create(f, second, north, FORCED)).body).toMatchObject({ error: "duplicate-candidate" });
    closeStores(f.stores);
  });

  it.each([
    ["ИВАН", "Иван"],
    ["МОСКВА", "Москва"],
    ["Семёнов", "Семенов"],
    ["ӦВВ", "ÖBB"],
    ["ВӒКО", "BÄKO"],
    ["Acme  GmbH", "Acme GmbH"],
    ["Acme\tGmbH", "Acme GmbH"],
  ])("under the same parent %s and %s are one name, force or not", (first, second) => {
    const f = graphFixture();
    const north = create(f, "North", null);
    create(f, first, north);
    expect(graphError(() => create(f, second, north, FORCED)).body).toMatchObject({ error: "duplicate-candidate" });
    closeStores(f.stores);
  });

  it("the keys of these names, from the one fold", () => {
    expect(uniqueKey("Семёнов")).toBe(uniqueKey("Семенов"));
    expect(normalize("Семёнов")).toBe(normalize("Семенов"));
    expect(normalize("ИВАН")).toBe(normalize("Иван"));
    expect(normalize("ӦВВ")).toBe("oebb");
    expect(normalize("ВӒКО")).toBe("baeko");
  });

  it("\u0391\u03f9\u0395 stays apart from ACE: the lunate sigma reads as a sigma after NFKC", () => {
    expect(normalize("\u0391\u03f9\u0395")).toBe("a\u03c3e");
    expect(normalize("\u0391\u03f9\u0395")).not.toBe(normalize("ACE"));
  });

  it("a rename and a move run into the same check", () => {
    const f = graphFixture();
    const north = create(f, "North", null);
    const south = create(f, "South", null);
    create(f, "Acme", north);
    const renamed = create(f, "Beta", north);
    expect(graphError(() => updateEntity(f.deps, { id: renamed, name: MIXED_ACME, ...FORCED })).body).toMatchObject({ error: "duplicate-candidate" });
    const moved = create(f, MIXED_ACME, south, FORCED);
    expect(graphError(() => moveEntity(f.deps, { id: moved, parent_id: north, reason: "together" })).code).toBe("duplicate-candidate");
    closeStores(f.stores);
  });
});

describe("swapping an alias for its look-alike", () => {
  it("keeps the new alias: only what stays decides what is already there", () => {
    const f = graphFixture();
    const id = create(f, "Vertrieb", null, { aliases: ["Ace"] });
    const updated = updateEntity(f.deps, { id, aliases_remove: ["Ace"], aliases_add: [CYRILLIC_ACE], reason: "the spelling of the source" });
    expect(updated.entity.aliases).toEqual([CYRILLIC_ACE]);
    closeStores(f.stores);
  });
});
