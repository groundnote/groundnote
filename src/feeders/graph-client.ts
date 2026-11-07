import { z } from "zod";
import { digits, isTransportError, parseJson, readLimited, TIMEOUT_MS, type FetchLike, type ProviderFailure } from "./provider-http.js";

/**
 * The only module that calls Microsoft Graph (docs/feeders.md §2.2, §10). The fetch and the clock are
 * injected; no config object. Every URL is built here from `encodeURIComponent`ed parts, a paging link
 * is followed only inside {@link GRAPH_ROOT}, redirects are refused. The client secret goes into the
 * token request and the token into one header: failures carry a code, never a URL or a body.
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
  body: z.object({ content: z.string().nullish() }).nullish(),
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
}

export interface GraphClient {
  createSubscription(subscription: NewSubscription): Promise<GraphAnswer<SubscriptionAnswer>>;
  renewSubscription(id: string, expirationDateTime: string): Promise<GraphLookup<SubscriptionAnswer>>;
  reauthorizeSubscription(id: string): Promise<GraphLookup<null>>;
  deleteSubscription(id: string): Promise<GraphLookup<null>>;
  getMail(mailbox: string, messageId: string): Promise<GraphLookup<GraphMail>>;
  /** Every page, or a failure: a partial list never comes back. */
  listAttachments(mailbox: string, messageId: string): Promise<GraphLookup<GraphAttachment[]>>;
  /** The raw content of one file attachment (`/$value`), or `answer-too-large` past `maxBytes`; package `sources` reads PDFs with it. */
  attachmentContent(mailbox: string, messageId: string, attachmentId: string, maxBytes: number): Promise<GraphLookup<Uint8Array>>;
  /** From `since`, or from the `next` of a run that stopped at its limit. */
  mailFolderDelta(mailbox: string, folder: string, from: Date | string): Promise<GraphLookup<MessageIds>>;
  chatMessagesSince(mailbox: string, since: Date): Promise<GraphLookup<GraphChatMessage[]>>;
  chatMembers(chat: string): Promise<GraphLookup<GraphChatMember[]>>;
}

/** Whether a link stays inside the allowed origin, also after the URL parser has resolved `..` and `%2e`. */
export function isGraphLink(link: string): boolean {
  if (!link.startsWith(GRAPH_ROOT) || !URL.canParse(link)) return false;
  const url = new URL(link);
  return url.href.startsWith(GRAPH_ROOT) && url.username === "" && url.password === "";
}

export function graphClient(options: { tenantId: string; clientId: string; clientSecret: string; fetch: FetchLike; now: () => Date }): GraphClient {
  let token: { value: string; until: number } | null = null;

  type Tokened = { ok: true; value: string } | GraphFailure;
  type Called = { ok: true; json: unknown } | GraphFailure | NotFound;
  interface Request {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    body?: object;
    prefer?: string;
  }

  function retryAfter(response: Response): GraphFailure {
    const after = digits(response.headers.get("retry-after"));
    return { ok: false, kind: "rate-limited", retry: after === null ? null : { afterS: after } };
  }

  async function freshToken(): Promise<Tokened> {
    const body = new URLSearchParams({ client_id: options.clientId, client_secret: options.clientSecret, grant_type: "client_credentials", scope: TOKEN_SCOPE });
    const response = await options.fetch(`${LOGIN_ROOT}${encodeURIComponent(options.tenantId)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 429) return retryAfter(response);
    if (response.status >= 400 && response.status < 500) return { ok: false, kind: "auth-failed" };
    if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
    const text = await readLimited(response);
    const parsed = TokenAnswer.safeParse(text === null ? undefined : parseJson(text));
    if (!parsed.success) return { ok: false, kind: "invalid" };
    token = { value: parsed.data.access_token, until: options.now().getTime() + (parsed.data.expires_in - TOKEN_MARGIN_S) * 1000 };
    return { ok: true, value: parsed.data.access_token };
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
    if (response.status === 429) return retryAfter(response);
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
  async function readPages<T>(first: string, prefer: string | undefined, schema: z.ZodType<T>, limit?: number): Promise<GraphLookup<{ items: T[]; next: string | null }>> {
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
      if (next === undefined || next === null) return { ok: true, value: { items, next: null } };
      if (limit !== undefined && items.length >= limit) return { ok: true, value: { items, next } };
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
        if (response.status === 429) return retryAfter(response);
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
      return { ok: true, value: { ids: pages.value.items.filter((message) => message["@removed"] === undefined).map((message) => message.id), next: pages.value.next } };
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
  };
}
