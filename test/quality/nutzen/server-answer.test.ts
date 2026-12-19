import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import { jsonLogger } from "../../../src/log.js";
import type { UseNumbers } from "../../../src/quality/nutzen/measure.js";
import { evalUse } from "../../../src/quality/nutzen/server.js";
import { validConfig } from "../../support/config.js";
import { closeStores, NOW, openStores, tempDir } from "../../support/db.js";

const f = (numerator: number, denominator: number) => ({ numerator, denominator });
const REF = "rule/acme-gu-fixture-unconfirmed-head";

// Every number differs, so a field answered from the wrong source fails the test (review R7, groundnote#353).
const NUMBERS: UseNumbers = {
  cases: { question: 3, mail: 2, negative: 1 },
  metrics: { top1: f(1, 5), top5: f(2, 5), quote_fidelity: f(7, 9), false_hits: f(0, 1), default_top1: f(3, 5), default_top5: f(4, 5) },
  by_art: { question: { top1: f(1, 3), top5: f(2, 3) }, mail: { top1: f(0, 2), top5: f(1, 2) } },
  reachable: f(4, 5),
  reported: {
    recall_at_5: f(5, 6),
    default_confirmed_share: f(6, 11),
    unconfirmed_off_target: f(2, 7),
    wrong_top1_message: f(1, 2),
    fidelity_source_unknown: 8,
    stage_b_ran: 0,
    vectors_missing: 0,
  },
  top5_hits: ["gu-fixture-hit"],
  ranked: { "gu-fixture-hit": [REF] },
  ranked_default: { "gu-fixture-hit": [REF] },
  unconfirmed_refs: [REF],
  proactive: {},
  proactive_abstained: [],
  groups: {
    first: { question: { confirmed: 1, unconfirmed_marked: 0, unconfirmed_unmarked: 0 }, mail: { confirmed: 0, unconfirmed_marked: 0, unconfirmed_unmarked: 0 } },
    negative: { with_head: 0, scored_head: 0, abstained: 0, below_reranker_threshold: 0, coverage: { covered: 0, partial: 0, none: 0 } },
  },
};

vi.mock("../../../src/quality/nutzen/measure.js", async (original) => ({
  ...(await original<object>()),
  measureUse: () => Promise.resolve({ ok: true, numbers: NUMBERS }),
}));

function evalDir(): string {
  const dir = tempDir("groundnote-nutzen-answer-");
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "nutzen", "acme"), { recursive: true, mode: 0o700 });
  chmodSync(join(dir, "nutzen"), 0o700);
  const cases = { version: 1, scope: "acme", cases: [{ id: "gu-fixture-answer-q", art: "question", text: "Was gilt bei Haken?", expected: [{ quote: "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen", source: { id: "mail:<gu-fixture@example.org>" } }] }] };
  writeFileSync(join(dir, "nutzen", "acme", "cases.json"), JSON.stringify(cases), { mode: 0o600 });
  return dir;
}

describe("evalUse answer (SCHNITT §4, V5)", () => {
  it("answers each number of the default request from its own source, without refs or case ids", async () => {
    const source = tempDir("groundnote-nutzen-answer-src-");
    const stores = openStores(source);
    stores.scopes.create("acme");
    closeStores(stores);
    const [report] = await evalUse({
      config: parseConfig(validConfig()),
      evalDir: evalDir(),
      dataDir: tempDir("groundnote-nutzen-answer-data-"),
      snapshot: (_from, target) => {
        copyFileSync(join(source, "scopes", "acme.sqlite"), target);
        return Promise.resolve();
      },
      scopeFile: (scope) => join(source, "scopes", `${scope}.sqlite`),
      scopes: ["acme"],
      b: null,
      now: () => NOW,
      log: jsonLogger(() => undefined),
    });
    expect(report).toMatchObject({
      scope: "acme",
      error: null,
      cases: { question: 3, mail: 2, negative: 1 },
      metrics: { top1: f(1, 5), top5: f(2, 5), quote_fidelity: f(7, 9), false_hits: f(0, 1) },
      reported: {
        reachable: f(4, 5),
        recall_at_5: f(5, 6),
        default_top5: f(4, 5),
        default_top1: f(3, 5),
        default_confirmed_share: f(6, 11),
        unconfirmed_off_target: f(2, 7),
        wrong_top1_message: f(1, 2),
        fidelity_source_unknown: 8,
      },
    });
    expect(Object.keys(report?.metrics ?? {}).sort()).toEqual(["false_hits", "quote_fidelity", "top1", "top5"]);
    const text = JSON.stringify(report);
    for (const leak of [REF, "gu-fixture"]) expect(text).not.toContain(leak);
  });
});
