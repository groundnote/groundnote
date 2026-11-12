import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { ScopeName } from "../config/scope-name.js";
import { Day } from "../domain/schemas.js";
import { encryptToRecipients } from "../keys/age.js";
import { blobTierAllowed, encryptionRecipients, type PinnedEpoch } from "../sealed/chain.js";
import { MediaType, sealEnvelope, type EnvelopeContent } from "../sealed/envelope.js";
import { openPinStore, PinStoreError, type PinStore } from "../sealed/pin-store.js";
import { SealedKind, Sha256, Sid, Subject } from "../sealed/statements.js";
import { JSON_FLAG } from "./cli-args.js";
import { apiCredential, cliConfigPath } from "./cli-credentials.js";
import { callApi } from "./cli-http.js";
import { CommandError, CommandUsageError, emit, EXIT, isRecord, renderHuman, type CommandIo } from "./cli-io.js";

/**
 * `groundnote sealed create` (architecture.md §16.13 3e, cli.md): seals a value or a document on the operator's machine.
 * The value comes on stdin only, never as an argument, and reaches neither a log nor a file. The CLI asks the host for the
 * next sid and the sealing head (`GET /v1/sealed/:scope/next`), compares it with its own pin store (D424) and encrypts only
 * to the pinned set of that epoch, never to a set the host sends. The host checks the blob's header, epoch, sid and
 * padding; whether the envelope inside names this scope, sid, kind and subject only a holder checks (PR 4).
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

export async function sealedCreate(args: string[], io: CommandIo): Promise<number> {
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

  const store = openStore(io, values["pin-dir"], instance, scope);
  const credential = apiCredential(io);
  const reply = await callApi(io, credential, "sealedNext", { params: { scope }, query: { kind } });
  const next = NextAnswer.safeParse(reply.body);
  if (!next.success) throw new CommandError("unexpected-response", "next answer has an unknown shape");
  const check = fromStore(() => comparePin(store, kind, next.data));
  if (!check.ok && "alarm" in check) {
    io.stderr(`ALARM ${check.alarm}: ${check.message}; nothing sealed, the pin stays\n`);
    if (values.json === true) io.stdout(`${JSON.stringify({ error: check.alarm, message: check.message })}\n`);
    return EXIT.verifyFailed;
  }
  if (!check.ok) throw new CommandError(check.code, check.message);

  const common = { v: 1 as const, scope, sid: next.data.sid, version: 1, kind, subject };
  const dates = { ...(validUntil === undefined ? {} : { valid_until: validUntil }), ...(documentDate === undefined ? {} : { document_date: documentDate }) };
  let answer: unknown;
  if (mediaType === undefined) {
    const blob = await sealTo(check.pinned, { ...common, form: "value", value: await readValue(io) });
    const body = { scope, kind, subject, sid: next.data.sid, epoch: next.data.epoch, form: "value", blob: blob.toString("base64"), ...dates };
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
    for (const [key, value] of Object.entries({ scope, kind, subject: JSON.stringify(subject), sid: next.data.sid, epoch: String(next.data.epoch), form: "document", media_type: mediaType, ...dates })) form.append(key, value);
    form.append("blob", new Blob([blob], { type: "application/octet-stream" }), "blob.age");
    answer = (await callApi(io, credential, "sealedCreate", { form })).body;
  }
  emit(io, values.json, answer, () => {
    renderHuman(io, isRecord(answer) ? answer : {});
  });
  return EXIT.ok;
}
