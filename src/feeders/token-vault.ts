import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * The refresh tokens of `graph-delegated` feeders (docs/m365.md, way 2), one age file per feeder under
 * `<data dir>/feeder-tokens/`, encrypted to the current instance key (docs/redaction.md §7, §9). Only the
 * service writes here. A file holds the token together with the feeder, tenant, app and mailbox it was
 * issued for: a file moved to another feeder, or a feeder whose config changed, reads as `login-required`.
 * No code here returns or logs the token outside {@link VaultRead}.
 */

export const TOKEN_DIRECTORY = "feeder-tokens";

const StoredToken = z
  .object({
    feeder: z.string(),
    tenant_id: z.string(),
    client_id: z.string(),
    mailbox: z.string(),
    /** The `oid` of the person who signed in; a renewal whose id token names another person is refused. */
    user_id: z.string().min(1),
    refresh_token: z.string().min(1),
    obtained_at: z.string(),
  })
  .strict();
export type StoredToken = z.infer<typeof StoredToken>;

/** What a token must have been issued for. */
export interface TokenBinding {
  feeder: string;
  tenant_id: string;
  client_id: string;
  mailbox: string;
}

export type VaultCode = "login-required" | "token-undecryptable" | "key-missing" | "token-unreadable";
export type VaultRead = { ok: true; token: StoredToken } | { ok: false; code: VaultCode };
export type VaultWrite = { ok: true } | { ok: false; code: "key-missing" | "token-unwritable" };

export interface TokenVault {
  read(binding: TokenBinding): Promise<VaultRead>;
  write(token: StoredToken): Promise<VaultWrite>;
}

/** The instance key's cipher, brought by the wiring (`main.ts`): only it may import `src/keys/**`. */
export interface VaultCipher {
  /** Ciphertext to the current instance key; null while no instance key is registered. */
  encrypt(plain: Uint8Array): Promise<Uint8Array | null>;
  decrypt(cipher: Uint8Array): Promise<{ ok: true; plain: Uint8Array } | { ok: false; code: "key-missing" | "token-unreadable" | "token-undecryptable" }>;
}

export interface VaultDeps {
  dataDir: string;
  cipher: VaultCipher;
}

const FILE_ID = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;

function errno(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function sameBinding(token: StoredToken, binding: TokenBinding): boolean {
  return token.feeder === binding.feeder && token.tenant_id === binding.tenant_id && token.client_id === binding.client_id && token.mailbox === binding.mailbox;
}

export function fileTokenVault(deps: VaultDeps): TokenVault {
  const directory = join(deps.dataDir, TOKEN_DIRECTORY);
  const pathOf = (feeder: string): string => {
    // The id comes from the validated config; the check keeps a path out of any other caller's reach.
    if (!FILE_ID.test(feeder)) throw new Error("feeder id is not a file name");
    return join(directory, `${feeder}.age`);
  };

  function parse(plain: Uint8Array): StoredToken | null {
    try {
      const parsed = StoredToken.safeParse(JSON.parse(Buffer.from(plain).toString("utf8")));
      return parsed.success ? parsed.data : null;
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  return {
    async read(binding) {
      let content: Buffer;
      try {
        content = readFileSync(pathOf(binding.feeder));
      } catch (error) {
        if (errno(error) === "ENOENT") return { ok: false, code: "login-required" };
        if (errno(error) !== undefined) return { ok: false, code: "token-unreadable" };
        throw error;
      }
      const plain = await deps.cipher.decrypt(content);
      if (!plain.ok) return plain;
      const token = parse(plain.plain);
      if (token === null) return { ok: false, code: "token-undecryptable" };
      return sameBinding(token, binding) ? { ok: true, token } : { ok: false, code: "login-required" };
    },

    async write(token) {
      const cipher = await deps.cipher.encrypt(Buffer.from(JSON.stringify(token), "utf8"));
      if (cipher === null) return { ok: false, code: "key-missing" };
      const path = pathOf(token.feeder);
      // One name per write: a rotation and a sign-in at the same moment must not refuse each other.
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if ((statSync(directory).mode & 0o077) !== 0) return { ok: false, code: "token-unwritable" };
        rmSync(temporary, { force: true });
        const fd = openSync(temporary, "wx", 0o600);
        try {
          writeSync(fd, cipher);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(temporary, path);
        return { ok: true };
      } catch (error) {
        if (errno(error) === undefined) throw error;
        rmSync(temporary, { force: true });
        return { ok: false, code: "token-unwritable" };
      }
    },
  };
}
