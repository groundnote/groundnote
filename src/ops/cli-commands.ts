import { lexicalOptions } from "../config/lexical.js";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { BackupKind } from "../backup/fetch.js";
import { currentOpsFiles, discardedKeyIds, RestoreRefused, restoreOps, restoreScope } from "../backup/restore.js";
import { loadConfigFile, ScopeName } from "../config/file.js";
import { hasAgeHeader } from "../keys/age.js";
import { INSTANCE_KEY, KeyDirectory } from "../keys/directory.js";
import { backupNightly, backupProbe, backupReseeded, backupRun, type BackupCalls } from "./cli-backup-run.js";
import { cliVersion } from "./cli-config.js";
import { approvalCredential } from "./cli-credentials.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { callApi, deadmanPing, failure, send } from "./cli-http.js";
import { MAX_WAITS, MS_PER_S, sleepOf, waitSeconds } from "./cli-import.js";
import { CommandError, CommandUsageError, EXIT, jsonLine, type CommandIo, type OpsCall, visible } from "./cli-io.js";
import { TRUST_COMMANDS } from "./cli-trust.js";
import { APPROVAL_COMMANDS } from "./cli-approval.js";
import type { DoctorRemote } from "./doctor/gather.js";
import { runDoctor } from "./doctor/run.js";

function scopeArg(value: string | undefined): string {
  const parsed = ScopeName.safeParse(value);
  if (!parsed.success) throw new CommandUsageError("a valid scope name is required");
  return parsed.data;
}

function stamp(at: Date): string {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

const exportCommand: OpsHandler = async (args, io) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { out: { type: "string" }, json: { type: "boolean" } } });
  if (positionals.length !== 1) throw new CommandUsageError("export needs exactly one scope");
  const scope = scopeArg(positionals[0]);
  const out = resolve(io.cwd, values.out ?? `${scope}-export-${stamp(new Date())}.tar.gz.age`);
  const credential = approvalCredential(io);
  let response: Response;
  for (let waited = 0; ; waited += 1) {
    response = await send(io, credential, "export", { params: { scope } });
    if (response.ok) break;
    const body: unknown = await response.json().catch(() => undefined);
    const error = failure(response.status, body);
    // Another export is being built, or the archive does not fit the budget of unsent answers beside the others (D432):
    // a wait, like `source-busy` in `sources import`.
    if ((error.code !== "export-running" && error.code !== "answers-busy") || waited >= MAX_WAITS) throw error;
    await sleepOf(io)(waitSeconds(response) * MS_PER_S);
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (!hasAgeHeader(data)) throw new CommandError("unexpected-response", "the answer is not an age file");
  try {
    writeFileSync(out, data, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new CommandError("target-exists", `${out} exists; export never overwrites`);
    throw error;
  }
  const sha256 = createHash("sha256").update(data).digest("hex");
  if (values.json === true) io.stdout(`${jsonLine({ scope, file: out, bytes: data.length, sha256 })}\n`);
  else io.stderr(`exported ${scope} to ${out} (${String(data.length)} bytes, sha256 ${sha256})\n`);
  return EXIT.ok;
};

const VerifyAnswer = z.object({
  ok: z.boolean(),
  scopes: z.array(
    z.object({
      scope: z.string(),
      ok: z.boolean(),
      exceptions: z.array(z.string()),
      sources: z.array(z.object({ source: z.string(), ok: z.boolean(), checks: z.array(z.object({ check: z.string(), ok: z.boolean(), detail: z.string().optional() })) })),
    }),
  ),
});

const backupVerify: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { scope: { type: "string" }, json: { type: "boolean" } } });
  if (positionals.length > 0) throw new CommandUsageError(`unexpected argument ${positionals[0] ?? ""}`);
  const body = values.scope === undefined ? {} : { scope: scopeArg(values.scope) };
  const answer = await callOps(ops, "backupVerify", { body });
  const parsed = VerifyAnswer.safeParse(answer);
  if (!parsed.success) throw new CommandError("unexpected-response", "verify answer has an unknown shape");
  if (values.json === true) io.stdout(`${jsonLine(answer)}\n`);
  for (const scope of parsed.data.scopes) {
    io.stderr(`${scope.ok ? "ok    " : "FAILED"} ${visible(scope.scope)}\n`);
    for (const source of scope.sources) {
      for (const c of source.checks) io.stderr(`  ${c.ok ? "ok    " : "FAILED"} ${visible(source.source)} ${visible(c.check)}${c.detail === undefined ? "" : `: ${visible(c.detail)}`}\n`);
    }
  }
  if (parsed.data.scopes.length === 0) io.stderr("no created scope to verify\n");
  return parsed.data.ok ? EXIT.ok : EXIT.verifyFailed;
};

