import type { MiddlewareHandler } from "hono";
import { delegateGate } from "../auth/delegate.js";
import { DELEGATE_PROOF_HEADER } from "../auth/delegate-proof.js";
import { AccessError, type DelegateCaller } from "../auth/scope-check.js";
import type { AppEnv, RouteDeps } from "./app.js";
import { rateLimited } from "./errors.js";
import { clientAddress, RateLimiter } from "./rate-limit.js";

/** The two paths a front end reaches with a signed proof, and with nothing else (architecture.md §5.1, `delegate`). */
export const ASKS_PATH = "/v1/asks";
export const ASK_ANSWER_PATH = /^\/v1\/asks\/[^/]+\/answer$/;

export function isDelegatePath(path: string): boolean {
  return path === ASKS_PATH || ASK_ANSWER_PATH.test(path);
}

/** The caller a proof named; a route outside the two paths asking for it is a bug. */
export function delegateOf(c: { get(key: "delegate"): DelegateCaller | undefined }): DelegateCaller {
  const caller = c.get("delegate");
  if (caller === undefined) throw new Error("route takes no proof");
  return caller;
}

/** The request target as it came in on the socket. Without one (no Node server) no proof can match, so nothing passes. */
function requestTarget(env: unknown): string {
  if (typeof env !== "object" || env === null || !("incoming" in env)) return "";
  const { incoming } = env;
  return typeof incoming === "object" && incoming !== null && "url" in incoming && typeof incoming.url === "string" ? incoming.url : "";
}

export interface DelegateAuth {
  /** Before the body limit reads a body: all of the proof that needs none, so only a signed request gets its body read. */
  openProof: MiddlewareHandler<AppEnv>;
  /** After it: the body, single use and the person, then the budget of the grant. */
  identify: MiddlewareHandler<AppEnv>;
}

/**
 * Step 1 of the scope check for the two paths. Refused requests count per client address, in a bucket of
 * `requests_per_minute`; once it is empty the address gets `429` before its proof is looked at, so garbage buys a bounded
 * number of signature checks and log lines. A reading spends the grant's requests, an answer its decisions.
 */
export function delegateAuth(deps: RouteDeps): DelegateAuth {
  const { limits } = deps.config;
  const gate = delegateGate(deps);
  const refused = new RateLimiter(limits.requests_per_minute, deps.now);

  const counted = <T>(address: string, check: () => T): T => {
    try {
      return check();
    } catch (error) {
      if (error instanceof AccessError) refused.take(address);
      throw error;
    }
  };

  return {
    openProof: async (c, next) => {
      if (isDelegatePath(c.req.path)) {
        const address = clientAddress({ env: c.env, header: (name) => c.req.header(name) }, limits.trusted_proxy);
        const retryAfter = refused.peek(address);
        if (retryAfter > 0) throw rateLimited(retryAfter);
        c.set("proof", { address, opened: counted(address, () => gate.open({ proof: c.req.header(DELEGATE_PROOF_HEADER), method: c.req.method, path: requestTarget(c.env) })) });
      }
      await next();
    },
    identify: async (c, next) => {
      const proof = c.get("proof");
      if (proof !== undefined) {
        const body = new Uint8Array(await c.req.arrayBuffer());
        const caller = counted(proof.address, () => gate.identify(proof.opened, body));
        const retryAfter = (c.req.path === ASKS_PATH ? deps.requests : deps.decisions).take(caller.grant.id);
        if (retryAfter > 0) {
          deps.log.warn("access-denied", { grant: caller.grant.id, channel: caller.channel, code: "rate-limited" });
          throw rateLimited(retryAfter);
        }
        c.set("delegate", caller);
      }
      await next();
    },
  };
}
