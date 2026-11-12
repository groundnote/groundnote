import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { RawEnv } from "../config/env.js";
import { ScopeName } from "../config/scope-name.js";
import { REDACTED_TEXT } from "../db/redaction-columns.js";
import { blobTierAllowed, canonicalJson, parseSignedStatement, verifyScopeStatement, type SealedContext, type SignedBytes } from "../sealed/chain.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import { operationLifetime, revocationState, verifyOperation } from "../sealed/operation.js";
import { writeAtomically } from "../sealed/atomic-file.js";
import { checkPrivate, openPinStore, PinStoreError, withLock, type PinStore } from "../sealed/pin-store.js";
import { SEALED_REF } from "../sealed/ref.js";
import { IMAGE_SSH_KEYGEN } from "../sealed/ssh-signature.js";
import { OpId, SealedScopeName, SealedSid, SshPublicKey, type SealedOperation, type SealedStatementOf, type StrictRecipientSet } from "../sealed/statements.js";
import { boundCombining } from "../security/combining.js";
import { isInvisible } from "../security/untrusted.js";
import { JSON_FLAG } from "./cli-args.js";
import { comparePin, NextAnswer } from "./cli-sealed-create.js";
import { apiCredential, cliConfigPath } from "./cli-credentials.js";
import { callApi } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, isRecord, renderHuman, type CommandIo } from "./cli-io.js";

/**
 * `groundnote sealed op new|show|sign|revoke` (architecture.md §16.14 4c, §16.8, D427): the signer tool on the operator's
 * machine. `sign` fetches the draft, checks it against the own pin store and the own revocations before anything is shown,
 * shows only the signed bytes (labels and `named` as the host set them, requesters marked as stated by the host), asks
 * `ja` and only then signs with `ssh-keygen -Y sign -n groundnote-sealed-op` from the trusted path, with the signer's key,
 * never through a forwarded agent. Every signature is checked locally against the pinned strict epoch before it is sent.
 */

type Revocation = SealedStatementOf<"groundnote-sealed-revoke">;

const OP_NAMESPACE = "groundnote-sealed-op";
const REVOKE_NAMESPACE = "groundnote-sealed-revoke";
const REVOCATIONS = "revocations.jsonl";
/** A person confirms on Touch ID within this; a hang beyond it is a broken agent, not a slow person. */
const SIGN_TIMEOUT_MS = 120_000;

const Stamp = z.object({ signer_fingerprint: z.string(), at: z.string() }).strict();
const ReadAnswer = z.object({ op: OpId, scope: ScopeName, statement: z.string(), remaining_releases: z.number().int(), signed: Stamp.nullable(), revoked: Stamp.nullable() }).strict();
const StoredRevocation = z.object({ statement: z.string(), signature: z.string() }).strict();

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

/** A free host text, made visible and JSON-quoted, so its end is unambiguous and no part of it reads as a line of its own. */
function quoted(text: string): string {
  return JSON.stringify(visible(text));
}

const BERLIN = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short",
});

/** An instant in UTC and in Europe/Berlin with its zone, so the person never converts. */
export function bothZones(instant: string): string {
  return `${instant} = ${BERLIN.format(new Date(instant))} (Europe/Berlin)`;
}

function subjectText(subject: SealedOperation["refs"][number]["subject"]): string {
  if (subject.type === "entity") return subject.ref;
  return subject.type === "external" ? `${subject.system}:${subject.key}` : "unresolved";
}

/**
 * The lines a person reads before signing: only values of the signed statement, every host text through `visible`.
 * `releasing` is the number of holders of the pinned chains that release; without it (`show`) the bound is left out.
 */
