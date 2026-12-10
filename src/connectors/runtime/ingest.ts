import type { IngestConnectorConfig } from "../../config/memory/connectors.js";
import { agentEmailsOf } from "../../config/file.js";
import type { ForeignDocument, IngestConnector } from "../../contracts/connector.js";
import type { Db } from "../../db/connection.js";
import { searchSettings } from "../../domain/rules.js";
import { checkProducedRequest, isBlankLabel, isParticipantName, Participant, asciiLowerCase, type SourceRequest } from "../../domain/source-schemas.js";
import { recordSourceEvent } from "../../domain/sources.js";
import { openScope, storeNotified } from "../../feeders/ingest.js";
import { splitLongBlock } from "../../feeders/jamie-transcript.js";
import { RunnerCounters, type MemoryRunner, type MemoryRunnerStatus, type RunnerDeps } from "./runner.js";
import { clearPending, countItems, cursorOf, dropCursor, itemOf, pendingOf, saveItem, setCursorOf, type Owner } from "./state.js";

/**
 * The service runtime of an `ingest` connector (docs/memory.md §7): it alone writes. It drives
 * `changes()` (the truth) and the refs a webhook queued (only faster), reads each document fresh,
 * stores it as a source of its connector's one scope, and notes a page that went away. A new
 * version exists only when the document's text changed; `source-refresh` then rechecks the quotes.
 */

const MINUTE_MS = 60_000;
/** Refs a webhook may queue are read in batches, so one burst cannot starve the reconciliation. */
const PENDING_PER_TICK = 50;
/** Documents per pass of the reconciliation; the cursor resumes where a pass stopped. */
const CHANGES_PER_TICK = 200;
const NO_TITLE = "(no title)";
const CURSOR = "changes";
const LAST_POLL = "last-poll";
/**
 * The form a document is stored in. A connector whose items were read in another form reads every document
 * once more (D402): the reconciliation starts over, and an item read before `reread` began counts as unread.
 * Each read stores through `storeSource` as usual, so a document that only gains its form becomes a new
 * version of its own feeder, and one that does not differs in nothing and stores nothing.
 */
export const DOCUMENT_FORMAT = "notion-doc/2";
const FORMAT = "format";
const REREAD = "reread";

/** `mail-no-text` cannot happen for a Notion page; it stays in the type because the one check of §6.1a names it. */
export type DocumentRefusal = "source-invalid" | "source-control-char" | "source-too-large" | "mail-no-text";

/** A document as a `notion` source: blocks become segments, authors participants, nothing else is kept. */
export function documentRequest(doc: ForeignDocument, scope: string, limits: { source_max_bytes: number; segment_max_bytes: number }): { ok: true; request: SourceRequest } | { ok: false; code: DocumentRefusal } {
  const participants = doc.authors.flatMap((author) => {
    if (!isParticipantName(author.name)) return [];
    const address = Participant.shape.address.safeParse(author.email === null ? null : asciiLowerCase(author.email));
    return [{ name: author.name, address: address.success ? address.data : null }];
  });
  const unique = [...new Map(participants.map((p) => [`${p.name}\u0000${p.address ?? ""}`, p])).values()];
  const segments = doc.segments.flatMap((segment) => {
    // A blank heading names nothing; a segment with none above it keeps no path (D402).
    const path = segment.heading_path.filter((heading) => !isBlankLabel(heading));
    return splitLongBlock(segment.text).map((text) => (path.length === 0 ? { start_s: 0, speaker: null, text } : { start_s: 0, speaker: null, text, heading_path: path }));
  });
  const checked = checkProducedRequest(
    {
      scope,
      source: { kind: "notion", id: doc.id, title: isBlankLabel(doc.title) ? NO_TITLE : doc.title, occurred_at: doc.edited_at, sender: null, link: doc.link },
      segments: segments.length === 0 ? [{ start_s: 0, speaker: null, text: isBlankLabel(doc.title) ? NO_TITLE : doc.title }] : segments,
      attachments: doc.attachments.map((a) => ({ filename: a.filename, media_type: a.media_type, size: a.size, external: null, text: null, text_origin: null })),
      ...(unique.length === 0 ? {} : { participants: unique }),
    },
    limits,
  );
  return checked.ok ? { ok: true, request: checked.request } : { ok: false, code: checked.code };
}

