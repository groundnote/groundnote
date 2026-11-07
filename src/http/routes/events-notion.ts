import type { Context, Env, Hono } from "hono";
import type { Config } from "../../config/file.js";
import { connectorOwner } from "../../connectors/runtime/ingest.js";
import { addPending, cursorOf, setCursorOf } from "../../connectors/runtime/state.js";
import type { IngestConnector } from "../../contracts/connector.js";
import type { Db } from "../../db/connection.js";
import type { Logger } from "../../log.js";
import { ApiError, EventUnauthorized } from "../errors.js";
import { bytesToReserve, EventReads, readWithin } from "../event-reads.js";
import { clientAddress, RateLimiter } from "../rate-limit.js";

/**
 * Notion webhooks of an `ingest` connector (docs/memory.md §7): no grant, the signature
 * `X-Notion-Signature` over the raw body is the proof, checked by the connector's `verifyEvent`. An event
 * yields page ids only, queued for the runtime, which reads each page fresh; nothing of a payload is
 * stored or logged. Webhooks only speed things up: the reconciliation finds what one lost.
 */

/** Notion's events name ids and types, a few hundred bytes. */
export const NOTION_EVENT_BODY_LIMIT = 64 * 1024;
/** One delivery queues at most this many refs; Notion aggregates, so more is no event of a page. */
const MAX_REFS = 50;
const REF = /^(?:data_source:|database:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const VERIFICATION_STREAM = "webhook-verification";

export interface NotionEventDeps {
  config: Config;
  ops: { db: Db };
  /** The notion ingest connectors by id, built by the integration with their webhook secret. */
  connectors: ReadonlyMap<string, IngestConnector>;
  env: Readonly<Record<string, string | undefined>>;
  now: () => Date;
  log: Logger;
}

function tooMany(retryAfter: number): ApiError {
  return new ApiError(429, "rate-limited", {}, { "retry-after": String(retryAfter), connection: "close" });
}

/** Notion's one-time request when a subscription is created: a body with only `verification_token`, unsigned. */
function verificationToken(raw: Buffer): string | null {
  try {
    const body = JSON.parse(raw.toString("utf8")) as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const keys = Object.keys(body);
    const token = (body as { verification_token?: unknown }).verification_token;
    return keys.length === 1 && typeof token === "string" && /^[A-Za-z0-9_-]{16,200}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function registerNotionEvents<E extends Env>(app: Hono<E>, deps: NotionEventDeps): void {
  const { limits } = deps.config;
  const refused = new RateLimiter(limits.event_rejections_per_minute, deps.now);
  const delivered = new RateLimiter(limits.events_per_minute, deps.now);
  /** The bound of docs/feeders.md §8 on reads before any proof, for this route as for the feeders' own. */
  const reads = new EventReads(limits);
  const addressOf = (c: Context<E>): string => clientAddress({ env: c.env, header: (name) => c.req.header(name) }, limits.trusted_proxy);

  app.post("/v1/events/notion/:connector", async (c) => {
    const address = addressOf(c);
    const waiting = refused.peek(address);
    if (waiting > 0) throw tooMany(waiting);
    const id = c.req.param("connector");
    const config = deps.config.connectors.find((x) => x.id === id && x.kind === "ingest");
    const connector = deps.connectors.get(id);
    if (config?.kind !== "ingest" || connector?.verifyEvent === undefined) {
      refused.take(address);
      throw new ApiError(404, "not-found");
    }
    const retry = delivered.peek(id);
    if (retry > 0) throw tooMany(retry);
    let reserve: number;
    try {
      reserve = bytesToReserve(c.req.raw, NOTION_EVENT_BODY_LIMIT);
    } catch (error) {
      refused.take(address);
      throw error;
    }
    const release = reads.admit(`connector:${id}`, address, reserve);
    if (typeof release === "string") throw tooMany(reads.retryAfterS);
    let raw: Buffer;
    try {
      raw = await readWithin(c.req.raw, reserve, limits.event_read_timeout_ms);
    } catch (error) {
      refused.take(address);
      throw error;
    } finally {
      release();
    }
    const secretSet = config.webhook_secret_env !== undefined && (deps.env[config.webhook_secret_env] ?? "") !== "";
    if (c.req.header("x-notion-signature") === undefined && !secretSet) {
      // Only before a secret is set: afterwards nobody may replace what the operator pasted into Notion.
      const token = verificationToken(raw);
      if (token === null) {
        refused.take(address);
        throw new EventUnauthorized();
      }
      // The first token only: a later unsigned body cannot replace it. Should a stranger have come first,
      // Notion refuses the token, and the operator deletes the row and asks Notion to send it again.
      if (cursorOf(deps.ops.db, connectorOwner(id), VERIFICATION_STREAM) === null) {
        setCursorOf(deps.ops.db, connectorOwner(id), VERIFICATION_STREAM, token, deps.now());
        deps.log.info("notion-verification-received", { connector: id });
      } else {
        refused.take(address);
      }
      return c.json({ accepted: true }, 200);
    }
    let refs: string[];
    try {
      refs = await connector.verifyEvent({ headers: c.req.raw.headers, body: raw });
    } catch {
      refused.take(address);
      throw new EventUnauthorized();
    }
    delivered.take(id);
    const wanted = [...new Set(refs.map((ref) => ref.toLowerCase()).filter((ref) => REF.test(ref)))].slice(0, MAX_REFS);
    addPending(deps.ops.db, connectorOwner(id), wanted, deps.now());
    return c.json({ accepted: true }, 202);
  });
}
