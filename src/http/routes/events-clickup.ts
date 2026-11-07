import type { Context, Env, Hono } from "hono";
import type { Config } from "../../config/file.js";
import type { HandoffConnectorConfig } from "../../config/memory/index.js";
import type { ConnectorRuntime } from "../../contracts/connector.js";
import type { HandoffPort } from "../../contracts/ports.js";
import { clickupTaskState } from "../../connectors/clickup/handoff.js";
import { MIN_CLICKUP_SECRET, SIGNATURE, verifyClickupEvent } from "../../connectors/clickup/webhook.js";
import type { Logger } from "../../log.js";
import { ApiError, EventUnauthorized } from "../errors.js";
import { bytesToReserve, readWithin } from "../event-reads.js";
import { clientAddress, RateLimiter } from "../rate-limit.js";

/** A ClickUp event names one task; a few kB at most. */
export const CLICKUP_EVENT_MAX_BYTES = 64 * 1024;
const READ_TIMEOUT_MS = 10_000;

/** The path carries no credentials: the signature is the check (docs/memory.md §8), like the feeder events. */
export const CLICKUP_EVENT_PATH = /^\/v1\/events\/clickup\/[a-z][a-z0-9-]{1,39}$/;

export interface ClickupEventDeps {
  config: Pick<Config, "connectors" | "limits">;
  /** The value of a `GROUNDNOTE_CONNECTOR_` variable; undefined when unset. */
  secret(name: string): string | undefined;
  fetch: typeof globalThis.fetch;
  handoff: HandoffPort;
  now: () => Date;
  log: Logger;
}

function tooMany(retryAfter: number): ApiError {
  return new ApiError(429, "rate-limited", {}, { "retry-after": String(retryAfter), connection: "close" });
}

/**
 * `POST /v1/events/clickup/:connector`: the status feedback of a handoff target. After the signature
 * the task is read fresh from ClickUp, so an old, repeated or reordered event sets no stale state, and
 * nothing of the payload but the task id is used. An unknown connector and a bad signature spend the
 * address's refusals; only a proven event spends the connector's budget.
 */
export function registerClickupEvents<E extends Env>(app: Hono<E>, deps: ClickupEventDeps): void {
  const { limits } = deps.config;
  const delivered = new RateLimiter(limits.events_per_minute, deps.now);
  const refused = new RateLimiter(limits.event_rejections_per_minute, deps.now);
  const addressOf = (c: Context<E>): string => clientAddress({ env: c.env, header: (name) => c.req.header(name) }, limits.trusted_proxy);

  function refuse(address: string, error: ApiError): ApiError {
    refused.take(address);
    return error;
  }

  app.post("/v1/events/clickup/:connector", async (c) => {
    const address = addressOf(c);
    const waiting = refused.peek(address);
    if (waiting > 0) throw tooMany(waiting);
    const id = c.req.param("connector");
    const target = deps.config.connectors.find((each): each is HandoffConnectorConfig => each.kind === "handoff" && each.id === id && each.status_feedback);
    const secret = target?.webhook_secret_env === undefined ? undefined : deps.secret(target.webhook_secret_env);
    if (target === undefined || secret === undefined || secret.length < MIN_CLICKUP_SECRET) throw refuse(address, new ApiError(404, "not-found"));
    const signature = c.req.header("x-signature") ?? null;
    if (signature === null || !SIGNATURE.test(signature)) throw refuse(address, new EventUnauthorized());
    bytesToReserve(c.req.raw, CLICKUP_EVENT_MAX_BYTES);
    const body = await readWithin(c.req.raw, CLICKUP_EVENT_MAX_BYTES, READ_TIMEOUT_MS);
    let event: { task: string } | null;
    try {
      event = verifyClickupEvent(secret, signature, body);
    } catch {
      throw refuse(address, new EventUnauthorized());
    }
    const budget = delivered.take(target.id);
    if (budget > 0) throw tooMany(budget);
    if (event === null) return c.body(null, 204);
    const token = deps.secret(target.token_env);
    const runtime: ConnectorRuntime = { fetch: deps.fetch, now: deps.now, ...(token === undefined ? {} : { token }) };
    const state = await clickupTaskState(target, runtime, event.task);
    if (state === null) return c.body(null, 204);
    const at = deps.now().toISOString();
    await deps.handoff.statusChanged(target.scope, { system: "clickup", external_ref: event.task, change: { field: "status", value: state.status }, at });
    deps.log.info("clickup-event", { connector: target.id });
    return c.body(null, 204);
  });
}
