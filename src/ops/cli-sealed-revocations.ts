import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ScopeName } from "../config/scope-name.js";
import { canonicalJson, verifyScopeStatement, type SealedContext } from "../sealed/chain.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import { openPinStore, type PinStore } from "../sealed/pin-store.js";
import { IMAGE_SSH_KEYGEN } from "../sealed/ssh-signature.js";
import { HolderId } from "../sealed/statements.js";
import { JSON_FLAG } from "./cli-args.js";
import { cliConfigPath } from "./cli-credentials.js";
import { CommandError, CommandUsageError, EXIT, jsonLine, type CommandIo } from "./cli-io.js";
import { deliver, fromStore, probe, readAddresses, readReceipts, sha256Text, signerDir, signingHolders, unreceiptedWarning, type Direct, type DirectHolder, type Receipt, type Unreceipted } from "./cli-sealed-direct.js";
import { readSignedRevocations } from "./cli-sealed-op.js";
import { signingStart, sshSignWith } from "./cli-sealed-sign.js";

/**
 * `groundnote sealed revocations status|resend` (architecture.md §16.14 4h, D427, U1, V6): on the signer's machine,
 * over the direct path only. `status` probes every holder with a `signing_key` of the pinned chains for its current
 * `state_id` and counts, per own revocation, only receipts naming that `state_id`; a failed probe counts the holder as
 * missing for every revocation, never with a remembered state. `resend` sends one holder every own revocation and then
 * the `SealedRevocationList` for the `state_id` its probe gave, signed here with Touch ID, never in an SSH session.
 */

const LIST_NAMESPACE = "groundnote-sealed-revocation-list";

/** The codes `resend` stops with: a refusal of the holder as it names it, an answer that does not hold, or none at all. */
const RESEND_CODES: Readonly<Record<Unreceipted, string>> = {
  "no-address": "sealed-revoke-unreceipted",
  unreachable: "sealed-revoke-unreceipted",
  busy: "sealed-direct-busy",
  refused: "sealed-direct-refused",
  "list-state": "sealed-revocation-list-state",
  "list-incomplete": "sealed-revocation-list-incomplete",
  mismatch: "sealed-receipt-mismatch",
  "no-receipt": "sealed-revoke-unreceipted",
  "signer-state": "sealed-revoke-unreceipted",
};

function nonce(): string {
  return randomBytes(32).toString("hex");
}

function pinRoot(io: CommandIo, pinDir: string | undefined): string {
  return pinDir === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, pinDir);
}

function names(values: { scope?: string; instance?: string }): { scope: string; instance: string } {
  const scope = ScopeName.safeParse(values.scope);
  const instance = ScopeName.safeParse(values.instance);
  if (!scope.success || !instance.success) throw new CommandUsageError("--scope <s> and --instance <name> with valid names are required");
  return { scope: scope.data, instance: instance.data };
}

interface HolderStatus {
  holder: string;
  /** The `state_id` the probe gave now; null when it failed (V6). */
  state_id: string | null;
  probe: "ok" | Unreceipted;
  /** The SHA-256 of every own revocation without a receipt of this holder for its current `state_id`. */
  missing: string[];
  list_receipted: boolean;
}

/** One holder's standing against the own revocations and receipts, for the `state_id` its probe gave (U1). */
function standing(h: DirectHolder, probed: { ok: true; state_id: string } | { ok: false; reason: Unreceipted }, hashes: readonly string[], receipts: readonly Receipt[]): HolderStatus {
  if (!probed.ok) return { holder: h.holder, state_id: null, probe: probed.reason, missing: [...hashes], list_receipted: false };
  const own = receipts.filter((r) => r.holder === h.holder && r.state_id === probed.state_id);
  const receipted = new Set(own.filter((r) => r.for === "revoke").map((r) => r.revoke_sha256));
  return { holder: h.holder, state_id: probed.state_id, probe: "ok", missing: hashes.filter((hash) => !receipted.has(hash)), list_receipted: own.some((r) => r.for === "list") };
}

async function status(args: string[], io: CommandIo): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" }, instance: { type: "string" }, "pin-dir": { type: "string" }, "ssh-keygen": { type: "string" } } });
  if (positionals.length > 0) throw new CommandUsageError("sealed revocations status takes no positional argument");
  const { scope, instance } = names(values);
  const keygen = trustedSshKeygen(values["ssh-keygen"] ?? IMAGE_SSH_KEYGEN);
  if (!keygen.ok) throw new CommandError(keygen.code, keygen.detail);
  const store = fromStore(() => openPinStore({ root: pinRoot(io, values["pin-dir"]), instance, scope, create: false }));
  if (store.pinned().strict === undefined) throw new CommandError("sealed-pin-behind", `no strict epoch of ${scope} is pinned here; run groundnote sealed chain pin first`);
  const dir = signerDir(io, instance, scope);
  const hashes = readSignedRevocations(dir).map((kept) => sha256Text(kept.signed.statement));
  const direct: Direct = { io, ctx: { keygen: keygen.path, instance, scope }, dir, addresses: readAddresses(io, instance) };
  const holders = signingHolders(store.pinned());
  const probes = await Promise.all(holders.map((h) => probe(direct, h, nonce())));
  const receipts = readReceipts(dir);
  const report = holders.map((h, i) => standing(h, probes[i] ?? { ok: false, reason: "unreachable" }, hashes, receipts));
  const missing = report.filter((r) => r.probe !== "ok" || r.missing.length > 0);
  if (values.json === true) io.stdout(`${jsonLine({ instance, scope, revocations: hashes.length, holders: report, receipts_missing: missing.map((r) => r.holder) })}\n`);
  else {
    io.stderr(`${String(hashes.length)} own revocations of ${scope} (instance ${instance}), ${String(holders.length)} holders with a signing_key in the pinned chains\n`);
    for (const r of report) {
      const state = r.state_id === null ? `probe failed (${r.probe})` : `state ${r.state_id}: ${String(hashes.length - r.missing.length)} of ${String(hashes.length)} receipted, list for this state ${r.list_receipted ? "receipted" : "not receipted"}`;
      io.stderr(`  ${r.holder}: ${state}\n`);
    }
  }
  if (missing.length === 0) return EXIT.ok;
  io.stderr(unreceiptedWarning(missing.map((r) => ({ holder: r.holder, reason: r.probe === "ok" ? "no-receipt" : r.probe }))));
  return EXIT.failed;
}

