import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { openRegular, type KeyIdentity } from "./age.js";

/** The proof of origin of a backup copy (docs/redaction.md section 8): age proves none, its recipient is public. */
const MAC_INFO = "groundnote copy mac v1";
const MAC_LINE = /^(k[0-9a-f]{12}) ([0-9a-f]{64})$/;

/** Two lines of `<key_id> <64 hex>`: a larger `.mac` is not read. */
export const MAX_MAC_BYTES = 2 * (13 + 1 + 64 + 1);

export function macPath(agePath: string): string {
  return `${agePath}.mac`;
}

async function macOf(path: string, identity: KeyIdentity): Promise<Buffer> {
  const key = Buffer.from(hkdfSync("sha256", identity.identity, Buffer.alloc(0), MAC_INFO, 32));
  const mac = createHmac("sha256", key);
  for await (const chunk of createReadStream(path, { fd: openRegular(path) })) mac.update(chunk as Buffer);
  return mac.digest();
}

/** `<key_id> <hex HMAC-SHA256>` over the bytes of the file. */
export async function macLine(path: string, identity: KeyIdentity): Promise<string> {
  return `${identity.keyId} ${(await macOf(path, identity)).toString("hex")}`;
}

/**
 * The lines of a `.mac` that prove `path` under one of `identities`, compared in constant time. An
 * identity that is absent, such as a discarded one, proves nothing; a text of another form proves nothing.
 */
export async function validMacLines(path: string, text: string, identities: readonly KeyIdentity[]): Promise<string[]> {
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : [text];
  const valid: string[] = [];
  for (const line of lines) {
    const match = MAC_LINE.exec(line);
    if (match === null) return [];
    const identity = identities.find((candidate) => candidate.keyId === match[1]);
    if (identity === undefined) continue;
    if (timingSafeEqual(await macOf(path, identity), Buffer.from(match[2] ?? "", "hex"))) valid.push(line);
  }
  return valid;
}
