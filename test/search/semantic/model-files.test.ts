import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fetchModel, ModelFetchError, modelFileUrl, verifyModelFiles } from "../../../src/search/semantic/model-files.js";
import { MODELS, type ModelSpec } from "../../../src/search/semantic/models.js";
import { tempDir } from "../../support/db.js";

const CONTENT: Record<string, Buffer> = {
  "config.json": Buffer.from('{"model_type":"xlm-roberta"}'),
  "onnx/model_quantized.onnx": Buffer.alloc(70_000, 7),
};
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

const SPEC: ModelSpec = {
  ...MODELS["granite-embedding-311m-multilingual-r2"],
  files: Object.entries(CONTENT).map(([path, content]) => ({ path, sha256: sha(content), bytes: content.length })),
};

interface FakeCall {
  url: string;
  redirect: RequestInit["redirect"];
}

/** Serves `CONTENT` under the pinned resolve URLs; `override` replaces answers per path. */
function fakeFetch(override: Record<string, () => Response> = {}): { fetch: typeof fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const fetchFn = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    calls.push({ url, redirect: init?.redirect });
    for (const [path, answer] of Object.entries(override)) if (url.endsWith(path)) return Promise.resolve(answer());
    const file = SPEC.files.find((f) => url === modelFileUrl(SPEC, f));
    const content = file === undefined ? undefined : CONTENT[file.path];
    return Promise.resolve(content === undefined ? new Response("no", { status: 404 }) : new Response(content));
  };
  return { fetch: fetchFn, calls };
}

const urlOf = (input: Parameters<typeof fetch>[0]): string => (input instanceof URL ? input.href : typeof input === "string" ? input : input.url);

const target = (dir: string, path: string): string => join(dir, SPEC.repo, path);

describe("fetchModel", () => {
  it("downloads every file from the pinned revision with modes 0700 and 0600", async () => {
    const dir = join(tempDir(), "models");
    const fake = fakeFetch();
    const result = await fetchModel(SPEC, dir, fake);
    expect(result.ok).toBe(true);
    expect(result.files.map((f) => f.state)).toEqual(["downloaded", "downloaded"]);
    expect(fake.calls.map((c) => c.url)).toEqual([
      `https://huggingface.co/ibm-granite/granite-embedding-311m-multilingual-r2/resolve/${SPEC.revision}/config.json`,
      `https://huggingface.co/ibm-granite/granite-embedding-311m-multilingual-r2/resolve/${SPEC.revision}/onnx/model_quantized.onnx`,
    ]);
    expect(fake.calls.every((c) => c.redirect === "manual")).toBe(true);
    for (const [path, content] of Object.entries(CONTENT)) {
      expect(readFileSync(target(dir, path))).toEqual(content);
      expect(statSync(target(dir, path)).mode & 0o777).toBe(0o600);
    }
    for (const d of [dir, join(dir, "ibm-granite"), join(dir, SPEC.repo), join(dir, SPEC.repo, "onnx")]) expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, SPEC.repo, "onnx"))).toEqual(["model_quantized.onnx"]);
    expect((await verifyModelFiles(SPEC, dir)).ok).toBe(true);
  });

  it("skips a present file with the right hash and replaces a wrong one", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, SPEC.repo, "onnx"), { recursive: true });
    writeFileSync(target(dir, "config.json"), CONTENT["config.json"] ?? "");
    writeFileSync(target(dir, "onnx/model_quantized.onnx"), "corrupt");
    const fake = fakeFetch();
    const result = await fetchModel(SPEC, dir, fake);
    expect(result.files.map((f) => f.state)).toEqual(["skipped", "downloaded"]);
    expect(fake.calls).toHaveLength(1);
    expect(readFileSync(target(dir, "onnx/model_quantized.onnx"))).toEqual(CONTENT["onnx/model_quantized.onnx"]);
  });

  it("deletes the .part and reports a checksum or size mismatch", async () => {
    const dir = tempDir();
    const sameSize = Buffer.from(CONTENT["config.json"] ?? "").fill(0x20);
    const fake = fakeFetch({ "config.json": () => new Response(sameSize), "model_quantized.onnx": () => new Response(Buffer.alloc(80_000)) });
    const result = await fetchModel(SPEC, dir, fake);
    expect(result.ok).toBe(false);
    expect(result.files.map((f) => f.state)).toEqual(["checksum-mismatch", "size-mismatch"]);
    expect(existsSync(target(dir, "config.json"))).toBe(false);
    expect(readdirSync(join(dir, SPEC.repo))).toEqual(["onnx"]);
    expect(readdirSync(join(dir, SPEC.repo, "onnx"))).toEqual([]);
  });

  it("follows https redirects and refuses a redirect to http", async () => {
    const dir = tempDir();
    const cdn = "https://cdn-lfs.example.org/blob";
    let ok = fakeFetch({ "config.json": () => new Response(null, { status: 302, headers: { location: cdn } }) });
    const inner = ok.fetch;
    ok = {
      calls: ok.calls,
      fetch: (input, init) => (urlOf(input) === cdn ? Promise.resolve(new Response(CONTENT["config.json"])) : inner(input, init)),
    };
    expect((await fetchModel(SPEC, dir, ok)).ok).toBe(true);

    const other = tempDir();
    const insecure = fakeFetch({ "config.json": () => new Response(null, { status: 302, headers: { location: "http://cdn.example.org/blob" } }) });
    await expect(fetchModel(SPEC, other, insecure)).rejects.toMatchObject({ code: "insecure-redirect" });
    expect(insecure.calls).toHaveLength(1);
    expect(existsSync(target(other, "config.json"))).toBe(false);
  });

  it("throws on an HTTP error and on endless redirects", async () => {
    const notFound = fakeFetch({ "config.json": () => new Response("gone", { status: 404 }) });
    await expect(fetchModel(SPEC, tempDir(), notFound)).rejects.toBeInstanceOf(ModelFetchError);
    const loop = fakeFetch({ "config.json": () => new Response(null, { status: 301, headers: { location: modelFileUrl(SPEC, SPEC.files[0] ?? { path: "", sha256: "", bytes: 0 }) } }) });
    await expect(fetchModel(SPEC, tempDir(), loop)).rejects.toMatchObject({ code: "too-many-redirects" });
  });
});

describe("verifyModelFiles", () => {
  it("names missing, size and checksum mismatches per file", async () => {
    const dir = tempDir();
    expect(await verifyModelFiles(SPEC, dir)).toEqual({
      ok: false,
      files: [
        { path: "config.json", state: "missing" },
        { path: "onnx/model_quantized.onnx", state: "missing" },
      ],
    });
    mkdirSync(join(dir, SPEC.repo, "onnx"), { recursive: true });
    writeFileSync(target(dir, "config.json"), Buffer.from(CONTENT["config.json"] ?? "").fill(0x20));
    writeFileSync(target(dir, "onnx/model_quantized.onnx"), "short");
    expect((await verifyModelFiles(SPEC, dir)).files.map((f) => f.state)).toEqual(["checksum-mismatch", "size-mismatch"]);
  });
});
