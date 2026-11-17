import { ErrorBody } from "../domain/schemas.js";
import type { DeadmanPing } from "./cli-backup-run.js";
import type { Credential } from "./cli-credentials.js";
import { CommandError, isRecord, type CommandIo, visible } from "./cli-io.js";
import { CLI_ROUTES, routeTarget, type RouteName, type RouteRequest } from "./cli-routes.js";

/**
 * HTTP client of the api and approval channels: one credential, `redirect: "error"`, routes only from
 * cli-routes.ts. Besides them only the dead-man ping of `backup nightly`, which carries no credential.
 */

export interface ApiRequest extends RouteRequest {
  body?: unknown;
  /** A multipart body instead of JSON; fetch sets its content type with the boundary. */
  form?: FormData;
}

export interface ApiReply {
  status: number;
  body: Record<string, unknown> | unknown[];
}

function headersOf(credential: Credential, json: boolean, withCredential: boolean): Record<string, string> {
  const headers: Record<string, string> = !withCredential
    ? {}
    : credential.kind === "bearer"
      ? { authorization: `Bearer ${credential.secret}` }
      : // The edge reads `cf-access-token`; a direct origin call verifies the assertion itself.
        { "cf-access-token": credential.secret, "cf-access-jwt-assertion": credential.secret };
  if (json) headers["content-type"] = "application/json";
  return headers;
}

function causeOf(error: unknown): string {
  if (!(error instanceof Error)) return "";
  const cause = error.cause instanceof Error ? error.cause.message : error.message;
  return cause === "" ? "" : ` (${cause})`;
}

/** Sends one request of the route table; a redirect fails instead of carrying the credential elsewhere. */
export async function send(io: CommandIo, credential: Credential, route: RouteName, request: ApiRequest = {}): Promise<Response> {
  const def = CLI_ROUTES[route];
  if (def.channel === "ops") throw new Error(`${route} is an ops route`);
  const url = `${credential.url}${routeTarget(route, request)}`;
  const json = request.body !== undefined;
  try {
    return await io.fetch(url, {
      method: def.method,
      headers: headersOf(credential, json, def.channel !== "public"),
      ...(json ? { body: JSON.stringify(request.body) } : request.form === undefined ? {} : { body: request.form }),
      redirect: "error",
    });
  } catch (error) {
    throw new CommandError("api-unreachable", `no answer from ${new URL(credential.url).origin}${causeOf(error)}`);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The form of every error code of the API (6.6); anything else in `error` is no code (S1 of the 4e-4 security review). */
const ERROR_CODE = /^[a-z][a-z0-9-]{1,63}$/;

/**
 * A non-2xx answer as `CommandError`: the server's error body, or `unexpected-response`. The code must have the form of
 * a code and the message is made visible (`visible`), so a host's text can neither move the cursor nor recolour the
 * operator's terminal when it is printed.
 */
export function failure(status: number, body: unknown): CommandError {
  const parsed = ErrorBody.safeParse(body);
  if (!parsed.success || !isRecord(body)) {
    return new CommandError("unexpected-response", `HTTP ${String(status)} without an error body`);
  }
  if (!ERROR_CODE.test(parsed.data.error)) return new CommandError("unexpected-response", `HTTP ${String(status)} with an error code out of form`);
  return new CommandError(parsed.data.error, visible(parsed.data.message ?? `HTTP ${String(status)}`), body, status);
}

/** One JSON call; 2xx with a JSON object or array, else `CommandError`. */
export async function callApi(io: CommandIo, credential: Credential, route: RouteName, request: ApiRequest = {}): Promise<ApiReply> {
  const response = await send(io, credential, route, request);
  const body = parseJson(await response.text());
  if (!response.ok) throw failure(response.status, body);
  if (!isRecord(body) && !Array.isArray(body)) throw new CommandError("unexpected-response", "the answer is not JSON");
  return { status: response.status, body };
}

/**
 * One `POST` of the signer tool to a holder over the direct path (16.14 4h): a JSON body, no credential and no other
 * header of the CLI, `redirect: "error"`, aborted after `timeoutMs` also while the answer is read. The caller bounds what
 * it reads of the answer.
 */
export function directPost(io: Pick<CommandIo, "fetch">, url: string, body: string, timeoutMs: number): Promise<Response> {
  return io.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * The dead-man ping of `backup nightly` (cli.md §5): one GET to the configured url with no credential
 * and no header of the CLI, `redirect: "error"`, aborted after `timeoutMs`. Resolves with the status.
 */
export function deadmanPing(io: Pick<CommandIo, "fetch">): DeadmanPing {
  return async (url, timeoutMs) => {
    const response = await io.fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return response.status;
  };
}
