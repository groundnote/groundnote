import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Day } from "../domain/schemas.js";
import { encryptToRecipients } from "../keys/age.js";
import { blobTierAllowed, canonicalJson, encryptionRecipients, parseSignedStatement, verifyScopeStatement, type PinnedEpoch } from "../sealed/chain.js";
import { DATES_NAMESPACE } from "../sealed/dates.js";
import { MediaType, sealEnvelope, type EnvelopeContent } from "../sealed/envelope.js";
import { openPinStore, PinStoreError, type PinStore } from "../sealed/pin-store.js";
import { sealedRef } from "../sealed/ref.js";
import { SealedKind, Sha256, Sid, Subject } from "../sealed/statements.js";
import { JSON_FLAG } from "./cli-args.js";
import { apiCredential, cliConfigPath } from "./cli-credentials.js";
import { callApi } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, isParseArgsError, isRecord, jsonLine, renderHuman, type CommandIo, visible } from "./cli-io.js";
import { pinFirstLook, sha256Hex, stopOf } from "./cli-sealed-dates.js";
import { signingStart, sshSignWith, type SigningStart } from "./cli-sealed-sign.js";

/**
 * `groundnote sealed create` (architecture.md §16.13 3e, cli.md): seals a value or a document on the operator's machine.
 * The value comes on stdin only, never as an argument, and reaches neither a log nor a file. The CLI asks the host for the
 * next sid and the sealing head (`GET /v1/sealed/:scope/next`), compares it with its own pin store (D424) and encrypts only
 * to the pinned set of that epoch, never to a set the host sends. The host checks the blob's header, epoch, sid and
 * padding; whether the envelope inside names this scope, sid, kind and subject only a holder checks (PR 4). A day given
 * here is signed as a `SealedDates` with a signer key of the pinned strict epoch (16.14 4e-1b), checked here and sent
 * beside the blob, so the host's plaintext columns cannot change the days unseen.
 */

export const NextAnswer = z.object({ sid: Sid, tier: z.enum(["standard", "strict"]), epoch: z.number().int().min(1), set_sha256: Sha256 }).strict();
type NextAnswer = z.infer<typeof NextAnswer>;

/** How the host's sealing head compares with the own pin: sealable, the pin behind (exit 1) or an alarm (exit 3). */
export type PinCheck =
  | { ok: true; pinned: PinnedEpoch }
  | { ok: false; code: "sealed-pin-behind"; message: string }
  | { ok: false; alarm: "sealed-host-behind-pin" | "sealed-chain-fork" | "sealed-host-below-floor"; message: string };

/**
 * The host's head against the pin store: equal epoch and hash, or one of the refusals of 16.13 3e. A host that offers
 * standard for a kind the pinned strict epoch floors breaks the floor every holder enforces: an alarm as in D424.
 */
export function comparePin(store: PinStore, kind: string, next: NextAnswer): PinCheck {
  const strict = store.pinned().strict;
  if (next.tier === "standard" && strict !== undefined && !blobTierAllowed(strict.set, kind, "standard").ok) {
    return { ok: false, alarm: "sealed-host-below-floor", message: `the pinned strict epoch ${String(strict.set.epoch)} floors ${kind}, the host offered standard` };
  }
  const history = store.history(next.tier);
  const at = `${next.tier} epoch ${String(next.epoch)}`;
  const same = history.find((pin) => pin.set.epoch === next.epoch);
  if (same !== undefined && same.sha256 !== next.set_sha256) return { ok: false, alarm: "sealed-chain-fork", message: `the host's ${at} has another hash than the pinned one` };
  const pinned = history.at(-1);
  if (pinned === undefined || next.epoch > pinned.set.epoch) {
    return { ok: false, code: "sealed-pin-behind", message: `the host seals to ${at}, the pin is ${pinned === undefined ? "empty" : `at epoch ${String(pinned.set.epoch)}`}; run groundnote sealed chain pin first` };
  }
  if (next.epoch < pinned.set.epoch) return { ok: false, alarm: "sealed-host-behind-pin", message: `the host seals to ${at}, older than the pinned epoch ${String(pinned.set.epoch)}` };
  return { ok: true, pinned };
}