export function connectorOwner(id: string): Owner {
  return `connector:${id}`;
}

/** A change whose document fails this many passes in a row is passed over, so one page cannot hold the cursor. */
const MAX_ATTEMPTS = 3;
/** Codes of a passing trouble: the pass ends and tries again at the next poll, without counting an attempt. */
const TRANSIENT = /^(?:rate-limited|unreachable|timeout|http-5\d\d)$/;
/** A passing trouble of one document that lasts this long is no longer passing: the change is passed over. */
const TROUBLE_LIMIT_MS = 24 * 60 * MINUTE_MS;
/**
 * A foreign edit time is trusted to the minute only (Notion keeps `last_edited_time` so), with one more
 * minute for the clocks: an item read this long after its edit time cannot have a later edit of that minute.
 */
const SETTLED_MS = 2 * MINUTE_MS;
const CODE = /^[a-z][a-z0-9-]{1,60}$/;

/**
 * D322: the item was read at the foreign edit time `upstreamEditedAt` or later, and after that edit's
 * minute was over, so no later edit of the same minute can be missing. Also the rule of a check before
 * quoting (D408).
 */
export function settledCurrent(item: { edited_at?: string | null; seen_at?: string }, upstreamEditedAt: string): boolean {
  if (item.edited_at === null || item.edited_at === undefined || item.seen_at === undefined) return false;
  const stored = Date.parse(item.edited_at);
  return Date.parse(upstreamEditedAt) <= stored && Date.parse(item.seen_at) >= stored + SETTLED_MS;
}

/** A failure the connector reported (its own error with a `code`), as against a fault of the runtime. */
class ConnectorFailure {
  constructor(readonly code: string) {}
}

/** Calls into the connector: anything it throws is the foreign system's failure and becomes a code. */
async function fromConnector<T>(call: () => Promise<T>): Promise<T | ConnectorFailure> {
  try {
    return await call();
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
    return new ConnectorFailure(typeof code === "string" && CODE.test(code) ? code : "connector-failed");
  }
}

