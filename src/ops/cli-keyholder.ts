import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Instant } from "../domain/schemas.js";
import { canonicalJson, recipientFingerprint } from "../sealed/chain.js";
import { sshFingerprint } from "../sealed/ssh-signature.js";
import { AgeRecipient, HolderId, ReleaseId, SshPublicKey } from "../sealed/statements.js";
import { ChannelTlsBusy, ChannelTlsExists, generateChannelTls, writeChannelTls } from "../keys/channel-tls.js";
import { KeyDirectory } from "../keys/directory.js";
import { JSON_FLAG } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, type CommandIo, type OpsCall, visible } from "./cli-io.js";

/**
 * `groundnote keyholder enroll start|finish`, `disable` (sets `revoked_at`; AT6 keeps `revoke` out of command names), `list` (architecture.md §16.9, D425) over the ops socket. The
 * holder decrypts the test blob and signs the challenge on its own machine in between; this CLI never sees a private key.
 */

const HOLDER_ID = /^h-[a-z0-9]{8}$/;

const Holder = z
  .object({
    id: HolderId,
    kind: z.enum(["always-on", "interactive"]),
    recipient_fingerprint: z.string(),
    auth_key_fingerprint: z.string(),
    enrolled_at: z.string(),
    revoked_at: z.string().nullable(),
    status: z.enum(["active", "revoked"]),
  })
  .strict();
const Started = z.object({ challenge: z.string(), holder: z.string(), statement: z.string(), namespace: z.literal("groundnote-sealed-enroll"), blob: z.string(), expires_at: z.string() }).strict();
const HolderChannel = z
  .object({
    last_contact: Instant,
    peer: z.string().nullable(),
    machine: z.string().nullable(),
    process: z.string().nullable(),
    state_id: z.string().nullable(),
    same_machine: z.enum(["peer-loopback", "peer-own-address", "machine-id"]).nullable(),
    duplicate: z.boolean(),
    verify: z.enum(["on", "off"]).nullable(),
    integrity: z.enum(["on", "off"]).nullable(),
    release: z.enum(["on", "off"]).nullable(),
    busy: z.object({ window: z.number().int().nonnegative(), reseal: z.number().int().nonnegative(), second_poll: z.number().int().nonnegative() }).strict(),
  })
  .strict();
const ChannelStatus = z.discriminatedUnion("state", [
  z.object({ state: z.literal("off") }).strict(),
  z.object({ state: z.literal("closed"), code: z.string() }).strict(),
  z.object({ state: z.literal("open"), listen: z.string(), spki_sha256: z.string().regex(/^[0-9a-f]{64}$/), not_after: Instant }).strict(),
]);
/** The answer of `GET /ops/keyholders` with what the key-holder channel saw (16.14 4d-1); doctor reads it as well. */
/** `<scope>/<release id>` as `keyholder-app.ts` names a release without its report. */
function scopedRelease(text: string): boolean {
  const [scope, id, ...rest] = text.split("/");
  return rest.length === 0 && ScopeName.safeParse(scope).success && ReleaseId.safeParse(id).success;
}

const Unreported = z
  .object({
    count: z.number().int().min(0),
    releases: z.array(z.string().refine(scopedRelease, { message: "must be <scope>/<release id>" })).max(10),
    unreadable: z.array(z.object({ scope: ScopeName, reason: z.string() }).strict()),
  })
  .strict();
export const KeyholderList = z.object({ holders: z.array(Holder.extend({ channel: HolderChannel.nullable(), unreported: Unreported })), channel: ChannelStatus }).strict();
export type KeyholderList = z.infer<typeof KeyholderList>;
/** Exactly what `keyholder-app.ts` signs as the challenge (D425); a key it does not name makes the file no challenge. */
const ChallengeFile = z
  .object({
    v: z.literal(1),
    instance: ScopeName,
    challenge: z.string().regex(/^[0-9a-f]{32}$/),
    holder: HolderId,
    kind: z.enum(["always-on", "interactive"]),
    recipient: AgeRecipient,
    auth_key: SshPublicKey,
    nonce_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    issued_at: Instant,
    expires_at: Instant,
  })
  .strict();
type ChallengeFile = z.infer<typeof ChallengeFile>;
/** The whole plaintext of the test blob: 64 lower-case hex characters, no newline, nothing else (D425). */
const NONCE = /^[0-9a-f]{64}$/;

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function answerOf<T>(schema: z.ZodType<T>, answer: unknown, what: string): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new CommandError("unexpected-response", `${what} answer has an unknown shape`);
  return parsed.data;
}

