import { authHeaders, send, type FuzzApp, type Sent } from "./support.js";

let counter = 0;
export const uniqueMailId = (): string => `mail:<limit-${String(++counter)}@example.org>`;
export const uniqueJamieId = (): string => `jamie:limit-${String(++counter)}`;

/** POST /v1/sources with the fuzz app's bearer: a string is sent as it is, anything else as JSON. */
export const postSource = (f: FuzzApp, payload: unknown, extra: Record<string, string> = {}): Promise<Sent> =>
  send(f.app, "/v1/sources", { method: "POST", headers: authHeaders(f.token, extra), body: typeof payload === "string" ? payload : JSON.stringify(payload) });