export function renderOperation(op: SealedOperation, releasing?: number): string[] {
  const lines = [`operation ${op.op} of scope ${op.scope}, instance ${op.instance}`, `purpose: ${op.purpose.code}`, `note: ${quoted(op.purpose.note)}`];
  for (const entry of op.refs) {
    lines.push(`ref ${entry.ref}: kind ${entry.kind}, subject ${quoted(subjectText(entry.subject))}`);
    if (entry.subject_label !== undefined) lines.push(`  label (from the host): ${quoted(entry.subject_label)}`);
    if (entry.sealed_label !== undefined) lines.push(`  ! SEALED LABEL, differs from the current one: ${quoted(entry.sealed_label)}`);
    if (entry.named !== undefined) lines.push(`  named by ${quoted(entry.named.by)} at ${bothZones(entry.named.at)}`);
  }
  lines.push(`requesters (stated by the host): ${op.requesters.join(", ")}`, `sinks: ${op.sinks.join(", ")}`);
  const bound = releasing === undefined ? "" : `; at most ${String(op.max_releases * releasing)} over the ${String(releasing)} releasing holders of the pinned chains`;
  lines.push(`max_releases: ${String(op.max_releases)} per holder${bound}`, `not_after: ${bothZones(op.not_after)}`, `created_at: ${bothZones(op.created_at)}`);
  return lines;
}

/** The redaction marker stands where an erased name was; a person cannot know whom such a ref names (16.8). */
export function redactedLabel(op: SealedOperation): boolean {
  return op.refs.some((entry) => entry.subject_label === REDACTED_TEXT || entry.sealed_label === REDACTED_TEXT);
}

/** A label that differs from the signer's own newest confirmation of that ref (16.6); the confirmations fill from PR 6. */
export function labelMismatch(op: SealedOperation, confirmed: ReadonlyMap<string, string>): boolean {
  return op.refs.some((entry) => {
    const own = confirmed.get(entry.ref);
    return own !== undefined && (entry.sealed_label ?? entry.subject_label) !== own;
  });
}

/** A ref whose sid the signer locked or deleted (16.8, D427): its own revocations decide, never the host's. */
export function revokedSid(op: SealedOperation, revocations: readonly Revocation[]): boolean {
  const scope = SealedScopeName.parse(op.scope);
  return op.refs.some((entry) => {
    const sid = SealedSid.safeParse(SEALED_REF.exec(entry.ref)?.[2]);
    return !sid.success || revocationState(revocations, scope, sid.data) !== "open";
  });
}

function fromStore<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError(error.code, error.detail);
    throw error;
  }
}

function signerDir(io: CommandIo, instance: string, scope: string): string {
  return join(dirname(cliConfigPath(io)), "sealed-signer", instance, scope);
}

/**
 * `sealed-signer`, `<instance>` and `<scope>`, as far as they exist, each 0700 and the own user's, as `openPinStore`
 * checks its levels: a directory others may write could hide a revocation, so a missing file is no reason to skip it.
 */
function checkLevels(dir: string): void {
  fromStore(() => {
    for (const level of [dirname(dirname(dir)), dirname(dir), dir]) if (existsSync(level)) checkPrivate(level, "dir");
  });
}

function jsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** Every revocation this signer signed for the scope, each parsed again as signed; one that does not parse stops the tool. */
export function readRevocations(dir: string): Revocation[] {
  const path = join(dir, REVOCATIONS);
  checkLevels(dir);
  if (!existsSync(path)) return [];
  fromStore(() => {
    checkPrivate(path, "file");
  });
  return readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => {
    const stored = StoredRevocation.safeParse(jsonLine(line));
    const parsed = stored.success ? parseSignedStatement(REVOKE_NAMESPACE, Buffer.from(stored.data.statement, "utf8")) : null;
    if (parsed?.ok !== true) throw new CommandError("sealed-signer-state-corrupt", `${path} holds a line that is no signed revocation`);
    return parsed.statement;
  });
}

/** Appended by rename under a lock (0700, 0600), before the revocation leaves the machine. */
function keepRevocation(dir: string, signed: { statement: string; signature: string }): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkLevels(dir);
  fromStore(() => {
    withLock(dir, "revocations", () => {
      const path = join(dir, REVOCATIONS);
      const before = existsSync(path) ? readFileSync(path, "utf8") : "";
      writeAtomically(dir, REVOCATIONS, `${before}${JSON.stringify(signed)}\n`);
    });
  });
}

