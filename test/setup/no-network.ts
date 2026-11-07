import { afterEach } from "vitest";

/**
 * Tests never reach the network (docs/search/stages-b-c.md §12): `fetch` to anything but loopback
 * fails the call and, in case the code under test swallows the error, the test afterwards.
 */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const realFetch = globalThis.fetch;
const blocked: string[] = [];

function urlOf(input: Parameters<typeof fetch>[0]): URL {
  return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
}

export function guardedFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const url = urlOf(input);
  if (LOOPBACK.has(url.hostname)) return realFetch(input, init);
  blocked.push(url.host);
  return Promise.reject(new Error(`network access in tests: ${url.host}`));
}

/** Hosts blocked since the last call; for the self-test, which expects a blocked call. */
export function takeBlocked(): string[] {
  return blocked.splice(0);
}

globalThis.fetch = guardedFetch;

afterEach(() => {
  if (blocked.length === 0) return;
  const hosts = takeBlocked().join(", ");
  throw new Error(`test tried to reach the network: ${hosts}`);
});