/** Never overwrites: the files are what the holder is about to decrypt and sign. */
function writeNew(path: string, content: string | Buffer): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o644 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new CommandError("target-exists", `${path} exists; keyholder enroll never overwrites`);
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
    throw new CommandUsageError(`${path} is not UTF-8`);
  }
}

function holderArg(value: string | undefined, usage: string): string {
  if (value === undefined || !HOLDER_ID.test(value)) throw new CommandUsageError(usage);
  return value;
}

/** The key line of an OpenSSH `.pub` file without its comment; the service checks the form. */
function authKeyOf(path: string): string {
  const [type = "", blob = ""] = readText(path, "auth key").trim().split(/\s+/);
  return `${type} ${blob}`;
}

async function start(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, holder: { type: "string" }, kind: { type: "string" }, recipient: { type: "string" }, "auth-key": { type: "string" }, out: { type: "string" } } });
  if (positionals.length !== 0) throw new CommandUsageError("keyholder enroll start takes no positional arguments");
  const holder = holderArg(values.holder, "--holder h-<8 lower-case letters or digits> is required");
  if (values.kind === undefined) throw new CommandUsageError("--kind always-on|interactive is required");
  if (values.recipient === undefined) throw new CommandUsageError("--recipient <age1…> is required");
  if (values["auth-key"] === undefined) throw new CommandUsageError("--auth-key <file.pub> is required");
  const authKey = authKeyOf(resolve(io.cwd, values["auth-key"]));
  const dir = resolve(io.cwd, values.out ?? ".");
  const challengeFile = resolve(dir, `${holder}-enroll.json`);
  const blobFile = resolve(dir, `${holder}-enroll.age`);
  // Checked before the POST: a refusal after it would leave a challenge on the host that nobody can answer.
  const taken = [challengeFile, blobFile, resolve(dir, `${holder}-enroll.nonce`)].filter((path) => existsSync(path));
  if (taken.length > 0) throw new CommandError("target-exists", `${taken.join(", ")} already exist; keyholder enroll never overwrites, choose another --out <dir>`);
  const body = { holder, kind: values.kind, recipient: values.recipient, auth_key: authKey };
  const answer = answerOf(Started, await callOps(ops, "keyholderEnrollStart", { body }), "enroll start");
  writeNew(challengeFile, answer.statement);
  writeNew(blobFile, Buffer.from(answer.blob, "base64"));
  emit(io, values.json, { challenge: answer.challenge, holder, namespace: answer.namespace, expires_at: answer.expires_at, challenge_file: challengeFile, blob_file: blobFile }, () => {
    const json = `${holder}-enroll.json`;
    io.stderr(`enrollment of ${holder} started, valid until ${visible(answer.expires_at)}\n`);
    io.stderr(`1. copy ${challengeFile} and ${blobFile} to the holder's machine, into one directory\n`);
    io.stderr(`2. there, with a fresh identity: age -d -i <identity> ${holder}-enroll.age | groundnote keyholder enroll answer ${json}\n`);
    io.stderr(`   (writes ${holder}-enroll.nonce beside ${json}, or where answer --out <file> says)\n`);
    io.stderr(`3. there, with its auth key: ssh-keygen -Y sign -n ${answer.namespace} -f <auth key> ${json}   (writes ${json}.sig)\n`);
    io.stderr(`4. copy ${holder}-enroll.nonce and ${json}.sig back into ${dir}\n`);
    io.stderr(`5. here: groundnote keyholder enroll finish ${challengeFile} --nonce ${resolve(dir, `${holder}-enroll.nonce`)}\n`);
  });
  return EXIT.ok;
}

/** The challenge as the host wrote it: strict schema and canonical bytes, since those bytes are what the holder signs. */
function challengeOf(file: string): ChallengeFile {
  const text = readText(file, "challenge file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new CommandUsageError(`${file} is not JSON`);
    throw error;
  }
  const challenge = ChallengeFile.safeParse(parsed);
  if (!challenge.success || canonicalJson(challenge.data) !== text) throw new CommandUsageError(`${file} is no enrollment challenge`);
  return challenge.data;
}

/** What the person compares with the holder's own keys before anything leaves the machine. */
function challengeFacts(challenge: ChallengeFile): { holder: string; instance: string; kind: string; recipient_fingerprint: string; auth_key_fingerprint: string } {
  return {
    holder: challenge.holder,
    instance: challenge.instance,
    kind: challenge.kind,
    recipient_fingerprint: recipientFingerprint(challenge.recipient),
    auth_key_fingerprint: sshFingerprint(challenge.auth_key),
  };
}