function signEnv(env: RawEnv, home: string): Record<string, string> {
  return { HOME: home, ...(env.SSH_AUTH_SOCK === undefined ? {} : { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK }) };
}

/** `ssh-keygen -Y sign` over `bytes` from stdin with the signer's key; the armored signature from stdout. */
function sshSignWith(keygen: string, keyFile: string, namespace: string, bytes: Buffer, io: CommandIo): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(keygen, ["-Y", "sign", "-q", "-f", keyFile, "-n", namespace], { shell: false, stdio: ["pipe", "pipe", "pipe"], timeout: SIGN_TIMEOUT_MS, env: signEnv(io.env, io.home) });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => {
      fail(new CommandError("sealed-op-sign-failed", "ssh-keygen could not be started"));
    });
    child.on("close", (code) => {
      if (code === 0) done(Buffer.concat(out).toString("utf8"));
      else fail(new CommandError("sealed-op-sign-failed", `ssh-keygen -Y sign exited with ${String(code)}: ${visible(Buffer.concat(err).toString("utf8").trim())}`));
    });
    child.stdin.end(bytes);
  });
}

interface Signer {
  ctx: SealedContext;
  op: string;
  keyFile: string;
  strict: StrictRecipientSet;
  /** Holders of the pinned chains with a `signing_key`: each owes a receipt for a revocation (P14). */
  holders: string[];
  store: PinStore;
  dir: string;
}

function holdersOf(store: PinStore): string[] {
  const { strict, standard } = store.pinned();
  const all = [...(strict?.set.recipients ?? []), ...(standard?.set.recipients ?? [])];
  return [...new Set(all.flatMap((r) => (r.kind === "recovery" ? [] : [r.holder])))].sort();
}

/**
 * The releasing holders of the pinned chains (16.8, Q9), counted as an upper bound: the interactive holders of the
 * strict chain always (a kind without a floor may still lie in `strict` from an older version), those of the standard
 * chain where it is pinned, and its always-on holder only where it is pinned and a ref's kind is not floored by the
 * pinned strict epoch. The interactive holders of the two chains need not be the same, so distinct ids count.
 */
export function releasingHolders(store: PinStore, strict: StrictRecipientSet, kinds: readonly string[]): number {
  const standard = store.pinned().standard?.set;
  const ids = new Set<string>();
  for (const r of [...strict.recipients, ...(standard?.recipients ?? [])]) if (r.kind === "interactive") ids.add(r.holder);
  const unfloored = kinds.some((kind) => blobTierAllowed(strict, kind, "standard").ok);
  if (standard !== undefined && unfloored) for (const r of standard.recipients) if (r.kind === "always-on") ids.add(r.holder);
  return ids.size;
}

/**
 * The common start of `sign` and `revoke`: names, the trusted `ssh-keygen`, no SSH session (a forwarded agent would sign
 * on another machine), the pinned strict epoch of the scope and the signer's key in it, all before the host is asked.
 */
