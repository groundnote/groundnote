import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encryptToRecipients } from "../../src/keys/age.js";
import { parseAgeHeader } from "../../src/sealed/age-header.js";
import { decodeAgeRecipient } from "../../src/sealed/age-recipient.js";
import type { AgeStanza } from "../../src/sealed/age-header.js";
import { checkBlobStructure } from "../../src/sealed/blob-structure.js";
import { RecipientSet } from "../../src/sealed/statements.js";
import type { Recipient } from "../../src/sealed/statements.js";
import { ageFile, b64, fakeEd25519, recipientEntry, tagRecipient, x25519Recipient } from "../helpers/sealed-keys.js";

const PLAIN = Buffer.from("invented value");
const TAG = tagRecipient();
const ALWAYS_ON = await x25519Recipient();
const RECOVERY = await x25519Recipient();

function standardSet(recipients: Recipient[]): RecipientSet {
  return RecipientSet.parse({ v: 1, instance: "inst-a", scope: "acme", epoch: 1, tier: "standard", strict_epoch: 1, recipients, created_at: "2026-11-10T10:00:00Z" });
}

/** The standard chain of the brief: one interactive tag recipient, one always-on and one recovery X25519 recipient. */
const SET = standardSet([
  recipientEntry("interactive", TAG, fakeEd25519(1)),
  recipientEntry("always-on", ALWAYS_ON, fakeEd25519(2)),
  recipientEntry("recovery", RECOVERY),
]);
const INTERACTIVE_HOLDER = SET.recipients[0]?.holder;

function code(blob: Uint8Array, set: RecipientSet = SET): string | undefined {
  const checked = checkBlobStructure(blob, set);
  return checked.ok ? undefined : checked.code;
}

async function stanzasTo(recipients: readonly string[]): Promise<AgeStanza[]> {
  const parsed = parseAgeHeader(await encryptToRecipients(PLAIN, recipients), 8);
  if (!parsed.ok) throw new Error(parsed.code);
  return parsed.header.stanzas;
}

function withStanza(stanzas: readonly AgeStanza[], index: number, stanza: AgeStanza): Buffer {
  return ageFile(stanzas.map((original, i) => (i === index ? stanza : original)));
}

