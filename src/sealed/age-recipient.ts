import { ECDH } from "node:crypto";

/**
 * Decoding of the two age recipient forms the sealed store takes (docs/architecture.md §16.5, D422): `age1…` (X25519,
 * 32 bytes) and `age1tag1…` (`p256tag`, a compressed P-256 point of 33 bytes). Plain bech32 (BIP 173) as age writes it,
 * lower case only, checksum, zero padding and length checked, so one key has one spelling.
 */

export type AgeRecipientType = "X25519" | "p256tag";
export type AgeRecipientCode = "sealed-recipient-not-bech32" | "sealed-recipient-checksum" | "sealed-recipient-hrp" | "sealed-recipient-length" | "sealed-recipient-point";

/** `key`: the 32 X25519 bytes or the 33 bytes of the compressed P-256 point, as the recipient string carries them. */
export interface AgeRecipientKey {
  type: AgeRecipientType;
  key: Buffer;
}

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;
const KEY_BYTES = new Map<string, { type: AgeRecipientType; bytes: number }>([
  ["age", { type: "X25519", bytes: 32 }],
  ["age1tag", { type: "p256tag", bytes: 33 }],
]);

function polymod(values: readonly number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ value) >>> 0;
    GENERATORS.forEach((generator, i) => {
      if ((top >>> i) & 1) chk = (chk ^ generator) >>> 0;
    });
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const codes = Array.from(hrp, (c) => c.charCodeAt(0));
  return [...codes.map((c) => c >>> 5), 0, ...codes.map((c) => c & 31)];
}

/** 5-bit words to bytes; leftover bits beyond a byte must be fewer than five and zero (BIP 173), else a second spelling. */
function wordsToBytes(words: readonly number[]): Buffer | undefined {
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const word of words) {
    acc = ((acc << 5) | word) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >>> bits) & 0xff);
    }
  }
  if (bits >= 5 || (acc & ((1 << bits) - 1)) !== 0) return undefined;
  return Buffer.from(bytes);
}

/** A compressed P-256 point that lies on the curve; `convertKey` throws for any other. */
function isCompressedP256(point: Buffer): boolean {
  if (point[0] !== 0x02 && point[0] !== 0x03) return false;
  try {
    ECDH.convertKey(point, "prime256v1", undefined, undefined, "uncompressed");
    return true;
  } catch {
    return false;
  }
}

const X25519_P = 2n ** 255n - 19n;

/**
 * The canonical u-coordinates of small order: libsodium's blocklist (`has_small_order` in
 * crypto_scalarmult/curve25519/ref10/x25519_ref10.c) without p and p + 1, which are not below p. X25519 to one of them
 * gives the all-zero secret, which WebCrypto and so typage refuse, so a signed set must not carry them.
 */
const LOW_ORDER = new Set([
  0n,
  1n,
  325606250916557431795983626356110631294008115727848805560023387167927233504n,
  39382357235489614581723060781553021112529911719440698176882885853963445705823n,
  X25519_P - 1n,
]);

/**
 * A u-coordinate below 2^255 − 19 and not of small order. X25519 ignores bit 255 and reduces mod p, so any other
 * encoding is a second spelling of the same key and would give one key two fingerprints; the 32 bytes are read with
 * bit 255, so a set bit 255 lands at 2^255 or above and fails the same comparison.
 */
function isUsableX25519(key: Buffer): boolean {
  const u = BigInt(`0x${Buffer.from(key).reverse().toString("hex")}`);
  return u < X25519_P && !LOW_ORDER.has(u);
}

export function decodeAgeRecipient(recipient: string): { ok: true; recipient: AgeRecipientKey } | { ok: false; code: AgeRecipientCode } {
  const separator = recipient.lastIndexOf("1");
  const hrp = recipient.slice(0, separator);
  const data = recipient.slice(separator + 1);
  if (separator < 1 || data.length < 6 || !/^[a-z0-9]+$/.test(hrp)) return { ok: false, code: "sealed-recipient-not-bech32" };
  const words = Array.from(data, (c) => CHARSET.indexOf(c));
  if (words.includes(-1)) return { ok: false, code: "sealed-recipient-not-bech32" };
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) return { ok: false, code: "sealed-recipient-checksum" };
  const form = KEY_BYTES.get(hrp);
  if (form === undefined) return { ok: false, code: "sealed-recipient-hrp" };
  const key = wordsToBytes(words.slice(0, -6));
  if (key?.length !== form.bytes) return { ok: false, code: "sealed-recipient-length" };
  if (form.type === "p256tag" ? !isCompressedP256(key) : !isUsableX25519(key)) return { ok: false, code: "sealed-recipient-point" };
  return { ok: true, recipient: { type: form.type, key } };
}
