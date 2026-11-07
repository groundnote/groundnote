/**
 * What both provider clients share (docs/feeders.md §12): refused redirects and a size limit on an
 * answer are the callers' duty, reading it safely is here. No URL, no key, no clock.
 */

export const TIMEOUT_MS = 30_000;
export const MAX_ANSWER_BYTES = 50 * 1024 * 1024;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** When to try again, as the provider said it: a Unix timestamp or seconds from now. */
export type RetryHint = { atS: number } | { afterS: number } | null;

export type ProviderFailure =
  /** Transport error, 5xx or any other answer without a documented meaning: never read as deleted. */
  | { ok: false; kind: "unreachable"; code: string }
  | { ok: false; kind: "rate-limited"; retry: RetryHint }
  | { ok: false; kind: "auth-failed" }
  /** A 2xx whose body does not fit the schema. */
  | { ok: false; kind: "invalid" };

/** What real `fetch` rejects with: network failure or refused redirect (`TypeError`), timeout or abort (`DOMException`). */
export function isTransportError(error: unknown): boolean {
  return error instanceof TypeError || error instanceof DOMException;
}

export function digits(value: string | null): number | null {
  return value !== null && /^\d{1,13}$/.test(value.trim()) ? Number(value.trim()) : null;
}

/** The body as text, or null past the limit; the rest of the stream is cancelled, not read. */
export async function readLimited(response: Response): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
