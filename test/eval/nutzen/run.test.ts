import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, symlinkSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type RunDeps } from "../../../eval/nutzen/run.js";
import { MAX_BESTAND_BYTES } from "../../../eval/nutzen/bestand.js";
import { SourceRequest } from "../../../src/domain/source-schemas.js";
import { storeSource } from "../../../src/domain/sources.js";
import type { EmbedderHandle } from "../../../src/search/semantic/embedder.js";
import { closeStores, NOW, openStores, tempDir } from "../../support/db.js";
import { addClassification, addRule } from "../../search/support.js";
import { decide } from "../../../src/decision/decide.js";
import { DEFAULT_OPTIONS } from "../../../src/search/lexical/options.js";
import { openConnection, type Db } from "../../../src/db/connection.js";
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

/** Stores an invented mail `id` with `text` in an open scope file; a second call with another text adds version 2. */
function addSource(db: Db, scope: string, id: string, text: string): void {
  const request = SourceRequest.parse({
    scope,
    source: { kind: "mail", id, title: "Erfunden", occurred_at: "2026-03-12T09:00:00Z", sender: "einkauf@example.org", thread: null, link: null },
    text,
    attachments: [],
  });
  const stored = storeSource(db, request, { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
}

/** A closed scope file (`acme`) with one mail and one confirmed statement from it; with `proposal` also a classified proposal. */
function sourceFile(proposal = false, scope = "acme", more = 0, sender = "einkauf@example.org"): string {
  const dataDir = tempDir("groundnote-nutzen-src-");
  const stores = openStores(dataDir, [scope]);
  stores.scopes.create(scope);
  const db = stores.scopes.open(scope);
  const request = SourceRequest.parse({
    scope,
    source: { kind: "mail", id: MAIL, title: "Haken", occurred_at: "2026-03-12T09:00:00Z", sender, thread: null, link: null },
    text: `Hallo,\n\n${QUOTE}.\n\n${PROPOSED_QUOTE}.\n\nGruß`,
    attachments: [],
  });
  const stored = storeSource(db, request, { feeder: "service:1", now: NOW });
  if (!stored.ok) throw new Error(stored.conflict);
  addRule(db, { scope, status: "confirmed", statement: "Ask for the delivery time of black hooks first.", keywords: ["haken", "lieferzeit"], sourceId: MAIL, quote: QUOTE, timestampS: null });
  for (let i = 0; i < more; i++) addRule(db, { scope, status: "confirmed", statement: `Invented rule number ${String(i + 2)}.`, keywords: ["urlaub"], sourceId: MAIL, quote: QUOTE, timestampS: null });
  if (proposal) {
    const id = addRule(db, { scope, status: "proposed", statement: "Black hooks come from the warehouse in Hamburg.", keywords: ["haken", "lieferzeit"], sourceId: MAIL, quote: PROPOSED_QUOTE, timestampS: null });
    addClassification(db, id);
  }
  closeStores(stores);
  return join(dataDir, "scopes", `${scope}.sqlite`);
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

function evalDir(scopes: readonly string[] = ["acme"]): string {
  const dir = tempDir("groundnote-nutzen-eval-");
  chmodSync(dir, 0o700);
  for (const scope of scopes) {
    mkdirSync(join(dir, "nutzen", scope), { recursive: true, mode: 0o700 });
    const cases = {
      version: 1,
      scope,
      cases: [
        { id: "gu-fixture-question", art: "question", text: QUESTION, expected: [{ quote: QUOTE, source: { id: MAIL, title: "Haken" } }] },
        { id: "gu-fixture-negative", art: "mail", text: NEGATIVE, expected: [] },
      ],
    };
    writeFileSync(join(dir, "nutzen", scope, "cases.json"), JSON.stringify(cases), { mode: 0o600 });
  }
  chmodSync(join(dir, "nutzen"), 0o700);
  return dir;
}

/** The clock of `world`, in unix seconds; `freeze` takes it as `frozen_at`. */
const NOW_S = Date.parse("2026-11-17T06:00:00.000Z") / 1000;
const sha = (id: string): string => createHash("sha256").update(id, "utf8").digest("hex");

/** Before the data state of `sourceFile` (its mail was fetched at `NOW` of the test support, 2026-11-05). */
const BEFORE_DATA_S = Date.parse("2026-11-01T00:00:00.000Z") / 1000;

/** One text column of a scope's frozen file, read from a copy; nothing without one. */
function frozenTexts(dir: string, scope: string, sql: string): string[] {
  const frozen = join(dir, "nutzen", scope, "frozen.sqlite");
  if (!existsSync(frozen)) return [];
  const copy = join(tempDir("groundnote-nutzen-pairs-"), "copy.sqlite");
  copyFileSync(frozen, copy);
  const db = openConnection(copy, { mustExist: true });
  try {
    return db.prepare(sql).pluck().all() as string[];
  } finally {
    db.close();
  }
}

/** Every `rule/<id>@<created_at>` and `source/<id>@<fetched_at>` of the frozen file, as the server verb forms them. */
const pairsOf = (dir: string, scope: string): string[] =>
  frozenTexts(dir, scope, "SELECT 'rule/' || id || '@' || created_at FROM rule UNION ALL SELECT 'source/' || id || '@' || fetched_at FROM source");

/** Every `rule/<id>#<version>@<changed_at>` and, from version 2, `source/<id>#<version>@<fetched_at>` of the frozen file. */
const versionsOf = (dir: string, scope: string): string[] =>
  frozenTexts(
    dir,
    scope,
    "SELECT 'rule/' || rule_id || '#' || version || '@' || changed_at FROM rule_version UNION ALL SELECT 'source/' || source_id || '#' || version || '@' || fetched_at FROM source_version WHERE version >= 2",
  );

/**
 * The highest version of every rule and source of the frozen file, keyed by the same pair as `vorhanden`:
 * `rule/<id>@<created_at>`, `source/<id>@<fetched_at>` (a source without `source_version` is 1).
 */
const highestOf = (dir: string, scope: string): [string, number][] =>
  frozenTexts(
    dir,
    scope,
    `SELECT 'rule/' || r.id || '@' || r.created_at || '=' || (SELECT max(v.version) FROM rule_version v WHERE v.rule_id = r.id) FROM rule r
     UNION ALL SELECT 'source/' || s.id || '@' || s.fetched_at || '=' || coalesce((SELECT max(v.version) FROM source_version v WHERE v.source_id = s.id), 1) FROM source s`,
  ).map((line) => [line.slice(0, line.lastIndexOf("=")), Number(line.slice(line.lastIndexOf("=") + 1))]);

/** The `highestOf` key of a source of the frozen file: `source/<id>@<fetched_at>`. */
const sourcePairOf = (dir: string, scope: string, id: string): string => highestOf(dir, scope).find(([key]) => key.startsWith(`source/${id}@`))?.[0] ?? `source/${id}@missing`;

/**
 * What `groundnote-lesen bestand <scope> <seit>` prints, in a 700 directory as a 600 file: written a minute before the
 * run's clock, reaching back before the copy's data state, bound to `bereich` (default the scope; null: no such line),
 * blocking the targets given, holding `present` (default every rule and source of the frozen copy), with `extra`
 * lines; `raw` replaces the whole text.
 */
function bestandFile(
  dir: string,
  scope: string,
  opts: {
    blocked?: readonly string[];
    stand?: number;
    seit?: number;
    bereich?: string | null;
    /** `bestand.anzahl.*`; null leaves the line out. Default: as many blocked as given, the server ahead of every copy. */
    counts?: { gesperrt?: number | null; vorhanden?: number | null; fassungen?: number | null; regeln?: number | null; quellen?: number | null; hoechste?: number | null; fassung_hoechste?: number | null };
    /** Pairs `rule/<id>@<created_at>`, `source/<id>@<fetched_at>` the server holds. */
    present?: readonly string[];
    /** Version pairs `rule/<id>#<version>@<changed_at>`, `source/<id>#<version>@<fetched_at>` (default all of the copy). */
    versions?: readonly string[];
    /** The server's highest version per `rule/<id>` or `source/<id>`, over the copy's own (null: no line for it). */
    highest?: Readonly<Record<string, number | null>>;
    extra?: readonly string[];
    raw?: string;
  } = {},
): string {
  const lists = join(dir, "listen");
  mkdirSync(lists, { recursive: true, mode: 0o700 });
  const path = join(lists, scope);
  const bereich = opts.bereich === undefined ? scope : opts.bereich;
  const present = opts.present ?? pairsOf(dir, scope);
  const versions = opts.versions ?? versionsOf(dir, scope);
  const highest = new Map(highestOf(dir, scope));
  for (const [target, n] of Object.entries(opts.highest ?? {})) {
    if (n === null) highest.delete(target);
    else highest.set(target, n);
  }
  const pick = (given: number | null | undefined, fallback: number): number | null => (given === undefined ? fallback : given);
  const counts: Record<string, number | null> = {
    gesperrt: pick(opts.counts?.gesperrt, opts.blocked?.length ?? 0),
    vorhanden: pick(opts.counts?.vorhanden, present.length),
    fassungen: pick(opts.counts?.fassungen, versions.length),
    hoechste: pick(opts.counts?.fassung_hoechste, highest.size),
    regeln_vor_stichtag: pick(opts.counts?.regeln, 100),
    quellen_vor_stichtag: pick(opts.counts?.quellen, 100),
    regel_hoechste_nummer: pick(opts.counts?.hoechste, 100),
  };
  const lines = [
    `bestand.stand_utc=${String(opts.stand ?? NOW_S - 60)}`,
    `bestand.seit_utc=${String(opts.seit ?? BEFORE_DATA_S)}`,
    ...(bereich === null ? [] : [`bestand.bereich.${sha(bereich)}=1`]),
    "bestand.anzahl.regeln=7",
    ...Object.entries(counts).flatMap(([key, n]) => (n === null ? [] : [`bestand.anzahl.${key}=${String(n)}`])),
    ...(opts.blocked ?? []).map((id) => `bestand.gesperrt.${sha(id)}=1`),
    ...present.map((pair) => `bestand.vorhanden.${sha(pair)}=1`),
    ...versions.map((pair) => `bestand.fassung.${sha(pair)}=1`),
    ...[...highest].map(([target, n]) => `bestand.hoechste.${sha(target)}=${String(n)}`),
    ...(opts.extra ?? []),
  ];
  writeFileSync(path, opts.raw ?? `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/** `--stages abc` with an empty, current list for every scope given. */
const abcOf = (w: World, scopes: readonly string[] = ["acme"]): string[] => [...ABC, ...scopes.flatMap((scope) => ["--bestand", `${scope}=${bestandFile(w.dir, scope)}`])];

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
  scopes: readonly string[] = ["acme"],
): World {
  const dir = evalDir(scopes);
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
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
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
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(0);
    expect(w.out.at(-4)).toMatch(/^acme verdict=ok /);
    const other = world(undefined, KEY, jevAnswer("jev-1.14.0"));
    other.deps.evalDir = w.dir;
    expect(await main(["run", "--stages", "abc", "--model", GRANITE.id, "--bestand", `acme=${bestandFile(w.dir, "acme")}`], other.deps)).toBe(2);
    expect(other.sent.map(modelIn)).toEqual(other.sent.map(() => "jev-1.14.0"));
    expect(await main(["report", "--last", "1"], w.deps)).toBe(0);
    expect(w.out.at(-1)).toMatch(new RegExp(` abc:${GRANITE.id}\\+jev-1\\.14\\.0 `));
  });

  it("an answer naming another JEV model stops the run with jev-model-mismatch (69) after that one call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.14.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(69);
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
    expect(await main(["run", ...abcOf(count)], count.deps)).toBe(2);
    const half = count.sent.length / 2;
    // the second pass scores the confirmed statement below the server's threshold of 0.3, so stage c drops it there
    const kept = jevAnswer("jev-1.16.0", () => 0.9);
    const dropped = jevAnswer("jev-1.16.0", () => 0.1);
    const w = world(undefined, KEY, (body, n) => (n <= half ? kept(body) : dropped(body)));
    w.deps.evalDir = count.dir;
    expect(await main(["run", ...abcOf(count)], w.deps)).toBe(2);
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
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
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

describe("eval:nutzen run --stages abc against the server's bestand list (SCHNITT §7.11, S1 of V-29)", () => {
  const CONFIRMED = "Ask for the delivery time of black hooks first.";
  const PROPOSED = "Black hooks come from the warehouse in Hamburg.";
  const bodies = (w: World): string => w.sent.map((sent) => sent.body).join("\n");

  it("a blocked statement never reaches a body; a blocked source withholds its statements and leaves out the case expecting it", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile(true)], w.deps)).toBe(0);
    // without a block the confirmed statement is sent: the filter below is what keeps it out
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(bodies(w)).toContain(CONFIRMED);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=0");
    w.sent.length = 0;
    // the server hashes the tombstone form `rule/<id>`: the bare id blocks nothing
    const bare = ["--bestand", `acme=${bestandFile(w.dir, "acme", { blocked: ["acme-0001", MAIL] })}`];
    expect(await main(["run", ...ABC, ...bare], w.deps)).toBe(2);
    expect(bodies(w)).toContain(CONFIRMED);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=0");
    w.sent.length = 0;
    const rule = ["--bestand", `acme=${bestandFile(w.dir, "acme", { blocked: ["rule/acme-0001"] })}`];
    expect(await main(["run", ...ABC, ...rule], w.deps)).toBe(2);
    expect(bodies(w)).not.toContain(CONFIRMED);
    // B4: the blocked statement comes from the case's expected source, so the case is left out as well
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=1 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=1");
    w.sent.length = 0;
    const source = ["--bestand", `acme=${bestandFile(w.dir, "acme", { blocked: [`source/${MAIL}`] })}`];
    // nothing is left to rerank: stage c counts as run, so no stage-c-missing
    expect(await main(["run", ...ABC, ...source], w.deps)).toBe(2);
    for (const text of [CONFIRMED, PROPOSED, QUOTE, "hooks"]) expect(bodies(w)).not.toContain(text);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=2 gesperrt_quellen=1 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=1");
    expect(w.out.at(-4)).toMatch(/^acme verdict=no-baseline .* cases\.question=0 cases\.mail=0 cases\.negative=1 /);
    const last = JSON.parse(history(w.dir).trim().split("\n").at(-1) ?? "") as { reported: { bestand?: unknown } };
    expect(last.reported.bestand).toEqual({ stand_utc: NOW_S - 60, gesperrt_aussagen: 2, gesperrt_quellen: 1, nicht_vorhanden_aussagen: 0, nicht_vorhanden_quellen: 0, fassung_fehlt_aussagen: 0, fassung_fehlt_quellen: 0, veraltet_aussagen: 0, veraltet_quellen: 0, faelle_ausgenommen: 1 });
    // the frozen file is untouched: its hash still matches frozen.json, and an empty list sends the statements again
    w.sent.length = 0;
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(bodies(w)).toContain(CONFIRMED);
    // no hash, id or path of the list reaches an output
    const seen = [...w.out, ...w.err].join("\n");
    for (const value of [sha("rule/acme-0001"), sha(`source/${MAIL}`), "listen"]) expect(seen).not.toContain(value);
  });

  it("a missing, unsafe, unreadable, stale or future list, or one beginning after the copy, ends bestand-refused (69) before any copy or call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const refused = async (args: readonly string[]): Promise<void> => {
      expect(await main(["run", ...ABC, ...args], w.deps)).toBe(69);
      expect(w.err.at(-1)).toMatch(/^acme error=bestand-refused scope acme: /);
      expect(w.out.slice(-2)).toEqual(["acme fehler bestand-refused", "jev total jev_model=jev-1.16.0 calls=0 unmetered_calls=0 input_tokens=0 booked_tokens=0 usd=0.00000 max_usd=0.25"]);
    };
    await refused([]);
    const list = (opts: Parameters<typeof bestandFile>[2]): string[] => ["--bestand", `acme=${bestandFile(w.dir, "acme", opts)}`];
    await refused(list({ stand: NOW_S - 24 * 3600 - 1 }));
    await refused(list({ stand: NOW_S + 1 }));
    await refused(list({ seit: NOW_S + 1 }));
    // B1: seit equal to frozen_at is after the copy's data state (2026-11-05): what the server blocked in between is missing
    await refused(list({ seit: NOW_S }));
    expect(w.err.at(-1)).toContain("seit_utc after data_at");
    // B3: a missing scope line, a hash in capitals or too short, or another value refuses the whole list
    await refused(list({ bereich: null }));
    await refused(list({ extra: [`bestand.gesperrt.${sha("rule/acme-0001").toUpperCase()}=1`] }));
    await refused(list({ extra: ["bestand.gesperrt.abc=1"] }));
    await refused(list({ extra: [`bestand.bereich.${sha("acme")}=1`] }));
    // S6: the count of blocked hashes is required and must match the hash lines; a hash twice refuses as well
    await refused(list({ counts: { gesperrt: null } }));
    await refused(list({ blocked: ["rule/acme-0001"], counts: { gesperrt: 2 } }));
    expect(w.err.at(-1)).toContain("another number of blocked hashes");
    await refused(list({ blocked: ["rule/acme-0001", "rule/acme-0001"] }));
    for (const counts of [{ regeln: null }, { quellen: null }, { hoechste: null }, { vorhanden: null }, { vorhanden: 99 }, { fassungen: null }, { fassungen: 99 }]) await refused(list({ counts }));
    await refused(list({ extra: [`bestand.fassung.${sha("rule/x#2@1")}=1`, `bestand.fassung.${sha("rule/x#2@1")}=1`], counts: { fassungen: 99 } }));
    await refused(list({ extra: [`bestand.vorhanden.${sha("rule/x@1")}=1`, `bestand.vorhanden.${sha("rule/x@1")}=1`], counts: { vorhanden: 4 } }));
    // a frozen.json written before the data state was kept: freeze again
    const metaPath = join(w.dir, "nutzen", "acme", "frozen.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    expect(meta.data_at).toBe("2026-11-05T12:00:00.000Z");
    writeFileSync(metaPath, JSON.stringify({ ...meta, data_at: undefined }));
    await refused(list({}));
    expect(w.err.at(-1)).toContain("freeze again");
    writeFileSync(metaPath, JSON.stringify(meta));
    await refused(list({ raw: "bestand.stand_utc=gestern\n" }));
    await refused(list({ raw: `bestand.stand_utc=${String(NOW_S)}\n` }));
    await refused(list({ raw: `bestand.stand_utc=${String(NOW_S)}\nbestand.seit_utc=1\nbestand.gesperrt.${sha("x")}=2\n` }));
    const open = list({});
    chmodSync(join(w.dir, "listen", "acme"), 0o644);
    await refused(open);
    chmodSync(join(w.dir, "listen", "acme"), 0o600);
    chmodSync(join(w.dir, "listen"), 0o755);
    await refused(open);
    chmodSync(join(w.dir, "listen"), 0o700);
    expect(w.sent).toEqual([]);
    expect(w.runDirModes).toEqual([]);
    expect(runDirs(w.dir)).toEqual([]);
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
    // the list belongs to --stages abc, once per measured scope
    const good = `acme=${bestandFile(w.dir, "acme")}`;
    expect(await main(["run", ...AB, "--bestand", good], w.deps)).toBe(64);
    expect(await main(["run", ...ABC, "--bestand", good, "--bestand", good], w.deps)).toBe(64);
    expect(await main(["run", ...ABC, "--bestand", good, "--bestand", `beta=${bestandFile(w.dir, "beta")}`], w.deps)).toBe(64);
    expect(await main(["run", ...ABC, "--bestand", "acme"], w.deps)).toBe(64);
    expect(w.sent).toEqual([]);
  });

  it("S5: a server behind the copy (fewer rules before seit, a lower highest rule number) is refused (69) before any call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    // acme-0001 to acme-0005, all created before seit
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile(false, "acme", 4)], w.deps)).toBe(0);
    const run = async (counts: { regeln?: number; quellen?: number; hoechste?: number }): Promise<number> => main(["run", ...ABC, "--bestand", `acme=${bestandFile(w.dir, "acme", { counts })}`], w.deps);
    expect(await run({ regeln: 3, hoechste: 3 })).toBe(69);
    expect(w.err.at(-1)).toMatch(/^acme error=bestand-refused scope acme: the bestand file counts fewer rules or sources than the frozen copy/);
    expect(await run({ regeln: 5, hoechste: 4 })).toBe(69);
    expect(await run({ regeln: 4, hoechste: 5 })).toBe(69);
    expect(w.sent).toEqual([]);
    expect(runDirs(w.dir)).toEqual([]);
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
    // the mail was fetched after seit: no source before it, so a server counting none is not behind
    expect(await run({ regeln: 5, hoechste: 5, quellen: 0 })).toBe(2);
    expect(w.sent.length).toBeGreaterThan(0);
  });

  const OTHER = "mail:<gu-fixture-other@example.org>";

  /**
   * acme-0001 to acme-0110 from `MAIL`; then acme-0111 to acme-0120 from `OTHER`, which match the question best, so the
   * case expecting `MAIL` stays in the run and searches them. Each confirmed rule has versions 1 and 2.
   */
  async function variantsWorld(): Promise<{ w: World; all: string[]; variants: () => string[]; run: (opts: { present?: readonly string[]; versions?: readonly string[] }) => Promise<number> }> {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    const file = sourceFile(false, "acme", 109);
    const stores = openStores(join(file, "..", ".."));
    const db = stores.scopes.open("acme");
    addSource(db, "acme", OTHER, `Hallo,\n\n${QUOTE}.\n\nGruß`);
    for (let n = 111; n <= 120; n++) addRule(db, { status: "confirmed", statement: `Ask for the delivery time of black hooks first, variant ${String(n)}.`, keywords: ["haken", "lieferzeit"], sourceId: OTHER, quote: QUOTE, timestampS: null });
    closeStores(stores);
    expect(await main(["freeze", "--scope", "acme", "--from", file], w.deps)).toBe(0);
    const variants = (): string[] => Array.from({ length: 10 }, (_, i) => `variant ${String(111 + i)}.`).filter((v) => bodies(w).includes(v));
    const counts = { regeln: 120, hoechste: 120 };
    const run = async (opts: { present?: readonly string[]; versions?: readonly string[] }): Promise<number> =>
      main(["run", ...ABC, "--bestand", `acme=${bestandFile(w.dir, "acme", { counts, ...opts })}`], w.deps);
    return { w, all: pairsOf(w.dir, "acme"), variants, run };
  }

  it("S8: a rule or source the positive list does not hold, or holds with another creation time, never reaches a body", async () => {
    const { w, all, variants, run: runWith } = await variantsWorld();
    const late = (pair: string): boolean => /^rule\/acme-01(1[1-9]|20)@/.test(pair);
    const run = async (present: readonly string[]): Promise<number> => runWith({ present });
    expect(all.filter(late)).toHaveLength(10);
    // the server holds them all: they are sent, so what follows is the positive list at work
    expect(await run(all)).toBe(2);
    expect(variants().length).toBeGreaterThan(0);
    // a restore back to acme-0110: the counts pass (a later number may have been given again), the pairs do not
    w.sent.length = 0;
    expect(await run(all.filter((pair) => !late(pair)))).toBe(2);
    expect(w.sent.length).toBeGreaterThan(0);
    expect(variants()).toEqual([]);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=10 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=0");
    // the same numbers on the server with another creation time are other rules
    w.sent.length = 0;
    expect(await run(all.map((pair) => (late(pair) ? pair.replace(/@.*$/, "@2026-12-01T09:00:00Z") : pair)))).toBe(2);
    expect(variants()).toEqual([]);
    expect(w.out.at(-5)).toMatch(/ nicht_vorhanden_aussagen=10 nicht_vorhanden_quellen=0 /);
    // a source the server does not hold withholds it, its statements and the case expecting it
    w.sent.length = 0;
    expect(await run(all.filter((pair) => !pair.startsWith("source/")))).toBe(2);
    expect(bodies(w)).not.toContain("black hooks");
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=120 nicht_vorhanden_quellen=2 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=1");
  });

  it("S9 (T1): a rule whose row pair the server holds but not one of its versions is withheld whole", async () => {
    const { w, all, variants, run } = await variantsWorld();
    const versions = versionsOf(w.dir, "acme");
    const second = versions.filter((pair) => pair.startsWith("rule/acme-0115#2@"));
    expect(second).toHaveLength(1);
    // every version held: acme-0115 is sent, in the version the copy holds
    expect(await run({ present: all, versions })).toBe(2);
    expect(variants()).toContain("variant 115.");
    // the server holds acme-0115, but not its version 2: the copy holds a text the server never had
    w.sent.length = 0;
    expect(await run({ present: all, versions: versions.filter((pair) => !second.includes(pair)) })).toBe(2);
    expect(variants()).not.toContain("variant 115.");
    expect(variants().length).toBeGreaterThan(0);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=1 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=0");
  });

  it("S9 (T2): a case whose expected statement is withheld only by the positive list is left out", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const present = pairsOf(w.dir, "acme").filter((pair) => !pair.startsWith("rule/acme-0001@"));
    expect(await main(["run", ...ABC, "--bestand", `acme=${bestandFile(w.dir, "acme", { present })}`], w.deps)).toBe(2);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=1 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=1");
    expect(w.out.at(-4)).toMatch(/ cases\.question=0 cases\.mail=0 cases\.negative=1 /);
  });

  it("S9 (T3): ids with @ and :, texts with umlauts, times with milliseconds and a source in version 2 raise no false alarm", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    const file = sourceFile();
    // source ids are ASCII by schema (MailId); two @, a + and : stand for what the pair separator could confuse
    const odd = "mail:<a+b:c@grp@beispiel.example>";
    const stores = openStores(join(file, "..", ".."));
    const db = stores.scopes.open("acme");
    addSource(db, "acme", odd, "Erste Fassung der Mail über die Urlaubsplanung.");
    addSource(db, "acme", odd, "Zweite Fassung der Mail über die Urlaubsplanung, ergänzt.");
    addRule(db, { status: "confirmed", statement: "Holiday planning goes through the office.", keywords: ["urlaub"], sourceId: odd, quote: "Zweite Fassung der Mail über die Urlaubsplanung", timestampS: null });
    closeStores(stores);
    expect(await main(["freeze", "--scope", "acme", "--from", file], w.deps)).toBe(0);
    const versions = versionsOf(w.dir, "acme");
    expect(versions.filter((pair) => pair.startsWith(`source/${odd}#2@`) && /\.\d{3}Z$/.test(pair))).toHaveLength(1);
    expect(pairsOf(w.dir, "acme").filter((pair) => pair.startsWith(`source/${odd}@`))).toHaveLength(1);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=0");
  });

  it("S10: a source whose row pair the server holds but not its version 2 is withheld with its statements and its case", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    const file = sourceFile();
    const otherQuote = "Bitte bei schwarzen Haken immer zuerst die Lieferzeit erfragen";
    const stores = openStores(join(file, "..", ".."));
    const db = stores.scopes.open("acme");
    // MAIL in version 2; OTHER carries a statement of its own, so the run still sends and the check below is not empty
    addSource(db, "acme", MAIL, `Hallo,\n\nZweite Fassung: ${QUOTE}.\n\nGruß`);
    addSource(db, "acme", OTHER, `Hallo,\n\n${otherQuote}.\n\nGruß`);
    addRule(db, { status: "confirmed", statement: "Ask for the delivery time of black hooks first, variant other.", keywords: ["haken", "lieferzeit"], sourceId: OTHER, quote: otherQuote, timestampS: null });
    closeStores(stores);
    const cases = {
      version: 1,
      scope: "acme",
      cases: [
        { id: "gu-fixture-question", art: "question", text: QUESTION, expected: [{ quote: QUOTE, source: { id: MAIL } }] },
        { id: "gu-fixture-other", art: "question", text: QUESTION, expected: [{ quote: otherQuote, source: { id: OTHER } }] },
        { id: "gu-fixture-negative", art: "mail", text: NEGATIVE, expected: [] },
      ],
    };
    writeFileSync(join(w.dir, "nutzen", "acme", "cases.json"), JSON.stringify(cases), { mode: 0o600 });
    expect(await main(["freeze", "--scope", "acme", "--from", file], w.deps)).toBe(0);
    const versions = versionsOf(w.dir, "acme");
    const second = versions.filter((pair) => pair.startsWith(`source/${MAIL}#2@`));
    expect(second).toHaveLength(1);
    expect(pairsOf(w.dir, "acme").filter((pair) => pair.startsWith(`source/${MAIL}@`))).toHaveLength(1);
    // every version held: the statement of MAIL is sent
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(bodies(w)).toContain("Ask for the delivery time of black hooks first.");
    w.sent.length = 0;
    const list = bestandFile(w.dir, "acme", { versions: versions.filter((pair) => !second.includes(pair)) });
    expect(await main(["run", ...ABC, "--bestand", `acme=${list}`], w.deps)).toBe(2);
    expect(bodies(w)).toContain("variant other.");
    for (const text of ["Ask for the delivery time of black hooks first.", "Zweite Fassung", QUOTE, "Hallo"]) expect(bodies(w)).not.toContain(text);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=1 fassung_fehlt_quellen=1 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=1");
    expect(w.out.at(-4)).toMatch(/ cases\.question=1 cases\.mail=0 cases\.negative=1 /);
  });

  it("R1: a baseline over other cases is no baseline: a list leaving both question cases out ends no-baseline (2), not loud (1)", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    const file = sourceFile();
    const otherQuote = "Bitte bei schwarzen Haken immer zuerst die Lieferzeit erfragen";
    const stores = openStores(join(file, "..", ".."));
    const db = stores.scopes.open("acme");
    addSource(db, "acme", OTHER, `Hallo,\n\n${otherQuote}.\n\nGruß`);
    addRule(db, { status: "confirmed", statement: "Ask for the delivery time of black hooks first, variant other.", keywords: ["haken", "lieferzeit"], sourceId: OTHER, quote: otherQuote, timestampS: null });
    closeStores(stores);
    const cases = {
      version: 1,
      scope: "acme",
      cases: [
        { id: "gu-fixture-question", art: "question", text: QUESTION, expected: [{ quote: QUOTE, source: { id: MAIL } }] },
        { id: "gu-fixture-other", art: "question", text: QUESTION, expected: [{ quote: otherQuote, source: { id: OTHER } }] },
        { id: "gu-fixture-negative", art: "mail", text: NEGATIVE, expected: [] },
      ],
    };
    writeFileSync(join(w.dir, "nutzen", "acme", "cases.json"), JSON.stringify(cases), { mode: 0o600 });
    expect(await main(["freeze", "--scope", "acme", "--from", file], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(0);
    expect(w.out.at(-4)).toMatch(/^acme verdict=ok .* cases\.question=2 .* top5=2\/2 /);
    // both expected sources blocked: no question case is measured, and the baseline over two of them says nothing
    const list = bestandFile(w.dir, "acme", { blocked: [`source/${MAIL}`, `source/${OTHER}`] });
    expect(await main(["run", ...ABC, "--bestand", `acme=${list}`], w.deps)).toBe(2);
    expect(w.out.at(-4)).toMatch(/^acme verdict=no-baseline .* cases\.question=0 /);
    const lines = history(w.dir).trim().split("\n").map((line) => JSON.parse(line) as { kept_sha256?: string });
    expect(lines.map((line) => line.kept_sha256)).toEqual([sha(["gu-fixture-negative", "gu-fixture-other", "gu-fixture-question"].join("\n")), lines[0]?.kept_sha256, sha("gu-fixture-negative")]);
  });

  /** Drops `kept_sha256` from the baseline, or from the last history line, as 9300c200 wrote them. */
  function withoutKept(w: World, what: "baseline" | "history"): void {
    if (what === "baseline") {
      const path = join(w.dir, "nutzen", "acme", "baseline.json");
      const baseline = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      writeFileSync(path, JSON.stringify({ ...baseline, kept_sha256: undefined }), { mode: 0o600 });
      return;
    }
    const path = join(w.dir, "nutzen", "verlauf.jsonl");
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const last = JSON.parse(lines.pop() ?? "") as Record<string, unknown>;
    writeFileSync(path, `${[...lines, JSON.stringify({ ...last, kept_sha256: undefined })].join("\n")}\n`, { mode: 0o600 });
  }

  it("R11 (a): a stage a baseline without the cases measured stands for every case of the same file and stays valid", async () => {
    const w = world();
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(2);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    withoutKept(w, "baseline");
    expect(await main(["run"], w.deps)).toBe(0);
    expect(w.out.at(-2)).toMatch(/^acme verdict=ok /);
    // a stage a line without it may be set as well, and holds
    withoutKept(w, "history");
    expect(await main(["baseline", "set", "--scope", "acme", "--from-line", "2"], w.deps)).toBe(0);
    expect(await main(["run"], w.deps)).toBe(0);
  });

  it("R11 (b): a stage c baseline without the cases measured holds for no run", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(await main(["baseline", "set", "--scope", "acme"], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(0);
    withoutKept(w, "baseline");
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(w.out.at(-4)).toMatch(/^acme verdict=no-baseline /);
  });

  it("R11 (c): baseline set refuses a stage c line without the cases measured (64)", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    withoutKept(w, "history");
    expect(await main(["baseline", "set", "--scope", "acme", "--from-line", "1"], w.deps)).toBe(64);
    expect(w.err.at(-1)).toBe("acme error=usage line 1 measured stage c before the cases measured were kept; run again and set that line");
    expect(existsSync(join(w.dir, "nutzen", "acme", "baseline.json"))).toBe(false);
  });

  it("R4, R5: a link to a list and a list above the size limit are refused (69) before any call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const link = join(w.dir, "listen", "acme-link");
    symlinkSync(bestandFile(w.dir, "acme"), link);
    expect(await main(["run", ...ABC, "--bestand", `acme=${link}`], w.deps)).toBe(69);
    expect(w.err.at(-1)).toBe("acme error=bestand-refused scope acme: the bestand file is unsafe: it is missing, a link or not readable");
    const big = bestandFile(w.dir, "acme", { raw: "#".repeat(MAX_BESTAND_BYTES + 1) });
    expect(await main(["run", ...ABC, "--bestand", `acme=${big}`], w.deps)).toBe(69);
    expect(w.err.at(-1)).toBe("acme error=bestand-refused scope acme: the bestand file is larger than 16 MiB");
    expect(w.sent).toEqual([]);
  });

  it("R6: a case is left out when its expected source holds a statement withheld only for a missing version", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const versions = versionsOf(w.dir, "acme").filter((pair) => !pair.startsWith("rule/acme-0001#2@"));
    expect(await main(["run", ...ABC, "--bestand", `acme=${bestandFile(w.dir, "acme", { versions })}`], w.deps)).toBe(2);
    expect(w.out.at(-5)).toBe("acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=1 fassung_fehlt_quellen=0 veraltet_aussagen=0 veraltet_quellen=0 faelle_ausgenommen=1");
  });

  it("B2: lists swapped between two scopes are refused (69) before any call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["acme", "beta"]);
    for (const scope of ["acme", "beta"]) expect(await main(["freeze", "--scope", scope, "--from", sourceFile(false, scope)], w.deps)).toBe(0);
    const acme = bestandFile(w.dir, "acme");
    const beta = bestandFile(w.dir, "beta");
    expect(await main(["run", ...ABC, "--bestand", `acme=${beta}`, "--bestand", `beta=${acme}`], w.deps)).toBe(69);
    expect(w.err).toEqual(["acme error=bestand-refused scope acme: the bestand file was written for another scope", "beta error=bestand-refused scope beta: the bestand file was written for another scope"]);
    expect(w.sent).toEqual([]);
    expect(runDirs(w.dir)).toEqual([]);
    expect(await main(["run", ...ABC, "--bestand", `acme=${acme}`, "--bestand", `beta=${beta}`], w.deps)).toBe(2);
  });

  it("R2: a search where stage c did not run ends stage-c-missing (69), without a history line", async () => {
    const w = world(undefined, KEY);
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(69);
    expect(w.sent.length).toBeGreaterThan(0);
    expect(w.err).toContainEqual(expect.stringMatching(/^acme error=stage-c-missing scope acme: stage c did not run for every search: \{"failed: provider answered 500":\d+\}$/));
    expect(w.out.at(-2)).toBe("acme fehler stage-c-missing");
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
  });

  it("R1: with two scopes the jev lines add up to jev total; a cap below one call's ceiling ends cost-cap (69) without a call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["acme", "beta"]);
    for (const scope of ["acme", "beta"]) expect(await main(["freeze", "--scope", scope, "--from", sourceFile(false, scope)], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w, ["acme", "beta"])], w.deps)).toBe(2);
    const jevLines = w.out.filter((line) => line.includes(" jev calls="));
    expect(jevLines.map((line) => line.split(" ")[0])).toEqual(["acme", "beta"]);
    const field = (line: string, name: string): number => Number(new RegExp(` ${name}=([0-9.]+)`).exec(line)?.[1]);
    const total = w.out.at(-1) ?? "";
    expect(total).toMatch(/^jev total /);
    for (const name of ["calls", "input_tokens"]) expect(jevLines.reduce((sum, line) => sum + field(line, name), 0)).toBe(field(total, name));
    expect(field(total, "calls")).toBe(w.sent.length);
    // each line rounds its USD to five places: the sum may differ from the total by half a unit per line
    expect(Math.abs(jevLines.reduce((sum, line) => sum + field(line, "usd"), 0) - field(total, "usd"))).toBeLessThanOrEqual(0.000005 * jevLines.length + 1e-12);
    w.sent.length = 0;
    expect(await main(["run", ...abcOf(w, ["acme", "beta"]), "--max-usd", "0.0000001"], w.deps)).toBe(69);
    expect(w.sent).toEqual([]);
    expect(w.err).toContainEqual(expect.stringMatching(/^acme error=cost-cap /));
    expect(w.out.at(-1)).toBe("jev total jev_model=jev-1.16.0 calls=0 unmetered_calls=0 input_tokens=0 booked_tokens=0 usd=0.00000 max_usd=1e-7");
  });
});

