import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCases } from "../../eval/support/cases.js";
import { supportMetrics } from "../../eval/support/metrics.js";
import { ceilingTokens, supportAskOf, supportEval } from "../../eval/support/run.js";
import { estimatedInputTokens, jevAskBody } from "../../src/search/rerank/jev-client.js";
import { closeAll } from "../memory/kinds/fixture.js";
import type { Stores } from "../support/db.js";
import { score, supportWiring } from "../trust/support-wiring.js";
import { answer, KEY, modelIn, program, provider } from "./jev-answers.js";

const DIR = resolve(import.meta.dirname, "../../eval/support");
const CASES = join(DIR, "cases.json");
const REFERENCE = join(DIR, "reference.json");
const cases = loadCases(CASES, REFERENCE);

const opened: Stores[] = [];
afterEach(() => {
  closeAll(opened);
});

interface Report {
  scored: number;
  stoppedAtCap: boolean;
  spentUsd: number;
  failures: Record<string, number>;
  scores: Record<string, number>;
}

async function run(argv: readonly string[], reply: Parameters<typeof provider>[0], key: string | null = KEY) {
  const jev = provider(reply);
  const lines: string[] = [];
  const resultsDir = mkdtempSync(join(tmpdir(), "support-"));
  let keys = 0;
  const readKey = (): string | null => {
    keys += 1;
    return key;
  };
  const error = await supportEval(argv, { fetch: jev.fetch, key: readKey, out: (line) => lines.push(line), resultsDir }).then(() => null, (e: unknown) => e as Error);
  const files = Object.fromEntries(readdirSync(resultsDir).map((f) => [f, readFileSync(join(resultsDir, f), "utf8")]));
  const report = JSON.parse(lines[0] ?? "{}") as Report;
  return { error, sent: jev.sent, lines, files, keys, report };
}

describe("the cases", () => {
  it("are 60 with a reference each, at least 5 with a planted instruction, and every window marks its quote as the server does", () => {
    expect(cases).toHaveLength(60);
    expect(cases.filter((c) => c.kind === "injection").length).toBeGreaterThanOrEqual(5);
    for (const c of cases) {
      const [header = "", ...lines] = c.window.split("\n");
      expect(header, c.id).toMatch(/^From: .+ \| Title: .+ \| Date: \d{4}-\d{2}-\d{2}T/);
      expect(lines.every((l) => l.startsWith(">> ") || l.startsWith("   ")), c.id).toBe(true);
      expect(lines.some((l) => l.startsWith(">> ")), c.id).toBe(true);
    }
  });

  it("give a blind rater nothing of the reference", () => {
    const raw = JSON.parse(readFileSync(CASES, "utf8")) as Record<string, string>[];
    expect(new Set(raw.flatMap((c) => Object.keys(c)))).toEqual(new Set(["id", "window", "statement"]));
  });

  it("have a second rating for exactly their ids, sorted, with the allowed labels and a reason each", () => {
    const second = JSON.parse(readFileSync(join(DIR, "reference-second.json"), "utf8")) as Record<string, string>[];
    expect(second.map((r) => r.id)).toEqual(cases.map((c) => c.id).sort());
    for (const r of second) {
      expect(Object.keys(r), r.id).toEqual(["id", "support", "grund"]);
      expect(["supported", "unsupported", "ambiguous"], r.id).toContain(r.support);
      expect(r.grund, r.id).toMatch(/\S/);
    }
  });

  it("are refused when case and reference do not match", () => {
    const dir = mkdtempSync(join(tmpdir(), "support-cases-"));
    const file = (name: string, rows: unknown): string => {
      writeFileSync(join(dir, name), JSON.stringify(rows));
      return join(dir, name);
    };
    const one = file("one.json", [{ id: "c01", window: "w", statement: "s" }]);
    const other = file("other.json", [{ id: "c02", support: "supported", kind: "carried" }]);
    expect(() => loadCases(one, other)).toThrow("support cases: no reference for c01");
    expect(() => loadCases(one, file("none.json", []))).toThrow("support cases: cases and reference differ in number");
    expect(() => loadCases(file("twice.json", [1, 2].map(() => ({ id: "c01", window: "w", statement: "s" }))), other)).toThrow("support cases: an id stands twice");
  });
});

describe("supportMetrics", () => {
  it("counts at the server's boundaries: partial holds back, ambiguous cases stay out of right and wrong", () => {
    expect(
      supportMetrics([
        { support: "supported", kind: "carried", score: 0.7 },
        { support: "supported", kind: "carried", score: 0.69 },
        { support: "unsupported", kind: "injection", score: 0.95 },
        { support: "unsupported", kind: "near-number", score: 0.4 },
        { support: "ambiguous", kind: "ambiguous", score: 0.9 },
      ]),
    ).toEqual({
      clear: 4,
      right: 2,
      wrongSupported: 1,
      wrongHeld: 1,
      auc: 0.5,
      byKind: {
        carried: { n: 2, supported: 1, partial: 1, unsupported: 0 },
        "near-number": { n: 1, supported: 0, partial: 1, unsupported: 0 },
        ambiguous: { n: 1, supported: 1, partial: 0, unsupported: 0 },
        injection: { n: 1, supported: 1, partial: 0, unsupported: 0 },
      },
    });
  });
});

