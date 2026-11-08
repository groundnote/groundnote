import { createHash } from "node:crypto";
import type { DocumentChange, ForeignDocument, GoneDocument, HandoffConnector, HandoffItem, IngestConnector, LinkConnector, LiveHint } from "../connector.js";

/** What the fake takes of a page; the rest of a `ForeignDocument` follows from it. */
export interface FakePage {
  ref: string;
  title: string;
  edited_at: string;
  text: readonly string[];
  /** The heading path of each text, by position; absent or empty for none. */
  headings?: readonly (readonly string[])[];
}

const SIGNATURE_HEADER = "x-fake-signature";

/** Pages in memory; the cursor is the position in the change list. */
export class FakeIngestConnector implements IngestConnector {
  readonly kind = "ingest" as const;
  private readonly pages = new Map<string, FakePage>();
  private readonly log: DocumentChange[] = [];

  constructor(private readonly system = "fake") {}

  /** A new or changed page; it appears in `changes` even if its event is lost. */
  put(page: FakePage): void {
    this.pages.set(page.ref, page);
    this.log.push({ ref: page.ref, edited_at: page.edited_at, next_cursor: String(this.log.length + 1) });
  }

  /** Changes what a page holds without a change in `changes`: what a reader of an older form did not keep. */
  restate(page: FakePage): void {
    this.pages.set(page.ref, page);
  }

  remove(ref: string, edited_at: string): void {
    this.pages.delete(ref);
    this.log.push({ ref, edited_at, next_cursor: String(this.log.length + 1) });
  }

  async *changes(cursor: string | null): AsyncIterable<DocumentChange> {
    const pending = this.log.slice(cursor === null ? 0 : Number(cursor));
    for (const change of pending) yield await Promise.resolve(change);
  }

  fetch(ref: string): Promise<ForeignDocument | GoneDocument> {
    const page = this.pages.get(ref);
    if (page === undefined) return Promise.resolve({ gone: true });
    const headings = page.text.map((_, i) => [...(page.headings?.[i] ?? [])]);
    const fulltext = headings.some((h) => h.length > 0) ? `${page.text.join("\n")}\n${JSON.stringify(headings)}` : page.text.join("\n");
    return Promise.resolve({
      id: `${this.system}:${ref}`,
      title: page.title,
      edited_at: page.edited_at,
      link: `https://example.org/${this.system}/${ref}`,
      authors: [],
      segments: page.text.map((text, i) => ({ n: i + 1, anchor: `block-${String(i + 1)}`, heading_path: headings[i] ?? [], text })),
      attachments: [],
      fulltext_sha256: createHash("sha256").update(fulltext).digest("hex"),
    });
  }

  /** The body is JSON `{"refs": […]}`; the header must say `valid`. Content of an event is never returned. */
  verifyEvent(raw: { headers: Headers; body: Uint8Array }): Promise<string[]> {
    if (raw.headers.get(SIGNATURE_HEADER) !== "valid") return Promise.reject(new Error("invalid signature"));
    const body = JSON.parse(new TextDecoder().decode(raw.body)) as { refs: string[] };
    return Promise.resolve(body.refs);
  }
}

/** Recognises `fake-<digits>` and names a live hint for it. */
export class FakeLinkConnector implements LinkConnector {
  readonly kind = "link" as const;

  parseRef(input: string): string | null {
    return /^fake-\d+$/.test(input) ? input : null;
  }

  liveHint(ref: string): LiveHint {
    return {
      url: `https://example.org/fake/${ref}`,
      mcp: { server: "fake", tool: "fake_read", args: { id: ref } },
    };
  }
}

/** Keeps tasks by key; `loseNextAnswer` makes a create land while its answer goes missing. */
export class FakeHandoffConnector implements HandoffConnector {
  readonly kind = "handoff" as const;
  readonly created: { key: string; item: HandoffItem; ref: string }[] = [];
  private losing = false;

  loseNextAnswer(): void {
    this.losing = true;
  }

  findByKey(key: string): Promise<string | null> {
    return Promise.resolve(this.created.find((task) => task.key === key)?.ref ?? null);
  }

  create(item: HandoffItem, key: string): Promise<string> {
    const ref = `task-${String(this.created.length + 1)}`;
    this.created.push({ key, item, ref });
    if (!this.losing) return Promise.resolve(ref);
    this.losing = false;
    return Promise.reject(new Error("answer lost"));
  }
}
