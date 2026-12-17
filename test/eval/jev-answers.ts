import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import type { JevModel } from "../../src/search/rerank/jev-client.js";

const ROOT = resolve(import.meta.dirname, "../..");

/** Invented, in no real format; every output of a run is searched for it. */
export const KEY = "ts-invented-key-9876543210";

export interface Sent {
  authorization: string | undefined;
  body: string;
}

/** Scripted provider: `reply` answers each request; every request is recorded. */
export function provider(reply: (body: string, n: number) => Response): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: async (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      sent.push({ authorization: new Headers(init?.headers).get("authorization") ?? undefined, body });
      return Promise.resolve(reply(body, sent.length));
    },
  };
}

export function answer(noul: number, model?: string, inputTokens = 400): Response {
  return new Response(JSON.stringify({ ...(model === undefined ? {} : { model }), answers: { "0": { noul } }, usage: { input_tokens: inputTokens, output_tokens: 1 } }), { status: 200 });
}

export const modelIn = (sent: Sent): JevModel => (JSON.parse(sent.body) as { model: JevModel }).model;

/** Runs an evaluation program as `pnpm eval:*` does, with `KEY` in the environment and a PATH that finds no `security`. */
export async function program(file: string, args: readonly string[]): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, file), "--", ...args], { cwd: ROOT, env: { PATH: "/nonexistent", HOME: "/nonexistent", TYPESAFE_API_KEY: KEY } });
  let output = "";
  child.stdout.on("data", (c: Buffer) => (output += c.toString()));
  child.stderr.on("data", (c: Buffer) => (output += c.toString()));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  return { code, output };
}
