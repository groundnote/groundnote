import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import type { PinnedChains, SealedContext, VerifiedEpoch, VerifiedPinConfirm } from "../sealed/chain.js";
import { baseOf, chainFork, effectiveChain, epochSha256, parseSignedStatement, pinDecision, signerView, verifyNextEpoch, verifyPinConfirm } from "../sealed/chain.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import { openPinStore, PinStoreError, rememberedInstance, rememberRemote, type PinStore } from "../sealed/pin-store.js";
import { IMAGE_SSH_KEYGEN, sshFingerprint } from "../sealed/ssh-signature.js";
import { epochChanges, type EpochChange } from "../sealed/epoch-changes.js";
import type { RecipientSet, SealedSigner, StrictRecipientSet } from "../sealed/statements.js";
import { JSON_FLAG } from "./cli-args.js";
import { cliConfigPath } from "./cli-credentials.js";
import { CommandError, CommandUsageError, EXIT, jsonLine, type CommandIo, visible } from "./cli-io.js";
import { signingHolders } from "./cli-sealed-direct.js";
import { compareFirstUse, printMismatch, readExpectation, typeExpectation, TYPED_PROMPT, typedMatches, typedValue, type Expectation } from "./cli-sealed-first-use.js";

/**
 * `groundnote sealed chain pin|verify` (architecture.md §16.5, cli.md, D424): local, without the ops socket. Fetches the
 * export of a scope's chains over `ssh` or reads it from a file, checks every epoch after the own pin with
 * `verifyNextEpoch` against the local pin store, and pins what `pinDecision` allows: a bootstrap after every signer, every
 * recipient, every holder's signing key and every kind floor matched values from outside the host (`--expect` or typed),
 * an online signer's epoch with a holder's `SealedPinConfirm` and a typed `ja` or the typed changed values, a recovery
 * signer's epoch at once. The instance is the operator's `--instance`, never the export's, and a remote stays bound to
 * the instance it was first pinned for. A fork against the pin store, a foreign instance and a first-use mismatch are an
 * alarm and pin nothing more.
 */

/** The file `export` writes and `pin` and `verify` read: every epoch and confirmation as signed, nothing the host derived. */
export const CHAIN_EXPORT_FORMAT = "groundnote-sealed-chain/1";

/** OpenSSH's client where macOS and Debian keep it; a test passes a fake one. */
export const SYSTEM_SSH = "/usr/bin/ssh";
/** `[user@]host`: no leading `-` anywhere, so the target can never be read as an option. */
const SSH_TARGET = /^(?:[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/;
const REMOTE_TIMEOUT_MS = 60_000;
const MAX_EXPORT_BYTES = 16 * 1024 * 1024;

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

interface At {
  tier: string;
  epoch?: number;
}

/**
 * One report per run, under `--json` the only line on stdout. `unchecked`: `verify` without `--expect` met a bootstrap
 * and went on as if pinned. `stopped`: the run ended without an alarm (no `ja`, pin store, terminal), at the epoch it
 * names; the epochs in `pinned` before it are pinned, nothing after them. `alarm`: exit 3, the pin stays.
 */
interface Report {
  pinned: { tier: string; epoch: number; ground: string }[];
  skipped: { tier: string; epoch: number; reason: string }[];
  unchecked: { tier: string; epoch: number; code: "sealed-first-use-unchecked" } | null;
  stopped: ({ code: string; message: string } & Partial<At>) | null;
  alarm: ({ code: string } & Partial<At>) | null;
  /** Holders with a `signing_key` that this run's pins added: each needs every revocation and a list (16.14 4h). */
  holders_added: string[];
}

/** How one epoch ended: the walk goes on, the chain waits for a confirmation, or the person declined. */
type StepResult = "next" | "waits" | "declined";

interface Walk {
  mode: Mode;
  io: CommandIo;
  ctx: SealedContext;
  expectation: Expectation | undefined;
  store: PinStore;
  pinned: PinnedChains;
  strictHistory: StrictRecipientSet[];
  report: Report;
}

class Alarm extends Error {
  constructor(
    readonly code: string,
    readonly at?: At,
  ) {
    super(code);
  }
}

/** A pin store or terminal error during one epoch, with that epoch, so the report names where the run stopped. */
class Stop extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
    readonly at?: At,
    /** For `internal` only: the error itself, whose message and stack go to stderr, never into the report. */
    readonly failure?: unknown,
  ) {
    super(code);
  }
}

