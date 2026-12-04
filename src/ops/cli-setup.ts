import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { parseEnv } from "../config/env.js";
import { StartupError } from "../config/errors.js";
import { ConfigFile, loadConfigFile, type Config } from "../config/file.js";
import { INSTANCE_KEY } from "../keys/directory.js";
import { intFlag, JSON_FLAG, none, validate } from "./cli-args.js";
import { writeOnce } from "./cli-config.js";
import { callOps, createdGrant, grantBody, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, type CommandIo, type OpsCall, visible } from "./cli-io.js";
import { keyDirectory, registerKey } from "./cli-keys.js";

/**
 * `groundnote setup files|service` (cli.md §5): the hand steps of a new instance. `files` writes `groundnote.json` and
 * the ops environment file once; `service` then runs over the ops socket what an operator would type: `scope create`,
 * `key create`, `grants add`. Neither sets an `approval` block, touches Cloudflare or writes a Claude token.
 */

/** 32 random bytes as base64url: 43 characters, above the 32 the service requires (`MIN_SECRET_LENGTH`). */
const secret = (): string => randomBytes(32).toString("base64url");

const Https = z.url({ protocol: /^https$/, error: "must be an https URL" });

/** A value of the environment file: absolute and without a character that systemd or `docker --env-file` would read otherwise. */
const EnvPath = z
  .string()
  .refine(isAbsolute, { error: "must be an absolute path" })
  .regex(/^[^\s"'`$\\#]+$/u, "must hold no blank, quote, $, backslash or #");

/** What the schema of `groundnote.json` does not already refuse: plain http and an unknown `at_rest`. */
const FileInputs = z.object({
  "public-url": Https,
  "team-domain": Https,
  "deadman-url": Https,
  "at-rest": z.enum(["luks", "attested"]),
  config: EnvPath,
  "data-dir": EnvPath,
  "key-dir": EnvPath,
});

const FILE_FLAGS = [
  "config",
  "ops-env",
  "instance",
  "zone",
  "public-url",
  "team-domain",
  "aud-mcp",
  "aud-approval",
  "aud-api",
  "at-rest",
  "data-dir",
  "key-dir",
  "backup-directory",
  "deadman-url",
  "retention-days",
] as const;

type FileFlag = (typeof FILE_FLAGS)[number];

/** A flag's value, or at a terminal the answer to its prompt; without a terminal a missing flag is a usage error. */
async function given(io: CommandIo, flag: string, value: string | undefined): Promise<string> {
  if (value !== undefined) return value;
  if (!io.stdin.isTTY) throw new CommandUsageError(`--${flag} is required`);
  return (await io.stdin.readLine(`${flag}: `)).trim();
}

async function fileInputs(io: CommandIo, values: Partial<Record<FileFlag, string>>, scopes: string[] | undefined): Promise<{ inputs: Record<FileFlag, string>; scopes: string[] }> {
  const inputs = {} as Record<FileFlag, string>;
  for (const flag of FILE_FLAGS) inputs[flag] = await given(io, flag, values[flag]);
  const names = scopes ?? (await given(io, "scope", undefined)).split(",").map((s) => s.trim());
  return { inputs, scopes: names };
}

/** `--attested-at` belongs to `--at-rest attested` alone: the day the person checked the volume, never filled in. */
async function attestedAt(io: CommandIo, atRest: string, value: string | undefined): Promise<string | undefined> {
  if (atRest !== "attested") {
    if (value !== undefined) throw new CommandUsageError("--attested-at is only for --at-rest attested");
    return undefined;
  }
  return given(io, "attested-at", value);
}

function configJson(inputs: Record<FileFlag, string>, scopes: readonly string[], attested: string | undefined): Record<string, unknown> {
  return {
    instance: inputs.instance,
    zone: inputs.zone,
    public_url: inputs["public-url"],
    scopes: scopes.map((name) => ({ name, providers_allowed: ["anthropic"] })),
    access: { team_domain: inputs["team-domain"], aud_mcp: inputs["aud-mcp"], aud_approval: inputs["aud-approval"], aud_api: inputs["aud-api"] },
    search: {},
    backup: { kind: "copy", directory: inputs["backup-directory"], deadman_url: inputs["deadman-url"], retention_days: intFlag(inputs["retention-days"], "--retention-days") },
    at_rest: attested === undefined ? { kind: "volume" } : { kind: "volume", attested_at: attested },
  };
}

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every target must be new and its directory must exist and be writable for this user, before the first byte is written
 * and before the first ops call: a grant whose token file cannot be written would exist without its token. A file with a
 * secret also needs a directory no group or other user may write to, where nobody else can place or swap it.
 */
function checkTargets(paths: readonly string[], command: string, secret: boolean): void {
  for (const path of paths) {
    if (existsSync(path)) throw new CommandError("target-exists", `${path} exists; ${command} never overwrites (delete it first)`);
    const dir = dirname(path);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new CommandError("target-dir-missing", `${dir} is no directory; create it first`);
    if (!writable(dir)) throw new CommandError("target-dir-unwritable", `${dir} is not writable for this user; run as its owner or choose another directory`);
    if (secret && (statSync(dir).mode & 0o022) !== 0) throw new CommandError("target-dir-unsafe", `${dir} is writable by its group or by others; a file with a secret needs a directory only its owner writes to (chmod go-w)`);
  }
}

/** The service's own check of the environment, on what is about to be written; a path it refuses stops the run. */
function checkedEnv(raw: Record<string, string>): void {
  try {
    parseEnv(raw);
  } catch (error) {
    if (error instanceof StartupError) throw new CommandUsageError(error.message, error.reason);
    throw error;
  }
}

const setupFiles: OpsHandler = async (args, io) => {
  const options = Object.fromEntries(FILE_FLAGS.map((flag) => [flag, { type: "string" }])) as Record<FileFlag, { type: "string" }>;
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { ...JSON_FLAG, ...options, scope: { type: "string", multiple: true }, "attested-at": { type: "string" } },
  });
  none(positionals);
  const { inputs, scopes } = await fileInputs(io, values, values.scope);
  const attested = await attestedAt(io, inputs["at-rest"], values["attested-at"]);
  inputs["ops-env"] = resolve(io.cwd, inputs["ops-env"]);
  validate(FileInputs, inputs, "the setup input");
  const config = configJson(inputs, scopes, attested);
  validate(ConfigFile, config, "groundnote.json");
  const env = {
    GROUNDNOTE_AUTH_MODE: "cloudflare-access",
    GROUNDNOTE_CONFIG: inputs.config,
    GROUNDNOTE_DATA_DIR: inputs["data-dir"],
    GROUNDNOTE_KEY_DIR: inputs["key-dir"],
    GROUNDNOTE_OPS_TOKEN: secret(),
    GROUNDNOTE_SESSION_SECRET: secret(),
  };
  checkedEnv(env);
  checkTargets([inputs.config], "setup files", false);
  checkTargets([inputs["ops-env"]], "setup files", true);
  writeOnce(inputs.config, `${JSON.stringify(config, null, 2)}\n`, 0o644, "setup files");
  const lines = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  writeOnce(inputs["ops-env"], `# Written once by groundnote setup files. Holds the ops token and the session secret: never print or commit it.\n${lines.join("\n")}\n`, 0o600, "setup files");
  emit(io, values.json, { config: inputs.config, ops_env: inputs["ops-env"] }, () => {
    io.stderr(`wrote ${inputs.config}\nwrote ${inputs["ops-env"]} (mode 600) with GROUNDNOTE_OPS_TOKEN and GROUNDNOTE_SESSION_SECRET\n`);
    io.stderr("next: start the service with this environment, then run groundnote setup service as the user that owns the data directory\n");
  });
  return EXIT.ok;
};

