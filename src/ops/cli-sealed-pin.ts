import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import type { PinnedChains, SealedContext, VerifiedEpoch, VerifiedPinConfirm } from "../sealed/chain.js";
import { chainFork, effectiveChain, epochSha256, parseSignedStatement, pinDecision, signerView, verifyNextEpoch, verifyPinConfirm } from "../sealed/chain.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import { openPinStore, PinStoreError, type PinStore } from "../sealed/pin-store.js";
import { IMAGE_SSH_KEYGEN, sshFingerprint } from "../sealed/ssh-signature.js";
import type { RecipientSet, StrictRecipientSet } from "../sealed/statements.js";
import { JSON_FLAG } from "./cli-args.js";
import { cliConfigPath } from "./cli-credentials.js";
import { CommandError, CommandUsageError, EXIT, type CommandIo } from "./cli-io.js";

/**
 * `groundnote sealed chain pin|verify` (architecture.md §16.5, cli.md, D424): local, without the ops socket. Fetches the
 * export of a scope's chains over `ssh` or reads it from a file, checks every epoch after the own pin with
 * `verifyNextEpoch` against the local pin store, and pins what `pinDecision` allows: strict epoch 1 after the person typed
 * the start of the recovery fingerprints from paper, an online signer's epoch with a holder's `SealedPinConfirm` and a
 * typed `ja`, a recovery signer's epoch at once. A fork against the pin store is an alarm and pins nothing.
 */

/** The file `export` writes and `pin` and `verify` read: every epoch and confirmation as signed, nothing the host derived. */
export const CHAIN_EXPORT_FORMAT = "groundnote-sealed-chain/1";

/** OpenSSH's client where macOS and Debian keep it; a test passes a fake one. */
export const SYSTEM_SSH = "/usr/bin/ssh";
/** `[user@]host`: no leading `-` anywhere, so the target can never be read as an option. */
const SSH_TARGET = /^(?:[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/;
const REMOTE_TIMEOUT_MS = 60_000;
const MAX_EXPORT_BYTES = 16 * 1024 * 1024;
const PAPER_FINGERPRINT_CHARS = 16;
const PAPER_RECIPIENT_CHARS = 20;

const SignedPair = z.object({ statement: z.string(), signature: z.string() }).strict();
const ExportedEpoch = z.object({ tier: z.enum(["standard", "strict"]), epoch: z.number().int().min(1), statement: z.string(), signature: z.string(), confirmations: z.array(SignedPair) }).strict();
const ExportFile = z.object({ format: z.literal(CHAIN_EXPORT_FORMAT), instance: ScopeName, scope: ScopeName, epochs: z.array(ExportedEpoch) }).strict();
type ExportedEpoch = z.infer<typeof ExportedEpoch>;

interface Candidate {
  raw: ExportedEpoch;
  bytes: Buffer;
  set: RecipientSet;
  sha256: string;
}

type Mode = "pin" | "verify";

interface Report {
  pinned: { tier: string; epoch: number; ground: string }[];
  skipped: { tier: string; epoch: number; reason: string }[];
  alarm: { code: string; tier?: string; epoch?: number } | null;
  declined: { tier: string; epoch: number; code: string } | null;
}

interface Walk {
  mode: Mode;
  io: CommandIo;
  ctx: SealedContext;
  store: PinStore;
  pinned: PinnedChains;
  strictHistory: StrictRecipientSet[];
  report: Report;
}

class Alarm extends Error {
  constructor(
    readonly code: string,
    readonly at?: { tier: string; epoch?: number },
  ) {
    super(code);
  }
}

/** Fetches the export with `ssh` without a shell: fixed arguments, `--` before the target, the scope already validated. */
function fetchRemote(ssh: string, target: string, scope: string): Promise<string> {
  return new Promise((done, fail) => {
    const args = ["-o", "BatchMode=yes", "--", target, "groundnote", "sealed", "chain", "export", scope, "--stdout"];
    const child = spawn(ssh, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], timeout: REMOTE_TIMEOUT_MS });
    const out: Buffer[] = [];
    let size = 0;
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_EXPORT_BYTES) child.kill();
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err = `${err}${chunk.toString("utf8")}`.slice(-2000);
    });
    child.on("error", () => {
      fail(new CommandError("sealed-remote-failed", `cannot start ${ssh}`));
    });
    child.on("close", (code) => {
      if (size > MAX_EXPORT_BYTES) fail(new CommandError("sealed-remote-failed", "the export is larger than 16 MiB"));
      else if (code !== 0) fail(new CommandError("sealed-remote-failed", `ssh ${target} exited with ${String(code)}${err === "" ? "" : `: ${err.trim()}`}`));
      else done(Buffer.concat(out).toString("utf8"));
    });
  });
}

