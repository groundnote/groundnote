import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type RunDeps } from "../../../eval/nutzen/run.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import type { EmbedderHandle } from "../../../src/search/semantic/embedder.js";
import { closeStores, NOW, openStores, tempDir } from "../../support/db.js";
import { addClassification, addRule } from "../../search/support.js";
import { decide } from "../../../src/decision/decide.js";
import { DEFAULT_OPTIONS } from "../../../src/search/lexical/options.js";
import { DECIDE_STRUCTURE } from "../../memory/identity/support.js";
import { MODELS, type ModelSpec } from "../../../src/search/semantic/models.js";
import { FakeEmbedder, fakeHandle } from "../../search/semantic/fake-embedder.js";
import { KEY, modelIn, provider, type Sent } from "../jev-answers.js";

/** An allowed model with the fake's 16 dimensions: id and prefixes stay those of the table. */
const GRANITE: ModelSpec = { ...MODELS["granite-embedding-97m-multilingual-r2"], dims: 16 };
const AB = ["--stages", "ab", "--model", GRANITE.id];
const ABC = ["--stages", "abc", "--model", GRANITE.id, "--jev-model", "jev-1.16.0"];

const MAIL = "mail:<gu-fixture-run@example.org>";
const QUOTE = "Bei den schwarzen Haken bitte immer erst die Lieferzeit abfragen";
const QUESTION = "Was müssen wir bei schwarzen Haken vorher abfragen?";
const NEGATIVE = "Wer plant die Urlaubsvertretung im August?";

const PROPOSED_QUOTE = "Die schwarzen Haken kommen künftig immer aus dem Lager in Hamburg";

