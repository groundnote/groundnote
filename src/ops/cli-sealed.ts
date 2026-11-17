import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/file.js";
import { baseOf, parseSignedStatement } from "../sealed/chain.js";
import { epochChanges } from "../sealed/epoch-changes.js";
import { sshFingerprint } from "../sealed/ssh-signature.js";
import type { RecipientSet } from "../sealed/statements.js";
import { JSON_FLAG } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { sealedCreate } from "./cli-sealed-create.js";
import { sealedDates } from "./cli-sealed-dates.js";
import { sealedManifest } from "./cli-sealed-manifest.js";
import { sealedOp } from "./cli-sealed-op.js";
import { sealedRevocations } from "./cli-sealed-revocations.js";
import { setupCheckCommand } from "./cli-sealed-setup-check.js";
import { CHAIN_EXPORT_FORMAT, chainPinCommands } from "./cli-sealed-pin.js";
import { CommandError, CommandUsageError, emit, escapeInvisibleJson, EXIT, type CommandIo, type OpsCall, visible } from "./cli-io.js";

/**
 * `groundnote sealed chain draft|submit|show|export` (architecture.md §16.5, D421) over the ops socket. The service drafts
 * and stores; the person signs the drafted file with `ssh-keygen -Y sign` in between, on their own machine. `pin` and
 * `verify` run locally on the operator's machine without the socket (`cli-sealed-pin.ts`, D424).
 */

const Signer = z.object({ role: z.enum(["online", "recovery"]), ssh_fingerprint: z.string(), key: z.string() }).strict();
const RecipientOut = z.object({ holder: z.string(), kind: z.string(), recipient: z.string(), fingerprint: z.string() }).strict();
const Confirmation = z.object({ holder: z.string(), statement: z.string(), signature: z.string(), received_at: z.string() }).strict();
const Epoch = z
  .object({
    tier: z.enum(["standard", "strict"]),
    epoch: z.number().int(),
    statement: z.string(),
    signature: z.string(),
    signer_fingerprint: z.string(),
    signer_role: z.enum(["online", "recovery"]),
    received_at: z.string(),
    voided_by: z.number().int().nullable(),
    signers: z.object({ before: z.array(Signer), after: z.array(Signer) }).strict(),
    recipients: z.object({ before: z.array(RecipientOut), after: z.array(RecipientOut) }).strict(),
    confirmations: z.array(Confirmation),
  })
  .strict();
const SealingHead = z.object({ strict: z.number().int().positive().nullable(), standard: z.number().int().positive().nullable() }).strict();
/** `GET /ops/sealed/:scope/chain`; `doctor` reads it too (`sealed-recipients`, D426). */
export const ChainAnswer = z
  .object({ instance: z.string(), scope: z.string(), tier: z.enum(["standard", "strict"]), epochs: z.array(Epoch), sealing_head: SealingHead })
  .strict();
export type ChainAnswer = z.infer<typeof ChainAnswer>;
const DraftAnswer = z.object({ scope: z.string(), tier: z.enum(["standard", "strict"]), epoch: z.number().int(), statement: z.string(), namespace: z.literal("groundnote-sealed-set") }).strict();
const SubmitAnswer = z.object({ scope: z.string(), tier: z.enum(["standard", "strict"]), epoch: z.number().int(), signer_fingerprint: z.string(), signer_role: z.enum(["online", "recovery"]) }).strict();

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function answerOf<T>(schema: z.ZodType<T>, answer: unknown, what: string): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new CommandError("unexpected-response", `${what} answer has an unknown shape`);
  return parsed.data;
}

function scopeOf(positionals: readonly string[], count: number, usage: string): string {
  if (positionals.length !== count) throw new CommandUsageError(usage);
  const scope = ScopeName.safeParse(positionals[0]);
  if (!scope.success) throw new CommandUsageError("a valid scope name is required");
  return scope.data;
}

/** Never overwrites: a drafted or exported file may be what a person is about to sign or compare. */
function writeNew(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o644 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new CommandError("target-exists", `${path} exists; sealed chain never overwrites`);
    throw error;
  }
}

function readText(path: string, what: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new CommandUsageError(`cannot read the ${what} ${path}`);
  }
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    throw new CommandError("sealed-statement-not-canonical", `${path} is not UTF-8`);
  }
}