describe("eval:nutzen run --variant (SCHNITT §7.12, F6)", () => {
  const PROPOSAL = "Black hooks come from the warehouse in Hamburg.";
  const variantLines = (w: World): string[] => w.out.filter((line) => line.includes(' variant='));

  it("--variant, --features, --request and --dry-run need --stages abc; an unknown variant or feature is refused (64)", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    for (const extra of [["--variant", "pool"], ["--features", "statement"], ["--request", "purpose-stated"], ["--dry-run"]]) expect(await main(["run", ...AB, ...extra], w.deps), extra.join(" ")).toBe(64);
    expect(await main(["run", ...abcOf(w), "--variant", "prod"], w.deps)).toBe(64);
    expect(await main(["run", ...abcOf(w), "--variant", "jev-only", "--features", "statement,colour", "--dry-run"], w.deps)).toBe(64);
    expect(w.sent).toEqual([]);
  });

  it("every variant needs --bestand, the dry run too: bestand-refused (69) before any copy or call", async () => {
    for (const variants of ["production", "pool", "jev-only", "production,pool,jev-only"]) {
      for (const dry of [[], ["--dry-run"]]) {
        const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
        expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
        expect(await main(["run", ...ABC, "--variant", variants, ...dry], w.deps), `${variants} ${dry.join("")}`).toBe(69);
        expect(w.err).toContainEqual(expect.stringMatching(/^privat error=bestand-refused /));
        expect([w.sent, w.runDirModes]).toEqual([[], []]);
      }
    }
  });

  it("jev-only outside privat and sylvester-ug and an unreleased request end release-missing (69) before any copy; the dry run is excepted", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile(true)], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w), "--variant", "jev-only"], w.deps)).toBe(69);
    expect(w.err).toContainEqual(expect.stringMatching(/^- error=release-missing /));
    expect(await main(["run", ...abcOf(w), "--variant", "jev-only", "--request", "purpose-stated"], w.deps)).toBe(69);
    expect(w.err.at(-1)).toMatch(/^- error=release-missing request purpose-stated /);
    // a request belongs to jev-only: with production alone it is a usage error
    expect(await main(["run", ...abcOf(w), "--variant", "production", "--request", "purpose-stated"], w.deps)).toBe(64);
    expect([w.sent, w.runDirModes]).toEqual([[], []]);
    expect(await main(["run", ...abcOf(w), "--variant", "jev-only", "--request", "purpose-stated", "--dry-run"], w.deps)).toBe(0);
    expect(w.sent).toEqual([]);
  });

  it("the dry run reads no key, sends nothing, writes no history and gives calls, cache hits, ceiling tokens and USD per variant", async () => {
    const w = world(undefined, null, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "production,pool,jev-only", "--dry-run"], w.deps)).toBe(0);
    expect(w.sent).toEqual([]);
    expect(existsSync(join(w.dir, "nutzen", "verlauf.jsonl"))).toBe(false);
    const dry = w.out.filter((line) => line.startsWith("privat dry "));
    expect(dry.map((line) => /variant=(\S+)/.exec(line)?.[1])).toEqual(["production", "pool", "jev-only"]);
    for (const line of dry) expect(line).toMatch(/^privat dry variant=\S+ features=\S+ request=\S+ calls=\d+ cache_hits=\d+ ceiling_tokens=\d+ usd_ceiling=\d+\.\d{5}$/);
    // pool sends the same bodies as production (T9): within a pass every one is a cache hit
    expect(dry[1]).toMatch(/ calls=0 cache_hits=[1-9]\d* /);
    expect(w.out.at(-1)).toMatch(/^dry total usd_ceiling=\d+\.\d{5} max_usd=0\.25 fits=yes$/);
  });

  it("production and pool run without a probe and jev-only with visible and the statement alone: only jev-only sends the proposal", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "production,pool"], w.deps)).toBe(2);
    expect(w.sent.some((sent) => sent.body.includes(PROPOSAL))).toBe(false);
    const before = w.sent.length;
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "jev-only"], w.deps)).toBe(2);
    expect(w.sent.slice(before).some((sent) => sent.body.includes(PROPOSAL))).toBe(true);
    expect(w.sent.slice(before).every((sent) => !sent.body.includes("source: ") && !sent.body.includes("quote: "))).toBe(true);
  });

  it("numbers per variant and case group only, one history line per variant with variant, features and request; a baseline holds for the same three", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "production,pool,jev-only"], w.deps)).toBe(2);
    const lines = variantLines(w);
    for (const variant of ["production", "pool", "jev-only"]) {
      expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^privat variant=${variant} group=frage cases=1 top1=\\d/1 top5=\\d/1 rank1_confirmed=\\d+ rank1_unconfirmed_marked=\\d+ rank1_unconfirmed_unmarked=0$`)));
      expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^privat variant=${variant} group=mail cases=0 `)));
      expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^privat variant=${variant} group=negativ cases=1 with_head=\\d+ scored_head=\\d+ abstained=\\d+ below_reranker_threshold=\\d+ coverage_covered=\\d+ coverage_partial=\\d+ coverage_none=\\d+$`)));
    }
    for (const line of [...w.out, ...w.err]) {
      expect(line).not.toContain(QUOTE);
      expect(line).not.toContain(MAIL);
      expect(line).not.toMatch(/privat-000\d/);
    }
    const entries = history(w.dir).trim().split("\n").map((line) => JSON.parse(line) as { variant?: string; features?: string[]; request?: string });
    expect(entries.map((e) => [e.variant, e.features, e.request])).toEqual([
      ["production", ["statement"], undefined],
      ["pool", ["statement"], undefined],
      ["jev-only", ["statement"], undefined],
    ]);
    // the last line (jev-only) becomes the baseline: it holds for jev-only, not for pool
    expect(await main(["baseline", "set", "--scope", "privat"], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "pool,jev-only"], w.deps)).toBe(2);
    const verdicts = w.out.filter((line) => line.startsWith("privat verdict=")).slice(-2);
    expect(verdicts.map((line) => /variant=(\S+)/.exec(line)?.[1])).toEqual(["pool", "jev-only"]);
    expect(verdicts[0]).toMatch(/verdict=no-baseline/);
    expect(verdicts[1]).toMatch(/verdict=ok/);
  });

  it("proactive: per variant the mail cases whose default request for the message shows a head, at the server's proactive threshold", async () => {
    const proactive = async (score: number): Promise<string[]> => {
      const w = world(undefined, KEY, jevAnswer("jev-1.16.0", () => score), ["privat"]);
      // one incoming mail that the confirmed statement answers
      const cases = { version: 1, scope: "privat", cases: [{ id: "gu-fixture-mail", art: "mail", text: QUESTION, expected: [{ quote: QUOTE, source: { id: MAIL, title: "Haken" } }] }] };
      writeFileSync(join(w.dir, "nutzen", "privat", "cases.json"), JSON.stringify(cases), { mode: 0o600 });
      expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
      expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "production,pool,jev-only"], w.deps)).toBe(2);
      return w.out.filter((line) => line.includes(" group=mail proactive "));
    };
    // 0.9 passes the proactive threshold of 0.5: the statement and the proposal it never saw are shown, as in production
    const above = await proactive(0.9);
    expect(above).toEqual(["production", "pool", "jev-only"].map((v) => `privat variant=${v} group=mail proactive cases=1 shown=1 heads_shown=2 abstained=0 same_as_production=1`));
    // 0.4 passes the lookup threshold of 0.3, not the proactive one: production and pool keep the best head marked weak
    // (Q10) with the proposal stage c never saw, without abstaining; jev-only scored the proposal too and drops it
    const between = await proactive(0.4);
    expect(between).toEqual([
      "privat variant=production group=mail proactive cases=1 shown=1 heads_shown=2 abstained=0 same_as_production=1",
      "privat variant=pool group=mail proactive cases=1 shown=1 heads_shown=2 abstained=0 same_as_production=1",
      "privat variant=jev-only group=mail proactive cases=1 shown=1 heads_shown=1 abstained=0 same_as_production=0",
    ]);
  });

  it("R4: a history line without a variant is production: the first --variant production run reads its unconfirmed refs", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    const source = sourceFile(true);
    expect(await main(["freeze", "--scope", "acme", "--from", source], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    rejectProposal(source);
    expect(await main(["freeze", "--scope", "acme", "--from", source], w.deps)).toBe(0);
    // production needs no release, so acme may run it
    expect(await main(["run", ...abcOf(w), "--variant", "production"], w.deps)).toBe(2);
    expect(w.out.find((line) => line.startsWith("acme verdict=") && line.includes(" variant=production "))).toMatch(/ unconfirmed_wrong=1\/1 unconfirmed_unjudged=0 /);
  });

  it("proactive: a mail case without an expected statement counts too (measure.ts, negative mail case)", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "production,jev-only"], w.deps)).toBe(2);
    const lines = w.out.filter((line) => line.includes(" group=mail proactive "));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/ group=mail proactive cases=1 shown=\d+ heads_shown=\d+ abstained=\d+ same_as_production=\d+$/);
  });

  it("ablation: --features takes sets apart by ';', each a jev-only run of its own, each with its dry run line", async () => {
    const w = world(undefined, null, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    const sets = "statement,status;statement,source_type;statement,speaker_sender,date_validity,superseded";
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "jev-only", "--features", sets, "--dry-run"], w.deps)).toBe(0);
    expect(w.out.filter((line) => line.startsWith("privat dry ")).map((line) => /features=(\S+)/.exec(line)?.[1])).toEqual(["statement,status", "statement,source_type", "statement,speaker_sender,date_validity,superseded"]);
    expect(w.sent).toEqual([]);
  });

  it("S4: a run with features beyond the statement holds no variant in clear text (64) before any copy or call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    const mixed: string[][] = [
      ["--variant", "production,jev-only", "--features", "statement,status"],
      ["--variant", "pool,jev-only", "--features", "statement,source_type"],
      ["--variant", "jev-only", "--features", "statement;statement,status"],
    ];
    for (const extra of mixed) for (const dry of [[], ["--dry-run"]]) expect(await main(["run", ...abcOf(w, ["privat"]), ...extra, ...dry], w.deps), extra.join(" ")).toBe(64);
    expect([w.sent, w.runDirModes]).toEqual([[], []]);
  });

  it("R5: the free text features are gone: --features with one of them is an unknown feature (64) before any copy or call, the dry run too", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    for (const feature of ["quote", "details", "context", "subject_title"]) {
      for (const features of [`statement,${feature}`, `statement,status;statement,${feature}`]) {
        for (const dry of [[], ["--dry-run"]]) {
          expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "jev-only", "--features", features, ...dry], w.deps), `${features} ${dry.join("")}`).toBe(64);
          expect(w.err.at(-1)).toMatch(new RegExp(`unknown feature ${feature}; known: statement, source_type, date_validity, speaker_sender, status, superseded$`));
        }
      }
    }
    expect([w.sent, w.runDirModes]).toEqual([[], []]);
  });

  it("S4: with features beyond the statement, request, statement and every field go through the case's table: no name of it in any body", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat", 0, "Lena Beispiel <lena.beispiel@example.org>")], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w, ["privat"]), "--variant", "jev-only", "--features", "statement,speaker_sender,source_type,date_validity,status,superseded"], w.deps)).toBe(2);
    expect(w.sent.length).toBeGreaterThan(0);
    expect(w.sent.some((sent) => sent.body.includes("people: Person-"))).toBe(true);
    for (const sent of w.sent) for (const name of ["Lena", "Beispiel", "lena.beispiel", "example.org"]) expect(sent.body).not.toContain(name);
  });
});

describe("eval:nutzen run against the server's highest versions (SCHNITT §7.11, bestand.hoechste)", () => {
  const bodies = (w: World): string => w.sent.map((sent) => sent.body).join("\n");
  const STATEMENT = "Ask for the delivery time of black hooks first.";
  const line = (aussagen: number, quellen: number, faelle: number): string =>
    `acme bestand gesperrt_aussagen=0 gesperrt_quellen=0 nicht_vorhanden_aussagen=0 nicht_vorhanden_quellen=0 fassung_fehlt_aussagen=0 fassung_fehlt_quellen=0 veraltet_aussagen=${String(aussagen)} veraltet_quellen=${String(quellen)} faelle_ausgenommen=${String(faelle)}`;

  it("a list without bestand.anzahl.hoechste, with another count, a target twice or a version 0 is refused (69) before any call", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const target = sourcePairOf(w.dir, "acme", MAIL);
    const refusedLists: Parameters<typeof bestandFile>[2][] = [{ counts: { fassung_hoechste: null } }, { counts: { fassung_hoechste: 99 } }, { extra: [`bestand.hoechste.${sha(target)}=1`] }, { highest: { [target]: 0 } }];
    for (const opts of refusedLists) {
      expect(await main(["run", ...ABC, "--bestand", `acme=${bestandFile(w.dir, "acme", opts)}`], w.deps), JSON.stringify(opts)).toBe(69);
      expect(w.err.at(-1)).toMatch(/^acme error=bestand-refused /);
    }
    expect(w.sent).toEqual([]);
  });

  it("equal versions are sent; a source the copy holds in version 1 while the server holds 2 is withheld with its statements and its case", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    expect(await main(["run", ...abcOf(w)], w.deps)).toBe(2);
    expect(bodies(w)).toContain(STATEMENT);
    expect(w.out.at(-5)).toBe(line(0, 0, 0));
    w.sent.length = 0;
    expect(await main(["run", ...ABC, "--bestand", `acme=${bestandFile(w.dir, "acme", { highest: { [sourcePairOf(w.dir, "acme", MAIL)]: 2 } })}`], w.deps)).toBe(2);
    for (const text of [STATEMENT, QUOTE]) expect(bodies(w)).not.toContain(text);
    expect(w.out.at(-5)).toBe(line(1, 1, 1));
  });

  it("a rule the copy holds in version 2 while the server holds 3 is withheld with its case", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const [rule] = highestOf(w.dir, "acme").filter(([target]) => target.startsWith("rule/"));
    expect(rule?.[1]).toBe(2);
    expect(await main(["run", ...ABC, "--bestand", `acme=${bestandFile(w.dir, "acme", { highest: { [rule?.[0] ?? ""]: 3 } })}`], w.deps)).toBe(2);
    expect(bodies(w)).not.toContain(STATEMENT);
    expect(w.out.at(-5)).toBe(line(1, 0, 1));
  });

  it("a rule the server names no highest version for is withheld with its case (bestand.ts, missing pair)", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"));
    expect(await main(["freeze", "--scope", "acme", "--from", sourceFile()], w.deps)).toBe(0);
    const all = highestOf(w.dir, "acme");
    const [rule] = all.filter(([target]) => target.startsWith("rule/"));
    // null drops the line for this rule; bestand.anzahl.hoechste follows the list, one lower than the copy's pairs
    const list = bestandFile(w.dir, "acme", { highest: { [rule?.[0] ?? ""]: null } });
    expect(readFileSync(list, "utf8")).toContain(`bestand.anzahl.hoechste=${String(all.length - 1)}\n`);
    expect(await main(["run", ...ABC, "--bestand", `acme=${list}`], w.deps)).toBe(2);
    expect(bodies(w)).not.toContain(STATEMENT);
    expect(w.out.at(-5)).toBe(line(1, 0, 1));
  });

  it("holds for every variant: an outdated source sends neither its statement nor its proposal under jev-only", async () => {
    const w = world(undefined, KEY, jevAnswer("jev-1.16.0"), ["privat"]);
    expect(await main(["freeze", "--scope", "privat", "--from", sourceFile(true, "privat")], w.deps)).toBe(0);
    const list = bestandFile(w.dir, "privat", { highest: { [sourcePairOf(w.dir, "privat", MAIL)]: 2 } });
    expect(await main(["run", ...ABC, "--bestand", `privat=${list}`, "--variant", "production,pool,jev-only"], w.deps)).toBe(2);
    for (const text of [STATEMENT, "Black hooks come from the warehouse in Hamburg.", QUOTE]) expect(bodies(w)).not.toContain(text);
    expect(w.out).toContainEqual(expect.stringMatching(/^privat bestand .* veraltet_aussagen=2 veraltet_quellen=1 faelle_ausgenommen=1$/));
  });
});
