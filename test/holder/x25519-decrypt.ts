import type { DecryptPort } from "../../src/holder/decrypt.js";
import { decryptBuffer, Undecryptable, type KeyIdentity } from "../../src/keys/age.js";

/**
 * The X25519 adapter of the holder's tests (architecture.md §16.14 4e-2): the port of `src/holder/decrypt.ts` through
 * the existing `decryptBuffer`, outside `src/`, since AT-S3 keeps `src/keys/**` out of the holder's closure. It
 * answers like the production port: more than `sizeBucket` bytes is `sealed-blob-decrypt-bound`, any failure of age
 * `sealed-blob-unwrap`. `calls` counts the decryptions.
 */
export function x25519Decrypter(identity: KeyIdentity): DecryptPort & { calls: number } {
  const port = async (blob: Uint8Array, sizeBucket: number): ReturnType<DecryptPort> => {
    port.calls += 1;
    try {
      const { plain } = await decryptBuffer(blob, [identity]);
      if (plain.length <= sizeBucket) return { ok: true, plain };
      plain.fill(0);
      return { ok: false, code: "sealed-blob-decrypt-bound" };
    } catch (error) {
      if (error instanceof Undecryptable) return { ok: false, code: "sealed-blob-unwrap" };
      throw error;
    }
  };
  port.calls = 0;
  return port;
}
