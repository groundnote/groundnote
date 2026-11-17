import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type RunDeps } from "../../../eval/nutzen/run.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import type { EmbedderHandle } from "../../../src/search/semantic/embedder.js";
import { closeStores, NOW, openStores, tempDir } from "../../support/db.js";
import { addRule } from "../../search/support.js";
import { FAKE_SPEC, FakeEmbedder, fakeHandle } from "../../search/semantic/fake-embedder.js";

const MAIL = "mail:<gu-fixture-run@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";
const QUESTION = "Was müssen wir bei schwarzen Haken vorher abfragen?";
const NEGATIVE = "Wer plant die Urlaubsvertretung im August?";

/** A closed scope file `acme` with one mail and one confirmed statement from it. */
function sourceFile(): string {
  const dataDir = tempDir("groundnote-nutzen-src-");
  const stores = openStores(dataDir);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "mail", id: MAIL, title: "Haken", occurred_at: "2026-03-12T09:00:00Z", sender: "einkauf@example.org", thread: null, link: null },
    text: `Hallo,\n\n${QUOTE}.\n\nGruß`,
    attachments: [],
  });
  const stored = storeSource(db, request, { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  addRule(db, { status: "confirmed", statement: "Ask for the delivery time of black hooks first.", keywords: ["haken", "lieferzeit"], sourceId: MAIL, quote: QUOTE, timestampS: null });
  closeStores(stores);
  return join(dataDir, "scopes", "acme.sqlite");
}

function evalDir(): string {
  const dir = tempDir("groundnote-nutzen-eval-");
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "nutzen", "acme"), { recursive: true, mode: 0o700 });
  chmodSync(join(dir, "nutzen"), 0o700);
  const cases = {
    version: 1,
    scope: "acme",
    cases: [
      { id: "gu-fixture-question", art: "question", text: QUESTION, expected: [{ quote: QUOTE, source: { id: MAIL, title: "Haken" } }] },
      { id: "gu-fixture-negative", art: "mail", text: NEGATIVE, expected: [] },
    ],
  };
  writeFileSync(join(dir, "nutzen", "acme", "cases.json"), JSON.stringify(cases), { mode: 0o600 });
  return dir;
}

interface World {
  deps: RunDeps;
  out: string[];
  err: string[];
  dir: string;
  runDirModes: number[];
}

function world(handle: () => EmbedderHandle = () => fakeHandle(new FakeEmbedder(FAKE_SPEC))): World {
  const dir = evalDir();
  const out: string[] = [];
  const err: string[] = [];
  const runDirModes: number[] = [];
  const deps: RunDeps = {
    evalDir: dir,
    modelDir: join(dir, "models"),
    now: () => new Date("2026-11-17T06:00:00.000Z"),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    commit: () => ({ commit: "0".repeat(40), dirty: false }),
    handleOf: () => {
      for (const name of runDirs(dir)) runDirModes.push(statSync(join(dir, "nutzen", name)).mode & 0o777);
      return handle();
    },
  };
  return { deps, out, err, dir, runDirModes };
}

const runDirs = (dir: string): string[] => readdirSync(join(dir, "nutzen")).filter((name) => name.startsWith(".run-"));
const mode = (path: string): number => statSync(path).mode & 0o777;
const history = (dir: string): string => readFileSync(join(dir, "nutzen", "verlauf.jsonl"), "utf8");

