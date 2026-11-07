import type { Migration } from "../../migrate.js";

/**
 * Package `sources` (docs/memory/sources.md): the state of the new feeders (Gmail, IMAP) and of the
 * connector runtime (Notion), in `ops`, beside `feeder_job`. No content: ids, cursors and times only.
 * `owner` is `feeder:<id>` or `connector:<id>`.
 *
 * - `memory_cursor`: where a stream stands (a Gmail historyId, `UIDVALIDITY:UID` of a folder, a Notion
 *   reconciliation cursor). Written only after what it covers was stored, so a crash repeats, never skips.
 * - `memory_item`: which foreign item became which source, so a deleted or vanished item gives a note on
 *   its source and a re-appearing one a second note, never a removal. `content_sha` is the document's
 *   `fulltext_sha256` where the connector gives one: an edit that leaves the text alone makes no version.
 *   `edited_at` is the foreign edit time last read, so a change no newer than it is not read again.
 * - `memory_pending`: refs a push (webhook, Pub/Sub) asked to read now; the reconciliation stays the truth.
 */
export const migration: Migration = {
  version: 17,
  sql: `
CREATE TABLE memory_cursor (
  owner TEXT NOT NULL CHECK (owner GLOB 'feeder:*' OR owner GLOB 'connector:*'),
  stream TEXT NOT NULL CHECK (length(stream) BETWEEN 1 AND 300),
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 2000),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (owner, stream)) WITHOUT ROWID;

CREATE TABLE memory_item (
  owner TEXT NOT NULL CHECK (owner GLOB 'feeder:*' OR owner GLOB 'connector:*'),
  external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 1000),
  scope TEXT NOT NULL,
  source_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('present','gone')),
  content_sha TEXT CHECK (content_sha IS NULL OR length(content_sha) = 64),
  edited_at TEXT CHECK (edited_at IS NULL OR edited_at GLOB '????-??-??T??:??:??*Z'),
  seen_at TEXT NOT NULL CHECK (seen_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (owner, external_id)) WITHOUT ROWID;
CREATE INDEX memory_item_source ON memory_item(owner, scope, source_id);

CREATE TABLE memory_pending (
  owner TEXT NOT NULL CHECK (owner GLOB 'feeder:*' OR owner GLOB 'connector:*'),
  ref TEXT NOT NULL CHECK (length(ref) BETWEEN 1 AND 300),
  requested_at TEXT NOT NULL CHECK (requested_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (owner, ref)) WITHOUT ROWID;
`,
};