async function draft(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, tier: { type: "string" }, from: { type: "string" }, out: { type: "string" }, rebase: { type: "string" } } });
  const scope = scopeOf(positionals, 1, "sealed chain draft needs exactly one scope");
  if (values.tier !== "strict" && values.tier !== "standard") throw new CommandUsageError("--tier strict|standard is required");
  if (values.rebase !== undefined && !/^(0|[1-9]\d{0,8})$/.test(values.rebase)) throw new CommandUsageError("--rebase needs the number of the epoch to build on");
  const rebase = values.rebase === undefined ? {} : { rebase: Number(values.rebase) };
  if (values.from === undefined) throw new CommandUsageError("--from <recipients.json> is required");
  let input: unknown;
  try {
    input = JSON.parse(readText(resolve(io.cwd, values.from), "recipients file"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new CommandUsageError(`${values.from} is not JSON`);
    throw error;
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new CommandUsageError(`${values.from} must hold an object with recipients`);
  const answer = answerOf(DraftAnswer, await callOps(ops, "sealedChainDraft", { params: { scope }, body: { ...input, tier: values.tier, ...rebase } }), "draft");
  const out = resolve(io.cwd, values.out ?? `${scope}-${answer.tier}-${String(answer.epoch)}.json`);
  writeNew(out, answer.statement);
  emit(io, values.json, { ...answer, file: out }, () => {
    io.stderr(`drafted ${answer.tier} epoch ${String(answer.epoch)} of ${scope} to ${out}\n`);
    io.stderr(`check it on your own machine first: groundnote sealed chain verify --scope ${scope} --instance <name> --draft --file ${out}\n`);
    io.stderr(`sign it on the signer's machine: ssh-keygen -Y sign -n ${answer.namespace} -f <signer key> ${out}\n`);
    io.stderr(`then: groundnote sealed chain submit ${scope} ${out}\n`);
  });
  return EXIT.ok;
}

async function submit(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, signature: { type: "string" } } });
  const scope = scopeOf(positionals, 2, "sealed chain submit needs a scope and the signed file");
  const file = resolve(io.cwd, positionals[1] ?? "");
  const statement = readText(file, "signed file");
  const signature = readText(resolve(io.cwd, values.signature ?? `${file}.sig`), "signature");
  const answer = answerOf(SubmitAnswer, await callOps(ops, "sealedChainSubmit", { params: { scope }, body: { statement, signature } }), "submit");
  emit(io, values.json, answer, () => {
    io.stderr(`stored ${answer.tier} epoch ${String(answer.epoch)} of ${scope}, signed by ${answer.signer_role} signer ${visible(answer.signer_fingerprint)}\n`);
  });
  return EXIT.ok;
}

function showSigners(io: CommandIo, label: string, signers: readonly z.infer<typeof Signer>[]): void {
  io.stderr(`  ${label} signers:${signers.length === 0 ? " none" : ""}\n`);
  for (const s of signers) io.stderr(`    ${s.role.padEnd(8)} ${visible(s.ssh_fingerprint)}\n`);
}

function setOf(statement: string): RecipientSet | null {
  const parsed = parseSignedStatement("groundnote-sealed-set", Buffer.from(statement, "utf8"));
  return parsed.ok ? parsed.statement : null;
}

/**
 * Recipients with the signing key of every holder that signs, and each change against the epoch it builds on (for a
 * standard epoch on base 0 the strict epoch it names): the person signs drafts the host prepared, so a swapped key must
 * show here.
 */
function showRecipients(io: CommandIo, sets: readonly RecipientSet[], set: RecipientSet | null): void {
  if (set === null) {
    io.stderr("  the stored statement does not parse: compare nothing from it\n");
    return;
  }
  const base = baseOf(set);
  const before = (base === 0 ? (set.tier === "standard" ? sets.find((s) => s.tier === "strict" && s.epoch === set.strict_epoch) : undefined) : sets.find((s) => s.tier === set.tier && s.epoch === base)) ?? null;
  for (const [label, shown] of [["old", before], ["new", set]] as const) {
    const recipients = shown?.recipients ?? [];
    io.stderr(`  ${label} recipients:${recipients.length === 0 ? " none" : ""}\n`);
    for (const r of recipients) io.stderr(`    ${r.kind.padEnd(11)} ${r.holder} ${r.fingerprint}${r.kind === "recovery" ? "" : ` signing key ${sshFingerprint(r.signing_key)}`}\n`);
  }
  const changes = epochChanges(before, set);
  io.stderr(`  CHANGES:${changes.length === 0 ? " none" : ""}\n`);
  for (const change of changes) io.stderr(`    ! ${change.text}\n`);
}