async function loadExport(values: { remote?: string; file?: string }, scope: string, io: CommandIo, ssh: string): Promise<z.infer<typeof ExportFile>> {
  let text: string;
  if (values.remote !== undefined) {
    if (!SSH_TARGET.test(values.remote)) throw new CommandUsageError("--remote needs [user@]host without a leading -");
    text = await fetchRemote(ssh, values.remote, scope);
  } else {
    const path = resolve(io.cwd, values.file ?? "");
    try {
      text = readFileSync(path, "utf8");
    } catch {
      throw new CommandUsageError(`cannot read the export ${path}`);
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CommandError("sealed-export-invalid", "the export is not JSON");
  }
  const parsed = ExportFile.safeParse(value);
  if (!parsed.success) throw new CommandError("sealed-export-invalid", `the export is no ${CHAIN_EXPORT_FORMAT}`);
  if (parsed.data.scope !== scope) throw new CommandError("sealed-wrong-scope", `the export is of scope ${parsed.data.scope}`);
  return parsed.data;
}

function candidatesOf(epochs: readonly ExportedEpoch[]): Candidate[] {
  return epochs.map((raw) => {
    const bytes = Buffer.from(raw.statement, "utf8");
    const parsed = parseSignedStatement("groundnote-sealed-set", bytes);
    if (!parsed.ok) throw new Alarm(parsed.code, { tier: raw.tier, epoch: raw.epoch });
    if (parsed.statement.tier !== raw.tier || parsed.statement.epoch !== raw.epoch) throw new Alarm("sealed-export-mismatch", { tier: raw.tier, epoch: raw.epoch });
    return { raw, bytes, set: parsed.statement, sha256: epochSha256(bytes) };
  });
}

/** The epochs of one chain after the pin that count; a fork against any pinned epoch is an alarm before anything is pinned. */
function chainAfterPin(store: PinStore, tier: RecipientSet["tier"], all: readonly Candidate[], report: Report): Candidate[] {
  const own = all.filter((c) => c.set.tier === tier).sort((a, b) => a.set.epoch - b.set.epoch);
  const history = store.history(tier);
  for (const c of own) {
    if (history.some((pin) => chainFork(pin, c.set, c.sha256))) throw new Alarm("sealed-chain-fork", { tier, epoch: c.set.epoch });
  }
  const chain = effectiveChain(own);
  if (!chain.ok) throw new Alarm(chain.code, { tier });
  const at = history.at(-1)?.set.epoch ?? 0;
  const after = chain.epochs.filter((entry) => entry.set.epoch > at);
  for (const entry of after) if (entry.voidedBy !== null) report.skipped.push({ tier, epoch: entry.set.epoch, reason: `voided by epoch ${String(entry.voidedBy)}` });
  return after.filter((entry) => entry.voidedBy === null);
}

function showEpoch(walk: Walk, epoch: VerifiedEpoch): void {
  const { io } = walk;
  const view = signerView(epoch, (n) => walk.strictHistory.find((set) => set.epoch === n));
  io.stderr(`${epoch.set.tier} epoch ${String(epoch.set.epoch)}, signed by ${epoch.signer.role} signer ${epoch.signer.fingerprint}\n`);
  for (const [label, signers] of [["old", view.before], ["new", view.after]] as const) {
    io.stderr(`  ${label} signers:${signers.length === 0 ? " none" : ""}\n`);
    for (const s of signers) io.stderr(`    ${s.role.padEnd(8)} ${sshFingerprint(s.key)}\n`);
  }
  for (const [label, set] of [["old", epoch.previous], ["new", epoch.set]] as const) {
    const recipients = set?.recipients ?? [];
    io.stderr(`  ${label} recipients:${recipients.length === 0 ? " none" : ""}\n`);
    for (const r of recipients) io.stderr(`    ${r.kind.padEnd(11)} ${r.holder} ${r.fingerprint}\n`);
  }
}

async function ask(io: CommandIo, prompt: string): Promise<string> {
  if (!io.stdin.isTTY) throw new CommandError("sealed-pin-needs-terminal", "pinning this epoch needs a person at a terminal");
  return (await io.stdin.readSecret(prompt)).trim();
}

/** First use: the start of every recovery signer's and recovery recipient's fingerprint, typed from the paper. */
async function paperMatches(io: CommandIo, set: RecipientSet): Promise<boolean> {
  const signers = set.tier === "strict" ? set.signers.filter((s) => s.role === "recovery") : [];
  for (const signer of signers) {
    const typed = await ask(io, `first ${String(PAPER_FINGERPRINT_CHARS)} characters after SHA256: of the recovery signer's fingerprint, from paper: `);
    if (typed !== sshFingerprint(signer.key).slice("SHA256:".length, "SHA256:".length + PAPER_FINGERPRINT_CHARS)) return false;
  }
  for (const recipient of set.recipients.filter((r) => r.kind === "recovery")) {
    const typed = await ask(io, `first ${String(PAPER_RECIPIENT_CHARS)} hex characters of the recovery recipient's fingerprint, from paper: `);
    if (typed.toLowerCase() !== recipient.fingerprint.slice(0, PAPER_RECIPIENT_CHARS)) return false;
  }
  return true;
}

async function firstConfirm(walk: Walk, epoch: VerifiedEpoch, raw: ExportedEpoch): Promise<VerifiedPinConfirm | undefined> {
  for (const pair of raw.confirmations) {
    const checked = await verifyPinConfirm(walk.ctx, epoch, { bytes: Buffer.from(pair.statement, "utf8"), signature: pair.signature });
    if (checked.ok) return checked.confirm;
    walk.io.stderr(`  a confirmation of ${epoch.set.tier} epoch ${String(epoch.set.epoch)} does not count: ${checked.code}\n`);
  }
  return undefined;
}

function take(walk: Walk, epoch: VerifiedEpoch, ground: string): void {
  if (walk.mode === "pin") {
    const stored = walk.store.pin(epoch);
    if (!stored.ok) throw new Alarm(stored.code, { tier: epoch.set.tier, epoch: epoch.set.epoch });
  }
  const pinned = { set: epoch.set, sha256: epoch.setSha256 };
  if (pinned.set.tier === "strict") {
    walk.pinned.strict = { set: pinned.set, sha256: pinned.sha256 };
    walk.strictHistory.push(pinned.set);
  } else {
    walk.pinned.standard = { set: pinned.set, sha256: pinned.sha256 };
  }
  walk.report.pinned.push({ tier: epoch.set.tier, epoch: epoch.set.epoch, ground });
}

/** One epoch: verified, shown, decided, pinned. False when the chain stops here (waiting or declined). */
async function step(walk: Walk, candidate: Candidate): Promise<boolean> {
  const at = { tier: candidate.set.tier, epoch: candidate.set.epoch };
  const verified = await verifyNextEpoch(walk.ctx, walk.pinned, { bytes: candidate.bytes, signature: candidate.raw.signature });
  if (!verified.ok) throw new Alarm(verified.code, at);
  const epoch = verified.epoch;
  showEpoch(walk, epoch);
  const confirm = await firstConfirm(walk, epoch, candidate.raw);
  const decision = pinDecision(epoch, null, { personConfirmed: false, ...(confirm === undefined ? {} : { confirm }) });
  if (decision.action === "refuse") throw new Alarm(decision.code, at);
  if (decision.action === "wait-for-confirm") {
    walk.report.skipped.push({ ...at, reason: "waits for a holder's SealedPinConfirm" });
    return false;
  }
  if (decision.action === "ask-person") {
    if (walk.mode === "verify") return record(walk, epoch, "needs the paper comparison");
    if (!(await paperMatches(walk.io, epoch.set))) return decline(walk, at, "sealed-pin-paper-mismatch");
    take(walk, epoch, "first-use-confirmed");
    return true;
  }
  if (decision.ground === "holder-confirmed") {
    if (walk.mode === "verify") return record(walk, epoch, "needs ja");
    if ((await ask(walk.io, `pin ${at.tier} epoch ${String(at.epoch)}? type ja: `)) !== "ja") return decline(walk, at, "sealed-pin-declined");
  }
  if (walk.mode === "verify") return record(walk, epoch, decision.ground);
  take(walk, epoch, decision.ground);
  return true;
}

/** `verify`: what pinning would do, and on as if pinned, so the whole chain is checked. */
function record(walk: Walk, epoch: VerifiedEpoch, ground: string): boolean {
  take(walk, epoch, ground);
  return true;
}

function decline(walk: Walk, at: { tier: string; epoch: number }, code: string): boolean {
  walk.report.declined = { ...at, code };
  return false;
}

/** Strict and standard interleaved: a standard epoch goes first while it names the strict epoch pinned now. */
async function walkChains(walk: Walk, strict: Candidate[], standard: Candidate[]): Promise<void> {
  for (;;) {
    const nextStandard = standard[0];
    const useStandard = nextStandard !== undefined && (strict.length === 0 || (nextStandard.set.tier === "standard" && nextStandard.set.strict_epoch === walk.pinned.strict?.set.epoch));
    const next = useStandard ? standard.shift() : strict.shift();
    if (next === undefined) return;
    if (!(await step(walk, next))) {
      for (const rest of [...strict, ...standard]) walk.report.skipped.push({ tier: rest.set.tier, epoch: rest.set.epoch, reason: "builds on an epoch not pinned" });
      return;
    }
  }
}

function printReport(io: CommandIo, json: boolean | undefined, mode: Mode, report: Report): void {
  if (json === true) {
    io.stdout(`${JSON.stringify({ mode, ...report })}\n`);
    return;
  }
  for (const p of report.pinned) io.stderr(`${mode === "pin" ? "pinned" : "would pin"} ${p.tier} epoch ${String(p.epoch)} (${p.ground})\n`);
  for (const s of report.skipped) io.stderr(`skipped ${s.tier} epoch ${String(s.epoch)}: ${s.reason}\n`);
  if (report.declined !== null) io.stderr(`${report.declined.code}: ${report.declined.tier} epoch ${String(report.declined.epoch)} not pinned\n`);
  if (report.alarm !== null) {
    const where = report.alarm.tier === undefined ? "" : ` at ${report.alarm.tier}${report.alarm.epoch === undefined ? "" : ` epoch ${String(report.alarm.epoch)}`}`;
    io.stderr(`ALARM ${report.alarm.code}${where}: nothing more pinned, the pin stays\n`);
  }
  if (report.pinned.length === 0 && report.skipped.length === 0 && report.alarm === null && report.declined === null) io.stderr("nothing new to pin\n");
}

function openStore(root: string, instance: string, scope: string, mode: Mode): PinStore {
  try {
    return openPinStore({ root, instance, scope, create: mode === "pin" });
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError(error.code, error.message);
    throw error;
  }
}

async function runPin(mode: Mode, args: string[], io: CommandIo, ssh: string): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { ...JSON_FLAG, scope: { type: "string" }, remote: { type: "string" }, file: { type: "string" }, "ssh-keygen": { type: "string" }, "pin-dir": { type: "string" } },
  });
  if (positionals.length > 0) throw new CommandUsageError(`sealed chain ${mode} takes no positional arguments`);
  const scope = ScopeName.safeParse(values.scope);
  if (!scope.success) throw new CommandUsageError("--scope <s> with a valid scope name is required");
  if ((values.remote === undefined) === (values.file === undefined)) throw new CommandUsageError("exactly one of --remote <[user@]host> and --file <export> is required");
  const keygen = trustedSshKeygen(values["ssh-keygen"] ?? IMAGE_SSH_KEYGEN);
  if (!keygen.ok) throw new CommandError(keygen.code, keygen.detail);
  const exported = await loadExport(values, scope.data, io, ssh);
  const root = values["pin-dir"] === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, values["pin-dir"]);
  const store = openStore(root, exported.instance, scope.data, mode);
  const pinned = store.pinned();
  const strictHistory = store.history("strict").flatMap((pin) => (pin.set.tier === "strict" ? [pin.set] : []));
  const report: Report = { pinned: [], skipped: [], alarm: null, declined: null };
  const walk: Walk = { mode, io, ctx: { keygen: keygen.path, instance: exported.instance, scope: scope.data }, store, pinned, strictHistory, report };
  try {
    const all = candidatesOf(exported.epochs);
    const strict = chainAfterPin(store, "strict", all, report);
    const standard = chainAfterPin(store, "standard", all, report);
    await walkChains(walk, strict, standard);
  } catch (error) {
    if (!(error instanceof Alarm)) throw error;
    report.alarm = { code: error.code, ...error.at };
  }
  printReport(io, values.json, mode, report);
  if (report.alarm !== null) return EXIT.verifyFailed;
  return report.declined === null ? EXIT.ok : EXIT.failed;
}

/** The handlers of `pin` and `verify`; `ssh` is the client's absolute path, injected only by a test. */
export function chainPinCommands(ssh: string = SYSTEM_SSH): { pin: (args: string[], io: CommandIo) => Promise<number>; verify: (args: string[], io: CommandIo) => Promise<number> } {
  return {
    pin: (args, io) => runPin("pin", args, io, ssh),
    verify: (args, io) => runPin("verify", args, io, ssh),
  };
}
