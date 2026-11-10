import type { Stdin } from "../../../src/ops/cli-io.js";
import { runCli } from "../../../src/ops/cli-run.js";
import { tempDir } from "../../support/db.js";

/** A service token and an Access JWT of the right shapes; no test output may ever contain them. */
export const TOKEN = `gn_${"Ab3_".repeat(10)}xyz`;
export const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlLXNlY3JldA";
export const URL_BASE = "https://groundnote.example.org";

export interface Call {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: RequestInit["redirect"];
}

export interface Run {
  code: number;
  out: string;
  err: string;
  calls: Call[];
}

export interface RunOptions {
  env?: Record<string, string>;
  status?: number;
  answer?: unknown;
  stdin?: Partial<Stdin>;
  cwd?: string;
  home?: string;
  fetch?: typeof fetch;
}

export function stdinOf(text: string, isTTY = false): Stdin {
  return { isTTY, readAll: () => Promise.resolve(text), readSecret: () => Promise.resolve(text), readLine: () => Promise.resolve(text) };
}

/** Runs the CLI with an injected fetch that records each request and answers `answer` with `status`. */
export async function run(argv: string[], options: RunOptions = {}): Promise<Run> {
  const result: Run = { code: -1, out: "", err: "", calls: [] };
  const fake: typeof fetch = (input, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    result.calls.push({ url, method: init?.method ?? "GET", headers, body, redirect: init?.redirect });
    return Promise.resolve(Response.json(options.answer ?? { ok: true }, { status: options.status ?? 200 }));
  };
  result.code = await runCli(argv, {
    env: options.env ?? { GROUNDNOTE_URL: URL_BASE, GROUNDNOTE_API_TOKEN: TOKEN },
    stdout: (t) => {
      result.out += t;
    },
    stderr: (t) => {
      result.err += t;
    },
    serve: () => Promise.resolve(),
    fetch: options.fetch ?? fake,
    cwd: options.cwd ?? tempDir("groundnote-cli-cwd-"),
    home: options.home ?? tempDir("groundnote-cli-home-"),
    stdin: { ...stdinOf(""), ...options.stdin },
    ops: () => Promise.reject(new Error("ops not used")),
  });
  return result;
}

export function leaks(r: Run, ...secrets: string[]): boolean {
  return secrets.some((s) => r.out.includes(s) || r.err.includes(s));
}
