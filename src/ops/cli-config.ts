import { closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { RuleIdInput } from "../domain/schemas.js";
import { JSON_FLAG, none, required } from "./cli-args.js";
import { baseUrl, checkUrl, CliFile, cliConfigPath, environmentIsSource, fileModeOk, SECRET_KEYS, type SecretKey } from "./cli-credentials.js";
import { CommandError, CommandUsageError, emit, EXIT, isRecord, jsonLine, type CommandIo } from "./cli-io.js";
import type { Handler } from "./cli-read.js";

/** Local commands (cli.md §3, §4): `config path|show|init`, `approvals open`, `version`. None makes a request. */

const configPath: Handler = (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  none(rest);
  const path = cliConfigPath(io);
  if (values.json === true) io.stdout(`${jsonLine({ path, exists: existsSync(path) })}\n`);
  else io.stdout(`${path}\n`);
  return Promise.resolve(EXIT.ok);
};

/** Origin and path of a url, or `null`; never user info, query or fragment. */
function shownUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Reads the file only for the presence of keys; nothing of a secret leaves this function. */
function fileKeys(path: string): Record<string, unknown> {
  try {
    const json: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(json) ? json : {};
  } catch {
    return {};
  }
}

const configShow: Handler = (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  none(rest);
  const path = cliConfigPath(io);
  const mode = fileModeOk(path);
  const env = environmentIsSource(io);
  const source = env ? "environment" : mode === null ? "none" : "file";
  const raw: Record<string, unknown> = env
    ? { url: io.env.GROUNDNOTE_URL, token: io.env.GROUNDNOTE_API_TOKEN, api_access_jwt: io.env.GROUNDNOTE_API_ACCESS_JWT, access_jwt: io.env.GROUNDNOTE_ACCESS_JWT }
    : source === "file"
      ? fileKeys(path)
      : {};
  const set = (key: SecretKey): "set" | "not set" => (typeof raw[key] === "string" && raw[key] !== "" ? "set" : "not set");
  const shown = { source, path, url: shownUrl(raw.url), token: set("token"), api_access_jwt: set("api_access_jwt"), access_jwt: set("access_jwt"), file_mode_ok: mode };
  emit(io, values.json, shown, () => {
    io.stderr(`source: ${source}\npath: ${path}${mode === null ? " (missing)" : mode ? " (mode 600)" : " (NOT mode 600: chmod 600)"}\nurl: ${shown.url ?? "-"}\n`);
    for (const key of SECRET_KEYS) io.stderr(`${key}: ${shown[key]}\n`);
  });
  return Promise.resolve(EXIT.ok);
};

const INIT_FLAGS: Readonly<Record<string, SecretKey>> = { "token-stdin": "token", "api-access-jwt-stdin": "api_access_jwt", "access-jwt-stdin": "access_jwt" };

/** One line from stdin: piped up to EOF with the trailing newline removed, or a prompt with echo off. */
async function readSecretLine(io: CommandIo, key: SecretKey): Promise<string> {
  const text = io.stdin.isTTY ? await io.stdin.readSecret(`${key}: `) : await io.stdin.readAll();
  const line = text.replace(/\r?\n$/, "");
  if (line === "" || /[\r\n]/.test(line)) throw new CommandError("credentials-invalid", "stdin must hold exactly one line with the secret");
  return line;
}

/** Writes a file once: `wx`, and `mode` set on the descriptor, so no umask changes it; an existing file is `target-exists`. */
export function writeOnce(path: string, content: string, mode: number, command: string): void {
  let fd: number;
  try {
    fd = openSync(path, "wx", mode);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new CommandError("target-exists", `${path} exists; ${command} never overwrites (delete it first)`);
    throw error;
  }
  try {
    fchmodSync(fd, mode);
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

const configInit: Handler = async (args, io) => {
  const { values, positionals: rest } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { ...JSON_FLAG, url: { type: "string" }, "token-stdin": { type: "boolean" }, "api-access-jwt-stdin": { type: "boolean" }, "access-jwt-stdin": { type: "boolean" } },
  });
  none(rest);
  const url = checkUrl(required(values.url, "--url"));
  if (url === undefined) throw new CommandUsageError("--url must be https (http only for loopback) without user info, query or fragment", "url-invalid");
  const chosen = Object.keys(INIT_FLAGS).filter((flag) => values[flag as keyof typeof values] === true);
  const [flag] = chosen;
  const key = flag === undefined ? undefined : INIT_FLAGS[flag];
  if (chosen.length !== 1 || key === undefined) throw new CommandUsageError("give exactly one of --token-stdin, --api-access-jwt-stdin, --access-jwt-stdin");
  const path = cliConfigPath(io);
  if (existsSync(path)) throw new CommandError("target-exists", `${path} exists; config init never overwrites (delete it first)`);
  const secret = await readSecretLine(io, key);
  const file = CliFile.safeParse({ url, [key]: secret });
  if (!file.success) throw new CommandError("credentials-invalid", key === "token" ? "the token must be gn_ and 43 base64url characters" : "the JWT must be three base64url parts");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeOnce(path, `${JSON.stringify(file.data, null, 2)}\n`, 0o600, "config init");
  emit(io, values.json, { path, credential: key }, () => {
    io.stderr(`wrote ${path} (mode 600) with ${key}\n`);
  });
  return EXIT.ok;
};

const approvalsOpen: Handler = (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, rule: { type: "string" } } });
  none(rest);
  const rule = values.rule === undefined ? undefined : RuleIdInput.safeParse(values.rule).data;
  if (values.rule !== undefined && rule === undefined) throw new CommandUsageError("--rule needs a valid rule id");
  const base = baseUrl(io);
  const url = rule === undefined ? `${base}/approval` : `${base}/approval/rules/${rule}`;
  io.stdout(values.json === true ? `${jsonLine({ url })}\n` : `${url}\n`);
  return Promise.resolve(EXIT.ok);
};

const PackageJson = z.object({ version: z.string().min(1) });

export function cliVersion(): string {
  const raw: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  return PackageJson.parse(raw).version;
}

const version: Handler = (args, io) => {
  const { values, positionals: rest } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG } });
  none(rest);
  const v = cliVersion();
  io.stdout(values.json === true ? `${jsonLine({ version: v })}\n` : `${v}\n`);
  return Promise.resolve(EXIT.ok);
};

export const LOCAL_COMMANDS: Readonly<Record<string, Handler>> = {
  "config path": configPath,
  "config show": configShow,
  "config init": configInit,
  "approvals open": approvalsOpen,
  version,
};
