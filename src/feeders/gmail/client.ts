import { z } from "zod";
import { digits, isTransportError, parseJson, readLimited, TIMEOUT_MS, type FetchLike, type ProviderFailure } from "../provider-http.js";

/**
 * The only module that calls the Gmail API (docs/memory.md §8, §11: `gmail.readonly`). Fetch and clock
 * are injected; every URL is built here from `encodeURIComponent`ed parts, redirects are refused. The
 * client secret and the refresh token go into the token request only, the access token into one header:
 * a failure carries a kind and a code, never a URL, a body or a value of a mail.
 */

const API_ROOT = "https://gmail.googleapis.com/gmail/v1/users/me/";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** A token is dropped this long before Google would refuse it. */
const TOKEN_MARGIN_S = 60;
/** Far above any real paging; a provider that keeps sending page tokens cannot page for ever. */
const MAX_PAGES = 1000;
const PAGE_SIZE = "500";
/** The reasons Gmail gives a `403` for a usage limit: a wait helps, a new key does not. */
const LIMIT_REASONS: ReadonlySet<string> = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);

/** A Gmail message id as Gmail writes it; anything else never reaches a URL. */
export const GMAIL_MESSAGE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const HistoryId = z.string().regex(/^\d{1,20}$/);
const MessageId = z.string().regex(GMAIL_MESSAGE_ID);

const TokenAnswer = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });
const ProfileAnswer = z.object({ historyId: HistoryId });
const ProfileAddress = z.object({ emailAddress: z.string().min(3).max(320) });
const WatchAnswer = z.object({ historyId: HistoryId, expiration: z.string().regex(/^\d{1,16}$/) });
const MessageRef = z.object({ id: MessageId, labelIds: z.array(z.string()).nullish() });
const HistoryRecord = z.object({
  messagesAdded: z.array(z.object({ message: MessageRef })).nullish(),
  messagesDeleted: z.array(z.object({ message: MessageRef })).nullish(),
});
const HistoryPage = z.object({ history: z.array(HistoryRecord).nullish(), nextPageToken: z.string().min(1).max(1000).nullish(), historyId: HistoryId });
const ListPage = z.object({ messages: z.array(z.object({ id: MessageId })).nullish(), nextPageToken: z.string().min(1).max(1000).nullish() });
const RawAnswer = z.object({ id: MessageId, labelIds: z.array(z.string()).nullish(), raw: z.string().regex(/^[A-Za-z0-9_-]*={0,2}$/) });
const ErrorAnswer = z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })).nullish(), status: z.string().nullish() }) });

export type GmailAnswer<T> = { ok: true; value: T } | ProviderFailure;
export interface HistoryExpired {
  ok: false;
  kind: "history-expired";
}
export interface MessageGone {
  ok: false;
  kind: "not-found";
}

/** One change of `history.list`, in the order Gmail reported it. */
export type HistoryChange = { type: "added"; id: string; labels: string[] } | { type: "deleted"; id: string };

export interface History {
  changes: HistoryChange[];
  /** Where the next `history.list` starts. */
  historyId: string;
}

export interface GmailClient {
  profileHistoryId(): Promise<GmailAnswer<string>>;
  /** The address of the account the token reads (`users/me`), the proof of a `sent` sighting (architecture.md §17.9 S2). */
  profileAddress(): Promise<GmailAnswer<string>>;
  watch(topic: string, labels: readonly string[]): Promise<GmailAnswer<{ historyId: string; expiration: string }>>;
  /** Every page from `startHistoryId`, or a failure: a partial history never comes back. */
  history(startHistoryId: string): Promise<GmailAnswer<History> | HistoryExpired>;
  /** The ids of the messages with `label` received after `since`, every page. */
  messagesSince(label: string, since: Date): Promise<GmailAnswer<string[]>>;
  /** The RFC 5322 bytes of one message (`format=raw`) and its labels. */
  rawMessage(id: string): Promise<GmailAnswer<{ bytes: Uint8Array; labels: string[] }> | MessageGone>;
}

type Called = { ok: true; json: unknown } | ProviderFailure | { ok: false; kind: "not-found" };

function retryOf(response: Response): ProviderFailure {
  const after = digits(response.headers.get("retry-after"));
  return { ok: false, kind: "rate-limited", retry: after === null ? null : { afterS: after } };
}

/** A `403` names its reason in the body: a usage limit waits, everything else is a refused key. */
async function forbiddenOf(response: Response): Promise<ProviderFailure> {
  const text = await readLimited(response);
  const parsed = ErrorAnswer.safeParse(text === null ? undefined : parseJson(text));
  const limited = parsed.success && (parsed.data.error.errors ?? []).some((e) => LIMIT_REASONS.has(e.reason));
  return limited ? retryOf(response) : { ok: false, kind: "auth-failed" };
}

function bytesOfBase64Url(raw: string): Uint8Array {
  return new Uint8Array(Buffer.from(raw, "base64url"));
}

