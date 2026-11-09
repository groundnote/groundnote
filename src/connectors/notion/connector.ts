import { z } from "zod";
import type { IngestConnectorConfig } from "../../config/memory/connectors.js";
import { ForeignDocument, type ConnectorRuntime, type DocumentChange, type GoneDocument, type IngestConnector } from "../../contracts/connector.js";
import { normalizeNotionId, notionClient, NotionError, type ListedItem, type NotionBlock, type NotionClient, type NotionPage } from "./client.js";
import {
  attachmentOf,
  blockText,
  fulltextSha256,
  HEADING_LEVEL,
  HeadingPath,
  pageTitle,
  propertySegments,
  splitText,
  type AttachmentDraft,
  type SegmentDraft,
} from "./document.js";
import { verifiedRefs } from "./webhook.js";

export { isVerificationRequest } from "./webhook.js";

/**
 * Ingest connector for Notion (docs/memory.md §7). Reads only, has no database and keeps no state: the
 * cursor it hands out is the whole state. Per root it remembers the newest `last_edited_time` read and,
 * as tie-breaker, the page id; a change is stored only after it was read, so a crash repeats it.
 */

export interface NotionConnectorOptions {
  /** The `verification_token` of the webhook subscription; without it every signed event is refused. */
  webhookSecret?: string | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** How deep blocks are read within one page. */
  maxBlockDepth?: number | undefined;
  /** How many blocks of one page are read; the rest of a larger page is left out, always the same rest. */
  maxBlocks?: number | undefined;
  /** How many levels of subpages a `page:` root reaches. */
  maxPageDepth?: number | undefined;
}

const DEFAULT_MAX_BLOCK_DEPTH = 8;
const DEFAULT_MAX_BLOCKS = 5000;
const DEFAULT_MAX_PAGE_DEPTH = 5;
/** Pages one `page:` root visits in one pass. */
const MAX_TREE_PAGES = 5000;
const MAX_CURSOR = 2000;
const MAX_AUTHORS = 50;

/** Pages, subpages and databases are documents of their own and are not read into their parent. */
const OWN_DOCUMENTS = new Set(["child_page", "child_database"]);

const Mark = z.object({ t: z.iso.datetime(), id: z.string() }).strict();
type Mark = z.infer<typeof Mark>;
const CursorState = z.record(z.string(), Mark);

const SyncedFrom = z.object({ synced_from: z.object({ block_id: z.string() }).nullish() });

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoMs(time: string): string {
  return new Date(time).toISOString();
}

/**
 * Notion gives `last_edited_time` to the minute, so a page edited later in the minute of the cursor
 * carries the same time. Each pass reads that last minute again; a repeat makes no version, because
 * the runtime stores only a changed `fulltext_sha256`.
 */
const LOOKBACK_MS = 60_000;

function lookback(since: Mark | undefined): Mark | undefined {
  return since === undefined ? undefined : { t: new Date(Date.parse(since.t) - LOOKBACK_MS).toISOString(), id: "" };
}

function later(a: Mark | undefined, b: Mark): Mark {
  return a !== undefined && compareMarks(a, b) > 0 ? a : b;
}

function isAfter(mark: Mark, since: Mark | undefined): boolean {
  if (since === undefined) return true;
  return mark.t > since.t || (mark.t === since.t && mark.id > since.id);
}