async function show(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: JSON_FLAG });
  const scope = scopeOf(positionals, 1, "sealed chain show needs exactly one scope");
  const answer = answerOf(ChainAnswer, await callOps(ops, "sealedChain", { params: { scope } }), "chain");
  emit(io, values.json, answer, () => {
    io.stderr(`${scope} (tier ${answer.tier}, instance ${visible(answer.instance)}): ${String(answer.epochs.length)} epochs\n`);
    const head = (epoch: number | null): string => (epoch === null ? "none" : `epoch ${String(epoch)}`);
    io.stderr(`sealing head: strict ${head(answer.sealing_head.strict)}, standard ${head(answer.sealing_head.standard)}\n`);
    const sets = answer.epochs.flatMap((e) => setOf(e.statement) ?? []);
    for (const e of answer.epochs) {
      io.stderr(`${e.tier} epoch ${String(e.epoch)}, signed by ${e.signer_role} signer ${visible(e.signer_fingerprint)}, received ${visible(e.received_at)}\n`);
      if (e.voided_by !== null) io.stderr(`  voided by epoch ${String(e.voided_by)}\n`);
      io.stderr(`  confirmed by:${e.confirmations.length === 0 ? " none" : ` ${e.confirmations.map((confirm) => visible(confirm.holder)).join(", ")}`}\n`);
      showSigners(io, "old", e.signers.before);
      showSigners(io, "new", e.signers.after);
      showRecipients(io, sets, setOf(e.statement));
    }
  });
  return EXIT.ok;
}

async function exportChain(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, out: { type: "string" }, stdout: { type: "boolean" } } });
  const scope = scopeOf(positionals, 1, "sealed chain export needs exactly one scope");
  if (values.stdout === true && (values.out !== undefined || values.json === true)) throw new CommandUsageError("--stdout takes neither --out nor --json");
  const answer = answerOf(ChainAnswer, await callOps(ops, "sealedChain", { params: { scope } }), "chain");
  const epochs = answer.epochs.map((e) => ({
    tier: e.tier,
    epoch: e.epoch,
    statement: e.statement,
    signature: e.signature,
    confirmations: e.confirmations.map((confirm) => ({ statement: confirm.statement, signature: confirm.signature })),
  }));
  const content = `${JSON.stringify({ format: CHAIN_EXPORT_FORMAT, instance: answer.instance, scope, epochs }, null, 2)}\n`;
  // `sealed chain pin --remote` reads the export from stdout over ssh, so nothing else goes there. Escaped like a
  // `--json` line, so host text cannot steer a terminal; the statements parse to the same strings, so signatures verify.
  if (values.stdout === true) {
    io.stdout(escapeInvisibleJson(content));
    return EXIT.ok;
  }
  const out = resolve(io.cwd, values.out ?? `${scope}-sealed-chain.json`);
  writeNew(out, content);
  emit(io, values.json, { scope, file: out, epochs: epochs.length }, () => {
    io.stderr(`exported ${String(epochs.length)} epochs of ${scope} to ${out}\n`);
  });
  return EXIT.ok;
}

const local = chainPinCommands();
const SUBCOMMANDS: Readonly<Record<string, (args: string[], io: CommandIo, ops: () => OpsCall) => Promise<number>>> = {
  draft,
  submit,
  show,
  export: exportChain,
  pin: (args, io) => local.pin(args, io),
  verify: (args, io) => local.verify(args, io),
};

export const SEALED_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "sealed chain": (args, io, ops) => {
    const [name = "", ...rest] = args;
    const run = Object.hasOwn(SUBCOMMANDS, name) ? SUBCOMMANDS[name] : undefined;
    if (run === undefined) throw new CommandUsageError("sealed chain needs draft, submit, show, export, pin or verify");
    return run(rest, io, ops);
  },
  "sealed create": (args, io) => sealedCreate(args, io),
  "sealed dates": (args, io) => sealedDates(args, io),
  "sealed manifest": (args, io, ops) => sealedManifest(args, io, ops),
  "sealed op": (args, io) => sealedOp(args, io),
  "sealed revocations": (args, io) => sealedRevocations(args, io),
  "sealed setup-check": setupCheckCommand(),
};