function signerOf(args: string[], io: CommandIo, command: string): { signer: Signer; json: boolean } {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" }, instance: { type: "string" }, key: { type: "string" }, "pin-dir": { type: "string" }, "ssh-keygen": { type: "string" } } });
  const op = OpId.safeParse(positionals[0]);
  if (positionals.length !== 1 || !op.success) throw new CommandUsageError(`sealed op ${command} needs exactly one op-<id>`);
  const scope = ScopeName.safeParse(values.scope);
  const instance = ScopeName.safeParse(values.instance);
  if (!scope.success || !instance.success) throw new CommandUsageError("--scope <s> and --instance <name> with valid names are required");
  if (values.key === undefined) throw new CommandUsageError("--key <file> with the signer's key is required");
  if (io.env.SSH_CONNECTION !== undefined || io.env.SSH_CLIENT !== undefined) throw new CommandError("sealed-op-forwarded-agent", "this runs in an SSH session; sign on the signer's own machine, never through a forwarded agent");
  const keygen = trustedSshKeygen(values["ssh-keygen"] ?? IMAGE_SSH_KEYGEN);
  if (!keygen.ok) throw new CommandError(keygen.code, keygen.detail);
  const root = values["pin-dir"] === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, values["pin-dir"]);
  const store = fromStore(() => openPinStore({ root, instance: instance.data, scope: scope.data, create: false }));
  const pinned = store.pinned().strict;
  if (pinned?.set.tier !== "strict") throw new CommandError("sealed-pin-behind", `no strict epoch of ${scope.data} is pinned here; run groundnote sealed chain pin first`);
  const keyFile = resolve(io.cwd, values.key);
  const publicKey = SshPublicKey.safeParse(readPublicKey(keyFile.endsWith(".pub") ? keyFile : `${keyFile}.pub`).split(" ").slice(0, 2).join(" "));
  if (!publicKey.success || !pinned.set.signers.some((s) => s.key === publicKey.data)) {
    throw new CommandError("sealed-operation-signer", `the key is no signer of the pinned strict epoch ${String(pinned.set.epoch)} of ${scope.data}`);
  }
  const ctx = { keygen: keygen.path, instance: instance.data, scope: scope.data };
  return { signer: { ctx, op: op.data, keyFile, strict: pinned.set, holders: holdersOf(store), store, dir: signerDir(io, instance.data, scope.data) }, json: values.json === true };
}

function readPublicKey(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    throw new CommandUsageError(`cannot read the public key ${path}`);
  }
}

class Alarm extends Error {
  constructor(readonly code: string, readonly detail: string) {
    super(detail);
  }
}

/**
 * The host's sealing head for every kind the operation names (`GET /v1/sealed/:scope/next`, as in 3e) against the own
 * pin with `comparePin` of `sealed create`: signed only where each head equals the pinned epoch; a host ahead of the pin
 * is `sealed-pin-behind`, a host behind it or a fork an alarm.
 */
async function checkHeads(io: CommandIo, s: Signer, op: SealedOperation): Promise<void> {
  for (const kind of new Set(op.refs.map((entry) => entry.kind))) {
    const reply = await callApi(io, apiCredential(io), "sealedNext", { params: { scope: s.ctx.scope }, query: { kind } });
    const next = NextAnswer.safeParse(reply.body);
    if (!next.success) throw new CommandError("unexpected-response", "next answer has an unknown shape");
    const check = fromStore(() => comparePin(s.store, kind, next.data));
    if (!check.ok && "alarm" in check) throw new Alarm(check.alarm, check.message);
    if (!check.ok) throw new CommandError(check.code, check.message);
  }
}

/** The draft as signed bytes, checked in the order of 16.14 4c before a line of it is shown. */
async function fetchDraft(io: CommandIo, s: Signer, now: Date): Promise<{ bytes: Buffer; statement: SealedOperation }> {
  const reply = await callApi(io, apiCredential(io), "sealedOperation", { params: { op: s.op }, query: { scope: s.ctx.scope } });
  const answer = ReadAnswer.safeParse(reply.body);
  if (!answer.success) throw new CommandError("unexpected-response", "operation answer has an unknown shape");
  const bytes = Buffer.from(answer.data.statement, "utf8");
  const parsed = parseSignedStatement(OP_NAMESPACE, bytes);
  if (!parsed.ok) throw new CommandError(parsed.code, "the host's statement is not the canonical bytes of an operation");
  const op = parsed.statement;
  if (op.instance !== s.ctx.instance) throw new Alarm("sealed-instance-mismatch", `the operation names instance ${op.instance}, this is ${s.ctx.instance}`);
  if (op.scope !== s.ctx.scope || op.op !== s.op) throw new CommandError("sealed-wrong-scope", `the host answered another operation or scope than ${s.op} of ${s.ctx.scope}`);
  if (!op.refs.every((entry) => SEALED_REF.exec(entry.ref)?.[1] === op.scope)) throw new CommandError("sealed-operation-ref-scope", "a ref lies outside the operation's scope");
  if (!operationLifetime(op, now).ok) throw new CommandError("sealed-operation-lifetime", "not_after lies more than 7 days after this clock or created_at, or created_at lies in the future");
  if (redactedLabel(op)) throw new CommandError("sealed-op-label-redacted", "a ref carries the redaction marker as its label");
  // The signer's own confirmations come with the interactive holder (PR 6); until then no label has one to differ from.
  if (labelMismatch(op, new Map())) throw new CommandError("sealed-op-label-mismatch", "a label differs from your newest confirmation");
  if (revokedSid(op, readRevocations(s.dir))) throw new CommandError("sealed-op-sid-revoked", "a ref names a sid you locked or deleted");
  return { bytes, statement: op };
}

