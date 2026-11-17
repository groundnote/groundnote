import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ScopeName } from "../config/scope-name.js";
import { openPinStore, PinStoreError } from "../sealed/pin-store.js";
import { sshFingerprint } from "../sealed/ssh-signature.js";
import { JSON_FLAG } from "./cli-args.js";
import { cliConfigPath } from "./cli-credentials.js";
import { CommandError, CommandUsageError, emit, EXIT, type CommandIo } from "./cli-io.js";
import { pinnedScopes, readOwnLast, shown } from "./cli-sealed-manifest.js";
import { SYSTEM_SSH } from "./cli-sealed-pin.js";

/**
 * `groundnote sealed setup-check` (architecture.md §16.14 4f-2, §16.16 "As built, 4f-2"): on the operator's machine,
 * refuses an SSH client that forwards its agent to the host (`ssh -G`, which resolves the configuration and connects
 * nowhere) and a signer key of the pinned strict chains that also opens a login on the host. The host's keys come from
 * the own last signed manifest in the pin store, the key files the person signed after seeing them, never from the
 * host over ssh: the holder stops on any later change of those files (4f-1e), so the signed ones are the ones in force.
 */

type RefusalCode = "sealed-forward-agent" | "sealed-signer-in-authorized-keys";

interface Refusal {
  code: RefusalCode;
  message: string;
}

const SSH_G_TIMEOUT_MS = 10_000;

/** `[user@]host` as ssh takes it: no option, no blank, control or format (bidi) character. */
function hostOf(value: string | undefined): string {
  if (value === undefined || value.length === 0 || value.length > 255 || value.startsWith("-") || /[\s\p{Cc}\p{Cf}]/u.test(value)) {
    throw new CommandUsageError("--host <[user@]host> as you reach the host with ssh is required");
  }
  return value;
}

function fromStore<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError(error.code, error.detail);
    throw error;
  }
}

/** The value of `forwardagent` that `ssh -G` resolves for `host`; anything but `no` forwards (a socket path or a variable too). */
function forwardAgent(ssh: string, host: string, io: CommandIo): { value: string | null; refusal: Refusal | null } {
  const run = spawnSync(ssh, ["-G", "--", host], { encoding: "utf8", timeout: SSH_G_TIMEOUT_MS, cwd: io.cwd, stdio: ["ignore", "pipe", "pipe"] });
  const lines = run.error === undefined && run.status === 0 ? run.stdout.split("\n").filter((line) => line.toLowerCase().startsWith("forwardagent ")) : [];
  if (lines.length !== 1) {
    return { value: null, refusal: { code: "sealed-forward-agent", message: `${ssh} -G ${host} gave no single forwardagent value, so agent forwarding to the host cannot be ruled out` } };
  }
  const value = (lines[0] ?? "").slice("forwardagent ".length).trim();
  if (value === "no") return { value, refusal: null };
  return { value, refusal: { code: "sealed-forward-agent", message: `ssh forwards your agent to ${host} (ForwardAgent ${shown(value)}): set ForwardAgent no for this host in ~/.ssh/config` } };
}

/** Every signer key of every pinned strict epoch of `instance`, by fingerprint, with the scopes and epochs that name it. */
function pinnedSigners(root: string, instance: string): Map<string, string[]> {
  const signers = new Map<string, string[]>();
  for (const scope of pinnedScopes(root, instance)) {
    const store = fromStore(() => openPinStore({ root, instance, scope, create: false }));
    for (const pin of fromStore(() => store.history("strict"))) {
      if (pin.set.tier !== "strict") continue;
      for (const signer of pin.set.signers) {
        const fingerprint = sshFingerprint(signer.key);
        signers.set(fingerprint, [...(signers.get(fingerprint) ?? []), `${scope} strict epoch ${String(pin.set.epoch)} (${signer.role})`]);
      }
    }
  }
  return signers;
}

/** A signer key in a key file of a login account of the own last signed manifest; `unchecked` names what was missing. */
function signersInKeys(root: string, instance: string): { refusals: Refusal[]; unchecked: string | null; seq: number | null } {
  const last = fromStore(() => readOwnLast(root, instance));
  if (last === null) return { refusals: [], unchecked: `no own last signed manifest of ${instance} under ${root}: sign one first (groundnote sealed manifest sign)`, seq: null };
  const signers = pinnedSigners(root, instance);
  if (signers.size === 0) return { refusals: [], unchecked: `no strict chain of ${instance} pinned under ${root}: pin one first (groundnote sealed chain pin)`, seq: last.manifest.seq };
  const refusals: Refusal[] = [];
  for (const account of last.manifest.values.accounts.login) {
    for (const file of account.key_files) {
      for (const key of file.keys) {
        const named = signers.get(key);
        if (named === undefined) continue;
        refusals.push({
          code: "sealed-signer-in-authorized-keys",
          message: `${key}, a signer of ${named.join(", ")}, opens a login as ${shown(account.account)} through ${shown(file.path)} (manifest seq ${String(last.manifest.seq)}): remove it from that file and log in with a key of its own`,
        });
      }
    }
  }
  return { refusals, unchecked: null, seq: last.manifest.seq };
}

function setupCheck(args: string[], io: CommandIo, ssh: string): number {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, host: { type: "string" }, instance: { type: "string" }, "pin-dir": { type: "string" } } });
  if (positionals.length > 0) throw new CommandUsageError("sealed setup-check takes no positional arguments");
  const host = hostOf(values.host);
  const instance = ScopeName.safeParse(values.instance);
  if (!instance.success) throw new CommandUsageError("--instance <name> with the instance's name is required");
  const root = values["pin-dir"] === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, values["pin-dir"]);
  const agent = forwardAgent(ssh, host, io);
  const keys = signersInKeys(root, instance.data);
  const refused = [...(agent.refusal === null ? [] : [agent.refusal]), ...keys.refusals];
  const unchecked = keys.unchecked === null ? [] : [keys.unchecked];
  emit(io, values.json, { instance: instance.data, host, forward_agent: agent.value, manifest_seq: keys.seq, refused, unchecked }, () => {
    const lines = [agent.refusal === null ? `ok: ssh does not forward your agent to ${host}` : `REFUSED ${agent.refusal.code}: ${agent.refusal.message}`];
    if (keys.unchecked !== null) lines.push(`NOT CHECKED: ${keys.unchecked}`);
    else if (keys.refusals.length === 0) lines.push(`ok: no signer key of the pinned strict chains in the key files of manifest seq ${String(keys.seq)}`);
    lines.push(...keys.refusals.map((refusal) => `REFUSED ${refusal.code}: ${refusal.message}`));
    io.stderr(lines.map((line) => `${line}\n`).join(""));
  });
  if (refused.length > 0) return EXIT.verifyFailed;
  return unchecked.length > 0 ? EXIT.failed : EXIT.ok;
}

/** The handler of `sealed setup-check`; `ssh` is the client's absolute path, injected only by a test. */
export function setupCheckCommand(ssh: string = SYSTEM_SSH): (args: string[], io: CommandIo) => Promise<number> {
  return (args, io) => Promise.resolve().then(() => setupCheck(args, io, ssh));
}