function compareMarks(a: Mark, b: Mark): number {
  if (a.t !== b.t) return a.t < b.t ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function markOf(item: ListedItem): Mark | null {
  if (item.object !== "page" || item.last_edited_time === undefined) return null;
  const id = normalizeNotionId(item.id);
  return id === null ? null : { t: isoMs(item.last_edited_time), id };
}

function parseCursor(cursor: string | null, roots: readonly string[]): Map<string, Mark> {
  const state = new Map<string, Mark>();
  if (cursor === null) return state;
  let json: unknown;
  try {
    json = JSON.parse(cursor);
  } catch (error) {
    if (error instanceof SyntaxError) throw new NotionError("cursor-invalid");
    throw error;
  }
  const parsed = CursorState.safeParse(json);
  if (!parsed.success) throw new NotionError("cursor-invalid");
  for (const root of roots) {
    const mark = parsed.data[root];
    if (mark !== undefined) state.set(root, mark);
  }
  return state;
}

function encodeCursor(state: Map<string, Mark>): string {
  const text = JSON.stringify(Object.fromEntries(state));
  if (text.length > MAX_CURSOR) throw new NotionError("cursor-too-long");
  return text;
}

function rootId(root: string): string {
  const id = normalizeNotionId(root.slice(root.indexOf(":") + 1));
  if (id === null) throw new NotionError("root-invalid");
  return id;
}

interface Limits {
  maxBlockDepth: number;
  maxBlocks: number;
  maxPageDepth: number;
}

/**
 * The blocks of a page in reading order. Subpages and databases are listed but not entered; a nested
 * block that is gone or not shared (a synced block from elsewhere) is skipped, a gone page throws.
 */
async function* walkBlocks(client: NotionClient, pageId: string, limits: Limits): AsyncGenerator<NotionBlock> {
  const budget = { left: limits.maxBlocks };
  async function* walk(id: string, depth: number): AsyncGenerator<NotionBlock> {
    try {
      for await (const block of client.listChildren(id)) {
        if (budget.left <= 0) return;
        budget.left -= 1;
        if (block.archived || block.in_trash) continue;
        yield block;
        if (!block.has_children || OWN_DOCUMENTS.has(block.type) || depth + 1 >= limits.maxBlockDepth) continue;
        const original = block.type === "synced_block" ? SyncedFrom.safeParse(block.synced_block).data?.synced_from?.block_id : undefined;
        yield* walk(original ?? block.id, depth + 1);
      }
    } catch (error) {
      if (depth > 0 && error instanceof NotionError && error.code === "not-found") return;
      throw error;
    }
  }
  yield* walk(pageId, 0);
}

function isRow(page: NotionPage): boolean {
  return page.parent.type === "data_source_id" || page.parent.type === "database_id";
}

export function notionConnector(config: IngestConnectorConfig, runtime: ConnectorRuntime, opts: NotionConnectorOptions = {}): IngestConnector {
  const client = notionClient({ token: runtime.token, fetch: runtime.fetch, now: runtime.now, sleep: opts.sleep ?? realSleep });
  const limits: Limits = {
    maxBlockDepth: opts.maxBlockDepth ?? DEFAULT_MAX_BLOCK_DEPTH,
    maxBlocks: opts.maxBlocks ?? DEFAULT_MAX_BLOCKS,
    maxPageDepth: opts.maxPageDepth ?? DEFAULT_MAX_PAGE_DEPTH,
  };
  const roots = [...new Set(config.roots)];
  /** The roots in the form ids are compared in: `page:<id>` and `data_source:<id>`, lowercased with dashes. */
  const rootSet = new Set(roots.filter((root) => root !== "workspace").map((root) => `${root.startsWith("data_source:") ? "data_source" : "page"}:${rootId(root)}`));

  function keep(out: Map<string, Mark>, mark: Mark | null, since: Mark | undefined): void {
    if (mark === null || !isAfter(mark, since)) return;
    const known = out.get(mark.id);
    if (known === undefined || known.t < mark.t) out.set(mark.id, mark);
  }

  /** The search sorts by `last_edited_time` only, newest first: read back to the cursor's time, ties included. */
  async function fromWorkspace(since: Mark | undefined, out: Map<string, Mark>): Promise<void> {
    for await (const item of client.searchPages()) {
      const mark = markOf(item);
      if (mark !== null && since !== undefined && mark.t < since.t) return;
      keep(out, mark, since);
    }
  }

  async function fromDataSource(id: string, since: Mark | undefined, out: Map<string, Mark>): Promise<void> {
    for await (const item of client.queryDataSource(id, since?.t ?? null)) keep(out, markOf(item), since);
  }

  async function fromDatabase(id: string, since: Mark | undefined, out: Map<string, Mark>): Promise<void> {
    const database = await client.getDatabase(id);
    for (const source of database?.data_sources ?? []) {
      const sourceId = normalizeNotionId(source.id);
      if (sourceId !== null) await fromDataSource(sourceId, since, out);
    }
  }

  /** The page, its subpages down to `maxPageDepth` and the rows of the databases on them. */
  async function fromPageTree(id: string, since: Mark | undefined, out: Map<string, Mark>): Promise<void> {
    const queue: { id: string; depth: number }[] = [{ id, depth: 0 }];
    const seen = new Set<string>();
    while (queue.length > 0 && seen.size < MAX_TREE_PAGES) {
      const next = queue.shift();
      if (next === undefined || seen.has(next.id)) continue;
      seen.add(next.id);
      const page = await client.getPage(next.id);
      if (page === null) continue;
      keep(out, { t: isoMs(page.last_edited_time), id: next.id }, since);
      if (page.archived || page.in_trash || next.depth >= limits.maxPageDepth) continue;
      try {
        for await (const block of walkBlocks(client, next.id, limits)) {
          const childId = normalizeNotionId(block.id);
          if (childId === null) continue;
          if (block.type === "child_page") queue.push({ id: childId, depth: next.depth + 1 });
          if (block.type === "child_database") await fromDatabase(childId, since, out);
        }
      } catch (error) {
        if (!(error instanceof NotionError && error.code === "not-found")) throw error;
      }
    }
  }

  const parentId = (parent: { type: string } & Record<string, unknown>, key: string): string | null => {
    const value = parent[key];
    return typeof value === "string" ? normalizeNotionId(value) : null;
  };

  /**
   * Whether a page lies under a configured root. A signed event can name any page shared with the
   * integration, also one outside the roots; such a page is never read. The way up follows page, block
   * and database parents, at most `maxPageDepth` + `maxBlockDepth` + 2 steps; a way that ends elsewhere or
   * runs longer counts as outside.
   */
  async function withinRoots(id: string, page: NotionPage): Promise<boolean> {
    if (roots.includes("workspace") || rootSet.has(`page:${id}`)) return true;
    let parent: ({ type: string } & Record<string, unknown>) | undefined = page.parent;
    for (let step = 0; parent !== undefined && step <= limits.maxPageDepth + limits.maxBlockDepth + 2; step += 1) {
      if (parent.type === "data_source_id") {
        const source = parentId(parent, "data_source_id");
        if (source !== null && rootSet.has(`data_source:${source}`)) return true;
        const databaseId = parentId(parent, "database_id");
        parent = databaseId === null ? undefined : (await client.getDatabase(databaseId))?.parent;
      } else if (parent.type === "database_id") {
        const databaseId = parentId(parent, "database_id");
        parent = databaseId === null ? undefined : (await client.getDatabase(databaseId))?.parent;
      } else if (parent.type === "page_id") {
        const pageId = parentId(parent, "page_id");
        if (pageId === null) return false;
        if (rootSet.has(`page:${pageId}`)) return true;
        parent = (await client.getPage(pageId))?.parent;
      } else if (parent.type === "block_id") {
        const blockId = parentId(parent, "block_id");
        parent = blockId === null ? undefined : (await client.getBlock(blockId))?.parent;
      } else {
        return false;
      }
    }
    return false;
  }

  async function marksOf(root: string, since: Mark | undefined): Promise<Mark[]> {
    const out = new Map<string, Mark>();
    if (root === "workspace") await fromWorkspace(since, out);
    else if (root.startsWith("data_source:")) await fromDataSource(rootId(root), since, out);
    else await fromPageTree(rootId(root), since, out);
    return [...out.values()].sort(compareMarks);
  }

  async function authorsOf(page: NotionPage): Promise<ForeignDocument["authors"]> {
    const ids = [page.created_by?.id, page.last_edited_by?.id].flatMap((raw) => {
      const id = raw === undefined ? null : normalizeNotionId(raw);
      return id === null ? [] : [id];
    });
    const authors: ForeignDocument["authors"] = [];
    for (const id of [...new Set(ids)].slice(0, MAX_AUTHORS)) {
      const user = await client.getUser(id);
      const name = user?.name?.trim() ?? "";
      if (name === "") continue;
      const email = user?.person?.email?.trim() ?? "";
      authors.push({ name: name.slice(0, 200), user_id: id, email: email.length >= 3 && email.length <= 320 ? email : null });
    }
    return authors;
  }

  async function documentOf(id: string, page: NotionPage): Promise<ForeignDocument | GoneDocument> {
    const drafts: SegmentDraft[] = isRow(page) ? propertySegments(page) : [];
    const attachments: AttachmentDraft[] = [];
    const headings = new HeadingPath();
    try {
      for await (const block of walkBlocks(client, id, limits)) {
        const attachment = attachmentOf(block);
        if (attachment !== null && attachments.length < 500) attachments.push(attachment);
        const text = blockText(block);
        const level = HEADING_LEVEL[block.type];
        const path = level === undefined ? headings.current() : headings.enter(level, text);
        const anchor = (normalizeNotionId(block.id) ?? block.id).slice(0, 200);
        for (const part of splitText(text)) drafts.push({ anchor, heading_path: path, text: part });
      }
    } catch (error) {
      if (error instanceof NotionError && error.code === "not-found") return { gone: true };
      throw error;
    }
    const segments = drafts.map((d, i) => ({ n: i + 1, ...d }));
    return ForeignDocument.parse({
      id: `notion:${id}`,
      title: pageTitle(page),
      edited_at: isoMs(page.last_edited_time),
      link: page.url,
      authors: await authorsOf(page),
      segments,
      attachments,
      fulltext_sha256: fulltextSha256(segments),
    });
  }

  return {
    kind: "ingest",

    async *changes(cursor: string | null): AsyncIterable<DocumentChange> {
      const state = parseCursor(cursor, roots);
      for (const root of roots) {
        for (const mark of await marksOf(root, lookback(state.get(root)))) {
          // The cursor never moves back: a page of the re-read minute is read again, not the cursor.
          state.set(root, later(state.get(root), mark));
          yield { ref: mark.id, edited_at: mark.t, next_cursor: encodeCursor(state) };
        }
      }
    },

    async fetch(ref: string): Promise<ForeignDocument | GoneDocument> {
      const id = normalizeNotionId(ref);
      if (id === null) throw new NotionError("ref-invalid");
      const page = await client.getPage(id);
      if (page === null || page.archived || page.in_trash) return { gone: true };
      // Outside the roots is as good as gone for this connector: a page moved out gets its note.
      if (!(await withinRoots(id, page))) return { gone: true };
      return documentOf(id, page);
    },

    /** Gone as `fetch` sees it without a request more: not found, archived or in the trash. */
    async peek(ref: string, signal: AbortSignal): Promise<{ state: "present"; edited_at: string } | { state: "gone" }> {
      const id = normalizeNotionId(ref);
      if (id === null) throw new NotionError("ref-invalid");
      const page = await client.peekPage(id, signal);
      if (page === null || page.archived || page.in_trash) return { state: "gone" };
      return { state: "present", edited_at: isoMs(page.last_edited_time) };
    },

    verifyEvent(raw: { headers: Headers; body: Uint8Array }): Promise<string[]> {
      return new Promise((resolve) => {
        resolve(verifiedRefs(opts.webhookSecret, raw));
      });
    },
  };
}