async function sign(args: string[], io: CommandIo): Promise<number> {
  const { signer: s, json } = signerOf(args, io, "sign");
  let draft: { bytes: Buffer; statement: SealedOperation };
  try {
    draft = await fetchDraft(io, s, new Date());
    await checkHeads(io, s, draft.statement);
  } catch (error) {
    if (!(error instanceof Alarm)) throw error;
    io.stderr(`ALARM ${error.code}: ${error.detail}; nothing signed\n`);
    if (json) io.stdout(`${JSON.stringify({ error: error.code, message: error.detail })}\n`);
    return EXIT.verifyFailed;
  }
  const releasing = releasingHolders(s.store, s.strict, draft.statement.refs.map((entry) => entry.kind));
  for (const line of renderOperation(draft.statement, releasing)) io.stderr(`${line}\n`);
  if ((await io.stdin.readLine("sign exactly this operation? type ja: ")).trim() !== "ja") throw new CommandError("sealed-op-declined", "no ja typed; nothing signed");
  const signature = await sshSignWith(s.ctx.keygen, s.keyFile, OP_NAMESPACE, draft.bytes, io);
  const checked = await verifyOperation(s.ctx, s.strict, { bytes: draft.bytes, signature });
  if (!checked.ok) throw new CommandError(checked.code, "the signature does not hold against the pinned strict epoch; nothing sent");
  const reply = await callApi(io, apiCredential(io), "sealedOperationSign", { params: { op: s.op }, query: { scope: s.ctx.scope }, body: { signature } });
  emit(io, json, reply.body, () => {
    io.stderr(`signed ${s.op} of ${s.ctx.scope} as ${checked.signer.role} signer ${checked.signer.fingerprint}\n`);
  });
  return EXIT.ok;
}

/**
 * A `revoke-op` signed here, checked against the pinned strict epoch, kept in the own state, then sent. No holder can
 * receipt it before 4h, so the tool warns for every holder of the pinned chains and names the holder stop as the remedy.
 */
async function revoke(args: string[], io: CommandIo): Promise<number> {
  const { signer: s, json } = signerOf(args, io, "revoke");
  const text = canonicalJson({ v: 1, instance: s.ctx.instance, scope: s.ctx.scope, action: "revoke-op", target: s.op, at: new Date().toISOString() });
  const bytes = Buffer.from(text, "utf8");
  io.stderr(`revoking ${s.op} of ${s.ctx.scope} (instance ${s.ctx.instance})\n`);
  const signature = await sshSignWith(s.ctx.keygen, s.keyFile, REVOKE_NAMESPACE, bytes, io);
  const signed: SignedBytes = { bytes, signature };
  const checked = await verifyScopeStatement(s.ctx, s.strict, REVOKE_NAMESPACE, signed);
  if (!checked.ok) throw new CommandError(checked.code, "the revocation does not hold against the pinned strict epoch; nothing sent");
  keepRevocation(s.dir, { statement: text, signature });
  const reply = await callApi(io, apiCredential(io), "sealedOperationRevoke", { params: { op: s.op }, query: { scope: s.ctx.scope }, body: { statement: text, signature } });
  const answer = { ...(isRecord(reply.body) ? reply.body : {}), receipts_missing: s.holders };
  emit(io, json, answer, () => {
    io.stderr(`revoked ${s.op} of ${s.ctx.scope}, stored by the host\n`);
  });
  io.stderr(`WARNING: no receipt yet from ${s.holders.length === 0 ? "any holder" : s.holders.join(", ")}; receipts come over the direct path (4h). Until each holder has sent one, set the holder stop on its machine if this operation must not release.\n`);
  return EXIT.ok;
}

