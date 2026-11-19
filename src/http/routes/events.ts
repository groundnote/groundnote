import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Context, Env, Hono } from "hono";
import { z } from "zod";
import { EVENT_BODY_MAX_BYTES, type Config } from "../../config/file.js";
import type { FeederSecrets, GraphFeederConfig } from "../../config/feeders.js";
import type { Db } from "../../db/connection.js";
import { chatsJob, lifecycleJob, mailJob, recordGraphNotifications, recordJamieDelivery, subscriptionById, type FeederCounters, type LifecycleEvent, type NotifiedJob, type SubscriptionRow } from "../../feeders/ops-tables.js";
import type { Logger } from "../../log.js";
import { ApiError, EventUnauthorized } from "../errors.js";
import { bytesToReserve, EventReads, readWithin } from "../event-reads.js";
import { clientAddress, RateLimiter } from "../rate-limit.js";

/**
 * Provider events (docs/feeders.md §8): no grant, the provider's own check. Nothing of a payload is
 * stored, logged or hashed except the two values of the job's locator.
 */

export const EVENTS_BODY_LIMIT = EVENT_BODY_MAX_BYTES;
/** Tolerance of Jamie's documented examples. */
const SIGNATURE_TOLERANCE_S = 300;
const SIGNATURE = /^t=(\d{1,12}),v0=([0-9a-f]{64})$/;

/** The event paths: they carry no credentials, each route checks its provider's own proof. Notion and Gmail: package `sources`. */
export const EVENT_PATH = /^\/v1\/events\/(?:jamie\/[^/]+|graph\/[^/]+(?:\/lifecycle)?|notion\/[^/]+|gmail\/[^/]+)$/;

const JamieDelivery = z.object({
  data: z.object({
    startTime: z.iso.datetime({ offset: true }),
    user: z.object({ id: z.string().min(1).max(200) }),
  }),
});

const GRAPH_BODY_LIMIT = 256 * 1024;
const VALIDATION_TOKEN_MAX_BYTES = 1024;
/** §8.2 step 5: what may become a path segment, before `encodeURIComponent`. */
const GRAPH_MESSAGE_ID = /^[A-Za-z0-9_=+/-]{1,1024}$/;

/**
 * Only what §8.2 reads: `resource` is not even named, so it cannot be used. Every check of an item
 * is a counter of its own, so a missing field fails that item and not the batch.
 */
const GraphItem = z.object({
  subscriptionId: z.string().nullish(),
  clientState: z.string().nullish(),
  tenantId: z.string().nullish(),
  lifecycleEvent: z.string().nullish(),
  resourceData: z.object({ id: z.string().nullish() }).nullish(),
});
type GraphItem = z.infer<typeof GraphItem>;
const GraphBatch = z.object({ value: z.array(GraphItem).min(1).max(1000) });

const LIFECYCLE_EVENTS: readonly string[] = ["reauthorizationRequired", "subscriptionRemoved", "missed"] satisfies LifecycleEvent[];

export interface EventDeps {
  config: Config;
  feederSecrets: FeederSecrets;
  feederCounters: FeederCounters;
  ops: { db: Db };
  now: () => Date;
  log: Logger;
}

function signatureMatches(secret: string, t: string, hex: string, raw: Buffer): boolean {
  const expected = createHmac("sha256", secret).update(`${t}.`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(hex, "hex"));
}

