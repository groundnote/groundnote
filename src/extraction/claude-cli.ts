import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ExtractionModel, ModelLimits, RenderedPrompt, Usage } from "../contracts/extraction.js";
import { unwrapAnswer, wrappedSchema } from "./prompt.js";

/**
 * The model of the subscription runner (decision 2 of 2026-11-06): `claude -p` with every built-in
 * tool, every MCP server, every settings file and every CLAUDE.md switched off, in an empty temporary directory. The
 * prompt goes in on stdin, so no source text lands in a process list or on disk. A subscription has no
 * price per call: `cost_usd` is null, and the server books the list cost of the usage against the cap.
 */

/** `--safe-mode` keeps CLAUDE.md, auto-memory, skills, plugins and hooks of the runner's account out, and the login works. */
export const CLAUDE_ARGS = ["-p", "--output-format", "json", "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--setting-sources", ""] as const;

const Answer = z.object({
  result: z.string(),
  /** Set with `--json-schema`: the answer the CLI checked against the schema. */
  structured_output: z.unknown().optional(),
  is_error: z.boolean().optional(),
  usage: z
    .object({
      input_tokens: z.number().int().min(0).default(0),
      output_tokens: z.number().int().min(0).default(0),
      cache_read_input_tokens: z.number().int().min(0).default(0),
      cache_creation_input_tokens: z.number().int().min(0).default(0),
    })
    .prefault({}),
});

/**
 * Reads the JSON the CLI prints; usage counts cached input too, since it is input the model read, and says
 * how much of it was cache reads and writes, which the server books at their own rates. With
 * `--json-schema` the structured answer is the text, else the plain result.
 */
export function parseCliAnswer(stdout: string): { text: string; usage: Usage } {
  const answer = Answer.parse(JSON.parse(stdout));
  if (answer.is_error === true) throw new Error("the model answered with an error");
  const u = answer.usage;
  return {
    text: answer.structured_output === undefined ? answer.result : JSON.stringify(unwrapAnswer(answer.structured_output)),
    usage: {
      input_tokens: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
      output_tokens: u.output_tokens,
      cache_read_input_tokens: u.cache_read_input_tokens,
      cache_creation_input_tokens: u.cache_creation_input_tokens,
      cost_usd: null,
    },
  };
}

/** What the CLI needs to find itself and its login; the runner's grant token stays out (§11). */
const CHILD_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL"] as const;

export function childEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(CHILD_ENV.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]])));
}

export interface ClaudeCliDeps {
  command: string;
  model: string | null;
  /** Kills a call that runs longer; the lease would run out anyway. */
  timeoutMs: number;
  spawnFn?: typeof spawn;
}

/** One call of the CLI as the server framed it: the system text and the wrapped answer schema as arguments, the user text on stdin. */
export interface ClaudeCall {
  prompt: RenderedPrompt;
  /** A schema with the result under `answer` (`wrappedSchema`); server text, never source text. */
  schema: Record<string, unknown>;
  model: string | null;
}

/** Runs `claude -p` once with `CLAUDE_ARGS` in an empty temporary directory and the reduced environment of `childEnv`. */
export function claudeCall(deps: Omit<ClaudeCliDeps, "model">, call: ClaudeCall): Promise<{ text: string; usage: Usage }> {
  const run = deps.spawnFn ?? spawn;
  const cwd = mkdtempSync(join(tmpdir(), "groundnote-runner-"));
  // The schema is server text, never source text, so it may stand in the argument list.
  const args = [...CLAUDE_ARGS, "--system-prompt", call.prompt.system, "--json-schema", JSON.stringify(call.schema), ...(call.model === null ? [] : ["--model", call.model])];
  return new Promise<{ text: string; usage: Usage }>((resolve, reject) => {
    const child = run(deps.command, args, { cwd, env: childEnv(), stdio: ["pipe", "pipe", "ignore"], timeout: deps.timeoutMs });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", reject);
    // A CLI that dies before reading stdin ends with a code; the broken pipe must not end the runner.
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`claude exited with ${String(code)}`));
        return;
      }
      try {
        resolve(parseCliAnswer(out));
      } catch (error) {
        reject(error instanceof Error ? error : new Error("unreadable answer"));
      }
    });
    child.stdin.end(call.prompt.user);
  }).finally(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
}

export function claudeCliModel(deps: ClaudeCliDeps): ExtractionModel {
  return {
    complete: (prompt: RenderedPrompt, limits: ModelLimits) => claudeCall(deps, { prompt, schema: wrappedSchema(limits.schema), model: deps.model }),
  };
}