async function show(args: string[], io: CommandIo): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, scope: { type: "string" } } });
  const op = OpId.safeParse(positionals[0]);
  const scope = ScopeName.safeParse(values.scope);
  if (positionals.length !== 1 || !op.success || !scope.success) throw new CommandUsageError("sealed op show needs exactly one op-<id> and --scope <s>");
  const reply = await callApi(io, apiCredential(io), "sealedOperation", { params: { op: op.data }, query: { scope: scope.data } });
  const answer = ReadAnswer.safeParse(reply.body);
  if (!answer.success) throw new CommandError("unexpected-response", "operation answer has an unknown shape");
  const parsed = parseSignedStatement(OP_NAMESPACE, Buffer.from(answer.data.statement, "utf8"));
  if (!parsed.ok) throw new CommandError(parsed.code, "the host's statement is not the canonical bytes of an operation");
  emit(io, values.json, answer.data, () => {
    for (const line of renderOperation(parsed.statement)) io.stderr(`${line}\n`);
    io.stderr(`as the host stores it, not checked against your pin (sign does that); signed: ${answer.data.signed === null ? "no" : "yes"}, revoked: ${answer.data.revoked === null ? "no" : "yes"}\n`);
  });
  return EXIT.ok;
}

function many(value: string[] | undefined, flag: string): string[] {
  if (value === undefined || value.length === 0) throw new CommandUsageError(`at least one ${flag} is required`);
  return value;
}

async function draftNew(args: string[], io: CommandIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true,
    options: { ...JSON_FLAG, scope: { type: "string" }, purpose: { type: "string" }, note: { type: "string" }, ref: { type: "string", multiple: true }, requester: { type: "string", multiple: true }, sink: { type: "string", multiple: true }, "max-releases": { type: "string" }, "not-after": { type: "string" } },
  });
  if (positionals.length > 0) throw new CommandUsageError("sealed op new takes no positional argument");
  const scope = ScopeName.safeParse(values.scope);
  if (!scope.success || values.purpose === undefined || values["not-after"] === undefined) throw new CommandUsageError("--scope <s>, --purpose <code> and --not-after <instant> are required");
  const maxReleases = values["max-releases"] === undefined || !/^[1-9]\d?$/.test(values["max-releases"]) ? 0 : Number(values["max-releases"]);
  if (maxReleases < 1 || maxReleases > 50) throw new CommandUsageError("--max-releases <1-50> is required");
  const body = {
    scope: scope.data, purpose: { code: values.purpose, note: values.note ?? "" }, refs: many(values.ref, "--ref").map((ref) => ({ ref })),
    requesters: many(values.requester, "--requester"), sinks: many(values.sink, "--sink"), max_releases: maxReleases, not_after: values["not-after"],
  };
  const answer = (await callApi(io, apiCredential(io), "sealedOperationDraft", { body })).body;
  emit(io, values.json, answer, () => {
    renderHuman(io, isRecord(answer) ? answer : {});
  });
  return EXIT.ok;
}

const SUBCOMMANDS: Readonly<Record<string, (args: string[], io: CommandIo) => Promise<number>>> = { new: draftNew, show, sign, revoke };

export function sealedOp(args: string[], io: CommandIo): Promise<number> {
  const [name = "", ...rest] = args;
  const run = Object.hasOwn(SUBCOMMANDS, name) ? SUBCOMMANDS[name] : undefined;
  if (run === undefined) throw new CommandUsageError("sealed op needs new, show, sign or revoke");
  return run(rest, io);
}
