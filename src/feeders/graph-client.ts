import { constants, createHash, randomUUID, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { digits, isTransportError, parseJson, readLimited, TIMEOUT_MS, type FetchLike, type ProviderFailure } from "./provider-http.js";

/**
 * The only module that calls Microsoft Graph (docs/feeders.md §2.2, §10). The fetch and the clock are
 * injected; no config object. Every URL is built here from `encodeURIComponent`ed parts, a paging link
 * is followed only inside {@link GRAPH_ROOT}, redirects are refused. A client secret, a signed assertion
 * or a refresh token goes into the token request and the access token into one header: failures carry a
 * code, never a URL, a body or a token. The token requests of all three ways (docs/m365.md) live here, so
 * `login.microsoftonline.com` stays in this file (AT9).
 */

const GRAPH_ROOT = "https://graph.microsoft.com/v1.0/";
const LOGIN_ROOT = "https://login.microsoftonline.com/";
const TOKEN_SCOPE = "https://graph.microsoft.com/.default";
/** A token is dropped this long before Microsoft would refuse it (§4). */
const TOKEN_MARGIN_S = 60;
/** Far above any real paging; a provider that keeps sending new links cannot page for ever. */
const MAX_PAGES = 1000;
/** Most messages one catch-up reads (§10.1). */
export const CATCH_UP_LIMIT = 5000;

const IMMUTABLE_ID = 'IdType="ImmutableId"';
const MAIL_PREFER = `outlook.body-content-type="text", ${IMMUTABLE_ID}`;
const MAIL_SELECT = "id,internetMessageId,subject,from,sentDateTime,receivedDateTime,isDraft,hasAttachments,body,internetMessageHeaders";
/** `contentBytes` is never asked for and never read (D127). */
const ATTACHMENT_SELECT = "id,name,contentType,size,isInline";

const GraphDate = z.iso.datetime({ offset: true });

const EmailAddress = z.object({ name: z.string().nullish(), address: z.string().nullish() });

export const GraphMail = z.object({
  id: z.string().min(1),
  internetMessageId: z.string().nullish(),
  subject: z.string().nullish(),
  from: z.object({ emailAddress: EmailAddress.nullish() }).nullish(),
  sentDateTime: GraphDate.nullish(),
  receivedDateTime: GraphDate.nullish(),
  isDraft: z.boolean(),
  hasAttachments: z.boolean(),
  body: z.object({ contentType: z.string().nullish(), content: z.string().nullish() }).nullish(),
  internetMessageHeaders: z.array(z.object({ name: z.string(), value: z.string() })).nullish(),
});
export type GraphMail = z.infer<typeof GraphMail>;

export const GraphAttachment = z.object({
  id: z.string().min(1),
  name: z.string().nullish(),
  contentType: z.string().nullish(),
  size: z.number().int().nonnegative().nullish(),
});
export type GraphAttachment = z.infer<typeof GraphAttachment>;

const MessageRef = z.object({ id: z.string().min(1), "@removed": z.unknown().optional() });

export const GraphChatMessage = z.object({
  id: z.string().min(1),
  chatId: z.string().min(1),
  createdDateTime: GraphDate,
  deletedDateTime: GraphDate.nullish(),
  messageType: z.string(),
  from: z.object({ user: z.object({ displayName: z.string().nullish() }).nullish() }).nullish(),
  body: z.object({ contentType: z.string(), content: z.string().nullish() }),
  attachments: z.array(z.object({ id: z.string().min(1), name: z.string().nullish(), contentType: z.string().nullish() })).nullish(),
});
export type GraphChatMessage = z.infer<typeof GraphChatMessage>;

export const GraphChatMember = z.object({ displayName: z.string().nullish(), email: z.string().nullish() });
export type GraphChatMember = z.infer<typeof GraphChatMember>;

const SubscriptionAnswer = z.object({ id: z.string().min(1).max(200), expirationDateTime: GraphDate });
export type SubscriptionAnswer = z.infer<typeof SubscriptionAnswer>;

const TokenAnswer = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });
const DelegatedTokenAnswer = TokenAnswer.extend({ refresh_token: z.string().min(1).optional(), id_token: z.string().min(1).optional() });
const TokenError = z.object({ error: z.string(), error_codes: z.array(z.number().int()).optional() });
const DeviceCodeAnswer = z.object({
  device_code: z.string().min(1).max(4000),
  user_code: z.string().min(1).max(100),
  verification_uri: z.url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().default(5),
});
const FolderAnswer = z.object({ id: z.string().min(1) });
const ChatRef = z.object({ id: z.string().min(1), lastMessagePreview: z.object({ createdDateTime: GraphDate.nullish() }).nullish() });
export type ChatRef = z.infer<typeof ChatRef>;

