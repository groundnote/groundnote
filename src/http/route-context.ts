import type { Caller } from "../auth/scope-check.js";

// What a route reads beside its own module: the caller and the body limits. The module imports no route and not
// `app.ts`, so `app.ts` loads every route without a route loading `app.ts` back, and a constant a route derives from
// another route's, such as `OPERATIONS_PATH` from `SEALED_PATH`, never depends on the order modules load in.

export const BODY_LIMIT = 256 * 1024;
export const SOURCES_BODY_LIMIT = 10 * 1024 * 1024;

/** The caller set by the auth middleware; a route outside a channel asking for it is a bug. */
export function callerOf(c: { get(key: "caller"): Caller | undefined }): Caller {
  const caller = c.get("caller");
  if (caller === undefined) throw new Error("route has no channel");
  return caller;
}
