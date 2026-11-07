import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeExtractionProbe } from "../../../src/contracts/fakes/index.js";
import type { Db } from "../../../src/db/connection.js";
import { EvalSetError } from "../../../src/quality/eval-set.js";
import { runNight } from "../../../src/quality/night.js";
import { NOW } from "../../support/db.js";
import { captureCase, evalDir, gateDb, nightDeps, QUOTE, searchCases, StubSearch, suites, writeSet, facts } from "./support.js";

const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function setup() {
  const dir = evalDir();
  writeSet(dir, "acme", { capture: [captureCase], search: searchCases });
  const { db, gate } = gateDb();
  open.push(db);
  return { dir, db, gate };
}

describe("the nightly quality run (docs/memory.md §10)", () => {
  it("turns red with a worsened extractor, sets quality-gate, and a green run lifts it with no other step", async () => {
    const { dir, db, gate } = setup();
    const worse = await runNight(nightDeps(dir, gate, () => Promise.resolve(suites({ probe: new FakeExtractionProbe([]) }))));
    expect(worse.map((r) => r.outcome)).toEqual(["red"]);
    expect(worse[0]?.metrics.find((m) => m.metric === "capture_recall_commitments")).toMatchObject({ status: "red", numerator: 0, denominator: 1, kinds: ["commitment"] });
    expect([gate.isBlocked("acme", "commitment"), gate.adoptionPaused("acme"), gate.red("acme")]).toEqual([true, true, ["capture_recall_commitments"]]);

    const good = await runNight(nightDeps(dir, gate, () => Promise.resolve(suites())));
    expect(good.map((r) => r.outcome)).toEqual(["green"]);
    expect([gate.isBlocked("acme", "commitment"), gate.adoptionPaused("acme"), gate.red("acme")]).toEqual([false, false, []]);
    expect(gate.greenFor("acme", "a".repeat(64))).toBe(true);

    const stored = JSON.stringify(db.prepare("SELECT * FROM quality_run").all()) + JSON.stringify(db.prepare("SELECT * FROM quality_metric").all());
    expect(stored).not.toContain("Preisliste");
    expect(stored).not.toContain("gq-fixture");
  });

  it("measures on a copy that is gone afterwards, and reports no case text", async () => {
    const { dir, gate } = setup();
    let seen = "";
    const deps = nightDeps(dir, gate, (_scope, copy) => {
      seen = copy;
      expect(existsSync(copy)).toBe(true);
      return Promise.resolve(suites());
    });
    const reports = await runNight(deps);
    expect(seen).not.toBe(deps.scopeFile("acme"));
    expect(existsSync(seen)).toBe(false);
    expect(readdirSync(deps.workDir)).toEqual([]);
    expect(JSON.stringify(reports)).not.toContain(QUOTE);
    expect(reports[0]?.autonomy).toMatchObject({ package: "quality", proposals: 0, rate: null });
  });

  it("removes a copy a killed run left behind before it measures", async () => {
    const { dir, gate } = setup();
    const deps = nightDeps(dir, gate, () => Promise.resolve(suites()));
    const left = join(deps.workDir, ".eval-left");
    const running = join(deps.workDir, ".eval-running");
    for (const dir of [left, running]) mkdirSync(dir);
    writeFileSync(join(left, "acme.sqlite"), "plaintext");
    const old = new Date(NOW.getTime() - 13 * 3_600_000);
    utimesSync(left, old, old);
    utimesSync(running, NOW, NOW);
    writeFileSync(join(deps.workDir, "other"), "kept");
    await runNight(deps);
    expect(readdirSync(deps.workDir).sort()).toEqual([".eval-running", "other"]);
  });

  it("is incomplete, not green, when a hard metric had no cases", async () => {
    const dir = evalDir();
    writeSet(dir, "acme", { search: searchCases });
    const { db, gate } = gateDb();
    open.push(db);
    const [report] = await runNight(nightDeps(dir, gate, () => Promise.resolve(suites())));
    expect(report?.outcome).toBe("incomplete");
    expect(gate.greenFor("acme", "a".repeat(64))).toBe(false);
  });

  it("moves no gate when a port fails, and records the run as incomplete", async () => {
    const { dir, gate } = setup();
    await runNight(nightDeps(dir, gate, () => Promise.resolve(suites({ probe: new FakeExtractionProbe([]) }))));
    const failing = suites({ search: { search: () => Promise.reject(new Error("Bernd sagt: Preisliste")) } });
    const [report] = await runNight(nightDeps(dir, gate, () => Promise.resolve(failing)));
    expect(report).toMatchObject({ outcome: "incomplete", error: "run-failed", cause: "Error", metrics: [] });
    expect(JSON.stringify(report)).not.toContain("Preisliste");
    expect(gate.isBlocked("acme", "commitment")).toBe(true);
    expect(gate.greenFor("acme", "a".repeat(64))).toBe(false);
  });

  it("concludes nothing from capture cases the extractor could not run", async () => {
    const { dir, gate } = setup();
    const budget = { extract: () => Promise.resolve({ outcome: { state: "budget" as const }, entries: [] }) };
    const [report] = await runNight(nightDeps(dir, gate, () => Promise.resolve(suites({ probe: budget }))));
    expect(report?.metrics.find((m) => m.metric === "capture_recall_commitments")?.status).toBe("unmeasured");
    expect(report?.outcome).toBe("incomplete");
  });

  it("counts a superseded hit apart from a forbidden one, and the hard limit holds every kind", async () => {
    const dir = evalDir();
    writeSet(dir, "acme", { search: [{ id: "gq-fixture-search-3", text: "Preis?", relevant: ["rule/acme-0001"], forbidden: ["rule/acme-0002", "rule/acme-0003"] }] });
    const { db, gate } = gateDb();
    open.push(db);
    const search = new StubSearch({ "Preis?": ["rule/acme-0001@2", "rule/acme-0002@1"] });
    const [report] = await runNight(nightDeps(dir, gate, () => Promise.resolve(suites({ search, facts: facts({ superseded: () => new Set(["rule/acme-0002"]) }) }))));
    expect(report?.metrics.find((m) => m.metric === "superseded_in_top_5")).toMatchObject({ status: "red", numerator: 1, denominator: 1 });
    expect(report?.reported?.forbidden_in_top_5).toEqual({ numerator: 0, denominator: 1 });
    expect(gate.adoptionPaused("acme")).toBe(true);
  });

  it("records an invalid eval set without its content and runs no suite", async () => {
    const dir = evalDir();
    writeSet(dir, "acme", { capture: [{ ...captureCase, expected: [{ kind: "commitment", quote: "kurz" }] }] });
    const { db, gate } = gateDb();
    open.push(db);
    const [report] = await runNight(nightDeps(dir, gate, () => Promise.reject(new Error("must not open"))));
    expect(report).toMatchObject({ outcome: "incomplete", error: "eval-set-invalid" });
  });

  it("refuses an eval directory others can read, and skips scopes the instance does not have", async () => {
    const { dir, gate } = setup();
    writeSet(dir, "zeta", { search: searchCases });
    expect((await runNight(nightDeps(dir, gate, () => Promise.resolve(suites())))).map((r) => r.scope)).toEqual(["acme"]);
    chmodSync(dir, 0o755);
    await expect(runNight(nightDeps(dir, gate, () => Promise.resolve(suites())))).rejects.toBeInstanceOf(EvalSetError);
    rmSync(join(dir, "zeta"), { recursive: true });
    expect(readFileSync(join(dir, "acme", "search.json"), "utf8")).toContain("gq-fixture-search-1");
  });
});
