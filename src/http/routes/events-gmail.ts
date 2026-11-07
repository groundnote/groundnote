import type { Context, Env, Hono } from "hono";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Config } from "../../config/file.js";
import type { GmailFeederConfig } from "../../config/feeders.js";
import { addPending } from "../../connectors/runtime/state.js";
import type { Db } from "../../db/connection.js";
import { GMAIL_PENDING_REF, gmailOwner } from "../../feeders/gmail/runner.js";
import type { FeederCounters } from "../../feeders/ops-tables.js";
import type { Logger } from "../../log.js";
import { ApiError, EventUnauthorized } from "../errors.js";
import { bytesToReserve, EventReads, readWithin } from "../event-reads.js";
import { clientAddress, RateLimiter } from "../rate-limit.js";

/**
 * The Pub/Sub push of a Gmail watch (docs/memory.md §8): Google signs it with an OIDC token of the
 * subscription's service account. A proven push only asks the runner to read now (`memory_pending`);
 * the message itself is never parsed, stored or logged, since `history.list` says what changed.
 */

export const GMAIL_EVENTS_BODY_LIMIT = 64 * 1024;
const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const CLOCK_TOLERANCE_S = 30;
const JWKS_COOLDOWN_MS = 60_000;
const JWKS_CACHE_MAX_AGE_MS = 10 * 60_000;
const JWKS_TIMEOUT_MS = 5_000;
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

export const GMAIL_EVENT_PATH = /^\/v1\/events\/gmail\/[^/]+$/;

export interface GmailEventDeps {
  config: Config;
  feederCounters: FeederCounters;
  /** The `ops` file holding `memory_pending` (ops migration 0017). */
  ops: { db: Db };
  /** Google's signing keys; {@link googleKeySet} in the service, a local set in tests. */
  keys: JWTVerifyGetKey;
  now: () => Date;
  log: Logger;
}

/** Google's OIDC key set with explicit fetch limits, as for Access (`auth/access-jwt.ts`). */
export function googleKeySet(): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(GOOGLE_CERTS), { cooldownDuration: JWKS_COOLDOWN_MS, cacheMaxAge: JWKS_CACHE_MAX_AGE_MS, timeoutDuration: JWKS_TIMEOUT_MS });
}

/** What the subscription's push endpoint must be configured with as audience. */
export function gmailPushAudience(config: Pick<Config, "public_url">, feederId: string): string {
  const base = config.public_url.endsWith("/") ? config.public_url : `${config.public_url}/`;
  return new URL(`v1/events/gmail/${encodeURIComponent(feederId)}`, base).href;
}

function isKeySetOutage(error: errors.JOSEError): boolean {
  return error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid;
}

function tooMany(retryAfter: number): ApiError {
  return new ApiError(429, "rate-limited", {}, { "retry-after": String(retryAfter), connection: "close" });
}

export function registerGmailEvents<E extends Env>(app: Hono<E>, deps: GmailEventDeps): void {
  const { limits } = deps.config;
  const delivered = new RateLimiter(limits.events_per_minute, deps.now);
  const refused = new RateLimiter(limits.event_rejections_per_minute, deps.now);
  const reads = new EventReads(limits);

  const addressOf = (c: Context<E>): string => clientAddress({ env: c.env, header: (name) => c.req.header(name) }, limits.trusted_proxy);

  /** Unknown feeder, feeder without push and a bad token look alike: nobody learns which feeders exist. */
  const reject = (feeder: string | null, address: string): EventUnauthorized => {
    if (feeder !== null) deps.feederCounters.count(feeder, "signature_rejected");
    refused.take(address);
    return new EventUnauthorized();
  };

  async function verified(feeder: GmailFeederConfig, token: string): Promise<boolean> {
    const expected = feeder.push_service_account;
    if (expected === undefined) return false;
    let payload;
    try {
      ({ payload } = await jwtVerify(token, deps.keys, {
        algorithms: ["RS256"],
        issuer: GOOGLE_ISSUERS,
        audience: gmailPushAudience(deps.config, feeder.id),
        clockTolerance: CLOCK_TOLERANCE_S,
        requiredClaims: ["exp", "iat", "email"],
        currentDate: deps.now(),
      }));
    } catch (error) {
      if (error instanceof errors.JOSEError && !isKeySetOutage(error)) return false;
      if (error instanceof errors.JOSEError) {
        // Pub/Sub delivers again after a 5xx, so Google's key outage loses no push.
        deps.log.error("gmail-keys-unavailable", { feeder: feeder.id, name: error.name });
        throw new ApiError(503, "internal");
      }
      throw error;
    }
    if (payload.iat !== undefined && payload.iat > Math.floor(deps.now().getTime() / 1000) + CLOCK_TOLERANCE_S) return false;
    return payload.email_verified === true && typeof payload.email === "string" && payload.email.toLowerCase() === expected.toLowerCase();
  }

  /** Under the bound of {@link EventReads}; the bytes are read only to end the request and then dropped. */
  async function drainBody(request: Request, feeder: string, address: string): Promise<void> {
    let reserve: number;
    try {
      reserve = bytesToReserve(request, GMAIL_EVENTS_BODY_LIMIT);
    } catch (error) {
      refused.take(address);
      throw error;
    }
    const release = reads.admit(feeder, address, reserve);
    if (typeof release === "string") {
      deps.feederCounters.count(feeder, release === "address" ? "address_reads_limited" : "reads_limited");
      throw tooMany(reads.retryAfterS);
    }
    try {
      await readWithin(request, reserve, limits.event_read_timeout_ms);
    } catch (error) {
      refused.take(address);
      throw error;
    } finally {
      release();
    }
  }

  app.post("/v1/events/gmail/:feeder", async (c) => {
    const address = addressOf(c);
    const spent = refused.peek(address);
    if (spent > 0) throw tooMany(spent);
    const configured = deps.config.feeders.find((f) => f.id === c.req.param("feeder"));
    const feeder = configured?.kind === "gmail" && configured.push_service_account !== undefined ? configured : null;
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    if (feeder === null || token === undefined) throw reject(feeder?.id ?? null, address);

    const budget = delivered.peek(feeder.id);
    if (budget > 0) {
      deps.feederCounters.count(feeder.id, "rate_limited");
      throw tooMany(budget);
    }
    if (!(await verified(feeder, token))) throw reject(feeder.id, address);
    await drainBody(c.req.raw, feeder.id, address);
    const retryAfter = delivered.take(feeder.id);
    if (retryAfter > 0) {
      deps.feederCounters.count(feeder.id, "rate_limited");
      throw tooMany(retryAfter);
    }
    addPending(deps.ops.db, gmailOwner(feeder.id), [GMAIL_PENDING_REF], deps.now());
    return c.body(null, 204);
  });
}
