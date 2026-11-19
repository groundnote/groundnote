import { readAttachments } from "../../attachments/read.js";
import type { ImapFeederConfig, ImapSecrets } from "../../config/feeders.js";
import { RunnerCounters, type MemoryRunner, type MemoryRunnerStatus, type RunnerDeps } from "../../connectors/runtime/runner.js";
import { countItems, cursorOf, itemsWithPrefix, setCursorOf, saveItem, type Item, type Owner } from "../../connectors/runtime/state.js";
import type { Db } from "../../db/connection.js";
import { recordSourceEvent } from "../../domain/sources.js";
import { buildRawMailRequest, feederName, noteReplaced, openScope, storeRequest, type IngestDeps } from "../ingest.js";
import { parseRawMail } from "../mail-parse.js";
import { FeederCounters } from "../ops-tables.js";
import { ImapSessionError, MAX_RAW_MAIL_BYTES, realSession, type ImapSession, type OpenSession } from "./session.js";
import type { Sighting, SightingTextForm } from "../../trust/sightings.js";

/**
 * The Proton feeder (docs/memory.md §8): IMAP over the Proton Mail Bridge, one pass per `poll_minutes`.
 * Per folder the cursor `UIDVALIDITY:UID` names the highest UID stored; it moves only after the store, so a
 * crash repeats a message, never skips one. The Message-ID is the source id, so a re-read after a new
 * UIDVALIDITY, a second delivery or the same mail in Sent stays one source. Ids, codes and counts only.
 */

const MINUTE_MS = 60_000;
const SWEEP_MS = 24 * 60 * MINUTE_MS;

type Folder = ImapFeederConfig["folders"][number];

interface Cursor {
  validity: string;
  uid: number;
}

function parseCursor(value: string | null): Cursor | null {
  const match = value === null ? null : /^(\d+):(\d+)$/.exec(value);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { validity: match[1], uid: Number(match[2]) };
}

export function imapExternalId(path: string, validity: string, uid: number): string {
  return `imap:${path}:${validity}:${String(uid)}`;
}

/** `validity` and `uid` of an item of `path`, or null for an id this feeder did not write. */
function itemPlace(prefix: string, externalId: string): Cursor | null {
  return parseCursor(externalId.slice(prefix.length));
}

const sourceKey = (item: Pick<Item, "scope" | "source_id">): string => `${item.scope}\n${item.source_id}`;

/** Folder `INBOX` failing must not keep `Sent` from running; a failed connection ends the pass. */
class FolderSkipped extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The code of a folder that is passed over this time, or the error again when the whole pass must end. */
function skippedCode(error: unknown): string {
  if (error instanceof FolderSkipped) return error.code;
  if (error instanceof ImapSessionError && error.code === "imap-folder-failed") return error.code;
  throw error;
}

