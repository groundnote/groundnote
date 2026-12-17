import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jevUsd } from "../../eval/semantic/jev-model.js";
import { semantic } from "../../eval/semantic/run.js";
import { FakeEmbedder, fakeHandle } from "../search/semantic/fake-embedder.js";
import { KEY } from "./jev-answers.js";

/** Scripted stage c: a score per question of the request, the answer naming `answeredAs`; records the model asked. */
function scorer(answeredAs: string): { fetch: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const send: typeof fetch = (_input, init) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { model: string; questions: Record<string, unknown> };
    asked.push(body.model);
    const answers = Object.fromEntries(Object.keys(body.questions).map((id, i) => [id, { noul: 1 / (i + 2) }]));
    return Promise.resolve(new Response(JSON.stringify({ model: answeredAs, answers, usage: { input_tokens: 1000, output_tokens: 1 } })));
  };
  return { fetch: send, asked };
}

/** Variant abc over the synthetic corpus with a fake embedder in place of the model files; nothing leaves the process. */
async function run(argv: readonly string[], answeredAs: string) {
  const jev = scorer(answeredAs);
  const resultsDir = mkdtempSync(join(tmpdir(), "semantic-"));
  const printed: string[] = [];
  const loadEmbedder = async () => {
    const handle = fakeHandle(new FakeEmbedder());
    await handle.ready;
    return handle;
  };
  await semantic(["--", "--variants", "abc", "--model-dir", "/nonexistent", ...argv], { fetch: jev.fetch, typesafeKey: () => KEY, loadEmbedder, out: (text) => printed.push(text), resultsDir });
  const files = Object.fromEntries(readdirSync(resultsDir).map((f) => [f, readFileSync(join(resultsDir, f), "utf8")]));
  return { asked: jev.asked, printed: printed.join("\n"), files };
}

describe("eval:semantic with --jev-model", () => {
  it("asks jev-1.16.0 in stage c, names it with the answered models, books its cost and writes latest-jev-1.16.0", async () => {
    const r = await run(["--jev-model", "jev-1.16.0"], "jev-1.16.0");
    const calls = r.asked.length;
    expect(calls).toBeGreaterThan(100);
    expect(new Set(r.asked)).toEqual(new Set(["jev-1.16.0"]));
    expect(Object.keys(r.files).sort()).toEqual(["latest-jev-1.16.0.json", "latest-jev-1.16.0.md"]);
    const report = JSON.parse(r.files["latest-jev-1.16.0.json"] ?? "{}") as { jevModel: unknown; synthetic: { jev: { calls: number; inputTokens: number; costUsd: number } } };
    expect(report.jevModel).toEqual({ requested: "jev-1.16.0", answered: { "jev-1.16.0": calls } });
    expect(report.synthetic.jev).toMatchObject({ calls, inputTokens: 1000 * calls });
    expect(report.synthetic.jev.costUsd).toBeCloseTo(jevUsd("jev-1.16.0", 1000 * calls), 12);
    expect(r.files["latest-jev-1.16.0.md"]).toContain("JEV model: requested jev-1.16.0");
    expect(r.printed + JSON.stringify(r.files)).not.toContain(KEY);
  });

  it("asks jev-1.14.0 without the flag and writes latest, where an answer that names no model counts as unreported", async () => {
    const r = await run([], "");
    expect(new Set(r.asked)).toEqual(new Set(["jev-1.14.0"]));
    expect(Object.keys(r.files).sort()).toEqual(["latest.json", "latest.md"]);
    expect(JSON.parse(r.files["latest.json"] ?? "{}")).toMatchObject({ jevModel: { requested: "jev-1.14.0", answered: { unreported: r.asked.length } } });
  });
});
