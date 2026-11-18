import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/ops/cli-run.js";
import { tempDir } from "../support/db.js";
import { validConfig } from "../support/config.js";

function cli(search: Record<string, unknown>, fetchFn: typeof fetch) {
  const cwd = tempDir("groundnote-cwd-");
  writeFileSync(join(cwd, "groundnote.json"), JSON.stringify({ ...validConfig(), search }));
  mkdirSync(join(cwd, "data"), { mode: 0o700 });
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: string[]): Promise<number> =>
    runCli(argv, { env: {}, stdout: (t) => out.push(t), stderr: (t) => err.push(t), serve: () => Promise.resolve(), fetch: fetchFn, cwd });
  return { cwd, out, err, run };
}

const noFetch: typeof fetch = () => Promise.reject(new Error("fetch not expected"));

describe("groundnote model", () => {
  it("verify exits 3 when the files of the configured model are missing and prints --json", async () => {
    const c = cli({ semantic: { enabled: true, model: "granite-embedding-97m-multilingual-r2", model_dir: "m" } }, noFetch);
    expect(await c.run(["model", "verify", "--json"])).toBe(3);
    const report = JSON.parse(c.out.join("")) as { model: string; model_dir: string; ok: boolean };
    expect(report).toMatchObject({ model: "granite-embedding-97m-multilingual-r2", model_dir: join(c.cwd, "data", "m"), ok: false });
    expect(c.err.join("")).toContain("FAILED onnx/model_quint8_avx2.onnx: missing");
  });

  it("fetch exits 3 on a mismatching download and leaves no file", async () => {
    const urls: string[] = [];
    const c = cli({}, (input) => {
      urls.push(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
      return Promise.resolve(new Response("not the model"));
    });
    expect(await c.run(["model", "fetch", "--model", "granite-embedding-311m-multilingual-r2"])).toBe(3);
    expect(urls[0]).toMatch(/^https:\/\/huggingface\.co\/ibm-granite\/granite-embedding-311m-multilingual-r2\/resolve\/[0-9a-f]{40}\/config\.json$/);
    expect(c.err.join("")).toContain("FAILED config.json: size-mismatch");
    expect(await c.run(["model", "verify"])).toBe(3);
  });

  it("fetch exits 1 with a code on an HTTP error, 2 on an unknown model", async () => {
    const c = cli({}, () => Promise.resolve(new Response("", { status: 503 })));
    expect(await c.run(["model", "fetch"])).toBe(1);
    expect(c.err.join("")).toContain("model-fetch-http");
    expect(await c.run(["model", "fetch", "--model", "e5"])).toBe(2);
    expect(await c.run(["model", "verify", "extra"])).toBe(2);
  });
});