let writes: string[];
beforeEach(() => {
  writes = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("pnpm eval:nutzen (SCHNITT §3.1)", () => {
  it("freeze copies the file 600 and writes nothing next to the source", async () => {
    const source = sourceFile();
    const before = readdirSync(join(source, "..")).sort();
    const w = world();
    expect(await main(["--", "freeze", "--scope", "acme", "--from", source], w.deps)).toBe(0);
    expect(readdirSync(join(source, "..")).sort()).toEqual(before);
    expect(mode(join(w.dir, "nutzen", "acme", "frozen.sqlite"))).toBe(0o600);
    expect(mode(join(w.dir, "nutzen", "acme", "frozen.json"))).toBe(0o600);
    expect(readdirSync(join(w.dir, "nutzen", "acme")).sort()).toEqual(["cases.json", "frozen.json", "frozen.sqlite"]);
    expect(w.out).toEqual([expect.stringMatching(/^acme frozen bytes=\d+ schema_version=\d+$/)]);
  });

  it("freeze refuses a source with WAL content and a file of another scope", async () => {
    const source = sourceFile();
    const w = world();
    writeFileSync(`${source}-wal`, "x");
    expect(await main(["freeze", "--scope", "acme", "--from", source], w.deps)).toBe(69);
    expect(w.err).toEqual([expect.stringMatching(/^- error=wal-pending /)]);
    writeFileSync(`${source}-wal`, "");
    mkdirSync(join(w.dir, "nutzen", "beta"), { mode: 0o700 });
    expect(await main(["freeze", "--scope", "beta", "--from", source], w.deps)).toBe(69);
    expect(w.err[1]).toMatch(/^- error=scope-mismatch /);
    expect(existsSync(join(w.dir, "nutzen", "beta", "frozen.sqlite"))).toBe(false);
  });

  it("run measures, appends one line, ends no-baseline (2) until a baseline is set, then ok (0)", async () => {
    const w = world();
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(w.out[1]).toMatch(/^acme verdict=no-baseline cases\.question=1 cases\.mail=0 cases\.negative=1 top1=1\/1 top5=1\/1 quote_fidelity=\d+\/\d+ false_hits=\d\/1 /);
    expect(mode(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(0o600);
    expect(w.runDirModes).toEqual([0o700]);
    expect(runDirs(w.dir)).toEqual([]);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    expect(mode(join(w.dir, "nutzen", "acme", "baseline.json"))).toBe(0o600);
    expect(await main(["run", "--scope", "acme"], w.deps)).toBe(0);
    expect(w.out[3]).toMatch(/^acme verdict=ok /);
    expect(history(w.dir).trim().split("\n").map((line) => (JSON.parse(line) as { verdict: string }).verdict)).toEqual(["no-baseline", "ok"]);
    expect(runDirs(w.dir)).toEqual([]);
  });

  it("no case text, quote, source id or ref reaches stdout, stderr or the history", async () => {
    const w = world();
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    const seen = [...w.out, ...w.err, ...writes, history(w.dir)].join("\n");
    for (const secret of [QUOTE, QUESTION, NEGATIVE, MAIL, "gu-fixture-run", "Haken", "rule/acme-", "acme-0001"]) expect(seen).not.toContain(secret);
    expect(writes).toEqual([]);
  });

  it("removes the run directory after a throw, and stale run directories before a run", async () => {
    const w = world(() => fakeHandle({ ok: false, reason: "model-missing", detail: "no model" }));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const stale = join(w.dir, "nutzen", ".run-stale1");
    mkdirSync(stale, { mode: 0o700 });
    const old = new Date(w.deps.now().getTime() - 13 * 3_600_000);
    utimesSync(stale, old, old);
    const fresh = join(w.dir, "nutzen", ".run-fresh1");
    mkdirSync(fresh, { mode: 0o700 });
    expect(await main(["run"], w.deps)).toBe(69);
    expect(w.err).toEqual([expect.stringMatching(/^acme error=model-missing /)]);
    expect(runDirs(w.dir)).toEqual([".run-fresh1"]);
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
  });

  it("a case file that does not parse ends with 65 and names a path only; usage errors end with 64", async () => {
    const w = world();
    writeFileSync(join(w.dir, "nutzen", "acme", "cases.json"), JSON.stringify({ version: 1, scope: "acme", cases: [{ id: "gu-fixture-x", art: "question", text: QUESTION, expected: [{ quote: "zu kurz", source: { id: MAIL } }] }] }));
    expect(await main(["run"], w.deps)).toBe(65);
    expect(w.err).toEqual(["acme error=use-set-invalid nutzen/acme/cases.json: cases.0.expected.0.quote"]);
    expect(await main(["bogus"], w.deps)).toBe(64);
    expect(await main(["run", "--scope", "Not A Scope"], w.deps)).toBe(64);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(64);
  });
});
