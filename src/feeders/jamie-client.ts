import { z } from "zod";
import { JamieEnvelope, JamieMeeting } from "./jamie-transcript.js";
import { digits, isTransportError, parseJson, readLimited, TIMEOUT_MS, type FetchLike, type ProviderFailure, type RetryHint } from "./provider-http.js";

/**
 * The only module that calls Jamie (docs/feeders.md §2.1, §12). The fetch is injected; no config object,
 * no clock. Redirects are refused, the host is fixed, an answer has a size limit. The key goes into the
 * `x-api-key` header and nowhere else: failures carry a code, never a URL or a body.
 */

const BASE = "https://beta-api.meetjamie.ai";
const PAGE_SIZE = 100;
/** Far above any real history; a provider that keeps sending new cursors cannot page for ever. */
const MAX_PAGES = 1000;

const JamieListEntry = z.object({ id: z.string().min(1), startTime: z.iso.datetime({ offset: true }), userId: z.string() });
export type JamieListEntry = z.infer<typeof JamieListEntry>;

const ListPage = z.object({ meetings: z.array(JamieListEntry), nextCursor: z.string().nullish() });

export type JamieFailure = ProviderFailure;

export type JamieAnswer<T> = { ok: true; value: T } | JamieFailure;

/** The one value that reads as "deleted at the provider"; see {@link isGone}. */
export type MeetingAnswer = JamieAnswer<JamieMeeting> | { ok: false; kind: "not-found" };

export interface JamieClient {
  listMeetings(startDate: string): Promise<JamieAnswer<JamieListEntry[]>>;
  getMeeting(meetingId: string): Promise<MeetingAnswer>;
}

/**
 * Measured on 2026-11-06 (docs/feeders.md Q2): a meeting the key cannot see answers `403` with
 * `data.code` FORBIDDEN and `data.path` `meetings.get`, a bad key `401`. Jamie does not tell a deleted
 * meeting from one that is no longer shared, so both read as gone; that only raises a notice and
 * removes nothing. Any other 403 is a key problem.
 */
const MeetingDenied = z.object({
  error: z.object({
    json: z.object({ data: z.object({ code: z.literal("FORBIDDEN"), path: z.literal("meetings.get") }) }),
  }),
});

function isGone(status: number, body: string | null): boolean {
  if (status === 404) return true;
  return status === 403 && body !== null && MeetingDenied.safeParse(parseJson(body)).success;
}

function retryHint(response: Response): RetryHint {
  const reset = digits(response.headers.get("x-ratelimit-reset"));
  if (reset !== null) return { atS: reset };
  const after = digits(response.headers.get("retry-after"));
  return after === null ? null : { afterS: after };
}

export function jamieClient(options: { apiKey: string; keyScope: "me" | "workspace"; fetch: FetchLike }): JamieClient {
  type Called = { ok: true; json: unknown } | JamieFailure | { ok: false; kind: "not-found" };

  async function call(procedure: string, input: Record<string, unknown>): Promise<Called> {
    const url = `${BASE}/v1/${options.keyScope}/${procedure}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
    try {
      const response = await options.fetch(url, {
        method: "GET",
        headers: { "x-api-key": options.apiKey, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 429) return { ok: false, kind: "rate-limited", retry: retryHint(response) };
      if (response.status === 401) return { ok: false, kind: "auth-failed" };
      if (response.status === 403 || response.status === 404) {
        const body = response.status === 403 ? await readLimited(response) : null;
        if (isGone(response.status, body)) return { ok: false, kind: "not-found" };
        if (response.status === 403) return { ok: false, kind: "auth-failed" };
      }
      if (!response.ok) return { ok: false, kind: "unreachable", code: `http-${String(response.status)}` };
      const text = await readLimited(response);
      if (text === null) return { ok: false, kind: "unreachable", code: "answer-too-large" };
      const envelope = JamieEnvelope.safeParse(parseJson(text));
      return envelope.success ? { ok: true, json: envelope.data.result.data.json } : { ok: false, kind: "invalid" };
    } catch (error) {
      if (isTransportError(error)) return { ok: false, kind: "unreachable", code: "transport" };
      throw error;
    }
  }

  return {
    async getMeeting(meetingId) {
      const called = await call("meetings.get", { meetingId });
      if (!called.ok) return called;
      const meeting = JamieMeeting.safeParse(called.json);
      return meeting.success ? { ok: true, value: meeting.data } : { ok: false, kind: "invalid" };
    },

    async listMeetings(startDate) {
      const meetings: JamieListEntry[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const called = await call("meetings.list", { limit: PAGE_SIZE, startDate, ...(cursor === undefined ? {} : { cursor }) });
        // Paging has no deleted meeting to report: a 404 here has no documented meaning.
        if (!called.ok) return called.kind === "not-found" ? { ok: false, kind: "unreachable", code: "http-404" } : called;
        const parsed = ListPage.safeParse(called.json);
        if (!parsed.success) return { ok: false, kind: "invalid" };
        meetings.push(...parsed.data.meetings);
        // An empty page ends paging even with a cursor (measured, §2.1).
        const next = parsed.data.nextCursor ?? undefined;
        if (parsed.data.meetings.length === 0 || next === undefined) return { ok: true, value: meetings };
        cursor = next;
      }
      return { ok: false, kind: "unreachable", code: "paging-unbounded" };
    },
  };
}
