import { z } from "zod";
import { digits, isTransportError, parseJson, readLimited, TIMEOUT_MS, type FetchLike } from "../../feeders/provider-http.js";

/**
 * The only module that calls Notion (docs/memory.md §7). It reads and never writes: GET, and POST only
 * for the two read queries `/v1/search` and `/v1/data_sources/{id}/query`. Fetch, clock and sleep are
 * injected; redirects are refused, an answer has a size limit and every request a time limit. The token
 * goes into the `Authorization` header and nowhere else: a failure carries a code, never a URL or a body.
 */

const BASE = "https://api.notion.com";
export const NOTION_VERSION = "2025-09-03";
const PAGE_SIZE = 100;
/** A provider that keeps sending new cursors cannot page for ever. */
const MAX_PAGES = 1000;
/** Notion's documented average limit for an integration. */
const MAX_PER_SECOND = 3;
const MAX_RATE_LIMIT_RETRIES = 5;
/** A longer `Retry-After` gives up and leaves the retry to the next tick. */
const MAX_RETRY_WAIT_S = 60;
const DEFAULT_RETRY_S = 1;

export class NotionError extends Error {
  constructor(readonly code: string) {
    super(`notion: ${code}`);
    this.name = "NotionError";
  }
}

/** Lowercase with hyphens, however Notion or a person spells the id; null for anything else. */
export function normalizeNotionId(raw: string): string | null {
  const hex = raw.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const NotionTime = z.iso.datetime({ offset: true });
const UserRef = z.object({ id: z.string() });

export const RichText = z.array(z.object({ plain_text: z.string() }));

export const NotionPage = z.object({
  object: z.literal("page"),
  id: z.string(),
  last_edited_time: NotionTime,
  created_by: UserRef.optional(),
  last_edited_by: UserRef.optional(),
  archived: z.boolean().default(false),
  in_trash: z.boolean().default(false),
  url: z.string(),
  parent: z.object({ type: z.string() }).loose(),
  properties: z.record(z.string(), z.object({ type: z.string() }).loose()).default({}),
});
export type NotionPage = z.infer<typeof NotionPage>;

/** What a listing says of an item; anything that is no page is skipped by the caller. */
export const ListedItem = z.object({ object: z.string(), id: z.string(), last_edited_time: NotionTime.optional() }).loose();
export type ListedItem = z.infer<typeof ListedItem>;

export const NotionBlock = z
  .object({
    object: z.literal("block"),
    id: z.string(),
    type: z.string(),
    parent: z.object({ type: z.string() }).loose().optional(),
    has_children: z.boolean().default(false),
    archived: z.boolean().default(false),
    in_trash: z.boolean().default(false),
  })
  .loose();
export type NotionBlock = z.infer<typeof NotionBlock>;

const NotionUser = z.object({
  object: z.literal("user"),
  id: z.string(),
  type: z.string().optional(),
  name: z.string().nullish(),
  person: z.object({ email: z.string().nullish() }).nullish(),
});
export type NotionUser = z.infer<typeof NotionUser>;

const NotionDatabase = z.object({
  object: z.literal("database"),
  id: z.string(),
  parent: z.object({ type: z.string() }).loose().optional(),
  data_sources: z.array(z.object({ id: z.string() })).default([]),
});
export type NotionDatabase = z.infer<typeof NotionDatabase>;

const ListPage = z.object({ results: z.array(z.unknown()), has_more: z.boolean(), next_cursor: z.string().nullable() });
type ListPage = z.infer<typeof ListPage>;

export interface NotionClient {
  /** Every page shared with the integration, newest edit first; stop iterating to stop paging. */
  searchPages(): AsyncGenerator<ListedItem>;
  /** The rows of a data source edited on or after `onOrAfter`, oldest first. */
  queryDataSource(id: string, onOrAfter: string | null): AsyncGenerator<ListedItem>;
  getPage(id: string): Promise<NotionPage | null>;
  getDatabase(id: string): Promise<NotionDatabase | null>;
  /** One block, for its parent: a page in a column or a toggle hangs under a block, not under the page. */
  getBlock(id: string): Promise<NotionBlock | null>;
  /** Throws `NotionError("not-found")` when the block is gone. */
  listChildren(blockId: string): AsyncGenerator<NotionBlock>;
  /** Null when the user is unknown or the integration may not read users. */
  getUser(id: string): Promise<NotionUser | null>;
}

export interface NotionClientOptions {
  token: string | undefined;
  fetch: FetchLike;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

type Answer = { status: "ok"; json: unknown } | { status: "not-found" } | { status: "forbidden" };

/** At most three requests in any second, by the injected clock. */
function rateLimiter(now: () => Date, sleep: (ms: number) => Promise<void>): () => Promise<void> {
  const recent: number[] = [];
  return async function take(): Promise<void> {
    for (;;) {
      const t = now().getTime();
      while (recent.length > 0 && t - (recent[0] ?? t) >= 1000) recent.shift();
      if (recent.length < MAX_PER_SECOND) {
        recent.push(t);
        return;
      }
      await sleep(1000 - (t - (recent[0] ?? t)));
    }
  };
}

function parsed<T>(schema: z.ZodType<T>, json: unknown): T {
  const result = schema.safeParse(json);
  if (!result.success) throw new NotionError("invalid");
  return result.data;
}

export function notionClient(options: NotionClientOptions): NotionClient {
  const take = rateLimiter(options.now, options.sleep);

  async function request(method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
    const token = options.token;
    if (token === undefined || token === "") throw new NotionError("token-missing");
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "notion-version": NOTION_VERSION,
      accept: "application/json",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    for (let attempt = 0; ; attempt++) {
      await take();
      let response: Response;
      try {
        response = await options.fetch(`${BASE}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        if (isTransportError(error)) throw new NotionError("unreachable");
        throw error;
      }
      if (response.status === 429) {
        await response.body?.cancel();
        const waitS = digits(response.headers.get("retry-after")) ?? DEFAULT_RETRY_S;
        if (attempt >= MAX_RATE_LIMIT_RETRIES || waitS > MAX_RETRY_WAIT_S) throw new NotionError("rate-limited");
        await options.sleep(waitS * 1000);
        continue;
      }
      if (response.status === 404) {
        await response.body?.cancel();
        return { status: "not-found" };
      }
      if (response.status === 403) {
        await response.body?.cancel();
        return { status: "forbidden" };
      }
      if (response.status === 401) throw new NotionError("auth-failed");
      if (!response.ok) throw new NotionError(`http-${String(response.status)}`);
      const text = await readLimited(response);
      if (text === null) throw new NotionError("answer-too-large");
      const json = parseJson(text);
      if (json === undefined) throw new NotionError("invalid");
      return { status: "ok", json };
    }
  }

  /** A 403 on content means the integration lost its right: a key problem, never "deleted". */
  async function found<T>(schema: z.ZodType<T>, method: "GET" | "POST", path: string, body?: unknown): Promise<T | null> {
    const answer = await request(method, path, body);
    if (answer.status === "forbidden") throw new NotionError("auth-failed");
    if (answer.status === "not-found") return null;
    return parsed(schema, answer.json);
  }

  async function* paged(next: (cursor: string | undefined) => Promise<ListPage | null>): AsyncGenerator {
    let cursor: string | undefined;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const page = await next(cursor);
      if (page === null) throw new NotionError("not-found");
      yield* page.results;
      if (!page.has_more || page.next_cursor === null) return;
      cursor = page.next_cursor;
    }
    throw new NotionError("too-many-pages");
  }

  async function* items(source: AsyncGenerator): AsyncGenerator<ListedItem> {
    for await (const raw of source) yield parsed(ListedItem, raw);
  }

  function idPath(id: string): string {
    const normalized = normalizeNotionId(id);
    if (normalized === null) throw new NotionError("id-invalid");
    return normalized;
  }

  return {
    searchPages() {
      return items(
        paged((cursor) =>
          found(ListPage, "POST", "/v1/search", {
            filter: { property: "object", value: "page" },
            sort: { timestamp: "last_edited_time", direction: "descending" },
            page_size: PAGE_SIZE,
            ...(cursor === undefined ? {} : { start_cursor: cursor }),
          }),
        ),
      );
    },
    queryDataSource(id, onOrAfter) {
      const path = `/v1/data_sources/${idPath(id)}/query`;
      return items(
        paged((cursor) =>
          found(ListPage, "POST", path, {
            sorts: [{ timestamp: "last_edited_time", direction: "ascending" }],
            page_size: PAGE_SIZE,
            ...(onOrAfter === null ? {} : { filter: { timestamp: "last_edited_time", last_edited_time: { on_or_after: onOrAfter } } }),
            ...(cursor === undefined ? {} : { start_cursor: cursor }),
          }),
        ),
      );
    },
    getPage(id) {
      return found(NotionPage, "GET", `/v1/pages/${idPath(id)}`);
    },
    getDatabase(id) {
      return found(NotionDatabase, "GET", `/v1/databases/${idPath(id)}`);
    },
    getBlock(id) {
      return found(NotionBlock, "GET", `/v1/blocks/${idPath(id)}`);
    },
    async *listChildren(blockId) {
      const base = `/v1/blocks/${idPath(blockId)}/children?page_size=${String(PAGE_SIZE)}`;
      const source = paged((cursor) => found(ListPage, "GET", cursor === undefined ? base : `${base}&start_cursor=${encodeURIComponent(cursor)}`));
      for await (const raw of source) yield parsed(NotionBlock, raw);
    },
    async getUser(id) {
      const answer = await request("GET", `/v1/users/${idPath(id)}`);
      if (answer.status !== "ok") return null;
      return parsed(NotionUser, answer.json);
    },
  };
}
