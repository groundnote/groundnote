import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RawEnv } from "../config/env.js";
import { trustedSshKeygen } from "../sealed/keygen-path.js";
import type { PinStore } from "../sealed/pin-store.js";
import { IMAGE_SSH_KEYGEN, sshSign, type SshNamespace } from "../sealed/ssh-signature.js";
import { SshPublicKey, type StrictRecipientSet } from "../sealed/statements.js";
import { boundCombining } from "../security/combining.js";
import { isInvisible } from "../security/untrusted.js";
import { CommandError, CommandUsageError, type CommandIo } from "./cli-io.js";

/**
 * The signing start of the signer tool (architecture.md §16.14 4c), shared by `sealed op sign|revoke` and by `sealed
 * create` for signed days (4e-1b): no SSH session (a forwarded agent would sign on another machine), the trusted
 * `ssh-keygen`, the pinned strict epoch of the scope and the signer's key in it, all before the host is asked; then
 * `ssh-keygen -Y sign` with that key. The caller checks every signature against the pinned strict epoch before it sends.
 */

/** A person confirms on Touch ID within this; a hang beyond it is a broken agent, not a slow person. */
const SIGN_TIMEOUT_MS = 120_000;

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

function signEnv(env: RawEnv, home: string): { HOME: string; SSH_AUTH_SOCK?: string } {
  return { HOME: home, ...(env.SSH_AUTH_SOCK === undefined ? {} : { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK }) };
}

/** `ssh-keygen -Y sign` over `bytes` with the signer's key (`sshSign`); a failure is `sealed-op-sign-failed`. */
export async function sshSignWith(keygen: string, keyFile: string, namespace: SshNamespace, bytes: Buffer, io: CommandIo): Promise<string> {
  const signed = await sshSign({ keygen, keyFile, namespace, bytes, env: signEnv(io.env, io.home), timeoutMs: SIGN_TIMEOUT_MS });
  if (signed.ok) return signed.signature;
  if (!signed.started) throw new CommandError("sealed-op-sign-failed", "ssh-keygen could not be started");
  throw new CommandError("sealed-op-sign-failed", `ssh-keygen -Y sign exited with ${String(signed.exit)}: ${visible(signed.stderr)}`);
}

function readPublicKey(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    throw new CommandUsageError(`cannot read the public key ${path}`);
  }
}

export interface SigningStart {
  keygen: string;
  keyFile: string;
  strict: StrictRecipientSet;
  store: PinStore;
}

/**
 * No SSH session, the trusted `ssh-keygen` (`--ssh-keygen`, default the image path), then the pin store `openStore`
 * opens, its pinned strict epoch of `scope` and `key` (a key file or its `.pub`) among that epoch's signers.
 */
export function signingStart(io: CommandIo, input: { key: string; sshKeygen: string | undefined; scope: string }, openStore: () => PinStore): SigningStart {
  if (io.env.SSH_CONNECTION !== undefined || io.env.SSH_CLIENT !== undefined) throw new CommandError("sealed-op-forwarded-agent", "this runs in an SSH session; sign on the signer's own machine, never through a forwarded agent");
  const keygen = trustedSshKeygen(input.sshKeygen ?? IMAGE_SSH_KEYGEN);
  if (!keygen.ok) throw new CommandError(keygen.code, keygen.detail);
  const store = openStore();
  const pinned = store.pinned().strict;
  if (pinned?.set.tier !== "strict") throw new CommandError("sealed-pin-behind", `no strict epoch of ${input.scope} is pinned here; run groundnote sealed chain pin first`);
  const keyFile = resolve(io.cwd, input.key);
  const publicKey = SshPublicKey.safeParse(readPublicKey(keyFile.endsWith(".pub") ? keyFile : `${keyFile}.pub`).split(" ").slice(0, 2).join(" "));
  if (!publicKey.success || !pinned.set.signers.some((s) => s.key === publicKey.data)) {
    throw new CommandError("sealed-operation-signer", `the key is no signer of the pinned strict epoch ${String(pinned.set.epoch)} of ${input.scope}`);
  }
  return { keygen: keygen.path, keyFile, strict: pinned.set, store };
}
