import type { ServerResponse } from "node:http";

/**
 * Lifts the listener's idle timeout (D430) from the socket of this request and returns what arms it again with the
 * value it had. For the two routes that work long without traffic before their first byte, after the request is in, so
 * nothing in between waits for the client: `POST /v1/redactions` and `GET /v1/export/:scope`. Arm it before the
 * answer is written. Through `app.request`, which has no socket, both do nothing.
 */
export function liftIdleTimeout(env: unknown): () => void {
  const socket = (env as { outgoing?: ServerResponse } | undefined)?.outgoing?.socket;
  if (socket === null || socket === undefined) return () => undefined;
  const idle = socket.timeout ?? 0;
  socket.setTimeout(0);
  return () => {
    if (!socket.destroyed) socket.setTimeout(idle);
  };
}