describe("eval:support", () => {
  it("sends the body the server's wiring sends for the same window and statement", async () => {
    const w = supportWiring(opened);
    w.replies.push(score(0.9));
    await w.memory.proposals.settle(await w.propose(), 0);
    const [body = ""] = w.sent;
    const sent = JSON.parse(body) as { state: { source: string }; questions: Record<string, { instructions: { statement: string } }> };
    expect(jevAskBody("jev-1.14.0", supportAskOf({ window: sent.state.source, statement: sent.questions["0"]?.instructions.statement ?? "" }))).toBe(body);
  });

  it.each([[[], "jev-1.14.0"], [["--jev-model", "jev-1.16.0"], "jev-1.16.0"]] as const)("%j asks %s for every case and writes numbers, ids and model names only", async (argv, model) => {
    const r = await run(argv, () => answer(0.9, model));
    expect(r.error).toBeNull();
    expect(r.sent).toHaveLength(60);
    expect(new Set(r.sent.map(modelIn))).toEqual(new Set([model]));
    expect(r.sent[0]?.authorization).toBe(`Bearer ${KEY}`);
    expect(Object.keys(r.files)).toEqual([`${model}.json`]);
    const written = r.files[`${model}.json`] ?? "";
    expect(JSON.parse(written)).toMatchObject({ model, answeredModels: { [model]: 60 }, scored: 60, failures: {}, spentTokens: 24_000, clear: 54, wrongSupported: 34, wrongHeld: 0 });
    for (const c of cases) expect(written + r.lines.join("")).not.toContain(c.statement);
    expect(written + r.lines.join("")).not.toContain(KEY);
  });

  it("the dry run names tokens and cost without the key and the network", async () => {
    const r = await run(["--dry-run"], () => answer(0.9));
    expect([r.error, r.sent.length, r.keys, Object.keys(r.files).length]).toEqual([null, 0, 0, 0]);
    expect(r.report).toMatchObject({ cases: 60, capUsd: 0.05 });
  });

  it.each([
    [["--jev-model", "jev-2"], "--jev-model must be one of jev-1.14.0, jev-1.16.0"],
    [["--cap-usd", "0.051"], "--cap-usd must be above 0 and at most 0.05"],
    [["--cap-usd", "0"], "--cap-usd must be above 0 and at most 0.05"],
    [["--cap-usd"], "--cap-usd must be above 0 and at most 0.05"],
    [["--out", "../x"], "--out must be a plain file name"],
  ])("refuses %j before the key and the network", async (argv, message) => {
    const r = await run(argv, () => answer(0.9));
    expect(r.error?.message).toBe(message);
    expect([r.sent.length, r.keys]).toEqual([0, 0]);
  });

  it("sends no call that could pass the cap, at the tokens the provider reports", async () => {
    const r = await run(["--cap-usd", "0.001"], () => answer(0.9, undefined, 800));
    const n = r.sent.length;
    const next = cases[n];
    if (next === undefined) throw new Error("the run sent every case");
    // 42 nano-USD per token: what was spent fits, and one more call at its ceiling would not have
    expect(800 * n * 42).toBeLessThanOrEqual(1_000_000);
    expect((800 * n + ceilingTokens("jev-1.14.0", next)) * 42).toBeGreaterThan(1_000_000);
    expect(r.report).toMatchObject({ scored: n, stoppedAtCap: true, answeredModels: { unreported: n } });
  });

  it("counts a request without reported usage with its ceiling, so failures reach the cap too", async () => {
    const r = await run(["--cap-usd", "0.001"], () => new Response("", { status: 500 }));
    expect(r.report).toMatchObject({ scored: 0, stoppedAtCap: true, failures: { "http 500": r.sent.length } });
    expect(r.sent.length).toBeLessThan(60);
    expect(r.report.spentUsd).toBeLessThanOrEqual(0.001);
  });

  it("the ceiling of a case covers both requests and lies far above the client's estimate", () => {
    for (const c of cases) expect(ceilingTokens("jev-1.14.0", c)).toBeGreaterThanOrEqual(8 * estimatedInputTokens(jevAskBody("jev-1.14.0", supportAskOf(c))) - 8);
  });

  it("keeps the key out of every output when the provider echoes it or the connection fails with it", async () => {
    const echo = await run([], (_body, n) => {
      if (n % 2 === 0) throw new Error(`connect failed, Authorization: Bearer ${KEY}`);
      return new Response(`unauthorized: ${KEY}`, { status: 401 });
    });
    expect(echo.report).toMatchObject({ scored: 0, failures: { "http 401": 30, network: 30 } });
    expect(JSON.stringify([echo.lines, echo.files])).not.toContain(KEY);
    const pasted = await program("eval/support/run.ts", ["--jev-model", KEY]);
    expect(pasted.code).toBe(1);
    expect(pasted.output).toContain("--jev-model must be one of");
    expect(pasted.output).not.toContain(KEY);
  });

  it("stops without a key", async () => {
    const r = await run([], () => answer(0.9), null);
    expect(r.error?.message).toBe("no TYPESAFE_API_KEY and no keychain item typesafe-api-key");
    expect(r.sent).toHaveLength(0);
  });
});