function stopOn(holder: string, step: string, result: { ok: false; reason: Unreceipted }): never {
  throw new CommandError(RESEND_CODES[result.reason], `${holder} gave no valid receipt for ${step} (${result.reason}); nothing after it sent`);
}

/** The list for `stateId` as canonical text, signed here and checked against the pinned strict epoch before it leaves. */
async function signedList(io: CommandIo, start: { ctx: SealedContext; keyFile: string; store: PinStore }, holder: string, stateId: string, hashes: readonly string[]): Promise<{ statement: string; signature: string }> {
  const sorted = [...new Set(hashes)].sort();
  const text = canonicalJson({ v: 1, instance: start.ctx.instance, scope: start.ctx.scope, holder, state_id: stateId, revoke_sha256: sorted, at: new Date().toISOString() });
  io.stderr(`revocation list for ${holder}, state ${stateId}, scope ${start.ctx.scope} (instance ${start.ctx.instance}), ${String(sorted.length)} revocations:\n`);
  for (const hash of sorted) io.stderr(`  ${hash}\n`);
  const bytes = Buffer.from(text, "utf8");
  const signature = await sshSignWith(start.ctx.keygen, start.keyFile, LIST_NAMESPACE, bytes, io);
  const strict = start.store.pinned().strict?.set;
  if (strict === undefined) throw new CommandError("sealed-pin-behind", `no strict epoch of ${start.ctx.scope} is pinned here`);
  const checked = await verifyScopeStatement(start.ctx, strict, LIST_NAMESPACE, { bytes, signature });
  if (!checked.ok) throw new CommandError(checked.code, "the list does not hold against the pinned strict epoch; nothing sent");
  return { statement: text, signature };
}

async function resend(args: string[], io: CommandIo): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, holder: { type: "string" }, scope: { type: "string" }, instance: { type: "string" }, key: { type: "string" }, "pin-dir": { type: "string" }, "ssh-keygen": { type: "string" } } });
  if (positionals.length > 0) throw new CommandUsageError("sealed revocations resend takes no positional argument");
  const { scope, instance } = names(values);
  const holderId = HolderId.safeParse(values.holder);
  if (!holderId.success) throw new CommandUsageError("--holder <h-id> is required");
  if (values.key === undefined) throw new CommandUsageError("--key <file> with the signer's key is required");
  const start = signingStart(io, { key: values.key, sshKeygen: values["ssh-keygen"], scope }, () => fromStore(() => openPinStore({ root: pinRoot(io, values["pin-dir"]), instance, scope, create: false })));
  const h = signingHolders(start.store.pinned()).find((candidate) => candidate.holder === holderId.data);
  if (h === undefined) throw new CommandUsageError(`${holderId.data} has no signing_key in the pinned chains of ${scope}`);
  const ctx = { keygen: start.keygen, instance, scope };
  const dir = signerDir(io, instance, scope);
  const direct: Direct = { io, ctx, dir, addresses: readAddresses(io, instance) };
  const probed = await probe(direct, h, nonce());
  if (!probed.ok) stopOn(h.holder, "the probe", probed);
  const kept = readSignedRevocations(dir);
  for (const { signed } of kept) {
    const sent = await deliver(direct, h, "revoke", signed);
    if (!sent.ok) stopOn(h.holder, `revocation ${sha256Text(signed.statement)}`, sent);
  }
  const list = await signedList(io, { ctx, keyFile: start.keyFile, store: start.store }, h.holder, probed.state_id, kept.map((k) => sha256Text(k.signed.statement)));
  const sent = await deliver(direct, h, "list", list, probed.state_id);
  if (!sent.ok) stopOn(h.holder, "the list", sent);
  const answer = { holder: h.holder, state_id: probed.state_id, revocations: kept.length, list_sha256: sha256Text(list.statement) };
  if (values.json === true) io.stdout(`${jsonLine(answer)}\n`);
  io.stderr(`${h.holder} receipted ${String(kept.length)} revocations and the list for state ${probed.state_id}\n`);
  return EXIT.ok;
}

const SUBCOMMANDS: Readonly<Record<string, (args: string[], io: CommandIo) => Promise<number>>> = { status, resend };

export function sealedRevocations(args: string[], io: CommandIo): Promise<number> {
  const [name = "", ...rest] = args;
  const run = Object.hasOwn(SUBCOMMANDS, name) ? SUBCOMMANDS[name] : undefined;
  if (run === undefined) throw new CommandUsageError("sealed revocations needs status or resend");
  return run(rest, io);
}
