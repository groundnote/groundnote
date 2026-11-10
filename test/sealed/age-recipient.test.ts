import { describe, expect, it } from "vitest";
import { encryptBuffer } from "../../src/keys/age.js";
import { decodeAgeRecipient } from "../../src/sealed/age-recipient.js";
import { AgeRecipient } from "../../src/sealed/statements.js";
import { bech32, bech32Words, tagRecipient, toWords, x25519Recipient } from "../helpers/sealed-keys.js";

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/**
 * libsodium's blocklist of X25519 points of small order (`has_small_order`,
 * src/libsodium/crypto_scalarmult/curve25519/ref10/x25519_ref10.c), little endian: 0, 1, the two points of order 8,
 * p - 1, and p and p + 1, which are no canonical spelling and fall to u < p already.
 */
const LOW_ORDER = [
  "00".repeat(32),
  `01${"00".repeat(31)}`,
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  `ec${"ff".repeat(30)}7f`,
  `ed${"ff".repeat(30)}7f`,
  `ee${"ff".repeat(30)}7f`,
];

function code(recipient: string): string | undefined {
  const decoded = decodeAgeRecipient(recipient);
  return decoded.ok ? undefined : decoded.code;
}

/** The last checksum character replaced by its neighbour in the alphabet. */
function brokenChecksum(recipient: string): string {
  const last = BECH32.indexOf(recipient.charAt(recipient.length - 1));
  return `${recipient.slice(0, -1)}${BECH32.charAt((last + 1) % 32)}`;
}

describe("age recipients", () => {
  it("decodes typage's X25519 recipient to 32 bytes and a compressed P-256 point to 33", async () => {
    const x25519 = decodeAgeRecipient(await x25519Recipient());
    const tag = decodeAgeRecipient(tagRecipient());
    expect(x25519.ok && x25519.recipient.type === "X25519" && x25519.recipient.key.length === 32).toBe(true);
    expect(tag.ok && tag.recipient.type === "p256tag" && tag.recipient.key.length === 33).toBe(true);
  });

  it("refuses a wrong checksum, in the schema too", async () => {
    for (const recipient of [await x25519Recipient(), tagRecipient()]) {
      expect(code(brokenChecksum(recipient))).toBe("sealed-recipient-checksum");
      expect(AgeRecipient.safeParse(brokenChecksum(recipient)).error?.issues.map((issue) => issue.message)).toContain("sealed-recipient-checksum");
    }
  });

  it("refuses a wrong length for each form", () => {
    expect(code(bech32("age", Buffer.alloc(31, 1)))).toBe("sealed-recipient-length");
    expect(code(bech32("age", Buffer.alloc(33, 1)))).toBe("sealed-recipient-length");
    expect(code(bech32("age1tag", Buffer.concat([Buffer.from([2]), Buffer.alloc(31, 1)])))).toBe("sealed-recipient-length");
    expect(code(bech32("age1tag", Buffer.concat([Buffer.from([2]), Buffer.alloc(33, 1)])))).toBe("sealed-recipient-length");
    expect(AgeRecipient.safeParse(bech32("age", Buffer.alloc(31, 1))).success).toBe(false);
  });

  it("refuses another HRP, among them the post-quantum forms the sealed store does not take", () => {
    for (const hrp of ["age1pq", "age1tagpq", "agf", "age1se"]) {
      expect(code(bech32(hrp, Buffer.alloc(32, 1)))).toBe("sealed-recipient-hrp");
    }
    expect(AgeRecipient.safeParse(bech32("age1tagpq", Buffer.alloc(32, 1))).success).toBe(false);
  });

  it("refuses a tag recipient that is no point on P-256", () => {
    expect(code(bech32("age1tag", Buffer.concat([Buffer.from([4]), Buffer.alloc(32, 1)])))).toBe("sealed-recipient-point");
    expect(code(bech32("age1tag", Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 0xff)])))).toBe("sealed-recipient-point");
  });

  it("refuses a second spelling of an X25519 key: bit 255 set or a u-coordinate of at least 2^255 - 19", async () => {
    const decoded = decodeAgeRecipient(await x25519Recipient());
    if (!decoded.ok) throw new Error(decoded.code);
    const highBit = Buffer.from(decoded.recipient.key);
    highBit[31] = (highBit[31] ?? 0) | 0x80;
    expect(code(bech32("age", highBit))).toBe("sealed-recipient-point");
    expect(code(bech32("age", Buffer.from(`ee${"ff".repeat(30)}7f`, "hex")))).toBe("sealed-recipient-point");
    expect(AgeRecipient.safeParse(bech32("age", highBit)).success).toBe(false);
  });

  it("refuses every X25519 point of low order, each of which typage cannot encrypt to", async () => {
    for (const hex of LOW_ORDER) {
      const recipient = bech32("age", Buffer.from(hex, "hex"));
      expect(code(recipient)).toBe("sealed-recipient-point");
      expect(AgeRecipient.safeParse(recipient).success).toBe(false);
      await expect(encryptBuffer(Buffer.from("invented"), recipient)).rejects.toThrow();
    }
  });

  it("takes p - 2, the largest canonical u-coordinate not of low order, and typage encrypts to it", async () => {
    const recipient = bech32("age", Buffer.from(`eb${"ff".repeat(30)}7f`, "hex"));
    expect(code(recipient)).toBeUndefined();
    expect((await encryptBuffer(Buffer.from("invented"), recipient)).length).toBeGreaterThan(0);
  });

  it("refuses non-zero padding bits and upper case, so a key has one spelling", async () => {
    const words = toWords(Buffer.alloc(32, 1));
    words[words.length - 1] = (words[words.length - 1] ?? 0) | 1;
    expect(code(bech32Words("age", words))).toBe("sealed-recipient-length");
    const recipient = await x25519Recipient();
    expect(code(recipient.toUpperCase())).toBe("sealed-recipient-not-bech32");
    expect(code("age1")).toBe("sealed-recipient-not-bech32");
    expect(code(`${recipient.slice(0, -1)}b`)).toBe("sealed-recipient-not-bech32");
  });
});
