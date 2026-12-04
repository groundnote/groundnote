import { parseArgs } from "node:util";
import { ScopeName } from "../config/file.js";
import { generateKey } from "../keys/age.js";
import { INSTANCE_KEY, KeyDirectory, removeIdentity, writeIdentity } from "../keys/directory.js";
import { JSON_FLAG, none } from "./cli-args.js";
import { callOps, type OpsHandler } from "./cli-grants.js";
import { CommandError, CommandUsageError, emit, EXIT, type CommandIo, type OpsCall, visible } from "./cli-io.js";
import { KeyDiscarded, KeyList, KeyRegistered } from "./schemas.js";

/** `groundnote key create|rotate|list|discard` (docs/redaction.md section 9). No command ever prints an identity. */

const OWNER_FLAGS = { ...JSON_FLAG, scope: { type: "string" }, instance: { type: "boolean" } } as const;

function ownerOf(values: { scope?: string | undefined; instance?: boolean | undefined }): string {
  if (values.instance === true && values.scope !== undefined) throw new CommandUsageError("give --scope or --instance, not both");
  if (values.instance === true) return INSTANCE_KEY;
  if (!ScopeName.safeParse(values.scope).success) throw new CommandUsageError("--scope <s> or --instance is required");
  return values.scope ?? "";
}

export function keyDirectory(io: CommandIo): KeyDirectory {
  const root = io.env.GROUNDNOTE_KEY_DIR;
  if (root === undefined || root === "") throw new CommandError("key-missing", "GROUNDNOTE_KEY_DIR is not set");
  return new KeyDirectory(root);
}

function parsed<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, answer: unknown, what: string): T {
  const result = schema.safeParse(answer);
  if (!result.success) throw new CommandError("unexpected-response", `${what} answer has an unknown shape`);
  return result.data;
}

/**
 * The CLI writes the file (`O_EXCL`, 0600), then registers the public recipient over the ops socket: the
 * service stays the only writer of `ops.sqlite`. A clear refusal (a 4xx with an error body) removes the file
 * again, so no identity lies around that no copy will ever be encrypted to. Anything else, a lost answer
 * above all, may have committed: that identity may be the current key, so it stays and the person is told.
 */
export async function registerKey(io: CommandIo, ops: () => OpsCall, keys: KeyDirectory, owner: string, rotate: boolean): Promise<{ registered: KeyRegistered; file: string }> {
  const key = await generateKey();
  const file = writeIdentity(keys, owner, key);
  let answer: unknown;
  try {
    answer = await callOps(ops, "keysRegister", { body: { scope: owner, key_id: key.keyId, recipient: key.recipient, ...(rotate ? { rotate: true } : {}) } });
  } catch (error) {
    if (error instanceof CommandError && error.status !== undefined && error.status >= 400 && error.status < 500) {
      removeIdentity(keys, owner, key.keyId);
      throw error;
    }
    io.stderr(`no clear answer from the service; ${key.keyId} may be registered, so its identity stays in ${file}: check with key list, and delete the file only if it is not listed\n`);
    throw error;
  }
  return { registered: parsed(KeyRegistered, answer, "key"), file };
}

function register(rotate: boolean): OpsHandler {
  return async (args, io, ops) => {
    const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: OWNER_FLAGS });
    none(positionals);
    const owner = ownerOf(values);
    const { registered, file } = await registerKey(io, ops, keyDirectory(io), owner, rotate);
    emit(io, values.json, { ...registered, file }, () => {
      io.stderr(`${rotate ? "rotated" : "created"} ${visible(registered.key_id)} for ${owner}: ${visible(registered.recipient)}\n`);
      io.stderr(`identity file: ${file}\nkeep a second copy of it in a vault: without it every backup under this key is unreadable\n`);
      if (rotate && registered.rotated !== null) {
        io.stderr(`older states stay readable with ${visible(registered.rotated)}: run backup run and backup probe, then key discard, to end that\n`);
      }
    });
    return EXIT.ok;
  };
}

const keyList: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: OWNER_FLAGS });
  none(positionals);
  const owner = values.scope === undefined && values.instance !== true ? undefined : ownerOf(values);
  const answer = await callOps(ops, "keysList", { query: { scope: owner } });
  const list = parsed(KeyList, answer, "key list");
  emit(io, values.json, answer, () => {
    for (const k of list.keys) {
      const state = k.discarded_at !== null ? `discarded ${k.discarded_at}` : k.current ? "current" : `rotated ${k.rotated_at ?? ""}`;
      io.stderr(`${visible(k.scope)} ${visible(k.key_id)} ${visible(k.recipient)} ${state} created ${k.created_at} identity ${k.identity_present ? "present" : "absent"}\n`);
    }
    if (list.keys.length === 0) io.stderr("no key\n");
  });
  return EXIT.ok;
};

const DISCARD_FLAGS = { ...OWNER_FLAGS, key: { type: "string" }, confirm: { type: "string" } } as const;

const keyDiscard: OpsHandler = async (args, io, ops) => {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: DISCARD_FLAGS });
  none(positionals);
  const owner = ownerOf(values);
  const keyId = values.key;
  if (keyId === undefined) throw new CommandUsageError("--key <id> is required");
  if (values.confirm !== keyId) {
    throw new CommandUsageError(
      `this makes every copy and export of ${owner} encrypted before the rotation of ${keyId} unreadable for good, that is every backup state older than the rotation, also content unrelated to an erasure; repeat with --confirm ${keyId}`,
    );
  }
  const keys = keyDirectory(io);
  const answer = await callOps(ops, "keysDiscard", { body: { scope: owner, key_id: keyId } });
  const discarded = parsed(KeyDiscarded, answer, "key discard");
  removeIdentity(keys, owner, keyId);
  emit(io, values.json, answer, () => {
    io.stderr(`discarded ${keyId} of ${owner}, identity file removed\n`);
    io.stderr(`every state encrypted before ${discarded.rotated_at} is unreadable now; destroy the vault copy too, Groundnote cannot do that for you\n`);
  });
  return EXIT.ok;
};

export const KEY_COMMANDS: Readonly<Record<string, OpsHandler>> = {
  "key create": register(false),
  "key rotate": register(true),
  "key list": keyList,
  "key discard": keyDiscard,
};