describe("structural blob check", () => {
  it("passes a typage blob to one tag and two X25519 recipients and counts them", async () => {
    const checked = checkBlobStructure(await encryptToRecipients(PLAIN, [TAG, ALWAYS_ON, RECOVERY]), SET);
    expect(checked).toEqual({ ok: true, structure: { payload: 46, x25519: 2, p256tag: 1, tagsAddressed: [INTERACTIVE_HOLDER] } });
  });

  it("passes the stanzas in any order", async () => {
    expect(code(await encryptToRecipients(PLAIN, [RECOVERY, ALWAYS_ON, TAG]))).toBeUndefined();
  });

  it("raises the alarm for an extra or a missing stanza", async () => {
    expect(code(await encryptToRecipients(PLAIN, [TAG, ALWAYS_ON, RECOVERY, await x25519Recipient()]))).toBe("sealed-blob-stanza-count");
    expect(code(await encryptToRecipients(PLAIN, [TAG, ALWAYS_ON]))).toBe("sealed-blob-stanza-count");
    expect(code(await encryptToRecipients(PLAIN, [TAG, ALWAYS_ON, RECOVERY, tagRecipient()]))).toBe("sealed-blob-stanza-count");
  });

  it("raises the alarm when the counts per recipient type differ", async () => {
    expect(code(await encryptToRecipients(PLAIN, [ALWAYS_ON, RECOVERY, await x25519Recipient()]))).toBe("sealed-blob-recipient-types");
  });

  it("names a foreign P-256 key unknown-tag", async () => {
    expect(code(await encryptToRecipients(PLAIN, [tagRecipient(), ALWAYS_ON, RECOVERY]))).toBe("sealed-blob-unknown-tag");
  });

  it("refuses two stanzas for one tag recipient", async () => {
    const second = tagRecipient();
    const set = standardSet([
      recipientEntry("interactive", TAG, fakeEd25519(1)),
      recipientEntry("interactive", second, fakeEd25519(3)),
      recipientEntry("always-on", ALWAYS_ON, fakeEd25519(2)),
      recipientEntry("recovery", RECOVERY),
    ]);
    const stanzas = await stanzasTo([TAG, second, ALWAYS_ON, RECOVERY]);
    const first = stanzas[0];
    if (first === undefined) throw new Error("no stanza");
    expect(code(ageFile(stanzas), set)).toBeUndefined();
    expect(code(withStanza(stanzas, 1, first), set)).toBe("sealed-blob-tag-twice");
  });

  it("raises the alarm for scrypt, grease and plugin stanzas", async () => {
    const stanzas = await stanzasTo([TAG, ALWAYS_ON, RECOVERY]);
    const body = Buffer.alloc(32, 5);
    for (const stanza of [
      { type: "scrypt", args: [b64(Buffer.alloc(16, 1)), "18"], body },
      { type: "x25519-grease", args: ["Zm9v"], body: Buffer.alloc(20, 6) },
      { type: "piv-p256", args: [b64(Buffer.alloc(4, 1)), b64(Buffer.alloc(33, 2))], body },
    ]) {
      expect(code(withStanza(stanzas, 2, stanza))).toBe("sealed-blob-stanza-type");
      expect(code(ageFile([...stanzas, stanza]))).toBe("sealed-blob-stanza-count");
    }
  });

  it("stops a stanza longer than the known types need as a header alarm, a post-quantum one among them", async () => {
    const stanzas = await stanzasTo([TAG, ALWAYS_ON, RECOVERY]);
    const x25519 = stanzas[1];
    if (x25519 === undefined) throw new Error("no stanza");
    const postQuantum = { type: "mlkem768p256tag", args: [b64(Buffer.alloc(4, 1)), b64(Buffer.alloc(65, 2))], body: Buffer.alloc(32, 5) };
    const longBody = { ...x25519, body: Buffer.alloc(33, 1) };
    for (const blob of [withStanza(stanzas, 2, postQuantum), withStanza(stanzas, 1, longBody)]) {
      expect(checkBlobStructure(blob, SET)).toEqual({ ok: false, code: "sealed-blob-header", header: "sealed-age-header-length" });
    }
  });

  it("raises the alarm for a known stanza type of another shape", async () => {
    const stanzas = await stanzasTo([TAG, ALWAYS_ON, RECOVERY]);
    const x25519 = stanzas[1];
    const tag = stanzas[0];
    if (x25519 === undefined || tag === undefined) throw new Error("no stanza");
    expect(code(withStanza(stanzas, 1, { ...x25519, args: [...x25519.args, "extra"] }))).toBe("sealed-blob-stanza-shape");
    expect(code(withStanza(stanzas, 1, { ...x25519, body: Buffer.alloc(31, 1) }))).toBe("sealed-blob-stanza-shape");
    expect(code(withStanza(stanzas, 0, { ...tag, args: [b64(Buffer.alloc(3, 1)), tag.args[1] ?? ""] }))).toBe("sealed-blob-stanza-shape");
  });

  it("raises the alarm for a broken header and keeps the parser's code", () => {
    const checked = checkBlobStructure(Buffer.from("age-encryption.org/v1\n--- x\n"), SET);
    expect(checked).toEqual({ ok: false, code: "sealed-blob-header", header: "sealed-age-header-mac" });
    expect(code(Buffer.from("not an age file"))).toBe("sealed-blob-header");
  });

  it("stops a header of a million stanzas at the set's size as a stanza count alarm", () => {
    const huge = Buffer.concat([Buffer.from(`age-encryption.org/v1\n${"-> a\n\n".repeat(1_000_000)}--- ${b64(Buffer.alloc(32))}\n`), Buffer.alloc(32)]);
    expect(code(huge)).toBe("sealed-blob-stanza-count");
  });

  it("passes a forged p256tag tag: the documented limit, a tag addresses a holder but proves no unwrap", async () => {
    const stanzas = await stanzasTo([tagRecipient(), ALWAYS_ON, RECOVERY]);
    const foreign = stanzas[0];
    const pinned = decodeAgeRecipient(TAG);
    if (foreign === undefined || !pinned.ok) throw new Error("no stanza");
    const enc = Buffer.from(foreign.args[1] ?? "", "base64");
    const pinnedHash = createHash("sha256").update(pinned.recipient.key).digest().subarray(0, 4);
    const forgedTag = createHmac("sha256", "age-encryption.org/p256tag").update(enc).update(pinnedHash).digest().subarray(0, 4);
    const forged = withStanza(stanzas, 0, { ...foreign, args: [b64(forgedTag), foreign.args[1] ?? ""] });
    expect(checkBlobStructure(forged, SET)).toEqual({ ok: true, structure: { payload: 32, x25519: 2, p256tag: 1, tagsAddressed: [INTERACTIVE_HOLDER] } });
  });

  it("passes a swapped X25519 recipient: the documented limit, X25519 stanzas name no recipient", async () => {
    const swapped = await encryptToRecipients(PLAIN, [TAG, ALWAYS_ON, await x25519Recipient()]);
    expect(checkBlobStructure(swapped, SET).ok).toBe(true);
  });
});
