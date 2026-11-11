import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { SERVICE_BEARER } from "../config/bearer-format.js";
import { CommandError, type CommandIo } from "./cli-io.js";

/** Credentials of the CLI (cli.md §3): the environment or `cli.json`, never merged, never in argv. */

const ServiceToken = z.string().regex(SERVICE_BEARER);
const Jwt = z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

export const CliFile = z
  .object({ url: z.url(), token: ServiceToken.optional(), api_access_jwt: Jwt.optional(), access_jwt: Jwt.optional() })
  .strict()
  .refine((c) => c.token !== undefined || c.api_access_jwt !== undefined || c.access_jwt !== undefined, {
    message: "token, api_access_jwt or access_jwt is required",
  });
export type CliFile = z.infer<typeof CliFile>;

export const SECRET_KEYS = ["token", "api_access_jwt", "access_jwt"] as const;
export type SecretKey = (typeof SECRET_KEYS)[number];

const ENV_OF: Readonly<Record<SecretKey, string>> = {
  token: "GROUNDNOTE_API_TOKEN",
  api_access_jwt: "GROUNDNOTE_API_ACCESS_JWT",
  access_jwt: "GROUNDNOTE_ACCESS_JWT",
};

/** Where a credential goes: a service bearer or a person's Access JWT. */
export interface Credential {
  url: string;
  kind: "bearer" | "access";
  secret: string;
}

type Env = Pick<CommandIo, "env" | "home">;

export function cliConfigPath(io: Env): string {
  const xdg = io.env.XDG_CONFIG_HOME;
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : join(io.home, ".config");
  return join(base, "groundnote", "cli.json");
}

const present = (value: string | undefined): string | undefined => (value === undefined || value === "" ? undefined : value);

/** True when the environment is the only source: `GROUNDNOTE_URL` and at least one credential variable. */
export function environmentIsSource(io: Env): boolean {
  return present(io.env.GROUNDNOTE_URL) !== undefined && SECRET_KEYS.some((key) => present(io.env[ENV_OF[key]]) !== undefined);
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** `null` without a file; else whether it is a regular file of this user with mode exactly 0600. */
export function fileModeOk(path: string): boolean | null {
  const stat = lstatOrUndefined(path);
  if (stat === undefined) return null;
  return stat.isFile() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600;
}

/** https, or http only for a loopback host; no user info. Returns the url without trailing slashes. */
export function checkUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return undefined;
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return undefined;
  return url.replace(/\/+$/, "");
}

function fromEnvironment(io: Env): CliFile {
  const raw: Record<string, string> = { url: io.env.GROUNDNOTE_URL ?? "" };
  for (const key of SECRET_KEYS) {
    const value = present(io.env[ENV_OF[key]]);
    if (value !== undefined) raw[key] = value;
  }
  const parsed = CliFile.safeParse(raw);
  if (!parsed.success) {
    throw new CommandError("credentials-invalid", "GROUNDNOTE_URL or a credential variable has the wrong shape (token gn_…, JWT three base64url parts)");
  }
  return parsed.data;
}

const errorCode = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);

/**
 * Reads `cli.json` through one descriptor: opened without following a symlink (and without blocking
 * on a FIFO), checked with `fstat` (regular, this user, 0600) and read from the same descriptor, so
 * the file cannot be swapped between the check and the read.
 */
function readPrivateFile(path: string): string | undefined {
  const denied = (): CommandError =>
    new CommandError("credentials-file-permissions", `${path} must be a regular file of this user with mode 600 (chmod 600 ${path})`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP" || code === "EACCES") throw denied();
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) throw denied();
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function fromFile(path: string): CliFile | undefined {
  const text = readPrivateFile(path);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CommandError("credentials-invalid", `${path} is not valid JSON`);
  }
  const parsed = CliFile.safeParse(json);
  if (!parsed.success) throw new CommandError("credentials-invalid", `${path} needs url and one of token, api_access_jwt, access_jwt, in their shapes, and no other key`);
  return parsed.data;
}

/** The one source of this invocation; `undefined` when neither is set up. */
export function loadSource(io: Env): CliFile | undefined {
  return environmentIsSource(io) ? fromEnvironment(io) : fromFile(cliConfigPath(io));
}

function urlOf(source: CliFile): string {
  const url = checkUrl(source.url);
  if (url === undefined) throw new CommandError("credentials-invalid", "the url must be https (http only for loopback) without user info, query or fragment");
  return url;
}

const MISSING = "set GROUNDNOTE_URL with GROUNDNOTE_API_TOKEN or GROUNDNOTE_API_ACCESS_JWT, or run groundnote config init";

/** The api credential: exactly one of `token` and `api_access_jwt` (cli.md §3). */
export function apiCredential(io: Env): Credential {
  const source = loadSource(io);
  if (source === undefined) throw new CommandError("credentials-missing", MISSING);
  if (source.token !== undefined && source.api_access_jwt !== undefined) {
    throw new CommandError("credentials-ambiguous", "both a service token and an api Access JWT are set; keep exactly one");
  }
  const url = urlOf(source);
  if (source.token !== undefined) return { url, kind: "bearer", secret: source.token };
  if (source.api_access_jwt !== undefined) return { url, kind: "access", secret: source.api_access_jwt };
  throw new CommandError("credentials-missing", MISSING);
}

/** The approval credential of `export`: a person's Access JWT for the approval application. */
export function approvalCredential(io: Env): Credential {
  const source = loadSource(io);
  if (source?.access_jwt === undefined) {
    throw new CommandError("credentials-missing", "export needs a person's Access token: set GROUNDNOTE_ACCESS_JWT (cloudflared access token -app <url>)");
  }
  return { url: urlOf(source), kind: "access", secret: source.access_jwt };
}

/** The base url only (`approvals open`): the credential source's url, else `GROUNDNOTE_URL` alone. */
export function baseUrl(io: Env): string {
  const source = loadSource(io);
  if (source !== undefined) return urlOf(source);
  const url = present(io.env.GROUNDNOTE_URL);
  if (url === undefined) throw new CommandError("credentials-missing", "set GROUNDNOTE_URL or run groundnote config init");
  return urlOf({ url, token: undefined, api_access_jwt: undefined, access_jwt: undefined });
}