export function gmailClient(options: { clientId: string; clientSecret: string; refreshToken: string; fetch: FetchLike; now: () => Date }): GmailClient {
  let token: { value: string; until: number } | null = null;
  type Tokened = { ok: true; value: string } | ProviderFailure;

  async function freshToken(): Promise<Tokened> {
    const body = new URLSearchParams({ client_id: options.clientId, client_secret: options.clientSecret, refresh_token: options.refreshToken, grant_type: "refresh_token" });
    const response = await options.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 429) return retryOf(response);
    // `invalid_grant` (revoked or expired refresh token) and `invalid_client` are both a 4xx.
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

  function send(url: string, bearer: string, body: object | undefined): Promise<Response> {
    return options.fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${bearer}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async function answerOf(response: Response): Promise<Called> {
    if (response.status === 401) return { ok: false, kind: "auth-failed" };
    if (response.status === 403) return forbiddenOf(response);
    if (response.status === 404) return { ok: false, kind: "not-found" };
    if (response.status === 429 || (response.status >= 500 && response.headers.has("retry-after"))) return retryOf(response);
    if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
    const text = await readLimited(response);
    if (text === null) return { ok: false, kind: "unreachable", code: "answer-too-large" };
    return { ok: true, json: parseJson(text) };
  }

  /** One new token and one more try after a `401`. */
  async function call(url: string, body?: object): Promise<Called> {
    try {
      const first = await currentToken();
      if (!first.ok) return first;
      const response = await send(url, first.value, body);
      if (response.status !== 401) return await answerOf(response);
      token = null;
      const second = await freshToken();
      if (!second.ok) return second;
      return await answerOf(await send(url, second.value, body));
    } catch (error) {
      if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
      throw error;
    }
  }

  async function parsed<T>(url: string, schema: z.ZodType<T>, body?: object): Promise<GmailAnswer<T> | { ok: false; kind: "not-found" }> {
    const called = await call(url, body);
    if (!called.ok) return called;
    const result = schema.safeParse(called.json);
    return result.success ? { ok: true, value: result.data } : { ok: false, kind: "invalid" };
  }

  /** A `404` has a meaning only where a caller names one; elsewhere it is an outage, never "deleted". */
  function plain<T>(answer: GmailAnswer<T> | { ok: false; kind: "not-found" }): GmailAnswer<T> {
    return answer.ok || answer.kind !== "not-found" ? answer : { ok: false, kind: "unreachable", code: "http-404" };
  }

  function url(path: string, query: [string, string][] = []): string {
    const search = new URLSearchParams(query).toString();
    return `${API_ROOT}${path}${search === "" ? "" : `?${search}`}`;
  }

  return {
    async profileHistoryId() {
      const answer = plain(await parsed(url("profile"), ProfileAnswer));
      return answer.ok ? { ok: true, value: answer.value.historyId } : answer;
    },

    async profileAddress() {
      const answer = plain(await parsed(url("profile"), ProfileAddress));
      return answer.ok ? { ok: true, value: answer.value.emailAddress } : answer;
    },

    async watch(topic, labels) {
      return plain(await parsed(url("watch"), WatchAnswer, { topicName: topic, labelIds: labels, labelFilterBehavior: "include" }));
    },

    async history(startHistoryId) {
      const changes: HistoryChange[] = [];
      let pageToken: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query: [string, string][] = [["startHistoryId", startHistoryId], ["historyTypes", "messageAdded"], ["historyTypes", "messageDeleted"], ["maxResults", PAGE_SIZE]];
        if (pageToken !== null) query.push(["pageToken", pageToken]);
        const answer = await parsed(url("history", query), HistoryPage);
        if (!answer.ok) {
          // Only the first page's 404 is the documented "startHistoryId out of range".
          if (answer.kind === "not-found") return page === 0 ? { ok: false, kind: "history-expired" } : { ok: false, kind: "unreachable", code: "http-404" };
          return answer;
        }
        for (const record of answer.value.history ?? []) {
          for (const added of record.messagesAdded ?? []) changes.push({ type: "added", id: added.message.id, labels: added.message.labelIds ?? [] });
          for (const deleted of record.messagesDeleted ?? []) changes.push({ type: "deleted", id: deleted.message.id });
        }
        pageToken = answer.value.nextPageToken ?? null;
        if (pageToken === null) return { ok: true, value: { changes, historyId: answer.value.historyId } };
      }
      return { ok: false, kind: "unreachable", code: "too-many-pages" };
    },

    async messagesSince(label, since) {
      const ids: string[] = [];
      let pageToken: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query: [string, string][] = [["q", `after:${String(Math.floor(since.getTime() / 1000))}`], ["labelIds", label], ["maxResults", PAGE_SIZE]];
        if (pageToken !== null) query.push(["pageToken", pageToken]);
        const answer = plain(await parsed(url("messages", query), ListPage));
        if (!answer.ok) return answer;
        ids.push(...(answer.value.messages ?? []).map((m) => m.id));
        pageToken = answer.value.nextPageToken ?? null;
        if (pageToken === null) return { ok: true, value: ids };
      }
      return { ok: false, kind: "unreachable", code: "too-many-pages" };
    },

    async rawMessage(id) {
      if (!GMAIL_MESSAGE_ID.test(id)) return { ok: false, kind: "invalid" };
      const answer = await parsed(url(`messages/${encodeURIComponent(id)}`, [["format", "raw"]]), RawAnswer);
      return answer.ok ? { ok: true, value: { bytes: bytesOfBase64Url(answer.value.raw), labels: answer.value.labelIds ?? [] } } : answer;
    },
  };
}