export function imapRunner(feeder: ImapFeederConfig, secrets: ImapSecrets, deps: RunnerDeps, openSession: OpenSession = realSession): MemoryRunner {
  const owner: Owner = `feeder:${feeder.id}`;
  const counters = new RunnerCounters();
  const ingest: IngestDeps = { ...deps, counters: new FeederCounters(deps.now, deps.log) };
  let lastSuccessAt: string | null = null;
  let lastPassAt: number | null = null;
  let failing: string | null = null;
  let running: Promise<void> | null = null;

  function refuse(code: string): void {
    counters.count(`refused:${code}`);
    deps.log.warn("imap-message-refused", { feeder: feeder.id, code });
  }

  /** Present when any item of the source, in any folder, is present: a mail deleted from Inbox but kept in Sent is not gone. */
  function presenceMap(): Map<string, Item[]> {
    const map = new Map<string, Item[]>();
    for (const item of itemsWithPrefix(deps.ops, owner, "imap:")) {
      const list = map.get(sourceKey(item)) ?? [];
      list.push(item);
      map.set(sourceKey(item), list);
    }
    return map;
  }

  function isPresent(items: readonly Item[] | undefined): boolean {
    return items?.some((item) => item.state === "present") ?? false;
  }

  /** Saves `next` and notes the source once when it vanished upstream or came back. */
  function moveItem(db: Db, map: Map<string, Item[]>, next: Item): void {
    const key = sourceKey(next);
    const before = map.get(key) ?? [];
    const after = [...before.filter((item) => item.external_id !== next.external_id), next];
    saveItem(deps.ops, owner, next, deps.now());
    map.set(key, after);
    const [was, is] = [isPresent(before), isPresent(after)];
    if (before.length === 0 || was === is) return;
    recordSourceEvent(db, { sourceId: next.source_id, kind: is ? "restored-upstream" : "deleted-upstream", actor: feederName(feeder.id), ref: null, at: deps.now() });
    counters.count(is ? "restored" : "deleted");
  }

  /** The paths the server marked `\Sent` in this pass, read once per session. */
  let sentFolders: ReadonlySet<string> = new Set();

  /**
   * Where the mail was found (architecture.md §17.3, §17.9 S2): only when the login is the mailbox itself, and a
   * folder with `role: "sent"` counts as sent only when the server marks it `\Sent`; otherwise it is not sighted.
   */
  function sightingOf(folder: Folder, textForm: SightingTextForm): Sighting | null {
    if (feeder.username.toLowerCase() !== feeder.mailbox) return null;
    if (folder.role === "received") return { mailbox: feeder.mailbox, folder: "received" };
    if (sentFolders.has(folder.path)) return { mailbox: feeder.mailbox, folder: "sent", proof: "imap-special-use", textForm };
    counters.count("sighting-unproven");
    return null;
  }

  /**
   * `LIST` only when a `sent` folder could be sighted; a refused `LIST` proves nothing and stops no pass. A timeout has
   * already dropped the connection, so it fails the pass like any other command.
   */
  async function readSentFolders(session: ImapSession): Promise<void> {
    sentFolders = new Set();
    if (feeder.username.toLowerCase() !== feeder.mailbox || !feeder.folders.some((folder) => folder.role === "sent")) return;
    try {
      sentFolders = new Set(await session.sentFolders());
    } catch (error) {
      if (!(error instanceof ImapSessionError) || error.code === "imap-timeout") throw error;
      counters.count(`sent-list-failed:${error.code}`);
    }
  }

  async function storeMessage(session: ImapSession, folder: Folder, db: Db, validity: string, uid: number, map: Map<string, Item[]>): Promise<void> {
    const bytes = await session.fetchRaw(uid, MAX_RAW_MAIL_BYTES);
    if (bytes === null) {
      counters.count("vanished");
      return;
    }
    if (bytes === "too-large") {
      refuse("mail-too-large");
      return;
    }
    const mail = parseRawMail(bytes);
    if (mail === null) {
      refuse("mail-unparsable");
      return;
    }
    const attachments = await readAttachments(
      mail.attachments.map((a) => ({ filename: a.filename ?? "", media_type: a.mediaType, size: a.size, external: null, bytes: a.bytes })),
      (reason) => {
        counters.count(`attachment-no-text:${reason}`);
      },
    );
    // Proton counts as external until a recording proves the Bridge's own headers (docs/memory.md §8).
    const built = buildRawMailRequest(mail, attachments, { scope: folder.scope, limits: deps.config.limits, auth: undefined, link: null });
    if (!built.ok) {
      refuse(built.code);
      return;
    }
    noteReplaced(ingest, feeder.id, "imap-mail", built.replaced);
    // A mail without text has nothing to quote; it counts as not plain, so it never carries a ground.
    const sighting = sightingOf(folder, mail.textForm ?? "html");
    const outcome = storeRequest(ingest, feeder.id, db, built.request, sighting === null ? {} : { sighting });
    if (outcome.kind === "conflict") {
      refuse("source-conflict");
      return;
    }
    // A copy another feeder already holds is kept as an item like Gmail does: it is present here, and its deletion here is noted.
    counters.count(outcome.kind === "foreign-copy" ? "foreign_copy" : outcome.stored.created ? "stored" : "unchanged");
    const sourceId = outcome.kind === "foreign-copy" ? built.request.source.id : outcome.stored.id;
    moveItem(db, map, { external_id: imapExternalId(folder.path, validity, uid), scope: folder.scope, source_id: sourceId, state: "present" });
  }

  /**
   * Once a day, and after a new UIDVALIDITY: an item whose UID is no longer listed is `gone`, one of an
   * earlier UIDVALIDITY too (its mail came back under a new id, or not at all). Nothing is removed.
   */
  function sweep(folder: Folder, validity: string, uids: readonly number[], map: Map<string, Item[]>): void {
    const prefix = `imap:${folder.path}:`;
    const live = new Set(uids);
    let complete = true;
    for (const item of itemsWithPrefix(deps.ops, owner, prefix)) {
      const place = itemPlace(prefix, item.external_id);
      if (place === null) continue;
      const state = place.validity === validity && live.has(place.uid) ? "present" : "gone";
      if (state === item.state) continue;
      const db = openScope(deps, item.scope);
      if (db === null) {
        complete = false;
        continue;
      }
      moveItem(db, map, { ...item, state });
    }
    // An item whose scope is locked waits for the next pass, not for the next day.
    if (complete) setCursorOf(deps.ops, owner, `sweep:${folder.path}`, deps.now().toISOString(), deps.now());
  }

  function sweepDue(folder: Folder): boolean {
    const last = cursorOf(deps.ops, owner, `sweep:${folder.path}`);
    return last === null || deps.now().getTime() - Date.parse(last) >= SWEEP_MS;
  }

  async function readFolder(session: ImapSession, folder: Folder, map: Map<string, Item[]>): Promise<void> {
    const db = openScope(deps, folder.scope);
    if (db === null) throw new FolderSkipped("scope-unavailable");
    const stream = `folder:${folder.path}`;
    const box = await session.open(folder.path);
    const cursor = parseCursor(cursorOf(deps.ops, owner, stream));
    const reread = cursor?.validity !== box.uidValidity;
    if (cursor !== null && reread) counters.count("uidvalidity-changed");
    const all = reread || sweepDue(folder) ? await session.allUids() : null;
    const fresh = all ?? (await session.uidsSince(cursor?.uid ?? 0));
    const from = reread ? 0 : cursor.uid;
    let at = from;
    for (const uid of fresh) {
      if (uid <= from) continue;
      await storeMessage(session, folder, db, box.uidValidity, uid, map);
      at = uid;
      setCursorOf(deps.ops, owner, stream, `${box.uidValidity}:${String(at)}`, deps.now());
    }
    if (reread && at === 0) setCursorOf(deps.ops, owner, stream, `${box.uidValidity}:0`, deps.now());
    if (all !== null) sweep(folder, box.uidValidity, all, map);
  }

  async function pass(): Promise<void> {
    let session: ImapSession;
    try {
      session = await openSession(feeder, secrets);
    } catch (error) {
      if (!(error instanceof ImapSessionError)) throw error;
      fail(error);
      return;
    }
    let skipped: string | null = null;
    try {
      const map = presenceMap();
      await readSentFolders(session);
      for (const folder of feeder.folders) {
        try {
          await readFolder(session, folder, map);
        } catch (error) {
          skipped = skippedCode(error);
          counters.count(`folder-skipped:${skipped}`);
        }
      }
    } catch (error) {
      if (!(error instanceof ImapSessionError)) throw error;
      fail(error);
      return;
    } finally {
      await session.close().catch(() => undefined);
    }
    lastPassAt = deps.now().getTime();
    if (skipped !== null) {
      failing = skipped;
      return;
    }
    failing = null;
    lastSuccessAt = deps.now().toISOString();
  }

  function fail(error: ImapSessionError): void {
    const code = error.code;
    failing = code;
    counters.count(`failed:${code}`);
    deps.log.warn("imap-pass-failed", { feeder: feeder.id, code });
  }

  return {
    owner,
    tick() {
      if (running !== null) return running;
      if (lastPassAt !== null && deps.now().getTime() - lastPassAt < feeder.poll_minutes * MINUTE_MS) return Promise.resolve();
      running = pass().finally(() => {
        running = null;
      });
      return running;
    },
    status(): MemoryRunnerStatus {
      return {
        owner,
        kind: "imap",
        scopes: [...new Set(feeder.folders.map((f) => f.scope))],
        last_success_at: lastSuccessAt,
        failing,
        items: countItems(deps.ops, owner),
        pending: 0,
        counters: counters.snapshot(),
      };
    },
  };
}
