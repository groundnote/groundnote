import { afterEach, describe, expect, it } from "vitest";
import { IdentityConfig } from "../../src/config/memory/identity.js";
import type { Db } from "../../src/db/connection.js";
import { mergeCandidates } from "../../src/identity/candidates.js";
import { seedEntity } from "../graph/support.js";
import { closeIdentityFixtures, identityWorld } from "../memory/identity/support.js";
import { insert, inserter, jamieSource, ruleRow, version } from "../support/db.js";
import { cpuClock } from "../support/work-counters.js";

/*
 * The CPU time of the merge clusters (D382) against the statements that name one entity. The cost sits partly in
 * SQLite and JSON.parse, which no call counter reaches, so this file is timed and runs in the `timed` project after
 * the other files, one at a time (vitest.config.ts).
 */

afterEach(closeIdentityFixtures);

const SMALL = 10_000;
const LARGE = 4 * SMALL;
const ROUNDS = 3;
const IDENTITY = IdentityConfig.parse({});

/**
 * With the cost of the same world without statements taken off, linear work grows by LARGE / SMALL = 4 and quadratic
 * work by 4² = 16. 8 is the geometric middle of the two. A quadratic part that costs q times the linear part at SMALL
 * gives (4 + 16q) / (1 + q), which passes 8 from q = 1/2 on: one as large as the linear part gives (4 + 16) / 2 = 10.
 * Above 2, the growing part is measured at all. One run each of 2000 and 8000 statements once came to 1.04, though
 * the world without statements costs only 0.2 ms: at a few ms a run, a collection or a JIT tier outweighed the growth.
 * What holds the ratio is the larger n, the cheapest of several rounds, and rounds taken in turns, so that a change of
 * the machine's load reaches all three worlds alike (as in test/support/linear.ts). Measured on its own (12.11.2026):
 * 0.2 ms without statements, 8.0–8.2 ms for 10 000, 36.2–37.5 ms for 40 000, a ratio of 4.50–4.82. With the Set of
 * a statement scanned before each add, as a list would be, the ratio came to 12.2.
 */
const MAX_RATIO = 8;
const MIN_RATIO = 2;

function world(n: number): Db {
  const db = identityWorld().open("acme");
  const target = seedEntity(db, { name: "Halle West", type: "object" });
  seedEntity(db, { name: "Halle West", type: "object" });
  insert(db, "source", jamieSource({ id: "jamie:many" }));
  const ruleOf = (seq: number) => version({ rule_id: `acme-${String(seq).padStart(4, "0")}`, kind: "fact", source_id: "jamie:many", details: JSON.stringify({ subject: `entity/${target}`, key: null, value: null }) });
  const rule = inserter(db, "rule", ruleRow(1));
  const ruleVersion = inserter(db, "rule_version", ruleOf(1));
  db.transaction(() => {
    for (let seq = 1; seq <= n; seq++) {
      rule(ruleRow(seq));
      ruleVersion(ruleOf(seq));
    }
  })();
  return db;
}

function cpuMs(db: Db, n: number): number {
  const clock = cpuClock();
  const statements = mergeCandidates(db, IDENTITY)[0]?.members[0]?.statements ?? 0;
  const ms = clock();
  expect(statements).toBe(n);
  return ms;
}

describe("merge clusters (D382)", () => {
  it("grows linearly with the statements that name one entity, which incoming proposals can fill", () => {
    const worlds = [world(0), world(SMALL), world(LARGE)] as const;
    const sizes = [0, SMALL, LARGE] as const;
    const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    // Round 0 warms the code up on all three worlds and is not counted.
    for (let round = 0; round <= ROUNDS; round++) {
      worlds.forEach((db, i) => {
        const ms = cpuMs(db, sizes[i] ?? 0);
        if (round > 0) best[i] = Math.min(best[i] ?? Number.POSITIVE_INFINITY, ms);
      });
    }
    const [fixed = 0, small = 0, large = 0] = best;
    const ratio = (large - fixed) / Math.max(small - fixed, 1);
    expect(ratio).toBeGreaterThan(MIN_RATIO);
    expect(ratio).toBeLessThan(MAX_RATIO);
  });
});
