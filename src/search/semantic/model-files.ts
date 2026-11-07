import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModelFile, ModelSpec } from "./models.js";

/**
 * Model files on disk (docs/search/stages-b-c.md §10). The service only reads them; `groundnote
 * model fetch` is the only writer. Every file is checked by size and SHA-256 against the pinned
 * table, so the directory mode does not decide whether a file is trusted.
 */

export type FileState = "ok" | "missing" | "size-mismatch" | "checksum-mismatch";

export interface FileCheck {
  path: string;
  state: FileState;
}

export interface ModelCheck {
  ok: boolean;
  files: FileCheck[];
}

const MAX_REDIRECTS = 5;

/** `<model dir>/<repo>/<path>`, the layout transformers.js reads with `localModelPath`. */
export function modelFilePath(spec: ModelSpec, modelDir: string, file: ModelFile): string {
  return join(modelDir, spec.repo, file.path);
}

function sha256Of(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => {
        resolve(hash.digest("hex"));
      })
      .on("error", reject);
  });
}

async function checkFile(path: string, file: ModelFile): Promise<FileState> {
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) return "missing";
    size = info.size;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    throw error;
  }
  if (size !== file.bytes) return "size-mismatch";
  return (await sha256Of(path)) === file.sha256 ? "ok" : "checksum-mismatch";
}

/** Size first (cheap), then SHA-256 streamed. */
export async function verifyModelFiles(spec: ModelSpec, modelDir: string): Promise<ModelCheck> {
  const files: FileCheck[] = [];
  for (const file of spec.files) files.push({ path: file.path, state: await checkFile(modelFilePath(spec, modelDir, file), file) });
  return { ok: files.every((f) => f.state === "ok"), files };
}

export type FetchState = "skipped" | "downloaded" | "size-mismatch" | "checksum-mismatch";

export interface FetchedFile {
  path: string;
  state: FetchState;
  bytes: number;
}

export interface ModelFetch {
  ok: boolean;
  files: FetchedFile[];
}

/** A download that could not complete (HTTP status, non-https redirect, network); no file was renamed. */
export class ModelFetchError extends Error {
  constructor(
    readonly code: "http" | "insecure-redirect" | "too-many-redirects" | "network",
    message: string,
  ) {
    super(message);
    this.name = "ModelFetchError";
  }
}

export function modelFileUrl(spec: ModelSpec, file: ModelFile): string {
  return `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${file.path}`;
}

/** Follows redirects by hand so that every hop, not only the first, must be https. */
async function getHttps(fetchFn: typeof fetch, start: string): Promise<Response> {
  let url = new URL(start);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url.protocol !== "https:") throw new ModelFetchError("insecure-redirect", `refusing ${url.protocol} URL from ${url.host}`);
    let response: Response;
    try {
      response = await fetchFn(url, { redirect: "manual" });
    } catch (error) {
      throw new ModelFetchError("network", error instanceof Error ? error.message : "fetch failed");
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || response.body === null) throw new ModelFetchError("http", `HTTP ${String(response.status)} from ${url.host}`);
    return response;
  }
  throw new ModelFetchError("too-many-redirects", `more than ${String(MAX_REDIRECTS)} redirects`);
}

/** Streams into `<path>.part` (mode 0600), hashing on the way; renames only on a SHA-256 match. */
async function download(fetchFn: typeof fetch, url: string, target: string, file: ModelFile): Promise<FetchedFile> {
  const part = `${target}.part`;
  const response = await getHttps(fetchFn, url);
  const body = response.body;
  if (body === null) throw new ModelFetchError("http", "empty body");
  await rm(part, { force: true });
  const handle = await open(part, "wx", 0o600);
  const hash = createHash("sha256");
  let bytes = 0;
  let oversized = false;
  try {
    for await (const raw of body) {
      const chunk: unknown = raw;
      if (!(chunk instanceof Uint8Array)) throw new Error("response body is not bytes");
      bytes += chunk.byteLength;
      // A body larger than the pinned size can never match; stop before it fills the disk.
      // Leaving the loop cancels the stream.
      if (bytes > file.bytes) {
        oversized = true;
        break;
      }
      hash.update(chunk);
      await handle.write(chunk);
    }
  } catch (error) {
    await handle.close();
    await rm(part, { force: true });
    throw new ModelFetchError("network", error instanceof Error ? error.message : "download aborted");
  }
  await handle.close();
  const state: FetchState = oversized || bytes !== file.bytes ? "size-mismatch" : hash.digest("hex") === file.sha256 ? "downloaded" : "checksum-mismatch";
  if (state !== "downloaded") {
    await rm(part, { force: true });
    return { path: file.path, state, bytes };
  }
  await rename(part, target);
  return { path: file.path, state, bytes };
}

/**
 * Downloads every file of the pinned revision that is not already present with the right hash.
 * Directories are created 0700, files 0600. A mismatching download is deleted and reported; an
 * HTTP or network failure throws `ModelFetchError`.
 */
export async function fetchModel(spec: ModelSpec, modelDir: string, deps: { fetch: typeof fetch }): Promise<ModelFetch> {
  const files: FetchedFile[] = [];
  for (const file of spec.files) {
    const target = modelFilePath(spec, modelDir, file);
    if ((await checkFile(target, file)) === "ok") {
      files.push({ path: file.path, state: "skipped", bytes: file.bytes });
      continue;
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    files.push(await download(deps.fetch, modelFileUrl(spec, file), target, file));
  }
  return { ok: files.every((f) => f.state === "skipped" || f.state === "downloaded"), files };
}
