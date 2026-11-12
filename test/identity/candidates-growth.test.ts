import { afterEach, describe, expect, it } from "vitest";
import { IdentityConfig } from "../../src/config/memory/identity.js";
import { mergeCandidates } from "../../src/identity/candidates.js";
import { seedEntity } from "../graph/support.js";
import { closeIdentityFixtures, identityWorld } from "../memory/identity/support.js";
import { insert, jamieSource, ruleRow, version } from "../support/db.js";
import { cpuClock } from "../support/work-counters.js";

/*
 * The CPU time of the merge clusters (D382) against the statements that name one entity. The cost sits partly in
 * SQLite and JSON.parse, which no call counter reaches, so this file is timed and runs in the `timed` project after
 * the other files, one at a time (vitest.config.ts).
 */

afterEach(closeIdentityFixtures);

describe("merge clusters (D382)", () => {
  it("grows linearly with the statements that name one entity, which incoming proposals can fill", () => {
    const cpu = (n: number): number => {
      const db = identityWorld().open("acme");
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
      expect(mergeCandidates(db, IdentityConfig.parse({}))[0]?.members[0]?.statements).toBe(n);
      return clock();
    };
    cpu(500);
    const [small, large] = [cpu(2000), cpu(8000)];
    expect(large / Math.max(small, 1)).toBeLessThan(9);
  });
});