/** A closed scope file `acme` with one mail and one confirmed statement from it; with `proposal` also a classified proposal. */
function sourceFile(proposal = false): string {
  const dataDir = tempDir("groundnote-nutzen-src-");
  const stores = openStores(dataDir);
  stores.scopes.create("acme");
  const db = stores.scopes.open("acme");
  const request = SourceRequest.parse({
    scope: "acme",
    source: { kind: "mail", id: MAIL, title: "Haken", occurred_at: "2026-03-12T09:00:00Z", sender: "einkauf@example.org", thread: null, link: null },
    text: `Hallo,\n\n${QUOTE}.\n\n${PROPOSED_QUOTE}.\n\nGruß`,
    attachments: [],
  });
  const stored = storeSource(db, request, { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  addRule(db, { status: "confirmed", statement: "Ask for the delivery time of black hooks first.", keywords: ["haken", "lieferzeit"], sourceId: MAIL, quote: QUOTE, timestampS: null });
  if (proposal) {
    const id = addRule(db, { status: "proposed", statement: "Black hooks come from the warehouse in Hamburg.", keywords: ["haken", "lieferzeit"], sourceId: MAIL, quote: PROPOSED_QUOTE, timestampS: null });
    addClassification(db, id);
  }
  closeStores(stores);
  return join(dataDir, "scopes", "acme.sqlite");
}

/** A person rejects the proposal `acme-0002` in the closed scope file. */
function rejectProposal(file: string): void {
  const stores = openStores(join(file, "..", ".."));
  const db = stores.scopes.open("acme");
  const person = { grantId: "person:9", identity: "anna@example.org", now: NOW, lexical: DEFAULT_OPTIONS, structure: DECIDE_STRUCTURE };
  const result = decide(db, "acme-0002", { decision: "reject", version: 1, reason: "kommt aus Bremen" }, person);
  if (!result.ok) throw new Error("reject refused");
  closeStores(stores);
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

/** A scripted JEV answer naming `model`, the same `noul` for every question. */
function jevAnswer(model: string, score: () => number = () => 0.9): (body: string) => Response {
  return (body) => {
    const { questions } = JSON.parse(body) as { questions: Record<string, unknown> };
    const answers = Object.fromEntries(Object.keys(questions).map((id) => [id, { noul: score() }]));
    return new Response(JSON.stringify({ model, answers, usage: { input_tokens: 100, output_tokens: 1 } }), { status: 200 });
  };
}

interface World {
  deps: RunDeps;
  sent: Sent[];
  out: string[];
  err: string[];
  dir: string;
  runDirModes: number[];
}

function world(
  handle: () => EmbedderHandle = () => fakeHandle(new FakeEmbedder(GRANITE), GRANITE),
  key: string | null = null,
  reply: (body: string, n: number) => Response = () => new Response("", { status: 500 }),
): World {
  const dir = evalDir();
  const jev = provider(reply);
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
    typesafeKey: () => key,
    fetch: jev.fetch,
  };
  return { deps, sent: jev.sent, out, err, dir, runDirModes };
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

  it("run measures stage a by default, appends one line, ends no-baseline (2) until a baseline is set, then ok (0)", async () => {
    const w = world();
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(w.out[1]).toMatch(/^acme verdict=no-baseline wrong_verdict=none stages=a cases\.question=1 cases\.mail=0 cases\.negative=1 top1=1\/1 top5=1\/1 quote_fidelity=\d+\/\d+ false_hits=\d\/1 /);
    expect(w.out[1]).toMatch(/ mail\.top5=0\/0 reachable=1\/1 recall_at_5=1\/1 /);
    expect(w.out[2]).toMatch(/^acme no-baseline top1 1\/1 top5 1\/1 zitat \d+\/\d+ falsch \d\/1 standard 1\/1$/);
    expect(w.runDirModes).toEqual([]);
    expect(mode(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(0o600);
    expect(runDirs(w.dir)).toEqual([]);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    expect(mode(join(w.dir, "nutzen", "acme", "baseline.json"))).toBe(0o600);
    expect(await main(["run", "--scope", "acme"], w.deps)).toBe(0);
    expect(w.out[5]).toMatch(/^acme ok top1 /);
    expect(history(w.dir).trim().split("\n").map((line) => (JSON.parse(line) as { verdict: string; stages: string; model: string | null }))).toMatchObject([
      { verdict: "no-baseline", stages: "a", model: null },
      { verdict: "ok", stages: "a", model: null },
    ]);
    expect(runDirs(w.dir)).toEqual([]);
  });

  it("keeps the refs of the unconfirmed heads and reads a person's verdict on them one run late, from the next frozen copy (§17.8)", async () => {
    const w = world();
    const source = sourceFile(true);
    expect(await main(["freeze", "--scope", "acme", "--from", source], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(w.out[1]).toMatch(/ default_top1=1\/1 default_top5=1\/1 .* default_confirmed_share=1\/2 unconfirmed_wrong=0\/0 unconfirmed_unjudged=0 unconfirmed_off_target=0\/0 /);
    rejectProposal(source);
    expect(await main(["freeze", "--scope", "acme", "--from", source], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(w.out.at(-2)).toMatch(/ default_confirmed_share=1\/1 unconfirmed_wrong=1\/1 unconfirmed_unjudged=0 /);
    const lines = history(w.dir)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { v: number; unconfirmed_refs: string[]; reported: { unconfirmed_wrong: unknown }; verdict: string; wrong_verdict: string });
    // without a baseline both runs stay no-baseline, and one judged head is no basis for an alarm
    expect(lines.map((line) => [line.v, line.unconfirmed_refs, line.reported.unconfirmed_wrong, line.verdict, line.wrong_verdict])).toEqual([
      [2, ["rule/acme-0002@1"], { numerator: 0, denominator: 0 }, "no-baseline", "none"],
      [2, [], { numerator: 1, denominator: 1 }, "no-baseline", "none"],
    ]);
  });

  it("a comparison run with stages a and b has its own baseline and catches the vectors up in a 700 run directory", async () => {
    const w = world();
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    expect(await main(["run", ...AB], w.deps)).toBe(2);
    expect(w.out.at(-2)).toMatch(new RegExp(`^acme verdict=no-baseline wrong_verdict=none stages=ab model=${GRANITE.id} .* stage_b_ran=3 vectors_missing=0 `));
    expect(w.runDirModes).toEqual([0o700]);
    expect(runDirs(w.dir)).toEqual([]);
  });

  it("refuses bge-m3 and Qwen, a model without --stages ab and ab without a model", async () => {
    const w = world();
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    for (const model of ["bge-m3", "qwen3-embedding-0.6b"]) {
      expect(await main(["run", "--stages", "ab", "--model", model], w.deps)).toBe(64);
      expect(w.err.at(-1)).toMatch(/^- error=model-refused /);
    }
    // refused before anything runs: no model loaded, no run directory, no history line
    expect(w.runDirModes).toEqual([]);
    expect(runDirs(w.dir)).toEqual([]);
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
    expect(await main(["run", "--model", GRANITE.id], w.deps)).toBe(64);
    expect(await main(["run", "--stages", "ab"], w.deps)).toBe(64);
  });

  it("stage c: --jev-model needs --stages abc, abc needs --model, an unknown JEV model is refused without its value (64)", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", "--jev-model", "jev-1.16.0"], w.deps)).toBe(64);
    expect(await main(["run", ...AB, "--jev-model", "jev-1.16.0"], w.deps)).toBe(64);
    expect(await main(["run", "--stages", "abc", "--jev-model", "jev-1.16.0"], w.deps)).toBe(64);
    expect(await main(["run", "--stages", "abc", "--model", GRANITE.id, "--jev-model", "jev-9.9.9-pasted"], w.deps)).toBe(64);
    expect(await main(["run", ...AB, "--max-usd", "0.1"], w.deps)).toBe(64);
    for (const cap of ["0", "0.51", "viel"]) expect(await main(["run", ...ABC, "--max-usd", cap], w.deps)).toBe(64);
    expect(w.err.map((line) => line.split(" ")[1])).toEqual(Array.from({ length: 8 }, () => "error=usage"));
    expect(w.err.join("\n")).not.toContain("pasted");
    expect(w.sent).toEqual([]);
    expect(w.runDirModes).toEqual([]);
  });

  it("stage c without a key ends with key-missing (69) before any copy, model or call", async () => {
    const w = world(undefined, null, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", ...ABC], w.deps)).toBe(69);
    expect(w.err).toEqual([expect.stringMatching(/^- error=key-missing /)]);
    expect(w.sent).toEqual([]);
    expect(w.runDirModes).toEqual([]);
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
  });

  it("stage c asks the JEV model given, counts calls, tokens, cost and stage c states, and keeps its own baseline (V-29)", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile(true)], w.deps)).toBe(0);
    expect(await main(["run", ...AB], w.deps)).toBe(2);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    expect(await main(["run", ...ABC], w.deps)).toBe(2);
    expect(w.sent.length).toBeGreaterThan(0);
    expect(w.sent.map(modelIn)).toEqual(w.sent.map(() => "jev-1.16.0"));
    expect(w.sent.map((sent) => sent.authorization)).toEqual(w.sent.map(() => `Bearer ${KEY}`));
    expect(w.out.at(-4)).toMatch(new RegExp(`^acme verdict=no-baseline wrong_verdict=none stages=abc model=${GRANITE.id} jev_model=jev-1\\.16\\.0 `));
    const calls = String(w.sent.length);
    expect(w.out.at(-1)).toBe(`jev total jev_model=jev-1.16.0 calls=${calls} unmetered_calls=0 input_tokens=${String(w.sent.length * 100)} booked_tokens=${String(w.sent.length * 100)} usd=${(w.sent.length * 100 * 42e-9).toFixed(5)} max_usd=0.25`);
    expect(w.out.at(-3)).toBe(`acme jev calls=${calls} unmetered_calls=0 input_tokens=${String(w.sent.length * 100)} output_tokens=${calls} usd=${(w.sent.length * 100 * 42e-9).toFixed(5)} rank_differs=0 stage_c={"ran":6}`);
    const lines = history(w.dir).trim().split("\n").map((line) => JSON.parse(line) as { stages: string; jev_model: string | null; reported: { jev?: { calls: number; stage_c: Record<string, number> } } });
    expect(lines.map((line) => [line.stages, line.jev_model, line.reported.jev?.calls])).toEqual([
      ["ab", null, undefined],
      ["abc", "jev-1.16.0", w.sent.length],
    ]);
    // a baseline of jev-1.16.0 is no baseline for jev-1.14.0
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    expect(await main(["run", ...ABC], w.deps)).toBe(0);
    expect(w.out.at(-4)).toMatch(/^acme verdict=ok /);
    const other = world(undefined, KEY, jevAnswer("jev-1.14.0"));
    other.deps.evalDir = w.dir;
    expect(await main(["run", "--stages", "abc", "--model", GRANITE.id], other.deps)).toBe(2);
    expect(other.sent.map(modelIn)).toEqual(other.sent.map(() => "jev-1.14.0"));
    expect(await main(["report", "--last", "1"], w.deps)).toBe(0);
    expect(w.out.at(-1)).toMatch(new RegExp(` abc:${GRANITE.id}\\+jev-1\\.14\\.0 `));
  });

  it("an answer naming another JEV model stops the run with jev-model-mismatch (69) after that one call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.14.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", ...ABC], w.deps)).toBe(69);
    expect(w.sent).toHaveLength(1);
    expect(w.err).toContain("acme error=jev-model-mismatch asked jev-1.16.0, answered jev-1.14.0 1");
    expect(w.out.at(-2)).toBe("acme fehler jev-model-mismatch");
    expect(w.out.at(-1)).toBe("jev total jev_model=jev-1.16.0 calls=1 unmetered_calls=0 input_tokens=100 booked_tokens=100 usd=0.00000 max_usd=0.25");
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
    expect(runDirs(w.dir)).toEqual([]);
  });

  it("passes of stage c that rank differently are a number, rank_differs, not unstable (3): the numbers stay", async () => {
    const count = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile(true)], count.deps)).toBe(0);
    expect(await main(["run", ...ABC], count.deps)).toBe(2);
    const half = count.sent.length / 2;
    // the second pass scores the confirmed statement below the server's threshold of 0.3, so stage c drops it there
    const kept = jevAnswer("jev-1.16.0", () => 0.9);
    const dropped = jevAnswer("jev-1.16.0", () => 0.1);
    const w = world(undefined, KEY, (body, n) => (n <= half ? kept(body) : dropped(body)));
    w.deps.evalDir = count.dir;
    expect(await main(["run", ...ABC], w.deps)).toBe(2);
    expect(w.out.at(-4)).toMatch(/^acme verdict=no-baseline .* top1=\d\/1 top5=1\/1 /);
    expect(w.out.at(-3)).toMatch(/ rank_differs=1 /);
    const last = history(count.dir).trim().split("\n").at(-1) ?? "";
    expect(JSON.parse(last)).toMatchObject({ verdict: "no-baseline", reported: { jev: { rank_differs: 1 } } });
  });

  it("report prints a table of numbers per scope, the last n runs", async () => {
    const w = world();
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(await main(["run"], w.deps)).toBe(2);
    w.out.length = 0;
    expect(await main(["report", "--last", "1"], w.deps)).toBe(0);
    expect(w.out).toHaveLength(3);
    expect(w.out[0]).toBe("acme (1 of the last 1 runs)");
    expect(w.out[1]).toMatch(/^ {2}datum_utc +commit +stufen +top1 +top5 +zitat +falsch +standard +urteil$/);
    expect(w.out[2]).toMatch(/^ {2}2026-11-17 06:00Z +0000000 +a +1\/1 +1\/1 +\d+\/\d+ +\d\/1 +1\/1 +no-baseline$/);
    expect(await main(["report", "--last", "0"], w.deps)).toBe(64);
  });

  it("no case text, quote, source id, ref or key reaches stdout or stderr; the history holds refs only as unconfirmed_refs", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile(true)], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(await main(["run", ...AB], w.deps)).toBe(2);
    expect(await main(["run", ...ABC], w.deps)).toBe(2);
    expect(await main(["report"], w.deps)).toBe(0);
    const lines = history(w.dir)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.unconfirmed_refs)).toEqual([["rule/acme-0002@1"], ["rule/acme-0002@1"], ["rule/acme-0002@1"]]);
    const withoutRefs = lines.map((line) => JSON.stringify({ ...line, unconfirmed_refs: [] })).join("\n");
    const seen = [...w.out, ...w.err, ...writes, withoutRefs].join("\n");
    for (const secret of [QUOTE, PROPOSED_QUOTE, QUESTION, NEGATIVE, MAIL, "gu-fixture-run", "Haken", "Hamburg", "rule/", "acme-000", KEY, "black hooks", "warehouse"]) expect(seen).not.toContain(secret);
    expect(writes).toEqual([]);
  });

  it("removes the run directory after a throw, and stale run directories before a run", async () => {
    const w = world(() => fakeHandle({ ok: false, reason: "model-missing", detail: "no model" }, GRANITE));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const stale = join(w.dir, "nutzen", ".run-stale1");
    mkdirSync(stale, { mode: 0o700 });
    const old = new Date(w.deps.now().getTime() - 13 * 3_600_000);
    utimesSync(stale, old, old);
    const fresh = join(w.dir, "nutzen", ".run-fresh1");
    mkdirSync(fresh, { mode: 0o700 });
    expect(await main(["run", ...AB], w.deps)).toBe(69);
    // while the model loaded there were two run directories, the fresh one and this run's (700); the throw removed this run's
    expect(w.runDirModes).toEqual([0o700, 0o700]);
    expect(w.err).toEqual([expect.stringMatching(/^acme error=model-missing /)]);
    expect(w.out.at(-1)).toBe("acme fehler model-missing");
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