/**
 * Only a plaintext of the nonce's exact form whose SHA-256 the signed challenge names passes. A blob root swapped for a
 * sealed one decrypts to anything else, which is dropped here unseen: the error names neither length nor content.
 */
function checkedNonce(plain: string, challenge: ChallengeFile, refused: string): string {
  const fits = NONCE.test(plain) && createHash("sha256").update(plain, "utf8").digest("hex") === challenge.nonce_sha256;
  if (!fits) throw new CommandError("sealed-enroll-blob-mismatch", `the decrypted blob is not the nonce of this challenge; ${refused}`);
  return plain;
}

/** On the holder's machine, without the service: takes the decrypted blob on stdin and writes the nonce only if it fits. */
async function answerChallenge(args: string[], io: CommandIo): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, out: { type: "string" } } });
  if (positionals.length !== 1) throw new CommandUsageError("keyholder enroll answer needs the challenge file");
  // A blob typed or pasted at a terminal would sit in its scrollback; answer takes it only from a pipe.
  if (io.stdin.isTTY) throw new CommandUsageError("keyholder enroll answer reads the decrypted blob from a pipe: age -d -i <identity> <h-id>-enroll.age | groundnote keyholder enroll answer <challenge.json>");
  const file = resolve(io.cwd, positionals[0] ?? "");
  const challenge = challengeOf(file);
  const nonce = checkedNonce(await io.stdin.readAll(), challenge, "nothing was written");
  const facts = challengeFacts(challenge);
  io.stderr(`challenge ${challenge.challenge} of instance ${facts.instance} for ${facts.kind} holder ${facts.holder}\n`);
  io.stderr(`  recipient ${facts.recipient_fingerprint}\n  auth key  ${facts.auth_key_fingerprint}\n`);
  io.stderr("compare both with the holder's own keys before you sign and send anything back\n");
  const out = resolve(io.cwd, values.out ?? `${file.replace(/\.json$/, "")}.nonce`);
  try {
    writeFileSync(out, nonce, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new CommandError("target-exists", `${out} exists; keyholder enroll never overwrites`);
    throw error;
  }
  emit(io, values.json, { challenge: challenge.challenge, ...facts, nonce_file: out }, () => {
    io.stderr(`the blob holds the nonce of challenge ${challenge.challenge}; wrote ${out}\n`);
  });
  return EXIT.ok;
}

async function finish(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, signature: { type: "string" }, nonce: { type: "string" } } });
  if (positionals.length !== 1) throw new CommandUsageError("keyholder enroll finish needs the challenge file");
  if (values.nonce === undefined) throw new CommandUsageError("--nonce <file> with the decrypted nonce is required");
  const file = resolve(io.cwd, positionals[0] ?? "");
  const challenge = challengeOf(file);
  const signature = readText(resolve(io.cwd, values.signature ?? `${file}.sig`), "signature");
  const nonce = checkedNonce(readText(resolve(io.cwd, values.nonce), "nonce"), challenge, `nothing was sent; remove ${values.nonce} and answer again from the blob`);
  const answer = answerOf(Holder, await callOps(ops, "keyholderEnrollFinish", { body: { challenge: challenge.challenge, signature, nonce } }), "enroll finish");
  emit(io, values.json, answer, () => {
    io.stderr(`enrolled ${answer.kind} holder ${answer.id}: recipient ${visible(answer.recipient_fingerprint)}, auth key ${visible(answer.auth_key_fingerprint)}\n`);
    io.stderr("it receives nothing until a signed epoch names it (groundnote sealed chain draft)\n");
  });
  return EXIT.ok;
}

const ENROLL: Readonly<Record<string, (args: string[], io: CommandIo, ops: () => OpsCall) => Promise<number>>> = { start, answer: answerChallenge, finish };

async function disable(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: JSON_FLAG });
  if (positionals.length !== 1) throw new CommandUsageError("keyholder disable needs exactly one holder id");
  const holder = holderArg(positionals[0], "keyholder disable needs a holder id h-<8 lower-case letters or digits>");
  const answer = answerOf(Holder, await callOps(ops, "keyholderDisable", { params: { id: holder } }), "disable");
  emit(io, values.json, answer, () => {
    io.stderr(`revoked ${answer.id} at ${visible(answer.revoked_at ?? "")}; remove it from every chain by a new signed epoch\n`);
  });
  return EXIT.ok;
}

function channelLine(status: KeyholderList["channel"]): string {
  if (status.state === "off") return "off (no sealed.channel)";
  if (status.state === "closed") return `closed (${visible(status.code)})`;
  return `open on ${visible(status.listen)}, TLS key SPKI SHA-256 ${status.spki_sha256}, certificate valid to ${status.not_after}`;
}

