import { z } from "zod";
import { Day, Instant, Link, ScopeName } from "../domain/schemas.js";
import { EntityRef, EntryRef } from "./kinds.js";

/**
 * Connectors (docs/memory.md §7): a package under `src/connectors/<system>/` with an injected `fetch`
 * and clock, without a database. `ingest` and `link` never write to the foreign system; `handoff`
 * only creates, and changes or closes nothing.
 */

export const CONNECTOR_KINDS = ["ingest", "link", "handoff"] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

/** `<system>:<id>`; the id is also the id of the source that holds the document. */
export const ForeignDocumentId = z.string().regex(/^[a-z][a-z0-9-]{1,31}:[A-Za-z0-9._:-]{1,200}$/);

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

const DocumentSegment = z
  .object({
    n: z.number().int().min(1),
    /** Where in the document: a block id or `property:<name>`. */
    anchor: z.string().min(1).max(200),
    heading_path: z.array(z.string().min(1).max(500)).max(10),
    text: z.string().min(1).max(10_000),
  })
  .strict();

export const ForeignDocument = z
  .object({
    id: ForeignDocumentId,
    title: z.string().min(1).max(500),
    /** Becomes `occurred_at` of the source version. */
    edited_at: Instant,
    /** Mandatory: the way back into the foreign system. */
    link: Link,
    authors: z
      .array(
        z
          .object({
            name: z.string().min(1).max(200),
            user_id: z.string().min(1).max(200).nullable(),
            email: z.string().min(3).max(320).nullable(),
          })
          .strict(),
      )
      .max(50),
    segments: z.array(DocumentSegment).max(50_000),
    attachments: z
      .array(
        z
          .object({
            filename: z.string().min(1).max(500),
            media_type: z.string().min(3).max(200),
            size: z.number().int().nonnegative().nullable(),
          })
          .strict(),
      )
      .max(500),
    /** A new source version exists exactly when this changed. */
    fulltext_sha256: Sha256,
  })
  .strict()
  .refine((d) => d.segments.every((s, i) => s.n === i + 1), { message: "segments are numbered from 1 without gaps", path: ["segments"] });
export type ForeignDocument = z.infer<typeof ForeignDocument>;

export const DocumentChange = z
  .object({
    ref: z.string().min(1).max(300),
    edited_at: Instant,
    /** Stored only after this change was read, so a crash repeats it instead of losing it. */
    next_cursor: z.string().min(1).max(2000),
  })
  .strict();
export type DocumentChange = z.infer<typeof DocumentChange>;

/** The document is deleted or out of reach: a note on the source, nothing is removed. */
export interface GoneDocument {
  gone: true;
}

export interface IngestConnector {
  readonly kind: "ingest";
  /** Every change after `cursor`, oldest first; this reconciliation is the truth, webhooks only speed it up. */
  changes(cursor: string | null): AsyncIterable<DocumentChange>;
  fetch(ref: string): Promise<ForeignDocument | GoneDocument>;
  /**
   * The foreign edit time of a known ref, for a check before quoting (D408): no content, no retry, and no
   * wait past `signal`. Throws an error with a `code` when it fails.
   */
  peek?(ref: string, signal: AbortSignal): Promise<{ state: "present"; edited_at: string } | { state: "gone" }>;
  /** Checks the signature and returns refs only: an event is never read as content. Throws when it fails. */
  verifyEvent?(raw: { headers: Headers; body: Uint8Array }): Promise<string[]>;
}

export const LiveHint = z
  .object({
    url: Link,
    mcp: z
      .object({
        server: z.string().min(1).max(200),
        tool: z.string().min(1).max(200),
        args: z.record(z.string(), z.string()),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type LiveHint = z.infer<typeof LiveHint>;

export interface LinkConnector {
  readonly kind: "link";
  /** The foreign id in `input`, by format alone, without any network. */
  parseRef(input: string): string | null;
  liveHint(ref: string): LiveHint;
}

/**
 * All a handoff carries: statement, due date, debtor and the way back. No quote and no other entry,
 * whatever the foreign system could hold (docs/memory.md §11).
 */
export const HandoffItem = z
  .object({
    statement: z.string().min(10).max(500),
    due: Day.nullable(),
    debtor: z.object({ entity: EntityRef, name: z.string().min(1).max(200) }).strict(),
    ref: EntryRef,
  })
  .strict();
export type HandoffItem = z.infer<typeof HandoffItem>;

export interface HandoffConnector {
  readonly kind: "handoff";
  /** Asked before every attempt, because the foreign system has no idempotency key. */
  findByKey(key: string): Promise<string | null>;
  /** Creates and returns the foreign ref; changes and closes nothing. */
  create(item: HandoffItem, key: string): Promise<string>;
}

export type Connector = IngestConnector | LinkConnector | HandoffConnector;

/** What a connector gets; a database is deliberately not part of it. */
export interface ConnectorRuntime {
  fetch: typeof globalThis.fetch;
  now: () => Date;
  /** The secret named by `token_env`; absent for a `link` connector, which never calls out. */
  token?: string;
}

/** The stable key of a commitment: `outbound_log.key` and the custom field. One task per commitment, so no version. */
export function handoffKey(scope: string, ref: string): string {
  return `groundnote:${scope}:${ref.replace(/@\d+$/, "")}`;
}

/** A row of `outbound_log`: written before the first attempt, so a lost answer cannot create twice. */
export const OutboundEntry = z
  .object({
    key: z.string().min(1).max(300),
    connector: z.string().min(1).max(40),
    entry: EntryRef,
    state: z.enum(["pending", "created", "failed"]),
    external_ref: z.string().min(1).max(200).nullable(),
    attempts: z.number().int().min(0),
    updated_at: Instant,
  })
  .strict()
  .refine((o) => (o.state === "created") === (o.external_ref !== null), {
    message: "external_ref is set exactly when created",
    path: ["external_ref"],
  });
export type OutboundEntry = z.infer<typeof OutboundEntry>;

/**
 * `POST /v1/handoff/report`, right `handoff`: a foreign writer says which task it
 * created, and the commitment leaves `GET /v1/open?handoff=pending` (decision 1 of 2026-11-06).
 */
export const HandoffReport = z
  .object({
    scope: ScopeName,
    entry: EntryRef,
    system: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
    external_ref: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
  })
  .strict();
export type HandoffReport = z.infer<typeof HandoffReport>;

/** A dated change of a handed-off task, from which the decision path sets `state`. */
export const HandoffStatusEvent = z
  .object({
    system: z.string().min(1).max(32),
    external_ref: z.string().min(1).max(200),
    change: z.discriminatedUnion("field", [
      z.object({ field: z.literal("status"), value: z.string().min(1).max(100) }).strict(),
      z.object({ field: z.literal("due"), value: Day.nullable() }).strict(),
    ]),
    at: Instant,
  })
  .strict();
export type HandoffStatusEvent = z.infer<typeof HandoffStatusEvent>;