const OPTIONS = {
  ...JSON_FLAG,
  scope: { type: "string" },
  kind: { type: "string" },
  subject: { type: "string" },
  instance: { type: "string" },
  file: { type: "string" },
  "media-type": { type: "string" },
  "valid-until": { type: "string" },
  "document-date": { type: "string" },
  "pin-dir": { type: "string" },
  key: { type: "string" },
  "ssh-keygen": { type: "string" },
} as const;

function parsed<T>(schema: z.ZodType<T>, value: string | undefined, usage: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CommandUsageError(usage);
  return result.data;
}

/**
 * `entity/<id>` or `<system>:<key>`. A text with neither form is a usage error, never an external subject guessed from
 * it: an entity id without `entity/` would otherwise be sealed under a subject nobody meant.
 */
function subjectOf(text: string | undefined): Subject {
  const usage = new CommandUsageError("--subject entity/<id> or <system>:<key> is required");
  if (text === undefined) throw usage;
  const at = text.indexOf(":");
  if (!text.startsWith("entity/") && at <= 0) throw usage;
  const candidate = text.startsWith("entity/") ? { type: "entity", ref: text } : { type: "external", system: text.slice(0, at), key: text.slice(at + 1) };
  const result = Subject.safeParse(candidate);
  if (!result.success) throw usage;
  return result.data;
}

/** From the terminal with echo off, or everything on stdin without its last line break. */
async function readValue(io: CommandIo): Promise<string> {
  const text = io.stdin.isTTY ? await io.stdin.readSecret("value (not shown): ") : await io.stdin.readAll();
  const value = text.replace(/\r?\n$/, "");
  if (value.length < 1 || value.length > 512) throw new CommandUsageError("the value comes on stdin, 1 to 512 characters, never as an argument");
  return value;
}

function readDocument(io: CommandIo, path: string): Buffer {
  try {
    return readFileSync(resolve(io.cwd, path));
  } catch {
    throw new CommandUsageError(`cannot read the document ${path}`);
  }
}

/** A pin store error as the CLI's own: its code, never a stack. */
function fromStore<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PinStoreError) throw new CommandError(error.code, error.detail);
    throw error;
  }
}

function openStore(io: CommandIo, pinDir: string | undefined, instance: string, scope: string): PinStore {
  const root = pinDir === undefined ? join(dirname(cliConfigPath(io)), "sealed-pins") : resolve(io.cwd, pinDir);
  return fromStore(() => openPinStore({ root, instance, scope, create: false }));
}

async function sealTo(pinned: PinnedEpoch, content: EnvelopeContent): Promise<Buffer> {
  const plain = sealEnvelope(content);
  try {
    return await encryptToRecipients(plain, encryptionRecipients(pinned));
  } finally {
    plain.fill(0);
  }
}

interface DatedVersion {
  instance: string;
  scope: string;
  sid: string;
  blob: Buffer;
  validUntil: string | undefined;
  documentDate: string | undefined;
}

/**
 * The days as a `SealedDates` over the blob encrypted here (16.14 4e-1b): one line rendered from the signed bytes, no
 * `ja` (the days are this command's own arguments, Touch ID is the act), signed outside an SSH session and checked
 * against the pinned strict epoch before anything is sent.
 */
/** How the days are signed: `sshSignWith` in the command, another function in a test that needs a wrong signature. */
export type SignBytes = typeof sshSignWith;

async function signDates(io: CommandIo, start: SigningStart, version: DatedVersion, sign: SignBytes): Promise<{ dates_statement: string; dates_signature: string }> {
  const text = canonicalJson({
    v: 1, instance: version.instance, scope: version.scope, sid: version.sid, n: 1, blob_sha256: createHash("sha256").update(version.blob).digest("hex"),
    strict_epoch: start.strict.epoch, valid_until: version.validUntil ?? null, document_date: version.documentDate ?? null, at: new Date().toISOString(),
  });
  const bytes = Buffer.from(text, "utf8");
  const parsed = parseSignedStatement(DATES_NAMESPACE, bytes);
  if (!parsed.ok) throw new CommandError(parsed.code, "the days form no valid statement; nothing signed");
  const days = parsed.statement;
  io.stderr(`signing the days of ${days.scope}/${days.sid}@${String(days.n)} (instance ${days.instance}): valid_until ${days.valid_until ?? "none"}, document_date ${days.document_date ?? "none"}, strict epoch ${String(days.strict_epoch)}\n`);
  const signature = await sign(start.keygen, start.keyFile, DATES_NAMESPACE, bytes, io);
  const checked = await verifyScopeStatement({ keygen: start.keygen, instance: version.instance, scope: version.scope }, start.strict, DATES_NAMESPACE, { bytes, signature });
  if (!checked.ok) throw new CommandError(checked.code, "the signature of the days does not hold against the pinned strict epoch; nothing sent");
  return { dates_statement: text, dates_signature: signature };
}

