import type { FetchLike } from "../../src/feeders/provider-http.js";
import { json, recording } from "./feeders.js";

export const CLIENT_SECRET = "client-secret-never-in-a-log-0001";
export const CLIENT_STATE = "client-state-value-0123456789012345";
export const ACCESS_TOKEN = "graph-access-token-never-in-a-log";
export const TENANT = "00000000-0000-4000-8000-000000000001";
export const MAILBOX = "post@example.org";
export const MESSAGE_ID = "AAMkAGraphMessage-one=";
export const GRAPH_ENV = { GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_SECRET: CLIENT_SECRET, GROUNDNOTE_FEEDER_GRAPH_ONE_CLIENT_STATE: CLIENT_STATE };

const ALLOWED_ORIGINS = ["https://graph.microsoft.com", "https://login.microsoftonline.com"];
export const GRAPH = "https://graph.microsoft.com/v1.0";

export function graphFeeder(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "graph-one",
    kind: "graph",
    tenant_id: TENANT,
    client_id: "00000000-0000-4000-8000-000000000002",
    mailboxes: [{ address: MAILBOX, scope: "acme", folders: ["inbox"] }],
    ...changes,
  };
}

export interface GraphCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

export type GraphAnswerFn = (call: GraphCall) => Response | Promise<Response>;

export interface FakeGraph {
  fetch: FetchLike;
  /** Every request that reached a known route. */
  calls: GraphCall[];
  /** Every request the fake refused: an unknown URL or a foreign origin. */
  refused: string[];
  /** Answers `method path`; the path is matched exactly, without the query, after `/v1.0`. */
  on(method: string, path: string, answer: GraphAnswerFn): void;
  /** Calls whose path (without the query, after `/v1.0`) is this one. */
  to(method: string, path: string): GraphCall[];
}

const TOKEN_PATH = "/00000000-0000-4000-8000-000000000001/oauth2/v2.0/token";

/**
 * Knows only what a test put on it, plus the token route, and throws on anything else, so no real
 * service is ever called. A refused request stays in `refused`, because the worker turns a throw
 * into a job that backs off.
 */
export function fakeGraph(): FakeGraph {
  const routes = new Map<string, GraphAnswerFn>();
  const calls: GraphCall[] = [];
  const refused: string[] = [];
  const keyOf = (method: string, path: string): string => `${method} ${path}`;
  const pathOf = (url: URL): string => (url.origin === "https://login.microsoftonline.com" ? url.pathname : url.pathname.replace(/^\/v1\.0/, ""));
  routes.set(keyOf("POST", TOKEN_PATH), () => json(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600 })));
  return {
    calls,
    refused,
    on: (method, path, answer) => {
      routes.set(keyOf(method, path), answer);
    },
    to: (method, path) => calls.filter((call) => call.method === method && pathOf(new URL(call.url)) === path),
    fetch: (input, init) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      const answer = routes.get(keyOf(method, pathOf(url)));
      if (!ALLOWED_ORIGINS.includes(url.origin) || answer === undefined) {
        refused.push(`${method} ${input}`);
        throw new Error(`unknown URL ${url.origin}${url.pathname}`);
      }
      const call: GraphCall = { method, url: input, headers: { ...(init.headers as Record<string, string>) }, body: typeof init.body === "string" ? init.body : null };
      calls.push(call);
      return Promise.resolve(answer(call));
    },
  };
}

export const mailPath = (id: string = MESSAGE_ID, mailbox: string = MAILBOX): string => `/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(id)}`;

/** The recorded mail with `changes` applied. */
export function mailAnswer(changes: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...(JSON.parse(recording("graph-mail.json")) as object), ...changes });
}

/** A subscription answer from Graph. */
export function subscriptionAnswer(id: string, expires: Date): string {
  return JSON.stringify({ id, expirationDateTime: expires.toISOString() });
}
