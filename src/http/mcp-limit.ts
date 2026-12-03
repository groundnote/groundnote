import { MAX_BATCH_SIZE } from "@modelcontextprotocol/sdk/server/requestBody.js";
import { RateLimiter } from "./rate-limit.js";

/** Without these a client has no tools at all, so they stay out of the call budget (P1). */
const FREE_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

/** The largest batch the transport takes; a longer one is refused without counting its entries. */
const MAX_BATCH_ENTRIES = MAX_BATCH_SIZE;
/** A batch shares one event-loop turn, so its proposals must stay a small part of the `propose_rule` bucket. */
const MAX_PROPOSALS_PER_POST = 10;
/** A stored source parses, checks and writes up to 256 KiB of one body, so a POST holds as few of them as proposals. */
const MAX_SOURCES_PER_POST = 10;
/** Waiting does not help a body refused for its shape, so the client gets a full window to change it. */
const SHAPE_RETRY_S = 60;

const STARTS_AS_BATCH = /^[ \t\r\n]*\[/u;

/** `method` is null for an entry without one (a response, junk), which counts and is never free. */
interface Message {
  method: string | null;
  proposes: boolean;
  stores: boolean;
}

const JUNK: Message = { method: null, proposes: false, stores: false };

/** Plain checks: these run per entry of a batch, and a refused schema builds an error for each. */
function messageOf(item: unknown): Message {
  if (typeof item !== "object" || item === null) return JUNK;
  const { method, params } = item as { method?: unknown; params?: unknown };
  if (typeof method !== "string") return JUNK;
  const tool = typeof params === "object" && params !== null ? (params as { name?: unknown }).name : undefined;
  return { method, proposes: method === "tools/call" && tool === "propose_rule", stores: method === "tools/call" && tool === "source_store" };
}

/** Null over `MAX_BATCH_ENTRIES`: the entries stay untouched. */
function messagesOf(body: string): Message[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [JUNK];
  }
  if (!Array.isArray(parsed)) return [messageOf(parsed)];
  if (parsed.length > MAX_BATCH_ENTRIES) return null;
  return parsed.length === 0 ? [JUNK] : parsed.map(messageOf);
}

function isFree(message: Message | undefined): boolean {
  const method = message?.method ?? null;
  return method !== null && (FREE_METHODS.has(method) || method.startsWith("notifications/"));
}

/** Which limit refused a POST: the bucket that ran out, or the shape of the batch. */
export type McpBucket = "calls" | "batch" | "free" | "proposals" | "batch-size" | "batch-proposals" | "batch-sources";

export interface McpRefusal {
  bucket: McpBucket;
  /** Whole seconds until a retry can pass. */
  retryAfter: number;
}

/**
 * The limit of `POST /mcp` (architecture §15.4a, D131), per grant: a client-chosen key would be an
 * invented budget. A single handshake or list message draws on its own bucket of twice the size, so
 * calls cannot starve the handshake and the handshake is still bounded. Everything else takes a
 * token per message, or one POST would buy a hundred calls; a batch never counts as free. Each
 * `propose_rule` also takes one from `proposalProbes`, which it shares with `POST /v1/proposals`, and is
 * refused while `quoteRefusals`, filled by failed quote checks on both channels, is empty.
 * A batch takes its first token before the parse, and a single message is not parsed while both buckets
 * are empty. With calls spent and free tokens left it is parsed to learn its method, unpaid: charging
 * the free bucket first would let refused calls starve the handshake.
 */
export class McpLimiter {
  private readonly calls: RateLimiter;
  private readonly free: RateLimiter;

  constructor(
    limits: { grant_requests_per_minute: number },
    private readonly proposalProbes: RateLimiter,
    private readonly quoteRefusals: RateLimiter,
    now: () => Date,
  ) {
    this.calls = new RateLimiter(limits.grant_requests_per_minute, now);
    this.free = new RateLimiter(2 * limits.grant_requests_per_minute, now);
  }

  /** Null when allowed. Unparsable bodies pay one. */
  take(grantId: string, body: string): McpRefusal | null {
    const batch = STARTS_AS_BATCH.test(body);
    if (batch) {
      const waited = this.calls.take(grantId);
      if (waited > 0) return { bucket: "calls", retryAfter: waited };
    } else {
      const waited = Math.min(this.calls.peek(grantId), this.free.peek(grantId));
      if (waited > 0) return { bucket: "calls", retryAfter: waited };
    }
    const messages = messagesOf(body);
    if (messages === null) return { bucket: "batch-size", retryAfter: SHAPE_RETRY_S };
    if (messages.filter((m) => m.proposes).length > MAX_PROPOSALS_PER_POST) return { bucket: "batch-proposals", retryAfter: SHAPE_RETRY_S };
    if (messages.filter((m) => m.stores).length > MAX_SOURCES_PER_POST) return { bucket: "batch-sources", retryAfter: SHAPE_RETRY_S };
    if (!batch && isFree(messages[0])) {
      const waited = this.free.take(grantId);
      return waited > 0 ? { bucket: "free", retryAfter: waited } : null;
    }
    return this.charge(grantId, messages, batch);
  }

  /** `paid`: the first message of a batch took its call token before the parse. */
  private charge(grantId: string, messages: readonly Message[], paid: boolean): McpRefusal | null {
    for (const [i, message] of messages.entries()) {
      const waited = paid && i === 0 ? 0 : this.calls.take(grantId);
      if (waited > 0) return { bucket: messages.length > 1 ? "batch" : "calls", retryAfter: waited };
      const probes = message.proposes ? this.quoteRefusals.peek(grantId) || this.proposalProbes.take(grantId) : 0;
      if (probes > 0) return { bucket: "proposals", retryAfter: probes };
    }
    return null;
  }
}