/** `restore --ops`: nothing of a scope, so no journal to apply; the flag only decides about the comparison with the current state. */
async function restoreOpsCommand(args: { to: string; from: BackupKind | undefined; journal: string | undefined; accept: boolean; json: boolean }, io: CommandIo): Promise<number> {
  const { to, from, journal, accept, json } = args;
  const config = loadConfigFile(io.env.GROUNDNOTE_CONFIG ?? "./groundnote.json");
  const dataDir = resolve(io.cwd, io.env.GROUNDNOTE_DATA_DIR ?? "./data");
  const keys = new KeyDirectory(io.env.GROUNDNOTE_KEY_DIR === "" ? undefined : io.env.GROUNDNOTE_KEY_DIR);
  const journalPath = journal === undefined ? undefined : resolve(io.cwd, journal);
  let report;
  try {
    const identities = await keys.load(INSTANCE_KEY, discardedKeyIds(currentOpsFiles(dataDir, journalPath), INSTANCE_KEY));
    report = await restoreOps({ dataDir, from: from ?? config.backup.kind, to: resolve(io.cwd, to), backup: config.backup, runner: io.runner, identities, journal: journalPath, acceptLostTombstones: accept });
  } catch (error) {
    if (error instanceof RestoreRefused) throw new CommandError(error.code, error.message);
    throw error;
  }
  if (json) io.stdout(`${jsonLine(report)}\n`);
  for (const c of report.checks) io.stderr(`${c.ok ? "ok    " : "FAILED"} ${c.check}${c.detail === undefined ? "" : `: ${c.detail}`}\n`);
  for (const w of report.warnings) io.stderr(`warning: ${w}\n`);
  io.stderr(report.ok ? `restored ops.sqlite to ${report.to ?? ""}\n` : "nothing written\n");
  return report.ok ? EXIT.ok : EXIT.verifyFailed;
}

const restoreCommand: OpsHandler = async (args, io) => {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { to: { type: "string" }, scope: { type: "string" }, ops: { type: "boolean" }, from: { type: "string" }, journal: { type: "string" }, "accept-lost-tombstones": { type: "boolean" }, json: { type: "boolean" } },
  });
  if (positionals.length > 0) throw new CommandUsageError(`unexpected argument ${positionals[0] ?? ""}`);
  if (values.to === undefined) throw new CommandUsageError("--to <path> is required");
  if (values.from !== undefined && values.from !== "litestream" && values.from !== "copy") {
    throw new CommandUsageError("--from must be litestream or copy (restore from an export is a later phase)");
  }
  if (values.ops === true) {
    if (values.scope !== undefined) throw new CommandUsageError("--ops takes no --scope");
    return restoreOpsCommand({ to: values.to, from: values.from, journal: values.journal, accept: values["accept-lost-tombstones"] === true, json: values.json === true }, io);
  }
  const scope = scopeArg(values.scope);
  const config = loadConfigFile(io.env.GROUNDNOTE_CONFIG ?? "./groundnote.json");
  if (!config.scopes.some((s) => s.name === scope)) throw new CommandError("scope-not-configured", scope);
  const from: BackupKind = values.from ?? config.backup.kind;
  const dataDir = resolve(io.cwd, io.env.GROUNDNOTE_DATA_DIR ?? "./data");
  const keys = new KeyDirectory(io.env.GROUNDNOTE_KEY_DIR === "" ? undefined : io.env.GROUNDNOTE_KEY_DIR);
  let report;
  try {
    const journals = currentOpsFiles(dataDir, values.journal === undefined ? undefined : resolve(io.cwd, values.journal));
    report = await restoreScope({
      dataDir,
      scope,
      from,
      to: resolve(io.cwd, values.to),
      backup: config.backup,
      runner: io.runner,
      lexical: lexicalOptions(config.search.lexical, config.search.synonyms, config.search.languages),
      identities: await keys.load(scope, discardedKeyIds(journals, scope)),
      opsIdentities: await keys.load(INSTANCE_KEY, discardedKeyIds(journals, INSTANCE_KEY)),
      journal: values.journal === undefined ? undefined : resolve(io.cwd, values.journal),
      acceptLostTombstones: values["accept-lost-tombstones"],
    });
    if (values.journal !== undefined && report.journal.path !== null) report.journal.path = values.journal;
  } catch (error) {
    if (error instanceof RestoreRefused) throw new CommandError(error.code, error.message);
    throw error;
  }
  if (values.json === true) io.stdout(`${jsonLine(report)}\n`);
  for (const c of report.checks) io.stderr(`${c.ok ? "ok    " : "FAILED"} ${c.check}${c.detail === undefined ? "" : `: ${c.detail}`}\n`);
  for (const w of report.warnings) io.stderr(`warning: ${w}\n`);
  io.stderr(`journal: ${report.journal.path ?? "none"}, ${String(report.journal.entries)} entries, ${String(report.journal.applied)} applied\n`);
  io.stderr(report.ok ? `restored ${scope} to ${report.to ?? ""}\n` : "nothing written\n");
  return report.ok ? EXIT.ok : EXIT.verifyFailed;
};