export type GraphFailure =
  | ProviderFailure
  /** A `403`: for mail the same as a bad key, for chats the named state of Q7. */
  | { ok: false; kind: "forbidden" }
  /** A paging link that left the allowed origin (§10.1). */
  | { ok: false; kind: "bad-link" };

export interface NotFound {
  ok: false;
  kind: "not-found";
}

export type GraphAnswer<T> = { ok: true; value: T } | GraphFailure;
export type GraphLookup<T> = GraphAnswer<T> | NotFound;

export interface NewSubscription {
  resource: string;
  changeType: string;
  notificationUrl: string;
  lifecycleNotificationUrl: string;
  clientState: string;
  expirationDateTime: string;
}

export interface MessageIds {
  ids: string[];
  /** The limit of one run stopped the reading: where the next run goes on (§10.1); null when all was read. */
  next: string | null;
  /** Graph's `@odata.deltaLink` of a run read to the end; the delegated feeder starts its next run there. */
  delta: string | null;
}

/** An access token and its lifetime, or why there is none. */
export type AccessToken = { ok: true; value: string; expiresInS: number } | GraphFailure;

/** Where the client gets its access tokens: app-only (secret or certificate) or one person's refresh token. */
export type TokenSource = () => Promise<AccessToken>;

/** How an app proves itself in the client-credentials grant. */
export type AppCredential = { kind: "secret"; secret: string } | { kind: "certificate"; privateKey: KeyObject; x5tS256: string };

export interface GraphClient {
  createSubscription(subscription: NewSubscription): Promise<GraphAnswer<SubscriptionAnswer>>;
  renewSubscription(id: string, expirationDateTime: string): Promise<GraphLookup<SubscriptionAnswer>>;
  reauthorizeSubscription(id: string): Promise<GraphLookup<null>>;
  deleteSubscription(id: string): Promise<GraphLookup<null>>;
  getMail(mailbox: string, messageId: string): Promise<GraphLookup<GraphMail>>;
  /** Whether the message lies in the mail folder now, by its `parentFolderId` against the folder's id (architecture.md §17.9 S2: the proof of a sighting). */
  messageInFolder(mailbox: string, folder: string, messageId: string): Promise<GraphAnswer<boolean>>;
  /** Every page, or a failure: a partial list never comes back. */
  listAttachments(mailbox: string, messageId: string): Promise<GraphLookup<GraphAttachment[]>>;
  /** The raw content of one file attachment (`/$value`), or `answer-too-large` past `maxBytes`; package `sources` reads PDFs with it. */
  attachmentContent(mailbox: string, messageId: string, attachmentId: string, maxBytes: number): Promise<GraphLookup<Uint8Array>>;
  /** From `since`, or from the `next` of a run that stopped at its limit. */
  mailFolderDelta(mailbox: string, folder: string, from: Date | string): Promise<GraphLookup<MessageIds>>;
  chatMessagesSince(mailbox: string, since: Date): Promise<GraphLookup<GraphChatMessage[]>>;
  chatMembers(chat: string): Promise<GraphLookup<GraphChatMember[]>>;
  /** Delegated: the signed-in person's chats with the time of their last message (`Chat.Read`). */
  myChats(): Promise<GraphLookup<ChatRef[]>>;
  /** Delegated: the messages of one chat modified after `since`, every page (`Chat.Read`). */
  chatMessagesOf(chat: string, since: Date): Promise<GraphLookup<GraphChatMessage[]>>;
}

/** Whether a link stays inside the allowed origin, also after the URL parser has resolved `..` and `%2e`. */
export function isGraphLink(link: string): boolean {
  if (!link.startsWith(GRAPH_ROOT) || !URL.canParse(link)) return false;
  const url = new URL(link);
  return url.href.startsWith(GRAPH_ROOT) && url.username === "" && url.password === "";
}

