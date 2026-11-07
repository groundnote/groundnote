import type { ConnectorRuntime } from "../../contracts/connector.js";

/** ClickUp API v2; the only host this connector calls. */
export const CLICKUP_API = "https://api.clickup.com/api/v2";
/** A task or list answer is a few kB; anything larger is refused unread. */
export const MAX_ANSWER_BYTES = 512 * 1024;
export const REQUEST_TIMEOUT_MS = 15_000;

/** A failed call: method, path pattern and status only, never a token, a body or a task name. */
export class ClickupError extends Error {
  constructor(
    readonly reason: "http" | "network" | "invalid" | "list-lock",
    readonly status: number | null = null,
  ) {
    super(`clickup ${reason}${status === null ? "" : ` ${String(status)}`}`);
    this.name = "ClickupError";
  }
}

async function readLimited(res: Response): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    await res.body?.cancel();
    throw new ClickupError("invalid", res.status);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > MAX_ANSWER_BYTES) throw new ClickupError("invalid", res.status);
  return text;
}

/** One JSON call with the token as `Authorization`, the way ClickUp takes a personal token. */
export async function clickupCall(runtime: ConnectorRuntime, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  if (runtime.token === undefined) throw new ClickupError("http", 401);
  let res: Response;
  try {
    res = await runtime.fetch(`${CLICKUP_API}${path}`, {
      method,
      headers: { Authorization: runtime.token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new ClickupError("network");
  }
  const text = await readLimited(res);
  if (!res.ok) throw new ClickupError("http", res.status);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ClickupError("invalid", res.status);
  }
}