/**
 * Under `--json` every end other than exit 0 is one line `{error, message, stored}` (16.14 4e-4, R9): a usage error
 * (exit 2), a refusal of the host and every failure before the `POST` (exit 1) with `stored: false`; what comes after
 * the `201` is a `StoredFailure` and carries `stored: true` and the ref already. A host's body never passes through: its
 * `stored` or `ref` would be the host's word (S2 of the security review).
 */
function withStored(error: unknown): unknown {
  const line = (code: string, message: string): Record<string, unknown> => ({ error: code, message, stored: false });
  if (error instanceof StoredFailure) return error;
  if (error instanceof CommandError) return new CommandError(error.code, error.message, line(error.code, error.message), error.status);
  if (error instanceof CommandUsageError) return new CommandUsageError(error.message, error.code, error.issues, line(error.code, error.message));
  if (isParseArgsError(error)) return new CommandUsageError(error.message, "usage", [], line("usage", error.message));
  return error;
}

export async function sealedCreate(args: string[], io: CommandIo, sign: SignBytes = sshSignWith): Promise<number> {
  try {
    return await create(args, io, sign);
  } catch (error) {
    throw args.includes("--json") ? withStored(error) : error;
  }
}

/** A failure after the host stored the blob: the CLI's own `--json` line with `stored: true` and the ref it sealed. */
class StoredFailure extends CommandError {}

/** The days the CLI sealed, as `sealed dates` pins them: the hash of its own statement or null, and the days it signed. */
interface OwnDays {
  statement: string | null;
  validUntil: string | null;
  documentDate: string | null;
}

/**
 * After the `201` (16.14 4e-4): the first-look line of the own version from the own signed data, whatever the answer
 * says (S2), then `ref` and the days of the answered `SealedMeta` against it. Another value, or a pin another run wrote
 * with other values, is the alarm `sealed-dates-mismatch` with the blob stored.
 */
function afterCreate(io: CommandIo, json: boolean | undefined, store: PinStore, own: OwnDays & { scope: string; sid: string }, answer: unknown): number {
  const ref = sealedRef(own.scope, own.sid, 1);
  try {
    return settle(io, json, store, { ...own, ref }, answer);
  } catch (error) {
    // Every failure after the `201`, a file system error of the pin included (S4): exit 1, the blob stored, its ref ours.
    const stop = stopOf(error) ?? { code: "internal", message: "unexpected error" };
    const message = `${stop.message}; the blob is stored as ${ref}, its days are not pinned here`;
    throw new StoredFailure(stop.code, message, { error: stop.code, message, stored: true, ref });
  }
}

function settle(io: CommandIo, json: boolean | undefined, store: PinStore, own: OwnDays & { sid: string; ref: string }, answer: unknown): number {
  const { ref } = own;
  const pinned = pinFirstLook(store.dir, { v: 1, sid: own.sid, n: 1, statement_sha256: own.statement === null ? null : sha256Hex(own.statement), valid_until: own.validUntil, document_date: own.documentDate });
  const answered = isRecord(answer) ? answer : {};
  const same = answered.ref === ref && answered.valid_until === own.validUntil && answered.document_date === own.documentDate;
  const reason = pinned === "differs" ? "pin" : same ? null : "answer";
  if (reason === null) {
    emit(io, json, answer, () => {
      renderHuman(io, answered);
    });
    return EXIT.ok;
  }
  const message = reason === "pin"
    ? `this machine pinned other days for ${ref} before; the blob is stored, the pin stays`
    : `the host answered other days or another ref than this machine sealed and signed; the blob is stored as ${ref}`;
  io.stderr(`ALARM sealed-dates-mismatch (${reason}): ${visible(message)}\n`);
  if (json === true) io.stdout(`${jsonLine({ error: "sealed-dates-mismatch", reason, message, stored: true, ref })}\n`);
  return EXIT.verifyFailed;
}

