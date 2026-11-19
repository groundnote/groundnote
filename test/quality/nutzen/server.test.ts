import { chmodSync, copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import { jsonLogger } from "../../../src/log.js";
import { evalUse, MAX_SERVER_CASES, type UseServerDeps } from "../../../src/quality/nutzen/server.js";
import { validConfig } from "../../support/config.js";
import { closeStores, NOW, openStores, tempDir } from "../../support/db.js";

const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";
const SECRET = "gu-fixture-snapshot-detail-that-must-not-reach-a-log";

function evalDirWithCases(count = 1): string {
  const dir = tempDir("groundnote-nutzen-server-");
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "nutzen", "acme"), { recursive: true, mode: 0o700 });
  chmodSync(join(dir, "nutzen"), 0o700);
  const cases = {
    version: 1,
    scope: "acme",
    cases: Array.from({ length: count }, (_, i) => ({ id: `gu-fixture-server-q${String(i)}`, art: "question", text: "Was gilt bei Haken?", expected: [{ quote: QUOTE, source: { id: "mail:<gu-fixture@example.org>" } }] })),
  };
  writeFileSync(join(dir, "nutzen", "acme", "cases.json"), JSON.stringify(cases), { mode: 0o600 });
  return dir;
}

describe("evalUse, stage 2 of the use watch (SCHNITT §4)", () => {
  it("a failed run ends run-failed, removes its snapshot directory and logs the class name only", async () => {
    const dataDir = tempDir("groundnote-nutzen-data-");
    const lines: string[] = [];
    const deps: UseServerDeps = {
      config: parseConfig(validConfig()),
      evalDir: evalDirWithCases(),
      dataDir,
      snapshot: (_source, target) => {
        writeFileSync(target, "half a copy");
        return Promise.reject(new RangeError(SECRET));
      },
      scopeFile: (scope) => join(dataDir, "scopes", `${scope}.sqlite`),
      scopes: ["acme"],
      b: null,
      now: () => NOW,
      log: jsonLogger((line) => lines.push(line)),
    };
    const reports = await evalUse(deps);
    expect(reports).toEqual([expect.objectContaining({ scope: "acme", error: "run-failed", cases: { question: 0, mail: 0, negative: 0 } })]);
    const none = { numerator: 0, denominator: 0 };
    expect(reports[0]?.reported).toMatchObject({ default_top1: none, default_confirmed_share: none, unconfirmed_off_target: none });
    expect(readdirSync(dataDir)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("use-watch-failed");
    expect(lines[0]).toContain("RangeError");
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(JSON.stringify(reports)).not.toContain("gu-fixture");
  });

  /** A created, empty scope file `acme`, closed, and deps that snapshot it by a copy. */
  function realDeps(evalDir: string, extra: Partial<UseServerDeps> = {}): UseServerDeps & { dataDir: string } {
    const source = tempDir("groundnote-nutzen-src-");
    const stores = openStores(source);
    stores.scopes.create("acme");
    closeStores(stores);
    const dataDir = tempDir("groundnote-nutzen-data-");
    return {
      config: parseConfig(validConfig()),
      evalDir,
      dataDir,
      snapshot: (_from, target) => {
        copyFileSync(join(source, "scopes", "acme.sqlite"), target);
        return Promise.resolve();
      },
      scopeFile: (scope) => join(source, "scopes", `${scope}.sqlite`),
      scopes: ["acme"],
      b: null,
      now: () => NOW,
      log: jsonLogger(() => undefined),
      ...extra,
    };
  }

  it("ends a scope time-budget between cases once the budget is spent, and removes the snapshot", async () => {
    let clock = 0;
    const deps = realDeps(evalDirWithCases(5), { budgetMs: 2, monotonic: () => clock++ });
    const reports = await evalUse(deps);
    expect(reports).toEqual([expect.objectContaining({ scope: "acme", error: "time-budget" })]);
    expect(readdirSync(deps.dataDir)).toEqual([]);
    const fresh = await evalUse(realDeps(evalDirWithCases(5)));
    expect(fresh[0]).toMatchObject({ error: null, cases: { question: 5 } });
  });

  it("refuses more than MAX_SERVER_CASES cases with too-many-cases, without a snapshot", async () => {
    const deps = realDeps(evalDirWithCases(MAX_SERVER_CASES + 1), {
      snapshot: () => Promise.reject(new Error("no snapshot for a refused scope")),
    });
    expect(await evalUse(deps)).toEqual([expect.objectContaining({ scope: "acme", error: "too-many-cases" })]);
  });
});