function tokenUrl(tenantId: string): string {
  return `${LOGIN_ROOT}${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
}

function postForm(request: FetchLike, url: string, form: Record<string, string>): Promise<Response> {
  return request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

function rateLimited(response: Response): GraphFailure {
  const after = digits(response.headers.get("retry-after"));
  return { ok: false, kind: "rate-limited", retry: after === null ? null : { afterS: after } };
}

const base64url = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url");

/** The SHA-256 thumbprint of a DER certificate as `x5t#S256` wants it. */
export function certificateThumbprint(der: Uint8Array): string {
  return base64url(createHash("sha256").update(der).digest());
}

/**
 * The signed `client_assertion` of the certificate credential (Microsoft identity platform, "certificate
 * credentials"): PS256, `x5t#S256`, audience the token endpoint, ten minutes. The private key never leaves
 * the process; only the signature goes out.
 */
export function clientAssertion(input: { tenantId: string; clientId: string; privateKey: KeyObject; x5tS256: string; now: Date }): string {
  const nowS = Math.floor(input.now.getTime() / 1000);
  const header = base64url(JSON.stringify({ alg: "PS256", typ: "JWT", "x5t#S256": input.x5tS256 }));
  const payload = base64url(JSON.stringify({ aud: tokenUrl(input.tenantId), iss: input.clientId, sub: input.clientId, jti: randomUUID(), nbf: nowS, iat: nowS, exp: nowS + 600 }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key: input.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
  return `${header}.${payload}.${base64url(signature)}`;
}

async function accessTokenOf(response: Response): Promise<AccessToken> {
  if (response.status === 429) return rateLimited(response);
  if (response.status >= 400 && response.status < 500) {
    await response.body?.cancel();
    return { ok: false, kind: "auth-failed" };
  }
  if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
  const text = await readLimited(response);
  const parsed = TokenAnswer.safeParse(text === null ? undefined : parseJson(text));
  return parsed.success ? { ok: true, value: parsed.data.access_token, expiresInS: parsed.data.expires_in } : { ok: false, kind: "invalid" };
}

/** Way 1 (docs/m365.md): the app's own token, `client_credentials` with `.default`, by secret or certificate. */
export function appTokens(options: { tenantId: string; clientId: string; credential: AppCredential; fetch: FetchLike; now: () => Date }): TokenSource {
  return async () => {
    const proof: Record<string, string> =
      options.credential.kind === "secret"
        ? { client_secret: options.credential.secret }
        : {
            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: clientAssertion({ tenantId: options.tenantId, clientId: options.clientId, privateKey: options.credential.privateKey, x5tS256: options.credential.x5tS256, now: options.now() }),
          };
    try {
      return await accessTokenOf(await postForm(options.fetch, tokenUrl(options.tenantId), { client_id: options.clientId, ...proof, grant_type: "client_credentials", scope: TOKEN_SCOPE }));
    } catch (error) {
      if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
      throw error;
    }
  };
}

/** Way 2 (docs/m365.md): delegated, one person, read only; `Chat.Read` only for a feeder with chats. `offline_access` brings the refresh token. */
export function delegatedScopes(chats: boolean): string {
  return ["openid", "offline_access", "https://graph.microsoft.com/Mail.Read", ...(chats ? ["https://graph.microsoft.com/Chat.Read"] : [])].join(" ");
}

/**
 * Why a refresh token or a device code no longer works, from the AADSTS codes of the answer: a person has
 * to sign in again in every case, the code only says why (docs/m365.md, "Fehlerbilder").
 */
export type LoginCode = "token-expired" | "token-revoked" | "consent-missing" | "interaction-required" | "login-required";
const LOGIN_CODES: readonly (readonly [LoginCode, readonly number[]])[] = [
  ["token-expired", [70008, 700082, 700084]],
  ["token-revoked", [50173, 50133, 50135, 50057, 50053, 50034]],
  ["consent-missing", [65001, 65004, 650057]],
  ["interaction-required", [50076, 50079, 50158, 53003, 530003, 50105]],
];

function loginCodeOf(codes: readonly number[]): LoginCode {
  return LOGIN_CODES.find(([, known]) => codes.some((c) => known.includes(c)))?.[0] ?? "login-required";
}

/** A token answer of the delegated grants: the new refresh token (Microsoft may rotate it) and the id token's tenant. */
export type DelegatedGrant =
  | { ok: true; accessToken: string; expiresInS: number; refreshToken: string | null; tenantId: string | null; userId: string | null }
  | { ok: false; kind: "login"; code: LoginCode }
  | GraphFailure;

/** `tid` and `oid` of an id token taken straight from the token endpoint over TLS (OIDC Core 3.1.3.7: no signature check needed there). */
function claimsOfIdToken(idToken: string | undefined): { tenantId: string | null; userId: string | null } {
  const payload = idToken?.split(".")[1];
  if (payload === undefined) return { tenantId: null, userId: null };
  const claims = z.object({ tid: z.string().optional(), oid: z.string().optional() }).safeParse(parseJson(Buffer.from(payload, "base64url").toString("utf8")));
  return claims.success ? { tenantId: claims.data.tid ?? null, userId: claims.data.oid ?? null } : { tenantId: null, userId: null };
}

async function delegatedGrantOf(response: Response): Promise<DevicePoll> {
  if (response.status === 429) return rateLimited(response);
  const text = await readLimited(response);
  const json = text === null ? undefined : parseJson(text);
  if (response.status >= 400 && response.status < 500) {
    const error = TokenError.safeParse(json);
    if (!error.success) return { ok: false, kind: "auth-failed" };
    switch (error.data.error) {
      case "authorization_pending":
        return { ok: false, kind: "pending" };
      case "slow_down":
        return { ok: false, kind: "slow-down" };
      case "authorization_declined":
        return { ok: false, kind: "declined" };
      case "expired_token":
      case "bad_verification_code":
        return { ok: false, kind: "expired" };
      case "invalid_grant":
      case "interaction_required":
      case "consent_required":
        return { ok: false, kind: "login", code: loginCodeOf(error.data.error_codes ?? []) };
      default:
        return { ok: false, kind: "auth-failed" };
    }
  }
  if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
  const parsed = DelegatedTokenAnswer.safeParse(json);
  if (!parsed.success) return { ok: false, kind: "invalid" };
  return { ok: true, accessToken: parsed.data.access_token, expiresInS: parsed.data.expires_in, refreshToken: parsed.data.refresh_token ?? null, ...claimsOfIdToken(parsed.data.id_token) };
}

/** A new access token from a person's refresh token; a public client sends no secret (device code needs one). */
export async function refreshDelegated(options: { tenantId: string; clientId: string; refreshToken: string; chats: boolean; fetch: FetchLike }): Promise<DelegatedGrant> {
  try {
    const answer = await delegatedGrantOf(await postForm(options.fetch, tokenUrl(options.tenantId), { client_id: options.clientId, grant_type: "refresh_token", refresh_token: options.refreshToken, scope: delegatedScopes(options.chats) }));
    if (answer.ok) return answer;
    switch (answer.kind) {
      case "pending":
      case "slow-down":
      case "declined":
      case "expired":
        // The device-code states have no meaning for a refresh token.
        return { ok: false, kind: "auth-failed" };
      default:
        return answer;
    }
  } catch (error) {
    if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
    throw error;
  }
}

/** What the person sees: where to go and the code. `deviceCode` stays in the service and never reaches an answer. */
export type DeviceCode = { ok: true; deviceCode: string; userCode: string; verificationUri: string; expiresInS: number; intervalS: number } | GraphFailure;

export async function startDeviceCode(options: { tenantId: string; clientId: string; chats: boolean; fetch: FetchLike }): Promise<DeviceCode> {
  try {
    const response = await postForm(options.fetch, `${LOGIN_ROOT}${encodeURIComponent(options.tenantId)}/oauth2/v2.0/devicecode`, { client_id: options.clientId, scope: delegatedScopes(options.chats) });
    if (response.status === 429) return rateLimited(response);
    if (response.status >= 400 && response.status < 500) {
      await response.body?.cancel();
      return { ok: false, kind: "auth-failed" };
    }
    if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
    const text = await readLimited(response);
    const parsed = DeviceCodeAnswer.safeParse(text === null ? undefined : parseJson(text));
    if (!parsed.success || !parsed.data.verification_uri.startsWith("https://")) return { ok: false, kind: "invalid" };
    return { ok: true, deviceCode: parsed.data.device_code, userCode: parsed.data.user_code, verificationUri: parsed.data.verification_uri, expiresInS: parsed.data.expires_in, intervalS: parsed.data.interval };
  } catch (error) {
    if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
    throw error;
  }
}

export type DevicePoll = DelegatedGrant | { ok: false; kind: "pending" | "slow-down" | "declined" | "expired" };

/** One poll of the device-code grant (RFC 8628 §3.4); the caller keeps to the interval. */
export async function pollDeviceCode(options: { tenantId: string; clientId: string; deviceCode: string; fetch: FetchLike }): Promise<DevicePoll> {
  try {
    return await delegatedGrantOf(await postForm(options.fetch, tokenUrl(options.tenantId), { client_id: options.clientId, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: options.deviceCode }));
  } catch (error) {
    if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
    throw error;
  }
}

/**
 * Whether `mailbox` is the signed-in person's own: the id of `me`'s inbox must equal the id of `mailbox`'s
 * inbox. With `Mail.Read` (and no `Mail.Read.Shared`) Graph answers another person's mailbox with a `403`,
 * so a token of a colleague can never be bound to a mailbox that is not theirs.
 */
export async function ownsMailbox(options: { accessToken: string; mailbox: string; fetch: FetchLike }): Promise<{ ok: true; own: boolean } | GraphFailure> {
  const folder = async (path: string): Promise<{ ok: true; id: string | null } | GraphFailure> => {
    const response = await options.fetch(`${GRAPH_ROOT}${path}/mailFolders/inbox?$select=id`, { method: "GET", headers: { authorization: `Bearer ${options.accessToken}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status === 403 || response.status === 404) {
      await response.body?.cancel();
      return { ok: true, id: null };
    }
    if (response.status === 401) return { ok: false, kind: "auth-failed" };
    if (response.status === 429) return rateLimited(response);
    if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
    const text = await readLimited(response);
    const parsed = FolderAnswer.safeParse(text === null ? undefined : parseJson(text));
    return parsed.success ? { ok: true, id: parsed.data.id } : { ok: false, kind: "invalid" };
  };
  try {
    const mine = await folder("me");
    if (!mine.ok) return mine;
    const named = await folder(`users/${encodeURIComponent(options.mailbox)}`);
    if (!named.ok) return named;
    return { ok: true, own: mine.id !== null && mine.id === named.id };
  } catch (error) {
    if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
    throw error;
  }
}

export function graphClient(options: { tokens: TokenSource; fetch: FetchLike; now: () => Date }): GraphClient {
  let token: { value: string; until: number } | null = null;

  type Tokened = { ok: true; value: string } | GraphFailure;
  type Called = { ok: true; json: unknown } | GraphFailure | NotFound;
  interface Request {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    body?: object;
    prefer?: string;
  }

  async function freshToken(): Promise<Tokened> {
    const answer = await options.tokens();
    if (!answer.ok) return answer;
    token = { value: answer.value, until: options.now().getTime() + (answer.expiresInS - TOKEN_MARGIN_S) * 1000 };
    return { ok: true, value: answer.value };
  }

  function currentToken(): Promise<Tokened> {
    if (token !== null && options.now().getTime() < token.until) return Promise.resolve({ ok: true, value: token.value });
    return freshToken();
  }

  function send(url: string, request: Request, bearer: string): Promise<Response> {
    return options.fetch(url, {
      method: request.method,
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: "application/json",
        ...(request.prefer === undefined ? {} : { prefer: request.prefer }),
        ...(request.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async function answerOf(response: Response): Promise<Called> {
    if (response.status === 429) return rateLimited(response);
    if (response.status === 401) return { ok: false, kind: "auth-failed" };
    if (response.status === 403) return { ok: false, kind: "forbidden" };
    if (response.status === 404) return { ok: false, kind: "not-found" };
    if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
    if (response.status === 204) return { ok: true, json: null };
    const text = await readLimited(response);
    if (text === null) return { ok: false, kind: "unreachable", code: "answer-too-large" };
    return { ok: true, json: parseJson(text) };
  }

  /** One new token and one more try after a `401` (§4). */
  async function call(url: string, request: Request): Promise<Called> {
    try {
      const first = await currentToken();
      if (!first.ok) return first;
      const response = await send(url, request, first.value);
      if (response.status !== 401) return await answerOf(response);
      token = null;
      const second = await freshToken();
      if (!second.ok) return second;
      return await answerOf(await send(url, request, second.value));
    } catch (error) {
      if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
      throw error;
    }
  }

  async function callParsed<T>(url: string, request: Request, schema: z.ZodType<T>): Promise<GraphLookup<T>> {
    const called = await call(url, request);
    if (!called.ok) return called;
    const parsed = schema.safeParse(called.json);
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, kind: "invalid" };
  }

  /**
   * All pages; a later page that answers `404` has no documented meaning. `limit` stops at the end of
   * the page that reaches it and keeps that whole page, since the `next` it reports starts after it.
   */
  async function readPages<T>(first: string, prefer: string | undefined, schema: z.ZodType<T>, limit?: number): Promise<GraphLookup<{ items: T[]; next: string | null; delta: string | null }>> {
    const Page = z.object({ value: z.array(schema), "@odata.nextLink": z.string().nullish(), "@odata.deltaLink": z.string().nullish() });
    const items: T[] = [];
    let url = first;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const called = await callParsed(url, { method: "GET", ...(prefer === undefined ? {} : { prefer }) }, Page);
      if (!called.ok) return called.kind === "not-found" && page > 0 ? { ok: false, kind: "unreachable", code: "http-404" } : called;
      items.push(...called.value.value);
      const delta = called.value["@odata.deltaLink"];
      const next = called.value["@odata.nextLink"];
      if ((delta !== undefined && delta !== null && !isGraphLink(delta)) || (next !== undefined && next !== null && !isGraphLink(next))) return { ok: false, kind: "bad-link" };
      if (next === undefined || next === null) return { ok: true, value: { items, next: null, delta: delta ?? null } };
      if (limit !== undefined && items.length >= limit) return { ok: true, value: { items, next, delta: null } };
      url = next;
    }
    return { ok: false, kind: "unreachable", code: "paging-unbounded" };
  }

  /** The body as bytes, or null past `maxBytes`; the rest of the stream is cancelled, not read. */
  async function bytesWithin(response: Response, maxBytes: number): Promise<Uint8Array | null> {
    if (response.body === null) return new Uint8Array(0);
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  }

  async function binary(url: string, maxBytes: number): Promise<GraphLookup<Uint8Array>> {
    try {
      const bearer = await currentToken();
      if (!bearer.ok) return bearer;
      const response = await options.fetch(url, { method: "GET", headers: { authorization: `Bearer ${bearer.value}`, prefer: IMMUTABLE_ID }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) return rateLimited(response);
        if (response.status === 401) return { ok: false, kind: "auth-failed" };
        if (response.status === 403) return { ok: false, kind: "forbidden" };
        if (response.status === 404) return { ok: false, kind: "not-found" };
        return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
      }
      const bytes = await bytesWithin(response, maxBytes);
      return bytes === null ? { ok: false, kind: "unreachable", code: "answer-too-large" } : { ok: true, value: bytes };
    } catch (error) {
      if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
      throw error;
    }
  }

  const subscriptionUrl = (id: string): string => `${GRAPH_ROOT}subscriptions/${encodeURIComponent(id)}`;
  const messageUrl = (mailbox: string, messageId: string): string => `${GRAPH_ROOT}users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(messageId)}`;
  const filter = (condition: string): string => `$filter=${encodeURIComponent(condition)}`;

  return {
    async createSubscription(subscription) {
      const answer = await callParsed(`${GRAPH_ROOT}subscriptions`, { method: "POST", body: subscription, prefer: IMMUTABLE_ID }, SubscriptionAnswer);
      // Creating has no resource that could be missing: a 404 here has no documented meaning.
      return !answer.ok && answer.kind === "not-found" ? { ok: false, kind: "unreachable", code: "http-404" } : answer;
    },

    renewSubscription(id, expirationDateTime) {
      return callParsed(subscriptionUrl(id), { method: "PATCH", body: { expirationDateTime } }, SubscriptionAnswer);
    },

    reauthorizeSubscription(id) {
      return callParsed(`${subscriptionUrl(id)}/reauthorize`, { method: "POST" }, z.unknown().transform(() => null));
    },

    deleteSubscription(id) {
      return callParsed(subscriptionUrl(id), { method: "DELETE" }, z.unknown().transform(() => null));
    },

    getMail(mailbox, messageId) {
      return callParsed(`${messageUrl(mailbox, messageId)}?$select=${MAIL_SELECT}`, { method: "GET", prefer: MAIL_PREFER }, GraphMail);
    },

    // The message's own `parentFolderId` against the id of the folder, both asked with the same id format: a folder in
    // the path of an item request is not proven to be checked by Exchange (security review V7a, S2).
    async messageInFolder(mailbox, folder, messageId) {
      const user = `${GRAPH_ROOT}users/${encodeURIComponent(mailbox)}`;
      const target = await callParsed(`${user}/mailFolders/${encodeURIComponent(folder)}?$select=id`, { method: "GET", prefer: IMMUTABLE_ID }, z.object({ id: z.string().min(1) }));
      if (!target.ok) return target.kind === "not-found" ? { ok: true, value: false } : target;
      const message = await callParsed(`${user}/messages/${encodeURIComponent(messageId)}?$select=id,parentFolderId`, { method: "GET", prefer: IMMUTABLE_ID }, z.object({ id: z.string(), parentFolderId: z.string().min(1) }));
      if (message.ok) return { ok: true, value: message.value.id === messageId && message.value.parentFolderId === target.value.id };
      return message.kind === "not-found" ? { ok: true, value: false } : message;
    },

    async listAttachments(mailbox, messageId) {
      const pages = await readPages(`${messageUrl(mailbox, messageId)}/attachments?$select=${ATTACHMENT_SELECT}`, IMMUTABLE_ID, GraphAttachment);
      return pages.ok ? { ok: true, value: pages.value.items } : pages;
    },

    attachmentContent(mailbox, messageId, attachmentId, maxBytes) {
      return binary(`${messageUrl(mailbox, messageId)}/attachments/${encodeURIComponent(attachmentId)}/$value`, maxBytes);
    },

    async mailFolderDelta(mailbox, folder, from) {
      if (typeof from === "string" && !isGraphLink(from)) return { ok: false, kind: "bad-link" };
      const url = typeof from === "string" ? from : `${GRAPH_ROOT}users/${encodeURIComponent(mailbox)}/mailFolders/${encodeURIComponent(folder)}/messages/delta?$select=id&${filter(`receivedDateTime ge ${from.toISOString()}`)}`;
      const pages = await readPages(url, IMMUTABLE_ID, MessageRef, CATCH_UP_LIMIT);
      if (!pages.ok) return pages;
      return { ok: true, value: { ids: pages.value.items.filter((message) => message["@removed"] === undefined).map((message) => message.id), next: pages.value.next, delta: pages.value.delta } };
    },

    async chatMessagesSince(mailbox, since) {
      const url = `${GRAPH_ROOT}users/${encodeURIComponent(mailbox)}/chats/getAllMessages?${filter(`lastModifiedDateTime gt ${since.toISOString()}`)}`;
      const pages = await readPages(url, undefined, GraphChatMessage);
      return pages.ok ? { ok: true, value: pages.value.items } : pages;
    },

    async chatMembers(chat) {
      const pages = await readPages(`${GRAPH_ROOT}chats/${encodeURIComponent(chat)}/members`, undefined, GraphChatMember);
      return pages.ok ? { ok: true, value: pages.value.items } : pages;
    },

    async myChats() {
      const pages = await readPages(`${GRAPH_ROOT}me/chats?$select=id&$expand=lastMessagePreview`, undefined, ChatRef);
      return pages.ok ? { ok: true, value: pages.value.items } : pages;
    },

    async chatMessagesOf(chat, since) {
      // Graph filters a chat's messages on lastModifiedDateTime only together with this order.
      const url = `${GRAPH_ROOT}chats/${encodeURIComponent(chat)}/messages?${filter(`lastModifiedDateTime gt ${since.toISOString()}`)}&$orderby=${encodeURIComponent("lastModifiedDateTime desc")}`;
      const pages = await readPages(url, undefined, GraphChatMessage);
      return pages.ok ? { ok: true, value: pages.value.items } : pages;
    },
  };
}