export function ingestRuntime(config: IngestConnectorConfig, connector: IngestConnector, deps: RunnerDeps): MemoryRunner {
  const owner = connectorOwner(config.id);
  const counters = new RunnerCounters();
  let lastSuccess: string | null = null;
  let failing: string | null = null;
  let running: Promise<void> | null = null;
  /** The last reconciliation of this process failed: a re-read then waits for the poll like any pass. */
  let reconcileFailed = false;

  function fail(code: string): void {
    counters.count("failed");
    // Once per change of state: a scope that stays unavailable would otherwise warn every tick.
    if (failing !== code) deps.log.warn("connector-failed", { connector: config.id, code });
    failing = code;
  }

  /** Marks a known source as gone once, and as back once when it returns; nothing is removed. */
  function noteState(db: Db, ref: string, sourceId: string, state: "present" | "gone", seen: { contentSha: string | null; editedAt: string | null }): void {
    const known = itemOf(deps.ops, owner, ref);
    if (known === undefined && state === "gone") return;
    if (known !== undefined && known.state !== state) {
      recordSourceEvent(db, { sourceId: known.source_id, kind: state === "gone" ? "deleted-upstream" : "restored-upstream", actor: owner, ref: null, at: deps.now() });
      counters.count(state === "gone" ? "gone" : "restored");
    }
    saveItem(deps.ops, owner, { external_id: ref, scope: config.scope, source_id: known?.source_id ?? sourceId, state, content_sha: seen.contentSha, edited_at: seen.editedAt }, deps.now());
  }

  /** Reads one document fresh and stores it; a failure of the connector comes back as such, a fault of the store throws. */
  async function ingest(db: Db, ref: string): Promise<ConnectorFailure | null> {
    const doc = await fromConnector(() => connector.fetch(ref));
    if (doc instanceof ConnectorFailure) return doc;
    if ("gone" in doc) {
      const known = itemOf(deps.ops, owner, ref);
      if (known !== undefined) noteState(db, ref, known.source_id, "gone", { contentSha: null, editedAt: null });
      return null;
    }
    const known = itemOf(deps.ops, owner, ref);
    if (known?.state === "present" && known.content_sha === doc.fulltext_sha256) {
      // §7: a new version exists only when the text changed; an edit of nothing but the time is no version.
      counters.count("unchanged");
      saveItem(deps.ops, owner, { ...known, edited_at: doc.edited_at }, deps.now());
      return null;
    }
    const built = documentRequest(doc, config.scope, deps.config.limits);
    if (!built.ok) {
      counters.count(`refused:${built.code}`);
      return null;
    }
    const result = storeNotified(db, built.request, { feeder: owner, now: deps.now(), search: searchSettings(deps.config), approval: deps.config.approval, log: deps.log, release: deps.release, agentEmails: agentEmailsOf(deps.config), feeders: deps.config.feeders, ...deps.standing }, { listener: deps.listener, extract: config.extract === "all" });
    if (!result.ok) {
      counters.count(`conflict:${result.conflict}`);
      deps.log.warn("connector-conflict", { connector: config.id, scope: config.scope, reason: result.conflict });
      return null;
    }
    if (result.foreignCopy) counters.count("foreign-copy");
    else if (result.stored.created) counters.count(result.stored.version === 1 ? "stored" : "new-version");
    else counters.count("unchanged");
    if (result.refresh?.wroteVersions === true || result.passages) deps.scopes.recordWrite(config.scope);
    noteState(db, ref, result.stored.id, "present", { contentSha: doc.fulltext_sha256, editedAt: doc.edited_at });
    return null;
  }

  /**
   * A page ref is read at once; an event of a whole data source or database only makes the reconciliation
   * due now. A ref the connector cannot read is dropped: the reconciliation is the truth and finds it again.
   */
  async function drainPending(db: Db): Promise<boolean> {
    let reconcileNow = false;
    for (const ref of pendingOf(deps.ops, owner, PENDING_PER_TICK)) {
      if (ref.startsWith("data_source:") || ref.startsWith("database:")) reconcileNow = true;
      else {
        const failure = await ingest(db, ref);
        if (failure !== null) {
          counters.count(`pending-failed:${failure.code}`);
          deps.log.warn("connector-pending-failed", { connector: config.id, code: failure.code });
        }
      }
      clearPending(deps.ops, owner, ref);
    }
    return reconcileNow;
  }

  function pollDue(): boolean {
    const last = cursorOf(deps.ops, owner, LAST_POLL);
    return last === null || deps.now().getTime() - Date.parse(last) >= config.poll_minutes * MINUTE_MS;
  }

  /**
   * An item read at this edit or later, and read after that edit's minute was over: the reconciliation's
   * re-read of its last minute costs no request. One read within the minute is read once more, so a
   * second edit in the same minute is not lost.
   */
  function alreadyRead(ref: string, editedAt: string): boolean {
    const known = itemOf(deps.ops, owner, ref);
    if (known?.state !== "present" || known.edited_at === null || known.edited_at === undefined || known.seen_at === undefined) return false;
    const reread = cursorOf(deps.ops, owner, REREAD);
    if (reread !== null && Date.parse(known.seen_at) < Date.parse(reread)) return false;
    return settledCurrent(known, editedAt);
  }

  function forget(ref: string): void {
    dropCursor(deps.ops, owner, `attempts:${ref}`);
    dropCursor(deps.ops, owner, `troubled-since:${ref}`);
  }

  function passOver(ref: string, failure: ConnectorFailure): true {
    forget(ref);
    counters.count(`skipped:${failure.code}`);
    deps.log.warn("connector-change-skipped", { connector: config.id, code: failure.code });
    return true;
  }

  /**
   * Notes a failed read of one change; true when it is to be passed over: after three polls with a lasting
   * code, or after a passing trouble of this one document that lasted a day.
   */
  function giveUp(ref: string, failure: ConnectorFailure): boolean {
    if (TRANSIENT.test(failure.code)) {
      const stream = `troubled-since:${ref}`;
      const since = cursorOf(deps.ops, owner, stream);
      if (since === null) {
        setCursorOf(deps.ops, owner, stream, deps.now().toISOString(), deps.now());
        return false;
      }
      return deps.now().getTime() - Date.parse(since) >= TROUBLE_LIMIT_MS ? passOver(ref, failure) : false;
    }
    const stream = `attempts:${ref}`;
    const attempts = Number(cursorOf(deps.ops, owner, stream) ?? "0") + 1;
    if (attempts >= MAX_ATTEMPTS) return passOver(ref, failure);
    setCursorOf(deps.ops, owner, stream, String(attempts), deps.now());
    return false;
  }

  /** Starts the one re-read of every document when the stored form is not the current one; true while it runs. */
  function rereading(): boolean {
    if (cursorOf(deps.ops, owner, FORMAT) === DOCUMENT_FORMAT) return false;
    if (cursorOf(deps.ops, owner, REREAD) !== null) return true;
    deps.ops.transaction(() => {
      dropCursor(deps.ops, owner, CURSOR);
      setCursorOf(deps.ops, owner, REREAD, deps.now().toISOString(), deps.now());
    })();
    return true;
  }

  /** After a pass that reached the end of `changes()`: every document is in the current form. */
  function rereadDone(): void {
    if (cursorOf(deps.ops, owner, REREAD) === null) return;
    deps.ops.transaction(() => {
      setCursorOf(deps.ops, owner, FORMAT, DOCUMENT_FORMAT, deps.now());
      dropCursor(deps.ops, owner, REREAD);
    })();
  }

  /** The code of the failure that ended the pass, or null. */
  async function reconcile(db: Db): Promise<string | null> {
    const changes = connector.changes(cursorOf(deps.ops, owner, CURSOR))[Symbol.asyncIterator]();
    let read = 0;
    let failure: string | null = null;
    for (;;) {
      const step = await fromConnector(() => changes.next());
      if (step instanceof ConnectorFailure) {
        failure = step.code;
        break;
      }
      if (step.done === true) {
        rereadDone();
        break;
      }
      const change = step.value;
      if (!alreadyRead(change.ref, change.edited_at)) {
        const failed = await ingest(db, change.ref);
        if (failed !== null && !giveUp(change.ref, failed)) {
          failure = failed.code;
          break;
        }
        forget(change.ref);
        read += 1;
      }
      // After the store: a crash before this line reads the change again, never skips it.
      setCursorOf(deps.ops, owner, CURSOR, change.next_cursor, deps.now());
      if (read >= CHANGES_PER_TICK) {
        await changes.return?.();
        return null;
      }
    }
    // Also after a failure: the next try waits for the poll, so an outage is not hammered every tick.
    setCursorOf(deps.ops, owner, LAST_POLL, deps.now().toISOString(), deps.now());
    return failure;
  }

  async function pass(): Promise<void> {
    const db = openScope(deps, config.scope);
    if (db === null) {
      // Nothing is asked of Notion while the scope cannot take what it would give.
      fail("scope-unavailable");
      return;
    }
    const reconcileNow = await drainPending(db);
    // A re-read goes on every tick until it is through, but after a failure it waits for the poll like any pass.
    const due = (rereading() && !reconcileFailed) || reconcileNow || pollDue();
    // A tick that asked Notion nothing leaves the state of the last pass as it was.
    if (!due) return;
    const failure = await reconcile(db);
    reconcileFailed = failure !== null;
    if (failure !== null) {
      fail(failure);
      return;
    }
    failing = null;
    lastSuccess = deps.now().toISOString();
  }

  return {
    owner,
    tick() {
      // One pass at a time: a timer that fires during a long pass joins it instead of starting a second.
      running ??= pass().finally(() => {
        running = null;
      });
      return running;
    },
    status(): MemoryRunnerStatus {
      return {
        owner,
        kind: "notion",
        scopes: [config.scope],
        last_success_at: lastSuccess,
        failing,
        items: countItems(deps.ops, owner),
        pending: pendingOf(deps.ops, owner, 10_000).length,
        counters: counters.snapshot(),
      };
    },
  };
}