function parseBody<T>(raw: Buffer, schema: z.ZodType<T>): T | null {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** Constant time over digests, so neither the content nor the length of the secret shows. */
function clientStateMatches(expected: string, given: string | null | undefined): boolean {
  const digest = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();
  return timingSafeEqual(digest(expected), digest(given ?? "")) && given !== undefined && given !== null;
}

function asLifecycleEvent(value: string | null | undefined): LifecycleEvent | null {
  return value !== undefined && value !== null && LIFECYCLE_EVENTS.includes(value) ? (value as LifecycleEvent) : null;
}

function tooMany(retryAfter: number): ApiError {
  return new ApiError(429, "rate-limited", {}, { "retry-after": String(retryAfter), connection: "close" });
}

export function registerEvents<E extends Env>(app: Hono<E>, deps: EventDeps): void {
  const { limits } = deps.config;
  const delivered = new RateLimiter(limits.events_per_minute, deps.now);
  const refused = new RateLimiter(limits.event_rejections_per_minute, deps.now);
  const validations = new RateLimiter(limits.event_validations_per_minute, deps.now);
  const reads = new EventReads(limits);

  const addressOf = (c: Context<E>): string => clientAddress({ env: c.env, header: (name) => c.req.header(name) }, limits.trusted_proxy);

  /** §8: an address that spent its refusals is told so before anything else, known feeder or not. */
  function checkAddress(address: string): void {
    const retryAfter = refused.peek(address);
    if (retryAfter > 0) throw tooMany(retryAfter);
  }

  /** §8: known or not can be told, so asking is a refusal like any other. */
  function unknownFeeder(address: string): ApiError {
    refused.take(address);
    return new ApiError(404, "not-found");
  }

  /** §8: only a verified delivery spends this budget, so here the check, and {@link spendDelivery} once it is proven. */
  function checkDeliveryBudget(feeder: string): void {
    const retryAfter = delivered.peek(feeder);
    if (retryAfter === 0) return;
    deps.feederCounters.count(feeder, "rate_limited");
    throw tooMany(retryAfter);
  }

  function spendDelivery(feeder: string): void {
    const retryAfter = delivered.take(feeder);
    if (retryAfter === 0) return;
    deps.feederCounters.count(feeder, "rate_limited");
    throw tooMany(retryAfter);
  }

  /** §8.2 step 2: proves nothing, so it spends neither what proven deliveries need nor the address's refusals. */
  function spendValidation(feeder: string, address: string): void {
    const retryAfter = validations.take(address);
    if (retryAfter === 0) return;
    deps.feederCounters.count(feeder, "validations_limited");
    throw tooMany(retryAfter);
  }

  /** §8: under the bound of {@link EventReads}, and a read that fails counts against its address. */
  async function readBody(request: Request, feeder: string, limit: number, address: string): Promise<Buffer> {
    let reserve: number;
    try {
      reserve = bytesToReserve(request, limit);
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
      return await readWithin(request, reserve, limits.event_read_timeout_ms);
    } catch (error) {
      refused.take(address);
      throw error;
    } finally {
      release();
    }
  }

  const reject = (feeder: string, address: string): EventUnauthorized => {
    deps.feederCounters.count(feeder, "signature_rejected");
    refused.take(address);
    return new EventUnauthorized();
  };

  // §8.1, in this order: nothing of the body is read before the signature header passed.
  app.post("/v1/events/jamie/:feeder", async (c) => {
    const address = addressOf(c);
    checkAddress(address);
    const feeder = deps.config.feeders.find((f) => f.id === c.req.param("feeder"));
    if (feeder?.kind !== "jamie") throw unknownFeeder(address);

    const signature = SIGNATURE.exec(c.req.header("x-jamie-signature") ?? "");
    const [t, v0] = [signature?.[1], signature?.[2]];
    if (t === undefined || v0 === undefined) throw reject(feeder.id, address);
    if (Math.abs(deps.now().getTime() / 1000 - Number(t)) > SIGNATURE_TOLERANCE_S) throw reject(feeder.id, address);
    checkDeliveryBudget(feeder.id);

    const raw = await readBody(c.req.raw, feeder.id, EVENTS_BODY_LIMIT, address);
    const secrets = deps.feederSecrets.get(feeder.id);
    if (secrets?.kind !== "jamie") throw new Error("configured feeder has no secrets");
    if (!signatureMatches(secrets.webhookSecret, t, v0, raw)) throw reject(feeder.id, address);
    spendDelivery(feeder.id);

    if (c.req.header("jamie-event") !== "meeting.completed") {
      deps.feederCounters.count(feeder.id, "event_ignored");
      return c.json({ accepted: true }, 202);
    }
    const parsed = parseBody(raw, JamieDelivery);
    if (parsed === null) {
      // A retry cannot help, and the catch-up of §12 finds the meeting.
      deps.feederCounters.count(feeder.id, "payload_invalid");
      return c.json({ accepted: true }, 202);
    }
    // `jamie-delivery` is outside the HMAC: whoever replays a signed request could name a new job with it.
    recordJamieDelivery(deps.ops.db, feeder.id, `signed:${t},${v0}`, { start_time: parsed.data.startTime, user_id: parsed.data.user.id }, deps.now());
    return c.json({ accepted: true }, 202);
  });

  /** §8.2 step 4, after `clientState`; a failed check is a counter and no effect, never a 4xx. */
  function storedSubscription(feeder: GraphFeederConfig, item: GraphItem): SubscriptionRow | null {
    if (item.tenantId?.toLowerCase() !== feeder.tenant_id.toLowerCase()) {
      deps.feederCounters.count(feeder.id, "tenant_rejected");
      return null;
    }
    const row = typeof item.subscriptionId === "string" ? subscriptionById(deps.ops.db, feeder.id, item.subscriptionId) : undefined;
    if (row === undefined) deps.feederCounters.count(feeder.id, "unknown_subscription");
    return row ?? null;
  }

  /** §8.2 step 5: mailbox and folder come from the stored row, and `resource` was never parsed. */
  function changeJob(feeder: GraphFeederConfig, row: SubscriptionRow, item: GraphItem): NotifiedJob | null {
    if (row.folder === "chats") return chatsJob(row.mailbox);
    const id = item.resourceData?.id;
    if (typeof id !== "string" || !GRAPH_MESSAGE_ID.test(id)) {
      deps.feederCounters.count(feeder.id, "id_rejected");
      return null;
    }
    return mailJob(row.mailbox, id, row.folder);
  }

  function lifecycleJobOf(feeder: GraphFeederConfig, row: SubscriptionRow, item: GraphItem): NotifiedJob | null {
    const event = asLifecycleEvent(item.lifecycleEvent);
    if (event === null) {
      deps.feederCounters.count(feeder.id, "event_ignored");
      return null;
    }
    return lifecycleJob(row.subscription_id, event);
  }

  const graphRoute = (jobOf: (feeder: GraphFeederConfig, row: SubscriptionRow, item: GraphItem) => NotifiedJob | null) => async (c: Context<E>): Promise<Response> => {
    const address = addressOf(c);
    checkAddress(address);
    const feeder = deps.config.feeders.find((f) => f.id === c.req.param("feeder"));
    if (feeder?.kind !== "graph") throw unknownFeeder(address);

    const token = c.req.query("validationToken");
    if (token !== undefined) {
      if (Buffer.byteLength(token, "utf8") > VALIDATION_TOKEN_MAX_BYTES) {
        refused.take(address);
        throw new ApiError(400, "validation-failed");
      }
      spendValidation(feeder.id, address);
      return c.text(token, 200, { "x-content-type-options": "nosniff" });
    }

    checkDeliveryBudget(feeder.id);
    const batch = parseBody(await readBody(c.req.raw, feeder.id, GRAPH_BODY_LIMIT, address), GraphBatch);
    if (batch === null) {
      deps.feederCounters.count(feeder.id, "payload_invalid");
      refused.take(address);
      return c.json({ accepted: true }, 202);
    }
    const secrets = deps.feederSecrets.get(feeder.id);
    if (secrets?.kind !== "graph") throw new Error("configured feeder has no secrets");
    const authentic = batch.value.filter((item) => {
      if (clientStateMatches(secrets.clientState, item.clientState)) return true;
      deps.feederCounters.count(feeder.id, "client_state_rejected");
      return false;
    });
    if (authentic.length === 0) {
      // Any Microsoft tenant can aim a subscription here, from the addresses real batches come from: a refusal on the address's budget would stop those.
      deps.feederCounters.count(feeder.id, "client_state_batch_rejected");
      return c.json({ accepted: true }, 202);
    }
    const jobs = authentic.flatMap((item) => {
      const row = storedSubscription(feeder, item);
      const job = row === null ? null : jobOf(feeder, row, item);
      return job === null ? [] : [job];
    });
    spendDelivery(feeder.id);
    if (jobs.length === 0) return c.json({ accepted: true }, 202);
    try {
      recordGraphNotifications(deps.ops.db, feeder.id, jobs, deps.now());
    } catch (error) {
      // §8.2 step 6: a 503 makes Graph send it again, so the notification is not lost.
      deps.log.error("event-not-queued", { feeder: feeder.id, name: error instanceof Error ? error.name : typeof error });
      throw new ApiError(503, "internal");
    }
    return c.json({ accepted: true }, 202);
  };

  app.post("/v1/events/graph/:feeder", graphRoute(changeJob));
  app.post("/v1/events/graph/:feeder/lifecycle", graphRoute(lifecycleJobOf));
}
