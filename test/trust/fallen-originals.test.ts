import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/connection.js";
import { heldByBound } from "../../src/decision/policy/duplicate-original.js";
import { FALLEN_PAGE, fallenOriginals, REJECTED_SHOWN, rejectedBehindFallen } from "../../src/trust/standing-discard.js";
import { closeStores, NOW, openStores, tempDir, type Stores } from "../support/db.js";
import { attest, file, journal, LINES, reject, seed } from "../support/standing-discard.js";

// The fallen originals on the approval page and in the ops count (D480, S5, P-10771): one page of fixed size, a capped
// count, and per original lookups by key only, so a large journal costs neither originals times rejections nor an
// unbounded page. Statements are invented.

const opened: Stores[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) closeStores(s);
});

const ORIGINALS = FALLEN_PAGE + 2;
const CROWDED = REJECTED_SHOWN + 1;

/** `ORIGINALS` fallen originals, one rejection behind each and `CROWDED` behind the first; every original rejected by a person. */
function fallenScope(): { db: Db; originals: string[] } {
  const stores = openStores(tempDir());
  opened.push(stores);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  seed(db);
  const policy = attest(db, "duplicate");
  const reason = `discard-policy:standing-${String(policy)}:duplicate`;
  const originals = Array.from({ length: ORIGINALS }, (_, i) => file(db, `Die Schrauben Nr. ${String(i)} kommen aus dem Lager Nord.`, "rule", LINES[0]));
  originals.forEach((original, i) => {
    for (let n = 0; n < (i === 0 ? CROWDED : 1); n += 1) {
      const duplicate = file(db, `Die Schrauben Nr. ${String(i)} kommen wohl aus dem Lager Nord, Fassung ${String(n)}.`, "rule", LINES[0]);
      journal(db, reject(db, duplicate, reason), policy, "duplicate", duplicate, original);
    }
  });
  for (const original of originals) reject(db, original, "doch nicht");
  return { db, originals };
}

/** The query plan of every statement `read` prepares, each parameter bound to a placeholder value. */
function plansOf(db: Db, read: () => unknown): string[][] {
  const prepare = vi.spyOn(db, "prepare");
  read();
  const sqls = prepare.mock.calls.map(([sql]) => sql);
  prepare.mockRestore();
  return sqls.map((sql) => {
    const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => "x");
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((row) => row.detail);
  });
}

describe("fallen originals, paged and counted (P-10771)", () => {
  it("shows a fixed page, counts all of them and names the first rules behind each", () => {
    const { db, originals } = fallenScope();
    const first = fallenOriginals(db);
    expect(first.total).toBe(ORIGINALS);
    expect(first.capped).toBe(false);
    expect(first.fallen.map((f) => f.original)).toEqual(originals.slice(0, FALLEN_PAGE));
    expect(first.fallen[0]?.behind).toBe(CROWDED);
    expect(first.fallen[0]?.rejected).toHaveLength(REJECTED_SHOWN);
    expect(first.fallen[1]).toMatchObject({ behind: 1, rejected: [expect.any(String)] });
    expect(fallenOriginals(db, 2).fallen.map((f) => f.original)).toEqual(originals.slice(FALLEN_PAGE));
    expect(fallenOriginals(db, 3)).toEqual({ fallen: [], total: ORIGINALS, capped: false });
    expect(rejectedBehindFallen(db)).toBe(CROWDED + ORIGINALS - 1);
  });

  it("reads the journal by its indexes only, never the whole table per original", () => {
    const { db } = fallenScope();
    const plans = [...plansOf(db, () => fallenOriginals(db, 2)), ...plansOf(db, () => rejectedBehindFallen(db))];
    const walk = plans.find((plan) => plan.some((d) => d.includes("standing_discard_rejection_rule")));
    expect(walk).toEqual([expect.stringMatching(/^SEARCH standing_discard_rejection USING INDEX standing_discard_rejection_rule \(rule_id=\?\)$/)]);
    for (const plan of plans) expect(plan.filter((d) => /^SCAN standing_discard_rejection\b/.test(d) && !d.includes("USING COVERING INDEX"))).toEqual([]);
  });

  it("counts held_by_bound in one pass over the key index, then by key only", () => {
    const { db } = fallenScope();
    const [plan = []] = plansOf(db, () => heldByBound(db, "Europe/Berlin", NOW));
    expect(plan.filter((d) => d.startsWith("SCAN "))).toEqual(["SCAN k USING COVERING INDEX statement_key_hash"]);
    expect(plan[0]).toBe("SEARCH k USING COVERING INDEX statement_key_hash (key_hash=?)");
  });
});