/** An alarm unchanged; a pin store, terminal or any other error as `Stop` at `at`. */
function stopAt(error: unknown, at?: At): Alarm | Stop {
  if (error instanceof Alarm || error instanceof Stop) return error;
  if (error instanceof PinStoreError) return new Stop(error.code, error.detail, at);
  if (error instanceof CommandError) return new Stop(error.code, error.message, at);
  return new Stop("internal", unexpected(error), at, error);
}

/** Message and stack of an unexpected error on the operator's own terminal, every line without control characters. */
function showFailure(io: CommandIo, failure: unknown): void {
  const text = failure instanceof Error ? (failure.stack ?? `${failure.name}: ${failure.message}`) : typeof failure === "string" ? failure : "a value that is no Error was thrown";
  for (const line of text.split("\n")) io.stderr(`  ${printable(line)}\n`);
}

/**
 * Any other error, such as a file system error outside the pin store's checks, still ends with the report of what is
 * pinned. Only the error's code goes into it: its message may name a path and its stack is no answer for a script.
 */
function unexpected(error: unknown): string {
  const code = error instanceof Error && "code" in error && typeof error.code === "string" && /^E[A-Z]{1,15}$/.test(error.code) ? error.code : null;
  return code === null ? "unexpected error" : `unexpected error (${code})`;
}

/**
 * No forwarding whatever the operator's ssh config says: a forwarded agent would let root on the host ask Secretive for a
 * signature, a forwarded port or X11 display would open the operator's machine to it.
 */
export const SSH_OPTIONS = ["-a", "-x", "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes", "-o", "BatchMode=yes"] as const;

/** Fetches the export with `ssh` without a shell: fixed arguments, `--` before the target, the scope already validated. */
function fetchRemote(ssh: string, target: string, scope: string): Promise<string> {
  return new Promise((done, fail) => {
    const args = [...SSH_OPTIONS, "--", target, "groundnote", "sealed", "chain", "export", scope, "--stdout"];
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
      else if (code !== 0) fail(new CommandError("sealed-remote-failed", `ssh ${target} exited with ${String(code)}${err === "" ? "" : `: ${printable(err)}`}`));
      else done(Buffer.concat(out).toString("utf8"));
    });
  });
}

/** The host's stderr without control characters, so it cannot move the cursor or recolour the operator's terminal. */
function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, " ").trim();
}

