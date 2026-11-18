import type { Runner } from "../backup/runner.js";
import type { RawEnv } from "../config/env.js";
import { boundCombining } from "../security/combining.js";
import { renderResultForModel } from "../security/model-output.js";
import { isInvisible } from "../security/untrusted.js";

/** Exit codes of every command (cli.md §1, D98). */
export const EXIT = { ok: 0, failed: 1, usage: 2, verifyFailed: 3 } as const;

/** Exit 1: the call failed. `body` is what `--json` prints on stdout (the server's error body when there is one). */
export class CommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly body?: Readonly<Record<string, unknown>>,
    /** The HTTP status of a well-formed error answer of the server; absent when no such answer came. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Exit 2: the invocation is wrong. `issues` come from a client-side schema check. */
export class CommandUsageError extends Error {
  constructor(
    message: string,
    readonly code = "usage",
    readonly issues: readonly { path: readonly PropertyKey[]; message: string }[] = [],
    /** What `--json` prints on stdout instead of `{error, message, issues}`, for a command whose contract names its own line. */
    readonly body?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

/** A refusal of `node:util` `parseArgs` (an unknown option, a missing value): a usage error like `CommandUsageError`. */
export function isParseArgsError(error: unknown): error is Error {
  return error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS");
}

export interface Stdin {
  readonly isTTY: boolean;
  /** Everything up to EOF. */
  readAll(): Promise<string>;
  /** One line from the terminal with echo off; the prompt goes to stderr. */
  readSecret(prompt: string): Promise<string>;
  /** One line from the terminal with echo on, for values that are no secret (fingerprints, `ja`); the prompt goes to stderr. */
  readLine(prompt: string): Promise<string>;
}

export interface CommandIo {
  env: RawEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetch: typeof fetch;
  runner: Runner;
  cwd: string;
  home: string;
  stdin: Stdin;
  /** Whether stdout is a terminal; absent counts as none (`rule attest` refuses then). */
  stdoutIsTTY?: boolean;
  /** Whether stderr is a terminal; absent counts as none (`rule attest` shows the statement there). */
  stderrIsTTY?: boolean;
  /** Injected in tests; a real timer otherwise. */
  sleep?: (ms: number) => Promise<void>;
}

/** Answer of an ops socket call; the CLI never builds the path itself (cli-routes.ts). */
export interface OpsReply {
  status: number;
  body: unknown;
}
export type OpsCall = (method: "GET" | "POST", path: string, body?: unknown) => Promise<OpsReply>;

const OUTSIDE_PRINTABLE_ASCII = /[^\x20-\x7e]/gu;

/**
 * JSON text with every code point `isInvisible` names (C1, DEL, bidi controls, zero-width characters, U+2028/U+2029)
 * written as `\uXXXX`, above U+FFFF as its two surrogate escapes, so a host's text on stdout cannot steer a terminal or
 * reorder what a person reads (5a). Outside its strings JSON text holds ASCII only, and tab and newline of an indented
 * text are no such code point, so only string content changes and `JSON.parse` gives the same value; umlauts stay.
 */
export function escapeInvisibleJson(json: string): string {
  return json.replace(OUTSIDE_PRINTABLE_ASCII, (ch) => {
    if (!isInvisible(ch.codePointAt(0) ?? 0)) return ch;
    let escaped = "";
    for (let i = 0; i < ch.length; i += 1) escaped += `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`;
    return escaped;
  });
}

/**
 * Host text made safe to show (S5 of the 4a review): every control, bidi, zero-width or other invisible code point,
 * tab and line break included, becomes a visible `[U+XXXX]`, so a label can neither reorder nor hide what is signed.
 * So does every space other than U+0020 and every U+0020 of a run of two or more, so blanks cannot push text aside, and
 * a run of combining marks is cut to 30 (`boundCombining`) with `[+n marks]` where it was cut, so marks cannot pile
 * over the line and the display never differs silently from the signed bytes.
 */
export function visible(text: string): string {
  // Code points, not graphemes: each invisible one must be shown on its own, even inside an emoji sequence.
  const chars = Array.from(boundCombining(text, (dropped) => `[+${String(dropped)} marks]`));
  return chars.map((ch, at) => {
    const cp = ch.codePointAt(0) ?? 0;
    const spaceRun = cp === 0x20 && (chars[at - 1] === " " || chars[at + 1] === " ");
    const odd = isInvisible(cp) || cp === 0x09 || cp === 0x0a || (/\p{Zs}/u.test(ch) && cp !== 0x20) || spaceRun;
    return odd ? `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]` : ch;
  }).join("");
}

/**
 * The one writer of a `--json` line of `src/ops/**`: `JSON.stringify` escaped by `escapeInvisibleJson`, without the newline.
 * A value without JSON form (undefined, a function, a symbol) is an unexpected answer, not a TypeError.
 */
export function jsonLine(value: unknown): string {
  // The lib type says string, but JSON.stringify gives undefined for these values.
  const json = JSON.stringify(value) as string | undefined;
  if (json === undefined) throw new CommandError("unexpected-response", "the answer is not JSON");
  return escapeInvisibleJson(json);
}

/** `--json`: the answer verbatim on one line; otherwise `human` writes to stderr. */
export function emit(io: CommandIo, json: boolean | undefined, answer: unknown, human: () => void): void {
  if (json === true) io.stdout(`${jsonLine(answer)}\n`);
  else human();
}

/** Human form of an answer with foreign text: framed as on MCP (invariant 11), on stderr. */
export function renderHuman(io: Pick<CommandIo, "stderr">, value: Readonly<Record<string, unknown>>): void {
  io.stderr(`${renderResultForModel(value).text}\n`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
