import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { readSealedListing } from "../../src/approval/sealed-listing.js";
import type { ListedSubject } from "../../src/approval/sealed-listing.js";
import { nameChanges, pairAliases, scriptOf, sealedSection } from "../../src/approval/sealed-views.js";
import { structurePage, structureSection } from "../../src/approval/structure-views.js";
import type { Viewer } from "../../src/approval/views.js";
import { ApprovalConfig } from "../../src/config/approval.js";
import { SealedConfig } from "../../src/config/sealed.js";
import { createEntity } from "../../src/graph/entities.js";
import { loadEntity } from "../../src/graph/read.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger, type Logger } from "../../src/log.js";
import { commitSeal, prepareSeal } from "../../src/sealed/store.js";
import { listedUnderSealedSubject } from "../../src/sealed/subjects.js";
import { groupBySource, pendingStructure, structureSummary } from "../../src/structure/pending.js";
import { bulkConfirm } from "../../src/structure/bulk.js";
import { mergeEntities, splitEntity } from "../../src/structure/merge.js";
import { decideMoveRequest } from "../../src/structure/move-requests.js";
import { intakeMove, intakeUpdate, type IntakeDeps } from "../../src/structure/policy/intake.js";
import { targetOf, type Target } from "../../src/structure/request.js";
import { reviewStructure, type StructureContext } from "../../src/structure/review.js";
import { closeStores } from "../support/db.js";
import { sealedInsert, subject as subjectRow } from "../support/sealed.js";
import { chainKeys, pinEpoch, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";

// The listing under `sealed-subject` and the second condition of `name-unconfirmed` (architecture.md §16.4, §16.13 3c).
// Every name and the value are invented.

const NOW = new Date("2026-11-10T10:01:00Z");
const VALUE = "ERFUNDEN-0815-WERT";
const CONFIG = SealedConfig.parse({ scopes: { acme: { tier: "strict" } }, kinds: { "tax-id": { form: "value" } } });
const VIEWER: Viewer = { identity: "anna@example.org", csrf: "erfundenes-csrf", canSignOut: false, canRedact: () => false, zone: "Europe/Berlin", today: "2026-11-10", grantLabel: (id) => id };

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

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

async function setup(): Promise<Setup> {
  const f = graphFixture();
  fixtures.push(f);
  await pinEpoch(f.db, keys, strictSet(keys, 1));
  const approval = ApprovalConfig.parse({ mode: "autonomous", subtree_max_nodes: 3 });
  const log = jsonLogger(() => undefined);
  const plain: StructureContext = { scope: "acme", grantId: "person:7", identity: "anna@example.org", now: NOW, zone: "Europe/Berlin", maxDepth: f.deps.graph.max_depth, approval, sealedScope: false, log };
  return { ...f, intake: { approval, log }, plain, sealed: { ...plain, sealedScope: true }, root: seedEntity(f.db, { name: "Stammhaus", type: "organisation", status: "active" }) };
}

async function seal(s: Setup, entity: string): Promise<void> {
  const ctx = { scope: "acme", scopeTier: "strict" as const, config: CONFIG };
  const prepared = await prepareSeal(s.db, ctx, { kind: "tax-id", subject: { type: "entity", ref: `entity/${entity}` }, content: { form: "value", value: VALUE }, origin: "person", createdBy: "person:7" }, { encrypt: encryptToRecipients });
  if (!prepared.ok) throw new Error(prepared.code);
  const committed = commitSeal(s.db, ctx, prepared.prepared, NOW);
  if (!committed.ok) throw new Error(committed.code);
}

function target(ref: string): Target {
  const parsed = targetOf(ref);
  if (parsed === null) throw new Error(ref);
  return parsed;
}

function current(s: Setup, id: string): string {
  return `entity/${id}@${String(loadEntity(s.db, id)?.version)}`;
}

function confirmSingly(s: Setup, id: string) {
  const ref = current(s, id);
  return reviewStructure(s.db, target(ref), { target: ref, verdict: "confirm" }, s.sealed, "single");
}

function listed(s: Setup, id: string): boolean {
  const entity = loadEntity(s.db, id);
  return entity !== undefined && listedUnderSealedSubject(s.db, entity);
}

const listing = (s: Setup, pending: string[] = []) => readSealedListing(s.db, "acme", pending, s.plain.log);

describe("the listing under sealed-subject", () => {
  it("lists a seal of an entity without a confirmed name, by kind and ref, with who gave the name, never the value", async () => {
    const s = await setup();
    const person = createEntity(s.deps, { type: "person", name: "Erika Beispiel", parent_id: null }).entity.id;
    expect(listed(s, person)).toBe(false);
    await seal(s, person);
    expect(listed(s, person)).toBe(true);
    const read = listing(s);
    expect(read).toMatchObject({
      readable: true,
      subjects: [{ id: person, name: "Erika Beispiel", confirmed: null, labels: ["Erika Beispiel"], entries: [{ kind: "tax-id", ref: "groundnote:sealed/acme/s0001@1" }], givenBy: { changedBy: s.deps.actor.grantId } }],
    });
    expect(JSON.stringify(read)).not.toContain(VALUE);
    const page = String(await sealedSection(VIEWER, read));
    expect(page).toContain("groundnote:sealed/acme/s0001@1");
    expect(page).toContain(`value="entity/${person}@1"`);
    expect(page, "R1: a pending create is reverted by archiving").toContain("Revert: archive the new entity");
    expect(page).not.toContain(VALUE);
    expect(confirmSingly(s, person).ok).toBe(true);
    expect(listed(s, person)).toBe(false);
    expect(listing(s)).toMatchObject({ readable: true, subjects: [] });
  });

  it("lists a revived entity after a split, which inherits no confirmed name", async () => {
    const s = await setup();
    const from = createEntity(s.deps, { type: "person", name: "Anna Beispiel", parent_id: null }).entity.id;
    const into = createEntity(s.deps, { type: "person", name: "Anna B.", parent_id: null }).entity.id;
    expect(confirmSingly(s, from).ok).toBe(true);
    expect(confirmSingly(s, into).ok).toBe(true);
    await seal(s, from);
    expect(listed(s, from)).toBe(false);
    expect(mergeEntities(s.db, { from, into, reason: "dieselbe Person" }, s.sealed).ok).toBe(true);
    expect(listing(s), "an archived entity is not listed").toMatchObject({ readable: true, subjects: [] });
    expect(splitEntity(s.db, { from, reason: "doch zwei Personen" }, s.sealed).ok).toBe(true);
    expect(listed(s, from)).toBe(true);
    expect(listing(s)).toMatchObject({ readable: true, subjects: [{ id: from, confirmed: null, labels: ["Anna Beispiel"] }] });
  });

  it("names a homoglyph by position, script and code point, marks it under Name now and warns once (D1, D7, D8)", async () => {
    const s = await setup();
    const person = createEntity(s.deps, { type: "person", name: "Anna Beispiel", parent_id: null }).entity.id;
    expect(confirmSingly(s, person).ok).toBe(true);
    await seal(s, person);
    intakeUpdate(s.deps, { id: person, name: "\u0410nna Beispiel", reason: "Schreibweise aus der Mail", force: false }, s.intake);
    expect(listed(s, person)).toBe(true);
    const page = String(await sealedSection(VIEWER, listing(s)));
    expect(page).toContain("Name changed since confirmed");
    expect(page).toContain("<strong>Check this name</strong>");
    expect(page).toContain(
      "Looks the same but is a different name: letter 1 is Cyrillic <bdi>\u0410</bdi> (<code>U+0410</code>), the confirmed name has Latin <bdi>A</bdi> (<code>U+0041</code>). Confirm only if that is intended.",
    );
    expect(page, "the label equals the confirmed name: no second warning").not.toContain("the name it was sealed under");
    expect(page).toContain("<dd lang=\"\"><bdi><mark>\u0410</mark>nna Beispiel</bdi></dd>");
    expect(page, "R1: a pending rename is reverted to the state before").toContain("Revert to the state before");
    expect(page).not.toContain("Revert: archive the new entity");
    expect(page).toContain("Unusual characters");
  });

  it("shows a differing alias as the name is shown, and isolates every name in bdi (D2, S2)", async () => {
    const subject: ListedSubject = {
      id: "acme-e0007", version: 3, type: "person", name: "Bea Muster", aliases: ["B\u0435a", "\u202Etsum"], confirmed: { name: "Bea Muster", aliases: ["Bea", "\u202Etsum"] },
      labels: ["Bea Muster"], givenBy: undefined, entries: [{ kind: "tax-id", ref: "groundnote:sealed/acme/s0003@1" }], revertable: true, revertArchives: true, unusualCharacters: true,
    };
    const page = String(await sealedSection(VIEWER, { readable: true, subjects: [subject], held: new Set() }));
    expect(page).toContain(
      "Alias “<bdi>B\u0435a</bdi>”: Looks the same but is a different name: letter 2 is Cyrillic <bdi>\u0435</bdi> (<code>U+0435</code>), the confirmed alias “<bdi>Bea</bdi>” has Latin <bdi>e</bdi> (<code>U+0065</code>).",
    );
    expect(page).toContain("<bdi>\u202Etsum</bdi>");
    expect(page, "the alias is marked like the name").toContain("<bdi>B<mark>\u0435</mark>a</bdi>");
    expect(page).toContain("<h3 id=\"hs-acme-e0007\"><bdi lang=\"\">Bea Muster</bdi>");
    expect(page, "D3: the revert names what it does").toContain("Revert: archive the new entity");
  });

  it("escapes every name it shows", async () => {
    const s = await setup();
    const person = createEntity(s.deps, { type: "person", name: "<script>x</script> Muster", parent_id: null }).entity.id;
    await seal(s, person);
    const page = String(await sealedSection(VIEWER, listing(s)));
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;");
  });

  it("lists an entity whose label differs while name and aliases equal the confirmed ones (R3)", async () => {
    const s = await setup();
    const person = createEntity(s.deps, { type: "person", name: "Anna Beispiel", parent_id: null }).entity.id;
    expect(confirmSingly(s, person).ok).toBe(true);
    await seal(s, person);
    expect(listed(s, person)).toBe(false);
    sealedInsert(s.db, "sealed_version_subject", subjectRow("acme-s0001", 1, 2, { subject_type: "entity", subject_ref: `entity/${person}`, subject_label: "Anna B.", by: "person:7" }));
    expect(listed(s, person)).toBe(true);
    const page = String(await sealedSection(VIEWER, listing(s)));
    expect(page).toContain("the name it was sealed under “<bdi>Anna B.</bdi>”");
  });

  it("names each differing letter after the common start and end, and its script", () => {
    expect(nameChanges("\u0410nn\u0430", "Anna")).toEqual([{ at: 0, now: ["\u0410"], other: ["A"] }, { at: 3, now: ["\u0430"], other: ["a"] }]);
    expect(nameChanges("Anna B.", "Anna")).toEqual([{ at: 4, now: [" ", "B", "."], other: [] }]);
    expect(nameChanges("Anna", "Anna")).toEqual([]);
    expect(["A", "\u0410", "\u03B1", "7", "\u0F40"].map(scriptOf)).toEqual(["Latin", "Cyrillic", "Greek", "digit or sign", "other"]);
  });

  it("counts waiting names in the intro, the empty line and the overview (D5, D6)", async () => {
    const s = await setup();
    const person = createEntity(s.deps, { type: "person", name: "Erika Beispiel", parent_id: null }).entity.id;
    await seal(s, person);
    expect(bulkConfirm(s.db, [target(current(s, person))], s.plain).ok).toBe(true);
    const read = listing(s);
    const page = String(await structurePage(VIEWER, "acme", { items: [], groups: [], requests: [], sealed: read }, null, null));
    expect(page).toContain("1 name of a sealed subject waits for your confirmation. Nothing else is waiting.");
    expect(page).toContain("No other structure changes in acme.");
    expect(page, "R1: after the bulk confirm nothing waits to be taken back").not.toContain('name="verdict" value="revert"');
    const overview = String(await structureSection("acme", structureSummary(s.db), read));
    expect(overview).toContain('<a href="/approval/structure?scope=acme#sealed-h">1 name of a sealed subject waits for your confirmation.</a>');
    expect(overview).not.toContain("No structure changes in acme.");
  });

  it("names its own reason when the subjects cannot be read, and disables no box (D4)", async () => {
    const s = await setup();
    const person = createEntity(s.deps, { type: "person", name: "Erika Beispiel", parent_id: null }).entity.id;
    const items = pendingStructure(s.db);
    const page = String(await structurePage(VIEWER, "acme", { items, groups: groupBySource(s.db, items), requests: [], sealed: { readable: false } }, null, null));
    expect(page).toContain("Not preselected: sealed subjects could not be read");
    expect(page).not.toContain("Confirm its name");
    expect(page).toContain(`value="entity/${person}@1">`);
    expect(page).toContain("If this stays, tell the operator.");
  });

  it("links an entity held only for its confirmed name to its own item below (D14)", async () => {
    const s = await setup();
    const person = createEntity(s.deps, { type: "person", name: "Erika Beispiel", parent_id: null }).entity.id;
    const items = pendingStructure(s.db);
    const sealed = { readable: true as const, subjects: [], held: new Set([person]) };
    const page = String(await structurePage(VIEWER, "acme", { items, groups: groupBySource(s.db, items), requests: [], sealed }, null, null));
    expect(page).toContain(`<a class="pill-caution" href="#${person}">Confirm its name on its own first</a>`);
    expect(page).toContain(`value="entity/${person}@1" disabled>`);
  });

  it("pairs aliases that look the same first, then the rest in order (D15)", () => {
    expect(pairAliases(["Neu", "B\u0435a"], ["Bea", "Alt"])).toEqual([["B\u0435a", "Bea"], ["Neu", "Alt"]]);
    expect(pairAliases(["B\u0435a", "Zusatz"], ["Bea"])).toEqual([["B\u0435a", "Bea"]]);
    expect(pairAliases(["Neu"], ["Alt", "Weg"])).toEqual([]);
  });

  it("holds every item when the subjects cannot be read (fail-closed), and the page preselects no entity", async () => {
    const s = await setup();
    const errors: string[] = [];
    const log: Logger = jsonLogger((line) => errors.push(line));
    s.db.exec("ALTER TABLE sealed_version_subject RENAME TO sealed_version_subject_gone");
    const read = readSealedListing(s.db, "acme", ["acme-e0001"], log);
    expect(read).toEqual({ readable: false });
    expect(errors.join("\n")).toContain("sealed-listing-error");
    expect(String(await sealedSection(VIEWER, read))).toContain("could not be read");
  });
});

describe("bulk and move refuse an entity listed under sealed-subject", () => {
  it("in a sealed scope only (C1), until a person confirms the name singly", async () => {
    const s = await setup();
    const id = createEntity(s.deps, { type: "organisation", name: "Vertrieb Nord", parent_id: s.root }).entity.id;
    for (const n of [1, 2, 3]) createEntity(s.deps, { type: "department", name: `Team ${String(n)}`, parent_id: id });
    const place = createEntity(s.deps, { type: "department", name: "Zielbereich", parent_id: s.root }).entity.id;
    expect(confirmSingly(s, place).ok).toBe(true);
    await seal(s, id);
    const ref = current(s, id);
    expect(listing(s, [id])).toMatchObject({ readable: true, held: new Set([id]) });
    expect(bulkConfirm(s.db, [target(ref)], s.sealed)).toMatchObject({ ok: false, error: { code: "name-unconfirmed", status: 409, current: ref } });
    expect(bulkConfirm(s.db, [target(ref)], s.plain).ok, "outside a sealed scope as before").toBe(true);
    const request = intakeMove(s.deps, { id, parent_id: place, reason: "Umzug" }, s.intake).request?.id;
    if (request === undefined) throw new Error("move not held");
    expect(decideMoveRequest(s.db, request, { verdict: "apply", subtree_size: 4 }, s.sealed)).toMatchObject({ ok: false, error: { code: "name-unconfirmed" } });
    expect(confirmSingly(s, id).ok).toBe(true);
    expect(listed(s, id)).toBe(false);
    expect(decideMoveRequest(s.db, request, { verdict: "apply", subtree_size: 4 }, s.sealed).ok).toBe(true);
  });
});