/** The busy refusals of 24 hours by kind (#417, D462); empty when there were none. */
function busyFlag(busy: NonNullable<KeyholderList["holders"][number]["channel"]>["busy"]): string {
  const parts = [busy.window > 0 ? `${String(busy.window)} window` : "", busy.reseal > 0 ? `${String(busy.reseal)} during re-seal` : "", busy.second_poll > 0 ? `${String(busy.second_poll)} second poll` : ""].filter((part) => part !== "");
  return parts.length === 0 ? "" : `busy in 24 h: ${parts.join(", ")}`;
}

function contactLine(seen: NonNullable<KeyholderList["holders"][number]["channel"]>): string {
  const flags = [seen.same_machine === null ? "" : `same machine as the host (${seen.same_machine})`, seen.duplicate ? "two processes alternate" : "", seen.verify === "off" ? "verification off" : "", seen.release === "on" ? "release on" : "", busyFlag(seen.busy)].filter((flag) => flag !== "");
  return `last contact ${seen.last_contact} from ${visible(seen.peer ?? "unknown")}, machine ${visible(seen.machine ?? "-")}, process ${visible(seen.process ?? "-")}, state ${visible(seen.state_id ?? "-")}${flags.length === 0 ? "" : `; ${flags.join("; ")}`}`;
}

/**
 * `keyholder channel init [--force]` on the host (D439): writes the channel's TLS key and self-signed certificate into
 * `<key dir>/channel/`, which the service only reads; prints the SPKI pin the holders' files name. An existing pair stays
 * unless `--force`, since a new key means a new pin on every holder.
 */
function channelInit(args: string[], io: CommandIo): number {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { ...JSON_FLAG, force: { type: "boolean" } } });
  if (positionals.length !== 0) throw new CommandUsageError("keyholder channel init takes no arguments");
  const root = io.env.GROUNDNOTE_KEY_DIR;
  if (root === undefined || root === "") throw new CommandError("key-missing", "GROUNDNOTE_KEY_DIR is not set");
  const tls = generateChannelTls(new Date());
  let directory: string;
  try {
    directory = writeChannelTls(new KeyDirectory(root), tls, values.force === true);
  } catch (error) {
    if (error instanceof ChannelTlsExists) throw new CommandError("sealed-channel-tls-exists", `${error.message}; keep it, or replace it with --force and give every holder the new pin`);
    if (error instanceof ChannelTlsBusy) throw new CommandError("sealed-channel-tls-busy", error.message);
    throw error;
  }
  const answer = { directory, spki_sha256: tls.spki_sha256, not_after: tls.not_after };
  emit(io, values.json, answer, () => {
    io.stderr(`wrote the channel's TLS key and certificate to ${directory}\n`);
    io.stderr(`SPKI SHA-256 ${tls.spki_sha256} (the pin of every holder's file), valid to ${tls.not_after}; restart the service to open the channel\n`);
  });
  return EXIT.ok;
}

async function list(args: string[], io: CommandIo, ops: () => OpsCall): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: JSON_FLAG });
  if (positionals.length !== 0) throw new CommandUsageError("keyholder list takes no arguments");
  const answer = answerOf(KeyholderList, await callOps(ops, "keyholderList"), "list");
  emit(io, values.json, answer, () => {
    io.stderr(`${String(answer.holders.length)} key holders; channel ${channelLine(answer.channel)}\n`);
    for (const h of answer.holders) {
      io.stderr(`${h.id} ${h.kind.padEnd(11)} ${h.status.padEnd(7)} enrolled ${visible(h.enrolled_at)}${h.revoked_at === null ? "" : `, revoked ${visible(h.revoked_at)}`}\n`);
      io.stderr(`  recipient ${visible(h.recipient_fingerprint)}\n  auth key  ${visible(h.auth_key_fingerprint)}\n`);
      io.stderr(`  channel   ${h.channel === null ? "no contact since the service started" : contactLine(h.channel)}\n`);
    }
  });
  return EXIT.ok;
}

export const KEYHOLDER_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "keyholder enroll": (args, io, ops) => {
    const [name = "", ...rest] = args;
    const run = Object.hasOwn(ENROLL, name) ? ENROLL[name] : undefined;
    if (run === undefined) throw new CommandUsageError("keyholder enroll needs start, answer or finish");
    return run(rest, io, ops);
  },
  "keyholder disable": disable,
  "keyholder list": list,
  "keyholder channel": (args, io) =>
    Promise.resolve().then(() => {
      const [name = "", ...rest] = args;
      if (name !== "init") throw new CommandUsageError("keyholder channel needs init");
      return channelInit(rest, io);
    }),
};
