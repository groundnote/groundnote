import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { prefilter } from "../../eval/prefilter/jev.js";
import { evalConfig, jevStageClient } from "../../eval/semantic/harness.js";
import { AnsweredModels, jevModelArg, jevUsd } from "../../eval/semantic/jev-model.js";
import type { RerankerConfig } from "../../src/config/file.js";
import { answer, KEY, modelIn, program, provider } from "./jev-answers.js";

describe("jevModelArg", () => {
  it("takes jev-1.14.0 without the flag and either model with it", () => {
    expect(jevModelArg(["--", "--model", "jev-1.16.0"])).toBe("jev-1.14.0");
    expect(jevModelArg(["--jev-model", "jev-1.14.0"])).toBe("jev-1.14.0");
    expect(jevModelArg(["--dry-run", "--jev-model", "jev-1.16.0"])).toBe("jev-1.16.0");
    expect(jevModelArg(["--jev-model=jev-1.16.0"])).toBe("jev-1.16.0");
  });

  it.each([[["--jev-model", "jev-latest"]], [["--jev-model", "toString"]], [["--jev-model", "--dry-run"]], [["--jev-model"]], [["--jev-model="]]])("refuses %j", (argv) => {
    expect(() => jevModelArg(argv)).toThrow("--jev-model must be one of jev-1.14.0, jev-1.16.0");
  });

  it("books jev-1.16.0 at the price after the introductory offer, like jev-1.14.0", () => {
    expect([jevUsd("jev-1.14.0", 1_000_000), jevUsd("jev-1.16.0", 1_000_000)]).toEqual([0.042, 0.042]);
  });
});

describe("AnsweredModels", () => {
  it("counts the model each answer names, puts nothing else of the answer into the result and leaves the answer readable", async () => {
    const replies = [answer(1, "jev-1.16.0"), answer(1), answer(1, `leak ${KEY}`), new Response("no json"), new Response("", { status: 429 })];
    const models = new AnsweredModels(provider((_body, n) => replies[n - 1] ?? new Response("", { status: 500 })).fetch);
    expect(await (await models.fetch("https://jev.example.org")).json()).toMatchObject({ model: "jev-1.16.0" });
    for (let i = 1; i < replies.length; i += 1) await models.fetch("https://jev.example.org");
    expect(models.counts).toEqual({ "jev-1.16.0": 1, unreported: 3 });
  });
});

describe("eval:semantic with --jev-model", () => {
  it("asks the chosen model in stage c while the parsed config keeps its pinned one", async () => {
    const jev = provider(() => answer(0.9, "jev-1.16.0"));
    const reranker = evalConfig(["eval"], "/models", true).search.reranker;
    expect(reranker).toMatchObject({ enabled: true, model: "jev-1.14.0" });
    expectTypeOf<Extract<RerankerConfig, { enabled: true }>["model"]>().toEqualTypeOf<"jev-1.14.0">();
    const result = await jevStageClient(KEY, "jev-1.16.0", jev.fetch).score({ query: "q", statements: ["r"], deadline: performance.now() + 5000, signal: new AbortController().signal, stillSendable: () => true });
    expect(result).toMatchObject({ ok: true, scores: [0.9] });
    expect(jev.sent.map(modelIn)).toEqual(["jev-1.16.0"]);
  });

  it("stops at an unknown model before it loads the embedding model, and does not repeat the value", async () => {
    const run = await program("eval/semantic/run.ts", ["--model-dir", "/nonexistent", "--jev-model", KEY]);
    expect(run.code).not.toBe(0);
    expect(run.output).toContain("--jev-model must be one of jev-1.14.0, jev-1.16.0");
    expect(run.output).not.toContain("not usable in");
    expect(run.output).not.toContain(KEY);
  });

  it("refuses another JEV model for a Gemini judge, which would not ask it", async () => {
    const run = await program("eval/semantic/run.ts", ["--model-dir", "/nonexistent", "--judge", "gemini-relevance", "--jev-model", "jev-1.16.0"]);
    expect(run.code).not.toBe(0);
    expect(run.output).toContain("--jev-model needs --judge jev");
  });
});

describe("eval:prefilter with --jev-model", () => {
  async function run(argv: readonly string[], reply: Parameters<typeof provider>[0]) {
    const jev = provider(reply);
    const lines: string[] = [];
    const resultsDir = mkdtempSync(join(tmpdir(), "prefilter-"));
    let keys = 0;
    const key = (): string => {
      keys += 1;
      return KEY;
    };
    const error = await prefilter(argv, { fetch: jev.fetch, key, out: (line) => lines.push(line), resultsDir }).then(() => null, (e: unknown) => e as Error);
    const files = Object.fromEntries(readdirSync(resultsDir).map((f) => [f, readFileSync(join(resultsDir, f), "utf8")]));
    return { error, sent: jev.sent, lines, files, keys };
  }

  it.each([
    [[], "jev-1.14.0", "jev-synthetic.json"],
    [["--jev-model", "jev-1.16.0"], "jev-1.16.0", "jev-1.16.0-synthetic.json"],
  ] as const)("%j asks %s for every mail and writes %s with the requested and the answered model", async (argv, model, file) => {
    const r = await run(argv, () => answer(0.8, model));
    expect(r.error).toBeNull();
    expect(new Set(r.sent.map(modelIn))).toEqual(new Set([model]));
    expect(Object.keys(r.files)).toEqual([file]);
    expect(JSON.parse(r.files[file] ?? "")).toMatchObject({ model, answeredModels: { [model]: 40 }, scored: 40 });
    expect(JSON.stringify([r.lines, r.files])).not.toContain(KEY);
  });

  it("stops at an unknown model before the key and the network", async () => {
    const r = await run(["--jev-model", "jev-1.15.0"], () => answer(0.8));
    expect(r.error?.message).toBe("--jev-model must be one of jev-1.14.0, jev-1.16.0");
    expect([r.sent.length, r.keys, r.lines.length]).toEqual([0, 0, 0]);
  });
});
