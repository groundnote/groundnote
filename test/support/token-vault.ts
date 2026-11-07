import type { StoredToken, TokenVault } from "../../src/feeders/token-vault.js";

/** A vault in memory with the binding check of the real one; `writes` counts what the service stored. */
export function memoryVault(initial: readonly StoredToken[] = []): TokenVault & { tokens: Map<string, StoredToken>; writes: number } {
  const tokens = new Map(initial.map((t) => [t.feeder, t]));
  const vault = {
    tokens,
    writes: 0,
    read(binding: Parameters<TokenVault["read"]>[0]) {
      const token = tokens.get(binding.feeder);
      if (token === undefined) return Promise.resolve({ ok: false as const, code: "login-required" as const });
      const same = token.tenant_id === binding.tenant_id && token.client_id === binding.client_id && token.mailbox === binding.mailbox;
      return Promise.resolve(same ? { ok: true as const, token } : { ok: false as const, code: "login-required" as const });
    },
    write(token: StoredToken) {
      tokens.set(token.feeder, token);
      vault.writes += 1;
      return Promise.resolve({ ok: true as const });
    },
  };
  return vault;
}
