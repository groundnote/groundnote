import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ApprovalConfig } from "../../src/config/approval.js";
import { SealedConfig } from "../../src/config/sealed.js";
import { pendingVersions } from "../../src/graph/read.js";
import { encryptToRecipients } from "../../src/keys/age.js";
import { jsonLogger } from "../../src/log.js";
import { commitSeal, prepareSeal } from "../../src/sealed/store.js";
import { intakeUpdate } from "../../src/structure/policy/intake.js";
import { closeStores } from "../support/db.js";
import { chainKeys, pinEpoch, strictSet, type ChainKeys } from "../support/sealed-chain.js";
import { graphFixture, seedEntity, type GraphFixture } from "../graph/support.js";

// An agent's rename of a sealed subject waits for a person in every mode (architecture.md §16.4, §16.13 3b). Invented data.

const NOW = new Date("2026-11-10T10:01:00Z");
const CONFIG = SealedConfig.parse({ scopes: { acme: { tier: "strict" } }, kinds: { "tax-id": { form: "value" } } });

let keys: ChainKeys;
beforeAll(async () => {
  keys = await chainKeys();
});

const fixtures: GraphFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) closeStores(f.stores);
});

async function setup(sealed: boolean): Promise<GraphFixture & { person: string }> {
  const f = graphFixture();
  fixtures.push(f);
  const root = seedEntity(f.db, { name: "Stammhaus", type: "organisation", status: "active" });
  const person = seedEntity(f.db, { name: "Erika Beispiel", type: "person", status: "active", parent: root });
  if (!sealed) return { ...f, person };
  await pinEpoch(f.db, keys, strictSet(keys, 1));
  const ctx = { scope: "acme", scopeTier: "strict" as const, config: CONFIG };
  const prepared = await prepareSeal(f.db, ctx, { kind: "tax-id", subject: { type: "entity", ref: `entity/${person}` }, content: { form: "value", value: "ERFUNDEN-0815" }, origin: "person", createdBy: "person:7" }, { encrypt: encryptToRecipients });
  if (!prepared.ok) throw new Error(prepared.code);
  expect(commitSeal(f.db, ctx, prepared.prepared, NOW).ok).toBe(true);
  return { ...f, person };
}

function rename(f: GraphFixture & { person: string }, mode: "autonomous" | "classified" | "manual") {
  return intakeUpdate(f.deps, { id: f.person, name: "Erika Muster", reason: "neuer Name aus der Mail", force: false }, { approval: ApprovalConfig.parse({ mode }), log: jsonLogger(() => undefined) });
}

function exceptionsOf(f: GraphFixture): string[] {
  const row = f.db.prepare("SELECT exceptions FROM structure_classification ORDER BY id DESC LIMIT 1").get() as { exceptions: string } | undefined;
  return row === undefined ? [] : (JSON.parse(row.exceptions) as string[]);
}

describe("sealed-subject", () => {
  it("an unsealed person's rename is adopted in mode A, so the exception is what holds it", async () => {
    const f = await setup(false);
    expect(rename(f, "autonomous").adoption).toBe("auto");
  });

  for (const mode of ["autonomous", "classified", "manual"] as const) {
    it(`holds a rename of a sealed subject in mode ${mode}, reads review outward and is never adopted`, async () => {
      const f = await setup(true);
      const result = rename(f, mode);
      expect(result.adoption).toBe("review");
      expect(result.reasons).toContain("review");
      expect(result.reasons).not.toContain("sealed-subject");
      expect(exceptionsOf(f)).toContain("sealed-subject");
      expect(pendingVersions(f.db, f.person).length).toBe(1);
      expect(f.db.prepare("SELECT count(*) AS n FROM structure_adoption").get()).toEqual({ n: 0 });
    });
  }
});