/** At most 16 MiB, checked on the open file before it is read. */
function readExportFile(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    throw new CommandUsageError(`cannot read the export ${path}`);
  }
  try {
    if (fstatSync(fd).size > MAX_EXPORT_BYTES) throw new CommandError("sealed-export-invalid", "the export is larger than 16 MiB");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

type Loaded = { kind: "export"; data: z.infer<typeof ExportFile> } | { kind: "draft"; set: RecipientSet; sha256: string };

/**
 * The export, or with `verify --draft --file` an unsigned draft as `sealed chain draft` wrote it (no `format`), shown
 * only. A file without `format` is a draft only on `--draft`, so an export the host stripped is never shown as one.
 */
async function loadExport(values: { remote?: string; file?: string; draft?: boolean }, scope: string, io: CommandIo, ssh: string): Promise<Loaded> {
  let text: string;
  if (values.remote !== undefined) {
    if (!SSH_TARGET.test(values.remote)) throw new CommandUsageError("--remote needs [user@]host without a leading -");
    text = await fetchRemote(ssh, values.remote, scope);
  } else {
    text = readExportFile(resolve(io.cwd, values.file ?? ""));
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CommandError("sealed-export-invalid", "the export is not JSON");
  }
  if (values.draft === true) {
    const bytes = Buffer.from(text, "utf8");
    const draft = parseSignedStatement("groundnote-sealed-set", bytes);
    if (!draft.ok) throw new CommandError(draft.code, "the file is no draft of sealed chain draft");
    if (draft.statement.scope !== scope) throw new CommandError("sealed-wrong-scope", `the draft is of scope ${draft.statement.scope}`);
    return { kind: "draft", set: draft.statement, sha256: epochSha256(bytes) };
  }
  const parsed = ExportFile.safeParse(value);
  if (!parsed.success) throw new CommandError("sealed-export-invalid", `the export is no ${CHAIN_EXPORT_FORMAT} (an unsigned draft needs verify --draft)`);
  if (parsed.data.scope !== scope) throw new CommandError("sealed-wrong-scope", `the export is of scope ${parsed.data.scope}`);
  return { kind: "export", data: parsed.data };
}

/**
 * `verify --draft --file <draft>` before `ssh-keygen -Y sign`: the draft against the own pin, with every change and every
 * voided epoch called out. The host wrote the draft, so this is what the person compares before signing; nothing is
 * checked cryptographically. A draft that voids a pin, builds on an epoch older than the pin or names another strict
 * epoch than the pinned one would be refused by `pin`, so it is an alarm here already.
 */
function showDraft(io: CommandIo, store: PinStore, set: RecipientSet, sha256: string): void {
  const base = baseOf(set);
  const pins = store.history(set.tier);
  const strictPins = store.history("strict").flatMap((pin) => (pin.set.tier === "strict" ? [pin.set] : []));
  const strictAt = (n: number): StrictRecipientSet | undefined => strictPins.find((pinned) => pinned.epoch === n);
  const before = base === 0 ? (set.tier === "standard" ? (strictAt(set.strict_epoch) ?? null) : null) : (pins.find((pin) => pin.set.epoch === base)?.set ?? null);
  io.stderr(`draft of ${set.tier} epoch ${String(set.epoch)}, unsigned: compare it, then sign it with ssh-keygen -Y sign\n`);
  if (set.supersedes !== undefined) {
    const voided = set.supersedes.voided.map((_, i) => base + 1 + i).map((n) => `${String(n)}${pins.some((pin) => pin.set.epoch === n) ? " (pinned here)" : ""}`);
    io.stderr(`  rebase on epoch ${String(base)}, voids epochs ${voided.join(", ")}\n`);
  }
  if (base !== 0 && before === null) io.stderr(`  epoch ${String(base)} it builds on is not pinned here: everything below counts as new\n`);
  const signers = set.tier === "strict" ? { before: before?.tier === "strict" ? before.signers : [], after: set.signers } : { before: [], after: strictAt(set.strict_epoch)?.signers ?? [] };
  showSet(io, signers, before, set);
  const at = { tier: set.tier, epoch: set.epoch };
  if (pins.some((pin) => chainFork(pin, set, sha256))) throw new Alarm("sealed-chain-fork", at);
  if (base < (pins.at(-1)?.set.epoch ?? 0)) throw new Alarm("sealed-epoch-not-next", at);
  const strictNow = strictPins.at(-1)?.epoch;
  if (set.tier === "standard" && strictNow !== undefined && set.strict_epoch !== strictNow) throw new Alarm("sealed-strict-epoch-mismatch", at);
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

/** Old and new signers, recipients with signing keys and kind floors, then every change against `before`, called out. */
function showSet(io: CommandIo, signers: { before: readonly SealedSigner[]; after: readonly SealedSigner[] }, before: RecipientSet | null, set: RecipientSet): EpochChange[] {
  for (const [label, list] of [["old", signers.before], ["new", signers.after]] as const) {
    io.stderr(`  ${label} signers:${list.length === 0 ? " none" : ""}\n`);
    for (const s of list) io.stderr(`    ${s.role.padEnd(8)} ${sshFingerprint(s.key)}\n`);
  }
  for (const [label, shown] of [["old", before], ["new", set]] as const) {
    const recipients = shown?.recipients ?? [];
    io.stderr(`  ${label} recipients:${recipients.length === 0 ? " none" : ""}\n`);
    for (const r of recipients) io.stderr(`    ${r.kind.padEnd(11)} ${r.holder} ${r.fingerprint}${r.kind === "recovery" ? "" : ` signing key ${sshFingerprint(r.signing_key)}`}\n`);
  }
  if (set.tier === "strict") {
    for (const [label, shown] of [["old", before], ["new", set]] as const) {
      const floors = shown?.tier === "strict" ? Object.keys(shown.kind_floors).sort() : [];
      io.stderr(`  ${label} kind floors (strict):${floors.length === 0 ? " none" : ` ${floors.join(", ")}`}\n`);
    }
  }
  const changes = epochChanges(before, set);
  io.stderr(`  CHANGES:${changes.length === 0 ? " none" : ""}\n`);
  for (const change of changes) io.stderr(`    ! ${change.text}\n`);
  return changes;
}

/** What `epoch` is compared against: the pinned epoch it builds on, for a standard one without it the pinned strict epoch. */
function baselineOf(epoch: VerifiedEpoch): RecipientSet | null {
  if (epoch.bootstrap) return null;
  return epoch.previous ?? epoch.confirmers;
}

function showEpoch(walk: Walk, epoch: VerifiedEpoch): EpochChange[] {
  const view = signerView(epoch, (n) => walk.strictHistory.find((set) => set.epoch === n));
  walk.io.stderr(`${epoch.set.tier} epoch ${String(epoch.set.epoch)}, signed by ${epoch.signer.role} signer ${epoch.signer.fingerprint}\n`);
  return showSet(walk.io, view, baselineOf(epoch), epoch.set);
}

/**
 * An online signer's epoch with a new recipient or a new or changed signing key: the person types the start of each such
 * fingerprint from the holder's device instead of `ja`, because the host drafted the epoch. A wrong value is an alarm.
 */
async function typedChanges(walk: Walk, epoch: VerifiedEpoch, changes: readonly EpochChange[]): Promise<boolean> {
  const typed = changes.flatMap((change) => (change.typed === undefined ? [] : [change.typed]));
  if (typed.length === 0) return false;
  for (const value of typed) {
    const line = await ask(walk.io, `${value.label}: ${TYPED_PROMPT[value.shape]}, from the holder's device: `);
    if (!typedMatches(value.shape, typedValue(value.shape, line), value.value)) {
      walk.io.stderr(`  typed value does not match ${value.label}\n`);
      throw new Alarm("sealed-pin-value-mismatch", { tier: epoch.set.tier, epoch: epoch.set.epoch });
    }
  }
  return true;
}

async function ask(io: CommandIo, prompt: string): Promise<string> {
  if (!io.stdin.isTTY) throw new CommandError("sealed-pin-needs-terminal", "pinning this epoch needs a person at a terminal");
  return (await io.stdin.readLine(prompt)).trim();
}

/**
 * First use: every signer, recipient, holder's signing key and kind floor against the expectation file or typed values;
 * any difference is an alarm.
 */
async function firstUseMatches(walk: Walk, epoch: VerifiedEpoch): Promise<void> {
  const expectation = walk.expectation ?? (await typeExpectation((prompt) => ask(walk.io, prompt)));
  const result = compareFirstUse(epoch.set, expectation);
  if (result.unexpected.length === 0 && result.missing.length === 0) return;
  printMismatch(walk.io, result);
  throw new Alarm("sealed-first-use-mismatch", { tier: epoch.set.tier, epoch: epoch.set.epoch });
}

/**
 * The first confirmation that counts. Only one per interactive holder of the confirmer epoch reaches `ssh-keygen`, so an
 * export padded with confirmations costs at most one check per holder.
 */
async function firstConfirm(walk: Walk, epoch: VerifiedEpoch, raw: ExportedEpoch): Promise<VerifiedPinConfirm | undefined> {
  const open = new Set(epoch.confirmers.recipients.flatMap((r) => (r.kind === "interactive" ? [r.holder] : [])));
  for (const pair of raw.confirmations) {
    const bytes = Buffer.from(pair.statement, "utf8");
    const parsed = parseSignedStatement("groundnote-sealed-pin", bytes);
    if (!parsed.ok || !open.delete(parsed.statement.holder)) continue;
    const checked = await verifyPinConfirm(walk.ctx, epoch, { bytes, signature: pair.signature });
    if (checked.ok) return checked.confirm;
    walk.io.stderr(`  a confirmation of ${epoch.set.tier} epoch ${String(epoch.set.epoch)} does not count: ${checked.code}\n`);
  }
  return undefined;
}

function take(walk: Walk, epoch: VerifiedEpoch, ground: string): void {
  const before = signingHolders(walk.pinned).map((h) => h.holder);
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
  // Kept per epoch, so a run that stops later still names the holders the epochs before the stop added (16.14 4h).
  if (walk.mode !== "pin") return;
  for (const { holder } of signingHolders(walk.pinned)) if (!before.includes(holder) && !walk.report.holders_added.includes(holder)) walk.report.holders_added.push(holder);
}

/** One epoch: verified, shown, decided, pinned; a pin store or terminal error stops the run at this epoch. */
async function step(walk: Walk, candidate: Candidate): Promise<StepResult> {
  const at = { tier: candidate.set.tier, epoch: candidate.set.epoch };
  try {
    return await decide(walk, candidate, at);
  } catch (error) {
    throw stopAt(error, at);
  }
}

async function decide(walk: Walk, candidate: Candidate, at: { tier: string; epoch: number }): Promise<StepResult> {
  const verified = await verifyNextEpoch(walk.ctx, walk.pinned, { bytes: candidate.bytes, signature: candidate.raw.signature });
  if (!verified.ok) throw new Alarm(verified.code, at);
  const epoch = verified.epoch;
  const changes = showEpoch(walk, epoch);
  const confirm = await firstConfirm(walk, epoch, candidate.raw);
  const decision = pinDecision(epoch, null, { personConfirmed: false, ...(confirm === undefined ? {} : { confirm }) });
  if (decision.action === "refuse") throw new Alarm(decision.code, at);
  if (decision.action === "wait-for-confirm") {
    walk.report.skipped.push({ ...at, reason: "waits for a holder's SealedPinConfirm" });
    return "waits";
  }
  if (decision.action === "ask-person") {
    if (walk.mode === "verify" && walk.expectation === undefined) {
      walk.report.unchecked ??= { ...at, code: "sealed-first-use-unchecked" };
      return record(walk, epoch, "first use not checked, needs --expect");
    }
    await firstUseMatches(walk, epoch);
    take(walk, epoch, "first-use-confirmed");
    return "next";
  }
  if (decision.ground === "holder-confirmed") {
    if (walk.mode === "verify") return record(walk, epoch, changes.some((change) => change.typed !== undefined) ? "needs the changed values typed" : "needs ja");
    const typed = await typedChanges(walk, epoch, changes);
    if (!typed && (await ask(walk.io, `pin ${at.tier} epoch ${String(at.epoch)}? type ja: `)) !== "ja") {
      walk.report.stopped = { code: "sealed-pin-declined", message: "no ja typed", ...at };
      return "declined";
    }
  }
  if (walk.mode === "verify") return record(walk, epoch, decision.ground);
  take(walk, epoch, decision.ground);
  return "next";
}

/** `verify`: what pinning would do, and on as if pinned, so the whole chain is checked. */
function record(walk: Walk, epoch: VerifiedEpoch, ground: string): StepResult {
  take(walk, epoch, ground);
  return "next";
}

const strictEpochOf = (candidate: Candidate): number => (candidate.set.tier === "standard" ? candidate.set.strict_epoch : candidate.set.epoch);

function skipAll(walk: Walk, rest: readonly Candidate[], reason: (candidate: Candidate) => string): void {
  for (const candidate of rest) walk.report.skipped.push({ tier: candidate.set.tier, epoch: candidate.set.epoch, reason: reason(candidate) });
}

/**
 * Strict and standard as far apart as the contract lets them run. A standard epoch verifies only while the strict epoch
 * it names is the pinned one (`verifyNextEpoch`), so it goes first while it names that one. A strict epoch that waits
 * stops strict only: standard epochs naming the pinned strict epoch go on, those naming a later one wait for it. A
 * standard epoch that waits holds strict as well, since a later strict pin would leave it naming a strict epoch that is
 * no longer the pinned one, and it could never be pinned; a recovery signer's standard rebase that voids it frees strict.
 */
async function walkChains(walk: Walk, strict: Candidate[], standard: Candidate[]): Promise<void> {
  for (;;) {
    const nextStandard = standard[0];
    const useStandard = nextStandard !== undefined && (strict.length === 0 || strictEpochOf(nextStandard) === walk.pinned.strict?.set.epoch);
    const next = useStandard ? standard.shift() : strict.shift();
    if (next === undefined) return;
    const result = await step(walk, next);
    if (result === "next") continue;
    if (next.set.tier === "standard" || result === "declined") {
      skipAll(walk, standard, () => "builds on an epoch not pinned");
      skipAll(walk, strict, () => (result === "waits" ? `waits until standard epoch ${String(next.set.epoch)} is pinned, which names the pinned strict epoch` : "builds on an epoch not pinned"));
      return;
    }
    skipAll(walk, strict, () => "builds on an epoch not pinned");
    await standardAlone(walk, standard);
    return;
  }
}

/** The standard chain after strict stopped: on while its epochs name the pinned strict epoch (or an older one: an alarm). */
async function standardAlone(walk: Walk, standard: Candidate[]): Promise<void> {
  const at = walk.pinned.strict?.set.epoch ?? 0;
  for (const [i, candidate] of standard.entries()) {
    if (strictEpochOf(candidate) > at) {
      skipAll(walk, standard.slice(i), (rest) => `waits for strict epoch ${String(strictEpochOf(rest))}`);
      return;
    }
    if ((await step(walk, candidate)) !== "next") {
      skipAll(walk, standard.slice(i + 1), () => "builds on an epoch not pinned");
      return;
    }
  }
}

function printReport(io: CommandIo, json: boolean | undefined, mode: Mode, report: Report): void {
  if (json === true) {
    io.stdout(`${jsonLine({ mode, ...report })}\n`);
    return;
  }
  for (const p of report.pinned) io.stderr(`${mode === "pin" ? "pinned" : "would pin"} ${p.tier} epoch ${String(p.epoch)} (${p.ground})\n`);
  for (const s of report.skipped) io.stderr(`skipped ${s.tier} epoch ${String(s.epoch)}: ${s.reason}\n`);
  if (report.unchecked !== null) io.stderr(`${report.unchecked.code}: ${report.unchecked.tier} epoch ${String(report.unchecked.epoch)} not pinned\n`);
  if (report.stopped !== null) io.stderr(`${visible(report.stopped.code)}: ${visible(report.stopped.message)}${where(report.stopped)}, nothing after it pinned\n`);
  if (report.alarm !== null) io.stderr(`ALARM ${report.alarm.code}${where(report.alarm)}: nothing more pinned, the pin stays\n`);
  if (report.pinned.length === 0 && report.skipped.length === 0 && report.unchecked === null && report.stopped === null && report.alarm === null) io.stderr("nothing new to pin\n");
}

function where(at: Partial<At>): string {
  return at.tier === undefined ? "" : ` at ${at.tier}${at.epoch === undefined ? "" : ` epoch ${String(at.epoch)}`}`;
}

/** The instance is the operator's: the export must name it, and a known remote must have been pinned for it. */
function checkInstance(io: CommandIo, root: string, remote: string | undefined, instance: string, exported: string): void {
  if (exported !== instance) {
    io.stderr(`  the export names instance ${exported}, --instance is ${instance}\n`);
    throw new Alarm("sealed-instance-mismatch");
  }
  const known = remote === undefined ? undefined : rememberedInstance(root, remote);
  if (known !== undefined && known !== instance) {
    io.stderr(`  ${String(remote)} was first pinned for instance ${known}\n`);
    io.stderr(`  if that binding is wrong: check the instance of ${String(remote)} from outside the host (your own records or the groundnote.json you deployed), never by asking the host, then remove its entry from ${join(root, "remotes.json")} by hand\n`);
    throw new Alarm("sealed-remote-instance-mismatch");
  }
}

/**
 * A pin run over a remote binds it to the operator's instance before the walk, once the export named that instance, so
 * a run that pins epochs and then ends in an alarm or a stop leaves the remote bound as well.
 */
function bindRemote(root: string, remote: string, instance: string): void {
  const bound = rememberRemote(root, remote, instance);
  if (!bound.ok) throw new Alarm(bound.code);
}

async function walkExport(input: Omit<Walk, "pinned" | "strictHistory">, exported: z.infer<typeof ExportFile>): Promise<void> {
  const { store, report } = input;
  const strictHistory = store.history("strict").flatMap((pin) => (pin.set.tier === "strict" ? [pin.set] : []));
  const all = candidatesOf(exported.epochs);
  const strict = chainAfterPin(store, "strict", all, report);
  const standard = chainAfterPin(store, "standard", all, report);
  await walkChains({ ...input, pinned: store.pinned(), strictHistory }, strict, standard);
}

async function runPin(mode: Mode, args: string[], io: CommandIo, ssh: string): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { ...JSON_FLAG, scope: { type: "string" }, instance: { type: "string" }, remote: { type: "string" }, file: { type: "string" }, draft: { type: "boolean" }, expect: { type: "string" }, "ssh-keygen": { type: "string" }, "pin-dir": { type: "string" } },
  });
  if (positionals.length > 0) throw new CommandUsageError(`sealed chain ${mode} takes no positional arguments`);
  const scope = ScopeName.safeParse(values.scope);
  if (!scope.success) throw new CommandUsageError("--scope <s> with a valid scope name is required");
  const instance = ScopeName.safeParse(values.instance);
  if (!instance.success) throw new CommandUsageError("--instance <name> with the instance's name is required");
  if ((values.remote === undefined) === (values.file === undefined)) throw new CommandUsageError("exactly one of --remote <[user@]host> and --file <export> is required");
  if (values.draft === true && (mode !== "verify" || values.file === undefined)) throw new CommandUsageError("--draft only with sealed chain verify --file <draft>");
  const keygen = trustedSshKeygen(values["ssh-keygen"] ?? IMAGE_SSH_KEYGEN);
  if (!keygen.ok) throw new CommandError(keygen.code, keygen.detail);
  const expectation = values.expect === undefined ? undefined : readExpectation(resolve(io.cwd, values.expect), instance.data, scope.data);
  const loaded = await loadExport(values, scope.data, io, ssh);
  const root = values["pin-dir"] === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, values["pin-dir"]);
  const report: Report = { pinned: [], skipped: [], unchecked: null, stopped: null, alarm: null, holders_added: [] };
  try {
    checkInstance(io, root, values.remote, instance.data, loaded.kind === "export" ? loaded.data.instance : loaded.set.instance);
    if (mode === "pin" && values.remote !== undefined) bindRemote(root, values.remote, instance.data);
    const store = openPinStore({ root, instance: instance.data, scope: scope.data, create: mode === "pin" });
    if (loaded.kind === "draft") {
      showDraft(io, store, loaded.set, loaded.sha256);
      return EXIT.ok;
    }
    await walkExport({ mode, io, ctx: { keygen: keygen.path, instance: instance.data, scope: scope.data }, expectation, store, report }, loaded.data);
  } catch (caught) {
    const error = stopAt(caught);
    if (error instanceof Alarm) report.alarm = { code: error.code, ...error.at };
    else {
      report.stopped = { code: error.code, message: error.detail, ...error.at };
      if (error.failure !== undefined) showFailure(io, error.failure);
    }
  }
  printReport(io, values.json, mode, report);
  for (const holder of report.holders_added) {
    io.stderr(`${holder} newly has a signing_key in the pinned chains and holds none of your revocations yet; send them and the list (Touch ID): groundnote sealed revocations resend --holder ${holder} --scope ${scope.data} --instance ${instance.data} --key <file>${values["pin-dir"] === undefined ? "" : ` --pin-dir ${root}`}\n`);
  }
  if (report.alarm !== null) return EXIT.verifyFailed;
  return report.stopped === null && report.unchecked === null ? EXIT.ok : EXIT.failed;
}

/** The handlers of `pin` and `verify`; `ssh` is the client's absolute path, injected only by a test. */
export function chainPinCommands(ssh: string = SYSTEM_SSH): { pin: (args: string[], io: CommandIo) => Promise<number>; verify: (args: string[], io: CommandIo) => Promise<number> } {
  return {
    pin: (args, io) => runPin("pin", args, io, ssh),
    verify: (args, io) => runPin("verify", args, io, ssh),
  };
}