/** The runners `setup service` prepares: the token file name, the one right and the label of each service grant. */
const RUNNERS = {
  extraction: { file: "runner.token", rights: "extract", label: "extraction runner" },
  judge: { file: "judge.token", rights: "judge", label: "sample judge" },
} as const;

type RunnerName = keyof typeof RUNNERS;

const Runner = z.enum(["extraction", "judge"]);

/** The client id of an Access service token, as it travels in a header; at most the 200 characters `POST /ops/grants` takes. */
const AccessCommonName = z
  .string()
  .regex(/^[\x21-\x7e]+$/u, "must be visible ASCII (! to ~): no blank, no line break")
  .max(200);

const ServiceInputs = z.object({
  email: z.email(),
  runners: z.array(Runner),
  access: z.array(z.object({ runner: Runner, client_id: AccessCommonName })),
});

/** `--runner-access-common-name <runner>=<client id>`, split at the first `=`; the schema checks both halves. */
function accessPairs(values: readonly string[] | undefined): { runner: string; client_id: string }[] {
  return (values ?? []).map((value) => {
    const at = value.indexOf("=");
    if (at < 0) throw new CommandUsageError("--runner-access-common-name takes <runner>=<client id>");
    return { runner: value.slice(0, at), client_id: value.slice(at + 1) };
  });
}

/**
 * One grant per runner: a runner bound to an Access client id has no bearer token, so it cannot also be a `--runner`.
 * One client id per runner as well: the service holds one active grant per `(auth, identity)`, so a second grant on the
 * same id would stop the run at `grant-exists` after the first was created.
 */
function accessRunners(pairs: readonly { runner: RunnerName; client_id: string }[], bearer: readonly RunnerName[]): Map<RunnerName, string> {
  const bound = new Map<RunnerName, string>();
  for (const { runner, client_id } of pairs) {
    if (bound.has(runner)) throw new CommandUsageError(`--runner-access-common-name names ${runner} twice`);
    if (bearer.includes(runner)) throw new CommandUsageError(`${runner} is given with --runner and with --runner-access-common-name; choose one`);
    if ([...bound.values()].includes(client_id)) throw new CommandUsageError(`${runner} has the Access client id of another runner; each runner needs a service token of its own`);
    bound.set(runner, client_id);
  }
  return bound;
}

