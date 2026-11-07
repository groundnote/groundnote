import { afterEach, describe, expect, it } from "vitest";
import { adopt } from "../../../src/decision/policy/adopt.js";
import { insertClassification } from "../../../src/decision/policy/intake.js";
import { RULESET } from "../../../src/decision/policy/ruleset.js";
import { resolveOptions } from "../../../src/search/lexical/options.js";
import { intakeLink } from "../../../src/structure/policy/intake.js";
import { insert, jamieSource, NOW, ruleRow, version } from "../../support/db.js";
import { closeIdentityFixtures, identityWorld, seedAt } from "../identity/support.js";
import { testMemory } from "../../http/fixture.js";
import { parseConfig } from "../../../src/config/file.js";
import { validConfig } from "../../support/config.js";

afterEach(closeIdentityFixtures);

const RULE = "acme-0001";

/** A proposed rule and a link from it to a confirmed entity: the link waits for its rule end (end-unconfirmed). */
function setup() {
  const w = identityWorld();
  const db = w.open("acme");
  insert(db, "source", jamieSource());
  insert(db, "rule", ruleRow(1));
  insert(db, "rule_version", version({ rule_id: RULE, statement: "Lieferzeit immer vorher erfragen." }));
  const entity = seedAt(db, "entity/acme-e0001", "Einkauf", "department");
  const answer = intakeLink({ ...w.f.deps, db }, { from_ref: `rule/${RULE}`, to_ref: `entity/${entity}`, type: "concerns", confidence: 0.9, reason: "the rule is about it" }, { approval: w.person.approval, log: w.person.log });
  expect(answer.reasons).toEqual(["end-unconfirmed"]);
  const config = parseConfig({ ...validConfig(), approval: { mode: "autonomous" } });
  const memory = testMemory({ config, ops: w.f.stores.ops, scopes: w.f.stores.scopes, feederSecrets: new Map(), env: {}, now: () => NOW, log: w.person.log });
  const adopted = () => db.prepare("SELECT count(*) AS n FROM structure_adoption WHERE target = ?").get(`link/${answer.link.id ?? ""}`) as { n: number };
  return { db, adopted, memory };
}

describe("a link waiting for its rule end, when the policy adopts the rule (identity open point, D309)", () => {
  it("is adopted together with the rule: the policy's confirm releases it like a person's", () => {
    const s = setup();
    const id = insertClassification(
      s.db,
      RULE,
      1,
      { ruleset: RULESET, classes: [], exceptions: [], patterns: [], detector: [], sender: "internal", senderBasis: "sender-jamie-internal", error: null },
      { outcome: "auto", reasons: [], basis: "mode-autonomous", mode: "autonomous" },
      NOW,
    );
    adopt(s.db, RULE, { id, ruleset: RULESET, mode: "autonomous" }, { now: NOW, lexical: resolveOptions({}), release: s.memory.release });
    expect(s.adopted().n).toBe(1);
  });
});
