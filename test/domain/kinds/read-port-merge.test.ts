import { afterEach, describe, expect, it } from "vitest";
import { KindsConfig } from "../../../src/config/memory/kinds.js";
import type { Db } from "../../../src/db/connection.js";
import { KindsEntryReadPort } from "../../../src/domain/kinds/read-port.js";
import { mergeEntities, splitEntity } from "../../../src/structure/merge.js";
import { insert, jamieSource, ruleRow, version } from "../../support/db.js";
import { closeIdentityFixtures, identityWorld, seedAt, type IdentityWorld } from "../../memory/identity/support.js";

/*
 * docs/memory.md §4: "Refs to the given-up entity keep resolving, with a pointer to the target." Entries name
 * entities in `details`, which a merge leaves as written (append-only); the reader resolves them through open merges.
 */

afterEach(closeIdentityFixtures);

const NOW = new Date("2026-11-08T12:00:00.000Z");
const KEEP = "acme-e0001";
const GIVEN_UP = "acme-e0002";
const SOURCE = "jamie:merge-read";

function world(): IdentityWorld & { db: Db } {
  const w = identityWorld();
  const db = w.open("acme");
  seedAt(db, `entity/${KEEP}`, "Spot Energy", "partner");
  seedAt(db, `entity/${GIVEN_UP}`, "Spot Energy", "partner");
  insert(db, "source", jamieSource({ id: SOURCE }));
  return { ...w, db };
}

/** A confirmed fact whose `subject` is `entity`. */
function fact(db: Db, seq: number, entity: string): string {
  const id = `acme-${String(seq).padStart(4, "0")}`;
  insert(db, "rule", ruleRow(seq));
  const base = { rule_id: id, kind: "fact", statement: "Spot Energy sends the order confirmation first.", source_id: SOURCE, relations: "[]", details: JSON.stringify({ subject: `entity/${entity}`, key: null, value: null }) };
  insert(db, "rule_version", version(base));
  insert(db, "rule_version", version({ ...base, version: 2, status: "confirmed", reason: "confirmed", changed_at: "2026-03-18T11:00:00Z" }));
  return id;
}

async function refsOf(db: Db, entity: string): Promise<string[]> {
  const port = new KindsEntryReadPort({ open: () => db, now: () => NOW, kinds: KindsConfig.parse({}), recheckAfterDays: 180 });
  const entries = await port.list({ scope: "acme", entity: `entity/${entity}`, includeProposed: false, limit: 50 });
  return entries.map((e) => e.line.ref).sort();
}

describe("entries across a merge (docs/memory.md §4)", () => {
  it("lists an entry whose details name the given-up entity on the target, and not after a split", async () => {
    const w = world();
    const own = fact(w.db, 1, KEEP);
    const moved = fact(w.db, 2, GIVEN_UP);
    expect(await refsOf(w.db, KEEP)).toEqual([`rule/${own}@2`]);

    const merged = mergeEntities(w.db, { from: GIVEN_UP, into: KEEP, reason: "the same partner twice" }, w.person);
    expect(merged.ok).toBe(true);
    expect(await refsOf(w.db, KEEP)).toEqual([`rule/${own}@2`, `rule/${moved}@2`]);

    const split = splitEntity(w.db, { from: GIVEN_UP, reason: "two partners after all" }, w.person);
    expect(split.ok ? null : split.error.code).toBeNull();
    expect(await refsOf(w.db, KEEP)).toEqual([`rule/${own}@2`]);
    expect(await refsOf(w.db, GIVEN_UP)).toEqual([`rule/${moved}@2`]);
  });
});