async function create(args: string[], io: CommandIo, sign: SignBytes): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: OPTIONS });
  if (positionals.length > 0) throw new CommandUsageError("sealed create takes no argument: the value comes on stdin, never as an argument");
  const scope = parsed(ScopeName, values.scope, "--scope <s> with a valid scope name is required");
  const kind = parsed(SealedKind, values.kind, "--kind <k> with a configured kind is required");
  const instance = parsed(ScopeName, values.instance, "--instance <name> with the instance's name is required");
  const subject = subjectOf(values.subject);
  const validUntil = values["valid-until"] === undefined ? undefined : parsed(Day, values["valid-until"], "--valid-until needs a day YYYY-MM-DD");
  const documentDate = values["document-date"] === undefined ? undefined : parsed(Day, values["document-date"], "--document-date needs a day YYYY-MM-DD");
  const document = values.file !== undefined;
  if (document !== (values["media-type"] !== undefined)) throw new CommandUsageError("--file <path> and --media-type <type/subtype> go together");
  if (!document && documentDate !== undefined) throw new CommandUsageError("--document-date only with --file");
  const mediaType = document ? parsed(MediaType, values["media-type"], "--media-type needs type/subtype in lower case") : undefined;

  const dated = validUntil !== undefined || documentDate !== undefined;
  if (dated !== (values.key !== undefined)) throw new CommandUsageError("--key <file.pub> with a signer's key goes exactly with --valid-until or --document-date");
  if (values["ssh-keygen"] !== undefined && values.key === undefined) throw new CommandUsageError("--ssh-keygen <path> only with --key, which signs the days");

  const store = openStore(io, values["pin-dir"], instance, scope);
  const signer = values.key === undefined ? undefined : signingStart(io, { key: values.key, sshKeygen: values["ssh-keygen"], scope }, () => store);
  const credential = apiCredential(io);
  const reply = await callApi(io, credential, "sealedNext", { params: { scope }, query: { kind } });
  const next = NextAnswer.safeParse(reply.body);
  if (!next.success) throw new CommandError("unexpected-response", "next answer has an unknown shape");
  const check = fromStore(() => comparePin(store, kind, next.data));
  if (!check.ok && "alarm" in check) {
    io.stderr(`ALARM ${check.alarm}: ${visible(check.message)}; nothing sealed, the pin stays\n`);
    if (values.json === true) io.stdout(`${jsonLine({ error: check.alarm, message: check.message, stored: false })}\n`);
    return EXIT.verifyFailed;
  }
  if (!check.ok) throw new CommandError(check.code, check.message);

  const common = { v: 1 as const, scope, sid: next.data.sid, version: 1, kind, subject };
  const days = { ...(validUntil === undefined ? {} : { valid_until: validUntil }), ...(documentDate === undefined ? {} : { document_date: documentDate }) };
  let statement: string | null = null;
  const signed = async (blob: Buffer): Promise<Record<string, string>> => {
    if (signer === undefined) return days;
    const dates = await signDates(io, signer, { instance, scope, sid: next.data.sid, blob, validUntil, documentDate }, sign);
    statement = dates.dates_statement;
    return { ...days, ...dates };
  };
  let answer: unknown;
  if (mediaType === undefined) {
    const blob = await sealTo(check.pinned, { ...common, form: "value", value: await readValue(io) });
    const body = { scope, kind, subject, sid: next.data.sid, epoch: next.data.epoch, form: "value", blob: blob.toString("base64"), ...(await signed(blob)) };
    answer = (await callApi(io, credential, "sealedCreate", { body })).body;
  } else {
    const bytes = readDocument(io, values.file ?? "");
    let blob: Buffer;
    try {
      blob = await sealTo(check.pinned, { ...common, form: "document", media_type: mediaType, content_b64: bytes.toString("base64") });
    } finally {
      bytes.fill(0);
    }
    const form = new FormData();
    for (const [key, value] of Object.entries({ scope, kind, subject: JSON.stringify(subject), sid: next.data.sid, epoch: String(next.data.epoch), form: "document", media_type: mediaType, ...(await signed(blob)) })) form.append(key, value);
    form.append("blob", new Blob([blob], { type: "application/octet-stream" }), "blob.age");
    answer = (await callApi(io, credential, "sealedCreate", { form })).body;
  }
  return afterCreate(io, values.json, store, { scope, sid: next.data.sid, statement, validUntil: validUntil ?? null, documentDate: documentDate ?? null }, answer);
}
