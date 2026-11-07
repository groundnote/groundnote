import { readFileSync } from "node:fs";

/**
 * An in-memory Notion behind a fake `fetch`, built from `test/fixtures/feeders/notion/workspace.json`.
 * Pages are short (two items) so every listing pages; ties in time come back in reverse id order, so the
 * connector has to sort them itself. Every call is recorded with the fake clock's time.
 */

export const TOKEN = "secret_invented_token";
export const START = Date.parse("2026-03-13T00:00:00.000Z");

type Json = Record<string, unknown>;

export interface World {
  users: Record<string, Json>;
  pages: Record<string, Json & { last_edited_time: string; archived?: boolean; in_trash?: boolean }>;
  blocks: Record<string, Json[]>;
  databases: Record<string, Json>;
  data_sources: Record<string, string[]>;
  shared: string[];
}

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Json | null;
  at: number;
}

export function loadWorld(): World {
  const url = new URL("../../fixtures/feeders/notion/workspace.json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as World;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const notFound = () => json(404, { object: "error", status: 404, code: "object_not_found", message: "Could not find object." });

export class FakeNotion {
  readonly world: World;
  readonly calls: Call[] = [];
  readonly slept: number[] = [];
  /** Answers given before any routing, one per call, e.g. a 429. */
  readonly injected: Response[] = [];
  private clock = START;

  constructor(
    world: World = loadWorld(),
    private readonly pageSize = 2,
  ) {
    this.world = world;
  }

  now = (): Date => new Date(this.clock);

  sleep = (ms: number): Promise<void> => {
    this.slept.push(ms);
    this.clock += ms;
    return Promise.resolve();
  };

  /** A later edit of a page, as Notion would show it. */
  edit(id: string, at: string, change: (page: World["pages"][string]) => void = () => undefined): void {
    const page = this.world.pages[id];
    if (page === undefined) throw new Error(`no page ${id}`);
    page.last_edited_time = at;
    change(page);
  }

  fetch = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Json) : null;
    this.calls.push({ method: init.method ?? "GET", url, headers, body, at: this.clock });
    const injected = this.injected.shift();
    if (injected !== undefined) return Promise.resolve(injected);
    if (headers.authorization !== `Bearer ${TOKEN}`) return Promise.resolve(json(401, { code: "unauthorized" }));
    return Promise.resolve(this.route(init.method ?? "GET", url, body));
  };

  private route(method: string, url: URL, body: Json | null): Response {
    const path = url.pathname;
    let m: RegExpMatchArray | null;
    if (method === "POST" && path === "/v1/search") return this.search(body ?? {});
    if (method === "POST" && (m = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(path))) return this.query(m[1] ?? "", body ?? {});
    if (method !== "GET") return json(400, { code: "invalid_request_url" });
    if ((m = /^\/v1\/pages\/([^/]+)$/.exec(path))) return this.one(this.world.pages, m[1]);
    if ((m = /^\/v1\/users\/([^/]+)$/.exec(path))) return this.one(this.world.users, m[1]);
    if ((m = /^\/v1\/databases\/([^/]+)$/.exec(path))) return this.one(this.world.databases, m[1]);
    if ((m = /^\/v1\/blocks\/([^/]+)\/children$/.exec(path))) return this.children(m[1] ?? "", url.searchParams.get("start_cursor"));
    if ((m = /^\/v1\/blocks\/([^/]+)$/.exec(path))) return this.block(m[1] ?? "");
    return json(400, { code: "invalid_request_url" });
  }

  /** A block with its parent, as Notion gives it: the page or block whose children list holds it. */
  private block(id: string): Response {
    for (const [holder, children] of Object.entries(this.world.blocks)) {
      const found = (children as { id: string }[]).find((child) => child.id === id);
      if (found === undefined) continue;
      const parent = holder in this.world.pages ? { type: "page_id", page_id: holder } : { type: "block_id", block_id: holder };
      return json(200, { ...found, parent });
    }
    return notFound();
  }

  private one(table: Record<string, Json>, id: string | undefined): Response {
    const found = id === undefined ? undefined : table[id];
    return found === undefined ? notFound() : json(200, found);
  }

  private list(items: unknown[], cursor: unknown): Response {
    const start = typeof cursor === "string" ? Number(cursor) : 0;
    const end = start + this.pageSize;
    const hasMore = end < items.length;
    return json(200, { object: "list", results: items.slice(start, end), has_more: hasMore, next_cursor: hasMore ? String(end) : null });
  }

  private byTime(ids: string[], direction: "asc" | "desc"): World["pages"][string][] {
    const pages = ids.flatMap((id) => {
      const page = this.world.pages[id];
      return page === undefined ? [] : [page];
    });
    const sign = direction === "asc" ? 1 : -1;
    return pages.sort((a, b) => {
      if (a.last_edited_time !== b.last_edited_time) return a.last_edited_time < b.last_edited_time ? -sign : sign;
      return String(a.id) < String(b.id) ? 1 : -1;
    });
  }

  private search(body: Json): Response {
    const visible = this.world.shared.filter((id) => {
      const page = this.world.pages[id];
      return page !== undefined && page.archived !== true && page.in_trash !== true;
    });
    return this.list(this.byTime(visible, "desc"), body.start_cursor);
  }

  private query(id: string, body: Json): Response {
    const rows = this.world.data_sources[id];
    if (rows === undefined) return notFound();
    const filter = body.filter as { last_edited_time?: { on_or_after?: string } } | undefined;
    const since = filter?.last_edited_time?.on_or_after;
    const pages = this.byTime(rows, "asc").filter((p) => since === undefined || p.last_edited_time >= since);
    return this.list(pages, body.start_cursor);
  }

  private children(id: string, cursor: string | null): Response {
    const blocks = this.world.blocks[id];
    if (blocks !== undefined) return this.list(blocks, cursor);
    if (this.world.pages[id] !== undefined) return this.list([], cursor);
    return notFound();
  }
}
