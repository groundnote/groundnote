import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Caller } from "../auth/scope-check.js";
import type { McpDeps, ToolContext } from "./context.js";
import { createMcpServer, handleMcpRequest } from "./server.js";

/*
 * MCP sessions on `/mcp` (section 9, §17.6 V3c). Only a client that declares the capability `elicitation` in its
 * `initialize` gets one: `rule_attest` needs the client's capabilities and the person's answer, which reach a call only
 * through a server that lives across requests. Every other exchange stays stateless, as before V3c. A session lives in
 * memory, is bound to the grant that opened it and ends after ten minutes without a request.
 */

/** Idle end: ten minutes without a request (§17.6). */
export const SESSION_IDLE_MS = 10 * 60_000;

/**
 * Sessions of one grant. A person runs a few clients at once (several terminals of Claude Code); a client that restarts
 * opens a new session without closing the old one, so the oldest of the grant ends when a ninth opens, and a grant never
 * locks itself out for ten minutes.
 */
export const SESSIONS_PER_GRANT = 8;

/**
 * Sessions of the instance. Each holds one server with its tools (some hundred kilobytes), so 128 bound the memory to tens
 * of megabytes. Filling them takes sixteen grants, each one a person or agent the operator admitted; beyond the bound a
 * client is served stateless, so its tools still work and only `rule_attest` answers `human-confirmation-unavailable`.
 */
export const SESSIONS_TOTAL = 128;

/** Request signals one session keeps until a tool takes them; a call reads its own at once, so the oldest are stale. */
const SIGNALS_PER_SESSION = 128;

interface Session {
  readonly grantId: string;
  readonly server: McpServer;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly ctx: ToolContext;
  readonly signals: Map<RequestId, AbortSignal>;
  lastSeen: number;
  timer: NodeJS.Timeout | undefined;
}

/** What the SDK answers for a session it does not know; a client then initializes anew. Another grant's id gets the same. */
const NOT_FOUND = { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null } as const;

/** An `initialize` whose client declared `elicitation` (any form of it): the only request that opens a session. */
const OpensSession = z.object({
  method: z.literal("initialize"),
  params: z.object({ capabilities: z.object({ elicitation: z.object({}) }) }),
});

const RequestMessage = z.object({ id: z.union([z.string(), z.number()]), method: z.string() });

async function bodyOf(request: Request): Promise<unknown> {
  try {
    return JSON.parse(await request.clone().text()) as unknown;
  } catch {
    // Not JSON: the transport answers it with its own parse error.
    return undefined;
  }
}

function requestIds(body: unknown): RequestId[] {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages.flatMap((message) => {
    const parsed = RequestMessage.safeParse(message);
    return parsed.success ? [parsed.data.id] : [];
  });
}

export class McpSessions {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: McpDeps) {}

  /** `POST /mcp`: a request with a session id goes to that session; an `initialize` with `elicitation` opens one. */
  async post(caller: Caller, request: Request): Promise<Response> {
    const id = request.headers.get("mcp-session-id");
    const body = await bodyOf(request);
    if (id !== null) {
      const session = this.bound(id, caller);
      return session === undefined ? Response.json(NOT_FOUND, { status: 404 }) : this.serve(id, session, caller, request, body);
    }
    if (!OpensSession.safeParse(body).success) return handleMcpRequest(this.deps, caller, request);
    const opened = await this.open(caller);
    if (opened === undefined) {
      this.deps.log.warn("mcp-sessions-full", { grant: caller.grant.id, sessions: this.sessions.size });
      return handleMcpRequest(this.deps, caller, request);
    }
    const response = await this.serve(opened.id, opened.session, caller, request, body);
    if (!response.ok) this.end(opened.id);
    return response;
  }

  /** `DELETE /mcp` with a session id: the client ends its session. `undefined` without one (the route answers 405). */
  delete(caller: Caller, request: Request): Response | undefined {
    const id = request.headers.get("mcp-session-id");
    if (id === null) return undefined;
    if (this.bound(id, caller) === undefined) return Response.json(NOT_FOUND, { status: 404 });
    this.end(id);
    return new Response(null, { status: 200 });
  }

  /** The session of `id` if the caller's grant opened it; an unknown id and another grant's id are the same. */
  private bound(id: string, caller: Caller): Session | undefined {
    const session = this.sessions.get(id);
    return session?.grantId === caller.grant.id ? session : undefined;
  }

  private async open(caller: Caller): Promise<{ id: string; session: Session } | undefined> {
    const own = [...this.sessions.entries()].filter(([, s]) => s.grantId === caller.grant.id).sort(([, a], [, b]) => a.lastSeen - b.lastSeen);
    const oldest = own[0];
    if (own.length >= SESSIONS_PER_GRANT && oldest !== undefined) this.end(oldest[0]);
    if (this.sessions.size >= SESSIONS_TOTAL) return undefined;
    const id = randomUUID();
    const signals = new Map<RequestId, AbortSignal>();
    const ctx: ToolContext = {
      ...this.deps,
      caller,
      requestSignal: (requestId) => {
        const signal = signals.get(requestId);
        signals.delete(requestId);
        return signal;
      },
    };
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => id });
    const session: Session = { grantId: caller.grant.id, server: createMcpServer(ctx), transport, ctx, signals, lastSeen: 0, timer: undefined };
    this.sessions.set(id, session);
    await session.server.connect(transport);
    return { id, session };
  }

  /**
   * Answers on an event stream (no `enableJsonResponse`): the elicitation of `rule_attest` travels on the stream of the
   * call that asks it, and the client posts the answer as a request of its own; no `GET` stream is needed.
   */
  private async serve(id: string, session: Session, caller: Caller, request: Request, body: unknown): Promise<Response> {
    // The same grant authenticated anew: its rights and scopes as of this request, not as of `initialize`.
    session.ctx.caller = caller;
    this.touch(id, session);
    for (const requestId of requestIds(body)) {
      session.signals.set(requestId, request.signal);
      const stale = session.signals.keys().next();
      if (session.signals.size > SIGNALS_PER_SESSION && stale.done !== true) session.signals.delete(stale.value);
    }
    return session.transport.handleRequest(request);
  }

  private touch(id: string, session: Session): void {
    session.lastSeen = this.deps.now().getTime();
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      this.end(id);
    }, SESSION_IDLE_MS);
    session.timer.unref();
  }

  private end(id: string): void {
    const session = this.sessions.get(id);
    if (session === undefined) return;
    this.sessions.delete(id);
    clearTimeout(session.timer);
    void session.server.close();
  }
}
