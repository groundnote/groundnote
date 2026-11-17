import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../../src/config/file.js";
import { jsonLogger } from "../../../src/log.js";
import { evalUse, type UseServerDeps } from "../../../src/quality/nutzen/server.js";
import { validConfig } from "../../support/config.js";
import { NOW, tempDir } from "../../support/db.js";

const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";
const SECRET = "gu-fixture-snapshot-detail-that-must-not-reach-a-log";

function evalDirWithCases(): string {
  const dir = tempDir("groundnote-nutzen-server-");
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "nutzen", "acme"), { recursive: true, mode: 0o700 });
  chmodSync(join(dir, "nutzen"), 0o700);
  const cases = { version: 1, scope: "acme", cases: [{ id: "gu-fixture-server-q", art: "question", text: "Was gilt bei Haken?", expected: [{ quote: QUOTE, source: { id: "mail:<gu-fixture@example.org>" } }] }] };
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
    expect(readdirSync(dataDir)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("use-watch-failed");
    expect(lines[0]).toContain("RangeError");
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(JSON.stringify(reports)).not.toContain("gu-fixture");
  });
});
