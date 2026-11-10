import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKey } from "../../src/keys/age.js";
import { canonicalJson, recipientFingerprint } from "../../src/sealed/chain.js";
import { IMAGE_SSH_KEYGEN, resolveSshKeygen } from "../../src/sealed/ssh-signature.js";
import type { Recipient, SshPublicKey } from "../../src/sealed/statements.js";

/** Invented test keys for the sealed store: SSH keys by the real `ssh-keygen`, recipients by typage and node:crypto. */

/** macOS and the Linux runners keep it where the image does. */
export const KEYGEN = resolveSshKeygen(IMAGE_SSH_KEYGEN);

export interface SshTestKey {
  /** Path of the private key file in the test's tmpdir. */
  path: string;
  publicKey: SshPublicKey;
}

function run(args: readonly string[], input?: Uint8Array): Buffer {
  const result = spawnSync(KEYGEN, args, { input, shell: false });
  if (result.status !== 0) throw new Error(`ssh-keygen ${args[0] ?? ""} failed: ${result.stderr.toString("utf8")}`);
  return result.stdout;
}

/** A fresh `ed25519` or `ecdsa` P-256 key without passphrase and without comment. */
export function sshKey(type: "ed25519" | "ecdsa" = "ed25519"): SshTestKey {
  const path = join(mkdtempSync(join(tmpdir(), "sealed-key-")), "id");
  run(type === "ecdsa" ? ["-q", "-t", "ecdsa", "-b", "256", "-N", "", "-C", "", "-f", path] : ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", path]);
  const [kind, blob] = readFileSync(`${path}.pub`, "utf8").trim().split(" ");
  return { path, publicKey: `${kind ?? ""} ${blob ?? ""}` };
}

/** `ssh-keygen -Y sign` over `message` from stdin; the armored signature it writes to stdout. */
export function sshSign(key: SshTestKey, namespace: string, message: Uint8Array): string {
  return run(["-Y", "sign", "-q", "-f", key.path, "-n", namespace], message).toString("utf8");
}

/** The canonical bytes of `statement` and a signature over them. */
export function signStatement(key: SshTestKey, namespace: string, statement: unknown): { bytes: Uint8Array; signature: string } {
  const bytes = Buffer.from(canonicalJson(statement), "utf8");
  return { bytes, signature: sshSign(key, namespace, bytes) };
}

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function polymod(values: readonly number[]): number {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ value) >>> 0;
    generators.forEach((generator, i) => {
      if ((top >>> i) & 1) chk = (chk ^ generator) >>> 0;
    });
  }
  return chk;
}

/** Bytes as 5-bit words, the last one zero-padded (BIP 173). */
export function toWords(data: Uint8Array): number[] {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of data) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  return words;
}

/** Plain bech32 (BIP 173) over words as given, for spellings a test needs to be refused. */
export function bech32Words(hrp: string, words: readonly number[]): string {
  const codes = Array.from({ length: hrp.length }, (_, i) => hrp.charCodeAt(i));
  const expanded = [...codes.map((c) => c >>> 5), 0, ...codes.map((c) => c & 31)];
  const mod = polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((word) => BECH32.charAt(word)).join("")}`;
}

/** Plain bech32 (BIP 173), as age writes recipients. */
export function bech32(hrp: string, data: Uint8Array): string {
  return bech32Words(hrp, toWords(data));
}

/** An `age1tag1…` recipient of a fresh P-256 key: bech32 of the compressed point, as for a Secure Enclave key. */
export function tagRecipient(): string {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const point = publicKey.export({ format: "der", type: "spki" }).subarray(-65);
  const y = point[64] ?? 0;
  const compressed = Buffer.concat([Buffer.from([y & 1 ? 3 : 2]), point.subarray(1, 33)]);
  return bech32("age1tag", compressed);
}

/** An `age1…` X25519 recipient by typage, through the one module that imports it. */
export async function x25519Recipient(): Promise<string> {
  return (await generateKey()).recipient;
}

/** An invented ed25519 key line built from `seed`, for schema tests that sign nothing. */
export function fakeEd25519(seed: number): SshPublicKey {
  const type = Buffer.from("ssh-ed25519", "latin1");
  const blob = Buffer.alloc(4 + type.length + 4 + 32, seed & 255);
  blob.writeUInt32BE(type.length, 0);
  type.copy(blob, 4);
  blob.writeUInt32BE(32, 4 + type.length);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

let holderSeq = 0;

/** A holder id that no other call of this test file returns. */
export function holderId(): string {
  holderSeq += 1;
  return `h-${holderSeq.toString(36).padStart(8, "0")}`;
}

export function recipientEntry<K extends "always-on" | "interactive">(kind: K, recipient: string, signingKey: SshPublicKey, holder?: string): Extract<Recipient, { kind: K }>;
export function recipientEntry(kind: "recovery", recipient: string): Extract<Recipient, { kind: "recovery" }>;
export function recipientEntry(kind: Recipient["kind"], recipient: string, signingKey?: SshPublicKey, holder = holderId()): Recipient {
  const fingerprint = recipientFingerprint(recipient);
  if (kind === "recovery") return { holder, kind, recipient, fingerprint };
  if (signingKey === undefined) throw new Error("recipientEntry: a holder that signs needs a signing key");
  return { holder, kind, recipient, fingerprint, signing_key: signingKey };
}

export interface TestStanza {
  type: string;
  args: string[];
  body: Uint8Array;
}

export function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/=+$/, "");
}

/** An age file as the format writes it, from stanzas a test chose; MAC and payload are filler, since no check here decrypts. */
export function ageFile(stanzas: readonly TestStanza[], payload: Uint8Array = Buffer.alloc(32, 7)): Buffer {
  const lines = ["age-encryption.org/v1"];
  for (const stanza of stanzas) {
    lines.push(`-> ${[stanza.type, ...stanza.args].join(" ")}`);
    for (let i = 0; i < stanza.body.length; i += 48) lines.push(b64(stanza.body.subarray(i, i + 48)));
    if (stanza.body.length % 48 === 0) lines.push("");
  }
  lines.push(`--- ${b64(Buffer.alloc(32, 9))}`);
  return Buffer.concat([Buffer.from(`${lines.join("\n")}\n`, "latin1"), payload]);
}
