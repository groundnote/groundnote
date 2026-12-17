import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { load } from "../../eval/prefilter/items.js";
import { prefilter, prefilterAskOf } from "../../eval/prefilter/jev.js";
import { evalConfig, jevStageClient } from "../../eval/semantic/harness.js";
import { AnsweredModels, bodyCeilingTokens, jevModelArg, jevUsd } from "../../eval/semantic/jev-model.js";
import type { RerankerConfig } from "../../src/config/file.js";
import { jevAskBody, MAX_ANSWER_BYTES } from "../../src/search/rerank/jev-client.js";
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

  it("reads its copy of an endless answer no further than the JEV client's limit", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const models = new AnsweredModels(() => Promise.resolve(new Response(endless, { status: 200 })));
    const response = await models.fetch("https://jev.example.org");
    await response.body?.cancel();
    expect(models.counts).toEqual({ unreported: 1 });
    expect(pulled).toBeLessThanOrEqual(MAX_ANSWER_BYTES + 4 * chunk.byteLength);
  });

  it("lets the JEV client refuse an answer whose content-length is over the limit at once, instead of holding its cancel back (A-14376)", async () => {
    const oversized = (): Response => new Response(new Uint8Array(1024), { status: 200, headers: { "content-length": String(MAX_ANSWER_BYTES + 1) } });
    const models = new AnsweredModels(() => Promise.resolve(oversized()));
    const client = jevStageClient(KEY, "jev-1.16.0", models.fetch);
    const result = await client.score({ query: "q", statements: ["r"], deadline: performance.now() + 5000, signal: new AbortController().signal, stillSendable: () => true });
    expect(result).toMatchObject({ ok: false, reason: "invalid" });
    expect(models.counts).toEqual({ unreported: 1 });
  }, 10_000);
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
    [[], "jev-1.14.0", "jev-1.14.0-synthetic.json"],
    [["--jev-model", "jev-1.16.0"], "jev-1.16.0", "jev-1.16.0-synthetic.json"],
  ] as const)("%j asks %s for every mail and writes %s with the requested and the answered model", async (argv, model, file) => {
    const r = await run(argv, () => answer(0.8, model));
    expect(r.error).toBeNull();
    expect(new Set(r.sent.map(modelIn))).toEqual(new Set([model]));
    expect(Object.keys(r.files)).toEqual([file]);
    expect(JSON.parse(r.files[file] ?? "")).toMatchObject({ model, answeredModels: { [model]: 40 }, scored: 40 });
    expect(JSON.stringify([r.lines, r.files])).not.toContain(KEY);
  });

  it("writes --out <name>.json, so no run overwrites the recorded jev-synthetic.json, and refuses a path before the key and the network", async () => {
    const named = await run(["--out", "jev-1.14.0-run2"], () => answer(0.8, "jev-1.14.0"));
    expect(Object.keys(named.files)).toEqual(["jev-1.14.0-run2.json"]);
    const path = await run(["--out", "../jev-synthetic"], () => answer(0.8));
    expect(path.error?.message).toBe("--out must be a plain file name");
    expect([path.sent.length, path.keys]).toEqual([0, 0]);
  });

  it.each(["Privat", " privat ", "PRIVAT"])("refuses the scope %j in any spelling before the key and the network (A-14371)", async (scope) => {
    const input = join(mkdtempSync(join(tmpdir(), "prefilter-input-")), "items.jsonl");
    writeFileSync(input, JSON.stringify({ id: "x1", scope, label: 1, text: "Erfundene Notiz zur Lieferzeit." }) + "\n");
    const r = await run(["--input", input, "--scopes", scope], () => answer(0.8));
    expect(r.error?.message).toBe(`no JEV on scope ${scope}`);
    expect([r.sent.length, r.keys]).toEqual([0, 0]);
  });

  it("sends no call whose ceiling could pass the cap, also when no request reports its usage (A-14372)", async () => {
    const r = await run(["--cap-usd", "0.001"], () => new Response("", { status: 500 }));
    const ceilings = load(join(import.meta.dirname, "../../eval/prefilter/mails.json")).map((i) => bodyCeilingTokens(jevAskBody("jev-1.14.0", prefilterAskOf(i.text))));
    const upTo = (k: number): number => ceilings.slice(0, k).reduce((a, b) => a + b, 0);
    const n = r.sent.length;
    // 42 nano-USD per token, 0.001 USD are 1 000 000 nano-USD
    expect(upTo(n) * 42).toBeLessThanOrEqual(1_000_000);
    expect(upTo(n + 1) * 42).toBeGreaterThan(1_000_000);
  });

  it("stops at an unknown model before the key and the network", async () => {
    const r = await run(["--jev-model", "jev-1.15.0"], () => answer(0.8));
    expect(r.error?.message).toBe("--jev-model must be one of jev-1.14.0, jev-1.16.0");
    expect([r.sent.length, r.keys, r.lines.length]).toEqual([0, 0, 0]);
  });
});
