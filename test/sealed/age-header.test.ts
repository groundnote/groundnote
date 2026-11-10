import { describe, expect, it } from "vitest";
import { encryptToRecipients } from "../../src/keys/age.js";
import { parseAgeHeader } from "../../src/sealed/age-header.js";
import { ageFile, b64, bech32, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";

const X25519 = { type: "X25519", args: [b64(Buffer.alloc(32, 1))], body: Buffer.alloc(32, 2) };
const LONG = { type: "x-grease", args: ["a"], body: Buffer.alloc(96, 3) };
const SHORT = { type: "x-grease", args: ["a"], body: Buffer.alloc(5, 3) };

function code(blob: Uint8Array): string | undefined {
  const parsed = parseAgeHeader(blob, 8);
  return parsed.ok ? undefined : parsed.code;
}

function text(header: string, payload = Buffer.alloc(32, 7)): Buffer {
  return Buffer.concat([Buffer.from(header, "latin1"), payload]);
}

const MAC = `--- ${b64(Buffer.alloc(32, 9))}\n`;
const STANZA = `-> X25519 ${b64(Buffer.alloc(32, 1))}\n${b64(Buffer.alloc(32, 2))}\n`;

describe("age header", () => {
  it("reads a typage file to one tag and two X25519 recipients", async () => {
    const recipients = [tagRecipient(), await x25519Recipient(), await x25519Recipient()];
    const blob = await encryptToRecipients(Buffer.from("invented"), recipients);
    const parsed = parseAgeHeader(blob, 8);
    expect(parsed.ok && parsed.header.stanzas.map((stanza) => stanza.type)).toEqual(["p256tag", "X25519", "X25519"]);
    expect(parsed.ok && parsed.header.mac.length).toBe(32);
    expect(parsed.ok && blob[parsed.header.length - 1]).toBe(0x0a);
  });

  it("reads a body of one line up to the 32 bytes of a wrapped file key and refuses a longer one", () => {
    const parsed = parseAgeHeader(ageFile([X25519, SHORT]), 8);
    expect(parsed.ok && parsed.header.stanzas.map((stanza) => stanza.body.length)).toEqual([32, 5]);
    expect(parseAgeHeader(ageFile([X25519, LONG]), 8)).toEqual({ ok: false, code: "sealed-age-header-length" });
  });

  it("refuses a broken header with its code", () => {
    expect(code(text(`age-encryption.org/v2\n${STANZA}${MAC}`))).toBe("sealed-age-header-version");
    expect(code(text(`age-encryption.org/v1\n${STANZA}`))).toBe("sealed-age-header-line");
    expect(code(text(`age-encryption.org/v1\n${STANZA}--- ${b64(Buffer.alloc(31))}\n`))).toBe("sealed-age-header-mac");
    expect(code(text(`age-encryption.org/v1\n${STANZA}---\n`))).toBe("sealed-age-header-mac");
    expect(code(text(`age-encryption.org/v1\n${MAC}`))).toBe("sealed-age-header-stanza");
    expect(code(text(`age-encryption.org/v1\n-> X25519  abc\n\n${MAC}`))).toBe("sealed-age-header-stanza");
    expect(code(text(`age-encryption.org/v1\n->\n\n${MAC}`))).toBe("sealed-age-header-stanza");
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\r\n\n${MAC}`))).toBe("sealed-age-header-line");
    expect(code(text(`age-encryption.org/v1\n${STANZA}${MAC}`, Buffer.alloc(31)))).toBe("sealed-age-header-payload");
  });

  it("refuses a body that is not canonical unpadded base64 or longer than one short line", () => {
    const padded = `-> X25519 a\n${Buffer.alloc(32, 2).toString("base64")}\n`;
    expect(code(text(`age-encryption.org/v1\n${padded}${MAC}`))).toBe("sealed-age-header-body");
    const lastBits = b64(Buffer.alloc(32, 2)).slice(0, -1) + "R";
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${lastBits}\n${MAC}`))).toBe("sealed-age-header-body");
    const full = b64(Buffer.alloc(48, 2));
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${full}\n${MAC}`))).toBe("sealed-age-header-length");
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${full}x\n\n${MAC}`))).toBe("sealed-age-header-length");
  });

  it("stops at the first stanza beyond the limit without reading it", () => {
    const three = "-> a\n\n".repeat(3);
    expect(code(text(`age-encryption.org/v1\n${three}${MAC}`))).toBeUndefined();
    const fourthBroken = text(`age-encryption.org/v1\n${three}-> a\n!!!\n${MAC}`);
    expect(parseAgeHeader(fourthBroken, 4)).toEqual({ ok: false, code: "sealed-age-header-body" });
    expect(parseAgeHeader(fourthBroken, 3)).toEqual({ ok: false, code: "sealed-age-header-stanza-limit" });
    const huge = text(`age-encryption.org/v1\n${"-> a\n\n".repeat(1_000_000)}${MAC}`);
    expect(parseAgeHeader(huge, 3)).toEqual({ ok: false, code: "sealed-age-header-stanza-limit" });
  });

  it("stops reading a line or a body as soon as it is longer than a known stanza needs", () => {
    const huge = "A".repeat(20 * 1024 * 1024);
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${huge}\n${MAC}`))).toBe("sealed-age-header-length");
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${huge}`))).toBe("sealed-age-header-length");
    expect(code(text(`age-encryption.org/v1\n-> X25519 ${huge}`))).toBe("sealed-age-header-length");
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${b64(Buffer.alloc(33, 2))}\n${MAC}`))).toBe("sealed-age-header-length");
    expect(code(text(`age-encryption.org/v1\n-> p256tag ${b64(Buffer.alloc(4))} ${b64(Buffer.alloc(65))}\n${b64(Buffer.alloc(32))}\n${MAC}`))).toBeUndefined();
    expect(code(text(`age-encryption.org/v1\n-> p256tag ${b64(Buffer.alloc(4))} ${b64(Buffer.alloc(65))}a\n${b64(Buffer.alloc(32))}\n${MAC}`))).toBe("sealed-age-header-length");
  });

  it("encryptToRecipients refuses no recipient, a recipient twice and one the schema refuses", async () => {
    const recipient = await x25519Recipient();
    const lowOrder = bech32("age", Buffer.alloc(32));
    for (const recipients of [[], [recipient, recipient], [recipient, "age1testq"], [recipient, lowOrder], [recipient.toUpperCase()]]) {
      await expect(encryptToRecipients(Buffer.from("invented"), recipients)).rejects.toThrow("sealed-age-recipients-invalid");
    }
  });
});
