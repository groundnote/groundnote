import { describe, expect, it } from "vitest";
import { encryptToRecipients } from "../../src/keys/age.js";
import { parseAgeHeader } from "../../src/sealed/age-header.js";
import { ageFile, b64, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";

const X25519 = { type: "X25519", args: [b64(Buffer.alloc(32, 1))], body: Buffer.alloc(32, 2) };
const LONG = { type: "x-grease", args: ["a"], body: Buffer.alloc(96, 3) };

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

  it("reads a body of full 64-character lines closed by an empty one", () => {
    const parsed = parseAgeHeader(ageFile([X25519, LONG]), 8);
    expect(parsed.ok && parsed.header.stanzas[1]?.body.length).toBe(96);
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

  it("refuses a body that is not canonical unpadded base64 or misses its closing line", () => {
    const padded = `-> X25519 a\n${Buffer.alloc(32, 2).toString("base64")}\n`;
    expect(code(text(`age-encryption.org/v1\n${padded}${MAC}`))).toBe("sealed-age-header-body");
    const lastBits = b64(Buffer.alloc(32, 2)).slice(0, -1) + "R";
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${lastBits}\n${MAC}`))).toBe("sealed-age-header-body");
    const full = b64(Buffer.alloc(48, 2));
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${full}\n${MAC}`))).toBe("sealed-age-header-body");
    expect(code(text(`age-encryption.org/v1\n-> X25519 a\n${full}x\n\n${MAC}`))).toBe("sealed-age-header-body");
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

  it("encryptToRecipients refuses no recipient and a recipient twice", async () => {
    const recipient = await x25519Recipient();
    await expect(encryptToRecipients(Buffer.from("invented"), [])).rejects.toThrow("age-recipients-invalid");
    await expect(encryptToRecipients(Buffer.from("invented"), [recipient, recipient])).rejects.toThrow("age-recipients-invalid");
  });
});