function configOf(io: CommandIo): Config {
  try {
    return loadConfigFile(resolve(io.cwd, io.env.GROUNDNOTE_CONFIG ?? "./groundnote.json"));
  } catch (error) {
    if (error instanceof StartupError) throw new CommandError(error.reason, error.message);
    throw error;
  }
}

/** One service grant; its token goes to a new file of mode 0600 and nowhere else. */
async function serviceGrant(ops: () => OpsCall, scopes: string[], runner: RunnerName, path: string): Promise<string> {
  const spec = RUNNERS[runner];
  const created = createdGrant(await callOps(ops, "grantsAdd", { body: grantBody({ kind: "service", scope: scopes, rights: spec.rights, label: spec.label }) }));
  if (created.token === undefined) throw new CommandError("unexpected-response", `the answer for grant ${visible(created.id)} holds no token: disable it with grants disable`);
  try {
    writeOnce(path, `${created.token}\n`, 0o600, "setup service");
  } catch (error) {
    const reason = error instanceof CommandError ? error.message : String(error);
    throw new CommandError("token-file-unwritten", `${reason}; grant ${visible(created.id)} exists without its token: disable it with grants disable`);
  }
  return created.id;
}

/** One service grant on the client id of an Access service token: the answer holds no token, nothing is written. */
async function accessGrant(ops: () => OpsCall, scopes: string[], runner: RunnerName, clientId: string): Promise<string> {
  const spec = RUNNERS[runner];
  const body = grantBody({ kind: "service", scope: scopes, rights: spec.rights, label: spec.label, "access-common-name": clientId });
  return createdGrant(await callOps(ops, "grantsAdd", { body })).id;
}

const setupService: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      ...JSON_FLAG,
      "person-email": { type: "string" },
      runner: { type: "string", multiple: true },
      "token-dir": { type: "string" },
      "runner-access-common-name": { type: "string", multiple: true },
    },
  });
  none(positionals);
  const email = await given(io, "person-email", values["person-email"]);
  const input = { email, runners: [...new Set(values.runner ?? [])], access: accessPairs(values["runner-access-common-name"]) };
  validate(ServiceInputs, input, "the setup input");
  const { runners, access: pairs } = ServiceInputs.parse(input);
  const access = accessRunners(pairs, runners);
  const chosen = (Object.keys(RUNNERS) as RunnerName[]).filter((r) => runners.includes(r) || access.has(r));
  if (runners.length > 0 && values["token-dir"] === undefined) throw new CommandUsageError("--token-dir is required with --runner");
  const tokenDir = values["token-dir"] === undefined ? "" : resolve(io.cwd, values["token-dir"]);
  const tokenFile = (r: RunnerName): string => join(tokenDir, RUNNERS[r].file);
  const tokenFiles = chosen.filter((r) => !access.has(r)).map(tokenFile);
  checkTargets(tokenFiles, "setup service", true);
  const keys = keyDirectory(io);
  const scopes = configOf(io).scopes.map((s) => s.name);
  for (const name of scopes) {
    await callOps(ops, "scopeCreate", { body: { name } });
    io.stderr(`created scope ${name}\n`);
  }
  const created: { owner: string; key_id: string; file: string }[] = [];
  for (const owner of [INSTANCE_KEY, ...scopes]) {
    const { registered, file } = await registerKey(io, ops, keys, owner, false);
    created.push({ owner, key_id: registered.key_id, file });
    io.stderr(`created key ${visible(registered.key_id)} for ${owner}, identity file ${file}\n`);
  }
  io.stderr("keep a second copy of every identity file in a vault: without it every backup under that key is unreadable\n");
  const person = createdGrant(await callOps(ops, "grantsAdd", { body: grantBody({ kind: "person", email, scope: scopes, rights: "read,propose,decide" }) }));
  io.stderr(`created grant ${visible(person.id)} for ${email}\n`);
  const services: string[] = [];
  for (const runner of chosen) {
    const clientId = access.get(runner);
    if (clientId !== undefined) {
      const id = await accessGrant(ops, scopes, runner, clientId);
      services.push(id);
      io.stderr(`created grant ${visible(id)} (${RUNNERS[runner].label}), Access client id ${clientId}, no token file\n`);
      continue;
    }
    const id = await serviceGrant(ops, scopes, runner, tokenFile(runner));
    services.push(id);
    io.stderr(`created grant ${visible(id)} (${RUNNERS[runner].label}), token in ${tokenFile(runner)} (mode 600)\n`);
  }
  emit(io, values.json, { scopes, keys: created, grants: [person.id, ...services], token_files: tokenFiles }, () => {
    io.stderr("next: groundnote backup run, groundnote backup probe, then groundnote doctor\n");
  });
  return EXIT.ok;
};

export const SETUP_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "setup files": setupFiles,
  "setup service": setupService,
};