/** The ops calls of `backup run|probe|nightly`, through the route table. */
function backupCalls(ops: () => OpsCall): BackupCalls {
  return {
    run: () => callOps(ops, "backupRun", { body: {} }),
    probe: (body) => callOps(ops, "backupProbe", { body }),
  };
}

/** doctor's service calls (cli.md §6): the ops socket, `GET /health` and `GET /v1/status` with the api credential. */
function doctorRemote(io: CommandIo, ops: () => OpsCall): DoctorRemote {
  return {
    opsStatus: () => callOps(ops, "opsStatus"),
    feedersStatus: () => callOps(ops, "feedersStatus"),
    extractionStatus: (scope) => callOps(ops, "extractionStatus", { params: { scope } }),
    evalStatus: () => callOps(ops, "evalStatus"),
    notionVerification: () => callOps(ops, "notionVerification"),
    sealedChain: (scope) => callOps(ops, "sealedChain", { params: { scope } }),
    sealedVerification: (scope) => callOps(ops, "sealedVerification", { params: { scope } }),
    keyholders: () => callOps(ops, "keyholderList"),
    sealedManifest: () => callOps(ops, "sealedManifest"),
    grants: () => callOps(ops, "grantsList"),
    health: async (credential) => (await callApi(io, credential, "health")).body,
    apiStatus: async (credential) => (await callApi(io, credential, "status")).body,
  };
}

/**
 * `export` (approval channel), `backup run|probe|nightly|verify` (ops socket, nightly also the
 * dead-man ping), `restore` (local files), `doctor` (local files and every channel it can reach), `rule attest`
 * (ops socket, at a terminal only; architecture.md §17.6), `approval rerun` (ops socket; approval-modes.md §2, D455).
 */
export const MAINTENANCE_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  ...TRUST_COMMANDS,
  ...APPROVAL_COMMANDS,
  export: exportCommand,
  "backup run": (args, io, ops) => backupRun(args, io, backupCalls(ops)),
  "backup probe": (args, io, ops) => backupProbe(args, io, backupCalls(ops)),
  "backup nightly": (args, io, ops) => backupNightly(args, io, { ...backupCalls(ops), ping: deadmanPing(io) }),
  "backup reseeded": (args, io, ops) => backupReseeded(args, io, (body) => callOps(ops, "backupReseeded", { body })),
  "backup verify": backupVerify,
  restore: restoreCommand,
  doctor: (args, io, ops) => runDoctor(args, { env: io.env, stdout: io.stdout, stderr: io.stderr, cwd: io.cwd, home: io.home, remote: doctorRemote(io, ops), cliVersion: cliVersion() }),
};
