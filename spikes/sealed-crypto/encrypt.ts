// Spike S2b/S3: encrypt like the host would (typage, pinned age-encryption), so the round trip proves
// that typage's TagRecipient and age-plugin-se agree on the p256tag stanza.
// Usage: pnpm exec tsx spikes/sealed-crypto/encrypt.ts <recipient> <in> <out> [<recipient> ...]
import { readFileSync, writeFileSync } from "node:fs";
import { Encrypter } from "age-encryption";

const [first, input, output, ...more] = process.argv.slice(2);
if (!first || !input || !output) {
  console.error("usage: encrypt.ts <recipient> <in> <out> [<recipient> ...]");
  process.exit(2);
}
const encrypter = new Encrypter();
for (const recipient of [first, ...more]) encrypter.addRecipient(recipient);
writeFileSync(output, await encrypter.encrypt(readFileSync(input)), { mode: 0o600 });
console.log(`encrypted ${input} -> ${output} for ${String(1 + more.length)} recipient(s)`);
