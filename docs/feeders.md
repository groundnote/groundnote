# Groundnote — feeders: Jamie, Microsoft Graph, chats and source versions (slice F)

**Status: specified 2026-11-06, built on branch `feat/feeders`.** This file extends [architecture.md](architecture.md) the
way [approval-modes.md](approval-modes.md) does. It builds the reserved routes of architecture §12 and
changes invariants 1, 2, 3 and D66, D75. Source of the contract: German `api-vertrag.md` section A
("Ereignisse"), `approval-modes.md` §16 decision 2, [practice-findings.md](practice-findings.md) P9 and
P11. Departures are in [abweichungen.md](abweichungen.md) D121–D130, threats in
[security/threat-model.md](security/threat-model.md) ("Feeders"). The open questions of §21 need an
answer from the operator; none of them blocks S1 or S2.

## 1. Decisions

| # | Question | Decision | Rejected alternative |
|---|---|---|---|
| F1 | Where do feeders live? | `src/feeders/`: config-independent clients with an injected `fetch`, a pure transcript and mail parser, routing, ingest, worker with `tick()` and an injected clock. Routes in `src/http/routes/events.ts`. | A second process: a second writer of the scope files against architecture §4 ("the service is the only writer"). |
| F2 | Who is the feeder? | `source.feeder = 'feeder:<id>'`, set only by `src/feeders/ingest.ts`. Grant ids are `person:<n>` and `service:<n>`, so no credential can name itself a feeder. Only `feeder:*` jamie sources can have internal speakers. | A service grant per feeder: a token the service would hold for itself, and every internal-speaker check would rest on a grant label. |
| F3 | Jamie's payload has no meeting id. | Read `data.startTime` and `data.user.id`, find the id with `meetings.list`, fetch with `meetings.get`. 0 or more than one hit: the job waits or stops, never a guess. The payload is never stored (D121). | Reading `metadata.id`: per Jamie's docs that is the delivery id. Using the transcript in the payload: no timestamps, and the contract says id only. |
| F4 | A provider changed a source. | A new **source version** (append-only). `source`, `source_segment`, `source_attachment` stay version 1; views give the current one (D123). | Overwrite: breaks invariant 1. `409`: the correction never arrives. |
| F5 | Foreign grant sends a known id. | The same answers as for an unknown id, served from its own `source_lane`, which has no effect on knowledge (D124, R3). | A generic `409`: 409/201 is an oracle, however generic the text. |
| F6 | Chats | `source.kind = 'chat'`, one source per chat and zone day, `start_s` per message (§7, D125). Always external. Switched off by default. | One source per message: quotes cannot span messages. One source per chat: grows without bound, every message a new version. |
| F7 | Rules after a source changed | `src/decision/policy/source-refresh.ts`, the third entrance of the policy, deterministic by kind of change (§13, D126). | A person re-confirms everything: a corrected name would cost a decision per rule. Silently keeping the rule valid: the quote is evidence (invariant 3). |
| F8 | A rule whose evidence fell away | `confirmed → proposed`, content unchanged, so search, approval page and `decide()` work unchanged: a rule in review does not count. | A new status `suspended`: every reader of `status` would need a change. |
| F9 | `supersedes` on demotion | Kept. `decide()` skips the predecessor when it is already `superseded` with `superseded_by` = this rule (§13.4). | `supersedes` NULL in the demoted version: `decide()` stays untouched, but the rule loses its predecessor link for good and the trigger must allow one more changed column. |
| F10 | `kind` CHECK on `source` | 0008 rebuilds `source` from the DDL in `sqlite_master`, with its triggers and indexes (§5.2), so guards of earlier migrations survive. | A hand-written DDL in 0008: would silently undo any change of 0006/0007. |
| F11 | Attachment content | Metadata only (name, media type, size, provider id). No `contentBytes` is fetched or stored (D127). | Decoding `text/*`: no matching `text_origin`, little gain (PDFs stay unreadable), and bytes the service does not need. |
| F12 | Import | `groundnote sources import` through `POST /v1/sources`, no `auth` from files, so external (D130). | `--trust-auth`: an `.eml` file can claim any header. |
| F13 | Unclear routing | Nothing stored, job `unrouted`, warning in log, `GET /ops/feeders`, `groundnote feeders status`, `doctor` (§11, P9). | Falling back to a first match: exactly the misrouting of P9, and a stored source cannot be moved. |

## 2. Provider facts (retrieved 2026-11-06)

### 2.1 Jamie (docs.meetjamie.ai/developers, REST checked against real data with masked output)

| Fact | State |
|---|---|
| Only webhook event `meeting.completed`, so no change event (setup: §8.1a). Plus plan needed. Retries 10 s, 60 s, 10 min, 1 h, then dead letter; timeout 30 s | documented |
| Header `x-jamie-signature: t=<unix>,v0=<hex>`, HMAC-SHA256 over `${t}.${rawBody}`, tolerance 300 s (docs' examples); `jamie-event`, `jamie-delivery` | documented |
| Payload `metadata {id, event, created}` (`id` = delivery id), `data` without a meeting id, `transcript[]` without timestamps | documented |
| Base `https://beta-api.meetjamie.ai`, header `x-api-key`, `GET /v1/{me,workspace}/meetings.get?input=<urlencoded {"json":{"meetingId":id}}>`; answer in `result.data.json`; no `updatedAt` | measured |
| `meetings.list` with `limit`, `cursor`, `startDate`; entries `id,title,startTime,endTime,calendarEventId,userId,isShared`; `nextCursor`; an empty page ends paging even with a cursor | measured |
| 100 requests/min; `429` with `X-RateLimit-Reset` | documented |
| Transcript blocks `Name\n\n###### mm:ss - mm:ss\n\nText`, blank line between blocks, time also `hh:mm:ss`, mixed `mm:ss - hh:mm:ss` (not the docs' `**Name**\ntext`); 2017 of 2017 blocks in three long meetings matched | measured |
| A speaker label may read `First Last - Company` and equalled `participants[].name` exactly in every checked case; one speaker per meeting missing from `participants` | measured |
| Permanently empty transcript exists (`totalBytes 0`); not finished yet = `summary` null or `summary.markdown` blank | measured |
| `event.id` null and `attendees` empty for meetings without a calendar entry | measured |
| `participants[]` are "people who actually spoke", `email` is "Email address (if available)"; `event.attendees` are "people invited to the calendar event" | documented |
| Where `participants[].email` comes from is **not stated**, and no check is. A speaker's name is typed in as free text or recognised by Jamie; a meeting without a calendar entry still had an address on a participant, so it is not only taken from the invitation | checked 2026-11-06 (docs, two real meetings); stays unclear, so §9.4 does not rely on it |
| Meeting deep link | **not available**: neither the REST answer nor the docs carry one, and the original contract knows only the host. Decided (maintainers, 2026-11-06): `link` is nullable for jamie, the source is identified by `jamie:<meeting-id>`, a link comes only from the optional `link_template` of the feeder, without a default (§9.4) |
| How `meetings.get` answers for a meeting the key cannot see | **measured 2026-11-06** with an unknown id: `403`, body `error.json.data {code: "FORBIDDEN", httpStatus: 403, path: "meetings.get"}`; a bad key answers `401`. A really deleted meeting was not deleted to test it. Jamie cannot tell deleted from no longer shared, so both read as gone: a notice only, nothing is removed |

### 2.2 Microsoft Graph (learn.microsoft.com)

| Fact | State |
|---|---|
| Mail subscription at most 10 080 min, `chatMessage` at most 4 320 min | documented |
| `lifecycleNotificationUrl` required for Teams above 1 h, optional for mail; we always set it | documented |
| Validation: `POST …?validationToken=…`, answer within 10 s, `200 text/plain`, the token | documented |
| Notification `value[] {subscriptionId, clientState, changeType, resource, resourceData.id, tenantId}`; 2xx within 3 s, 202 after queueing recommended, else 5xx | documented |
| Lifecycle `reauthorizationRequired` (`POST /subscriptions/{id}/reauthorize` or `PATCH`), `subscriptionRemoved` (recreate, catch up), `missed` (catch up, Outlook only) | documented |
| `Mail.Read` (Application); token `POST login.microsoftonline.com/{tenant}/oauth2/v2.0/token`, scope `https://graph.microsoft.com/.default` | documented |
| `internetMessageHeaders` only by `$select`; `Prefer: outlook.body-content-type="text"`; `/attachments` with `name, contentType, size, isInline, contentBytes`; 429 with `Retry-After` | documented |
| `Prefer: IdType="ImmutableId"`: the id survives a move between folders, also in notifications (only when set at subscription creation) and delta | documented |
| Delta `/users/{id}/mailFolders/{id}/messages/delta`; only `$filter=receivedDateTime ge|gt {value}`, up to 5 000 messages | documented |
| `users/{id}/chats/getAllMessages`, Application `Chat.Read.All`, no certificate without `includeResourceData`; `$filter` on `lastModifiedDateTime`; message fields `id, createdDateTime, lastModifiedDateTime, from.user{id,displayName}, body, attachments, chatId, messageType`; members `/chats/{id}/members` (`displayName`, `email`) | documented |
| Whether `getAllMessages` needs a Protected API request or a payment model | **not verified**: chats are `false` by default |
| Whether `Authentication-Results` reaches `internetMessageHeaders` | **not verified**: without it `auth` stays absent and §4 of approval-modes.md says `sender-no-auth`, no fallback |
| Exchange Online's `Authentication-results` syntax: `spf=… smtp.mailfrom=…`, `dkim=… header.d=…`, `dmarc=<pass\|fail\|bestguesspass\|none> action=… header.from=…` | documented, **and it matters**: the documented header shows no authserv-id, and `bestguesspass` is a result approval-modes.md §4 treats as unparsable. If a recording confirms this, condition 5 of §4 never holds and no Graph mail can be internal (Q3) |

## 3. Module cut

| Path | Owns | May import |
|---|---|---|
| `src/config/feeders.ts` | `FeedersConfig`, `checkFeeders`, `feederSecrets(config, env)` | `config/approval.ts` (`Address`), `config/errors.ts` |
| `src/feeders/jamie-transcript.ts` | **pure**: `JamieMeeting` schema, `parseTranscript`, `splitLongBlock`, `buildJamieRequest` | `domain/source-schemas.ts`, `domain/schemas.ts` |
| `src/feeders/mail-parse.ts` | **pure**: RFC 5322/MIME parser for import, `threadOf(headers, id)`, `mailAuthOf(headers)` | `domain/source-schemas.ts`, `domain/schemas.ts` |
| `src/feeders/jamie-client.ts`, `graph-client.ts` | HTTP with an injected `fetch`, typed answers, no config object, no clock of their own | `feeders/jamie-transcript.ts` (schema), zod |
| `src/feeders/routing.ts` | **pure**: tags or mailbox → scope, or `unrouted` | — |
| `src/feeders/ops-tables.ts` | the only code naming `feeder_job`, `feeder_subscription`, `feeder_watch`, `feeder_cursor` | `db/connection.ts` |
| `src/feeders/ingest.ts` | job → `SourceRequest` → `storeAndRefresh(..., feeder: 'feeder:<id>')`, watch row | `decision/policy/source-refresh.ts`, domain, the above |
| `src/feeders/worker.ts` | `tick()`, `refresh(scope, id)`, single flight per source | the above |
| `src/feeders/watch.ts` | schedule 2 h, 24 h, 3 d; catch-up | the above |
| `src/http/routes/events.ts` | the three event routes (§8) | `feeders/ops-tables.ts`, `config/feeders.ts` |
| `src/decision/policy/source-refresh.ts` | `storeAndRefresh`, §13; only writer of the `feeder-refresh@` versions | `domain/sources.ts`, `domain/quote-check.ts`, `graph/links.ts`, `graph/resolve.ts`, `security/injection-signals.ts`, `policy/{classify,resolve,adopt,intake,secrets}.ts`, config, db, log |
| `src/domain/sources.ts` | `storeSource` (version 1, later versions, lane, `source_event`) | db, `graph/links.ts` |
| `src/domain/source-read.ts` | `readOwnSource`, `readSourceVersion(db, id, n)` | db |
| `src/ops/cli-import.ts` | `sources import` | `feeders/jamie-transcript.ts`, `feeders/mail-parse.ts` |
| `src/ops/cli-feeders.ts` | `sources refresh`, `feeders status` | `ops/schemas.ts` |
| `src/ops/doctor/feeder-checks.ts` | **pure**: the seven ids of §16.4 | `ops/schemas.ts` |

`src/main.ts` starts the timer (`setInterval` every 30 s, `worker.tick()`, unref'd, stopped on shutdown).
Nothing under `src/feeders/` calls `setInterval`, `Date.now` or `new Date()`.

S4 adds three helpers to the module cut: `feeders/graph-worker.ts` (Graph jobs), `feeders/job-control.ts` (job chain and backoff, out of `worker.ts`), `feeders/provider-http.ts` (limited reads shared by both clients).

## 4. Configuration (`src/config/feeders.ts`, key `feeders` of `groundnote.json`)

```ts
const FeederId = z.string().regex(/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/);        // no "_": the env name is unique
const JamieFeeder = z.object({
  id: FeederId, kind: z.literal("jamie"),
  key_scope: z.enum(["me", "workspace"]),                                   // /v1/me/… or /v1/workspace/…
  routes: z.array(z.object({ tag: z.string().min(1).max(200), scope: z.string() }).strict()).max(200).default([]),
  default_scope: z.string().optional(),
  link_template: z.string().optional(),                                     // https, contains {id}; no default (Q1)
}).strict();
const GraphMailbox = z.object({
  address: Address, scope: z.string(),
  folders: z.array(z.enum(["inbox", "sentitems"])).min(1).max(2),
  chats: z.boolean().default(false),
}).strict();
const GraphFeeder = z.object({
  id: FeederId, kind: z.literal("graph"),
  tenant_id: z.uuid(), client_id: z.uuid(),
  mailboxes: z.array(GraphMailbox).min(1).max(100),
}).strict();
export const FeedersConfig = z.array(z.discriminatedUnion("kind", [JamieFeeder, GraphFeeder])).max(20);
// in ConfigFile: feeders: FeedersConfig.default([])
// in ScopePolicy (approval-modes.md §3): internal_participants: z.array(Address).max(200).default([])   // exact addresses, no domains
// in Limits (architecture §3): events_per_minute: z.number().int().min(1).default(600)                 // proven deliveries per feeder id (§8)
//                              event_rejections_per_minute: z.number().int().min(1).default(60)         // refused event requests per client address (§8)
//                              event_validations_per_minute: z.number().int().min(1).default(30)        // Graph validations per client address (§8.2)
//                              event_reads_per_address: z.number().int().min(1).default(4)              // event bodies one client address reads at once (§8)
//                              event_read_bytes_per_address: z.number().int().min(10 MiB).default(20 MiB)  // bytes those reads may reach (§8)
//                              event_reads_per_feeder: z.number().int().min(1).default(16)              // event bodies read at once (§8)
//                              event_reads_total: z.number().int().min(1).default(32)                   // the same over all event routes
//                              event_read_bytes_per_feeder: z.number().int().min(10 MiB).default(40 MiB)  // bytes those reads may reach (§8)
//                              event_read_bytes_total: z.number().int().min(10 MiB).default(60 MiB)     // the same over all event routes
//                              event_read_timeout_ms: z.number().int().min(1).max(29_000).default(20_000)  // one body; under Jamie's 30 s (§8)
//                              source_max_bytes: z.number().int().min(1).default(2 * 1024 * 1024)      // §6.1a
//                              segment_max_bytes: z.number().int().min(1).default(64 * 1024)           // §6.1a
```

Validator, each a start refusal with the config path:

| Check | Message |
|---|---|
| a feeder id twice | `feeder-id-duplicate` |
| a `routes[].scope`, `default_scope` or `mailboxes[].scope` is not a `scopes[].name` | `feeder-scope-unknown` |
| the same `tag` twice inside a feeder, also with the same scope | `feeder-tag-duplicate` |
| the same mailbox address twice, across all feeders | `feeder-mailbox-duplicate` |
| a jamie feeder with neither `routes` nor `default_scope` (nothing could ever be stored) | `feeder-no-route` |
| a graph feeder while `public_url` is not `https:` | `feeder-public-url-not-https` |
| `internal_participants` has duplicates | `approval-participant-duplicate` |

Secrets, only from the environment, names with `ID` = the id upper-cased and `-` → `_`:

| Variable | For | Rule |
|---|---|---|
| `GROUNDNOTE_FEEDER_<ID>_API_KEY` | jamie | required |
| `GROUNDNOTE_FEEDER_<ID>_WEBHOOK_SECRET` | jamie | required, ≥ 16 characters (Jamie generates it; its length is not documented) |
| `GROUNDNOTE_FEEDER_<ID>_CLIENT_SECRET` | graph | this or `CLIENT_CERTIFICATE`, never both (`feeder-secret-ambiguous`) |
| `GROUNDNOTE_FEEDER_<ID>_CLIENT_CERTIFICATE` | graph | base64 of one PEM with private key and certificate; a signed PS256 assertion replaces the secret (`feeder-secret-invalid` if key and certificate do not match). [m365.md](m365.md) |
| `GROUNDNOTE_FEEDER_<ID>_CLIENT_STATE` | graph | required, 32–128 characters (Graph's limit) |

Missing, too short, or equal to another secret → `StartupError` (`feeder-secret-missing`,
`feeder-secret-too-short`, `feeder-secret-reused`); the message names the variable, never a value. A
Graph access token lives in memory only, until `expires_in − 60 s`; one retry after a `401`.

A new feeder's stand starts at the time of its first tick, but its first look reads a little before that, so nothing
that happened just before the start is lost: the first Jamie catch-up (6 h later) lists from 24 h before that tick, a
new Graph mailbox from 1 h before its first subscription (§10.1, §12). Anything older comes through `sources import` (§16.3).

## 5. Schema

### 5.1 Numbering

Scope migrations: `0006` redaction, `0007` structure adoption, `0008` this slice, `0009` agent UX. Ops:
`0005` redaction keys, `0006` this slice (renumbered at the merge, nothing had shipped). `migrate()` (`src/db/migrate.ts`) handles gaps: `latestVersion` is the maximum, pending
is `version > current`, sorted, `meta.schema_version` takes each number as it runs, and
`scope-store.ts:181` only refuses `0` or a version above the maximum.

**Merge order matters.** A file at `schema_version` 8 never runs a 0006 or 0007 that arrives later:
pending compares numbers and nothing records what ran. Fresh files are not at risk. So no file that
survives (operator instance, restored backup) may reach 8 before 0006 and 0007 are in the index (Q4).

**Ledger (maintainers, 2026-11-06).** The runner keeps `schema_applied (version, applied_at)` in every file. A file without it is filled once with all known migrations `<= schema_version`. A known migration missing from the ledger below `schema_version` aborts with a named `MigrationGapError`, instead of being skipped. The merge order stays binding: the error names the mistake, it does not repair it.

### 5.2 `Migration.build` and the rebuild procedure

```ts
export interface Migration {
  version: number;
  sql: string;
  /** Runs first, in the migration's transaction, on the schema the file really has. Throws to abort. */
  build?: (db: Db) => string;
}
// migrate(): db.transaction(() => { if (m.build !== undefined) db.exec(m.build(db)); db.exec(m.sql); … })();
```

`0008-feeders.ts` has `build` (the rebuild, §5.5, §5.6) and `sql` (§5.3, §5.4). Every text it does not own
is read from `sqlite_master`, and every replacement goes through one helper that aborts the migration
unless the needle occurs exactly once, so the file stays at its old version and nothing runs on silently:

```ts
function replaceOnce(sql: string, needle: string, replacement: string, what: string): string {
  const parts = sql.split(needle);
  if (parts.length !== 2) throw new Error(`0008: ${what}: found ${String(parts.length - 1)} times, expected once`);
  return parts.join(replacement);
}
```

Procedure for `source` (needle `kind IN ('jamie','mail','manual')`), measured on the real schema (SQLite
3.53.4 through `node:sqlite`, because `node_modules` was not installed; S1 repeats it on better-sqlite3):

```sql
PRAGMA defer_foreign_keys = ON;                          -- ends by itself at COMMIT
CREATE TABLE source_rebuild AS SELECT rowid AS rebuild_rowid, id, kind, title, occurred_at, sender, thread, link,
  excerpt, fulltext_sha256, fetched_at, feeder FROM source;   -- the column list is read from pragma_table_info
DROP TABLE source;
-- the stored DDL of source, with the kind list replaced, under the same name
INSERT INTO source (rowid, id, kind, …) SELECT rebuild_rowid, id, kind, … FROM source_rebuild ORDER BY rebuild_rowid;
DROP TABLE source_rebuild;
-- every sql of sqlite_master WHERE tbl_name = 'source' AND type IN ('trigger','index') AND sql IS NOT NULL, as read before the drop
```

Why not the procedure of 0002 and 0004 (`CREATE … _new`, copy, drop, rename). All three failures were
measured:

| Step | Result |
|---|---|
| `DROP TABLE source` with `foreign_keys = ON`, no defer | `FOREIGN KEY constraint failed`: children reference it, and `PRAGMA foreign_keys = OFF` is a no-op inside the runner's transaction |
| `ALTER TABLE source_new RENAME TO source` after the drop | `error in trigger link_endpoints: no such table: main.source`: the rename re-parses every trigger that names the table |
| The same with `PRAGMA legacy_alter_table = ON` | the rename passes, but `COMMIT` fails with `FOREIGN KEY constraint failed`: the drop raised the deferred counter, and only an insert into the parent table lowers it, which a rename is not |

With the procedure above, `COMMIT` passes, `foreign_key_check` is empty, the rowids stay (export order),
the guards fire again and a missing parent still aborts. `source_rebuild` is a main-schema table on
purpose: a temp table could spill source text to a temp file outside the data directory.

### 5.3 New scope tables (`0008`)

The tables of this section are created in `build`, not in `sql`: the guards of §5.6 need them, and `build` runs first.

```sql
CREATE TABLE source_version (                  -- version >= 2; version 1 stays in source
  source_id TEXT NOT NULL REFERENCES source(id),
  version INTEGER NOT NULL CHECK (version >= 2),
  title TEXT NOT NULL, occurred_at TEXT NOT NULL CHECK (occurred_at GLOB '????-??-??T??:??:??*Z'),
  sender TEXT, link TEXT, excerpt TEXT,
  fulltext_sha256 TEXT NOT NULL,
  changes TEXT NOT NULL CHECK (json_valid(changes) AND json_type(changes) = 'array' AND json_array_length(changes) >= 1),
  fetched_at TEXT NOT NULL CHECK (fetched_at GLOB '????-??-??T??:??:??*Z'),
  feeder TEXT NOT NULL,
  PRIMARY KEY (source_id, version)) WITHOUT ROWID;
CREATE TRIGGER source_version_guard BEFORE INSERT ON source_version BEGIN
  SELECT RAISE(ABORT, 'version-gap') WHERE NEW.version <>
    1 + coalesce((SELECT max(version) FROM source_version WHERE source_id = NEW.source_id), 1);
  SELECT RAISE(ABORT, 'source-not-own') WHERE NEW.feeder IS NOT (SELECT feeder FROM source WHERE id = NEW.source_id);
  SELECT RAISE(ABORT, 'source-manual') WHERE (SELECT kind FROM source WHERE id = NEW.source_id) = 'manual';
  SELECT RAISE(ABORT, 'source-shape') WHERE ((SELECT kind FROM source WHERE id = NEW.source_id) = 'mail') <> (NEW.excerpt IS NOT NULL);
END;

CREATE TABLE source_version_segment (
  source_id TEXT NOT NULL, version INTEGER NOT NULL, n INTEGER NOT NULL CHECK (n >= 1),
  start_s INTEGER NOT NULL CHECK (start_s >= 0), speaker TEXT, text TEXT NOT NULL CHECK (length(text) > 0),
  PRIMARY KEY (source_id, version, n),
  FOREIGN KEY (source_id, version) REFERENCES source_version(source_id, version)) WITHOUT ROWID;

CREATE TABLE source_version_attachment (
  source_id TEXT NOT NULL, version INTEGER NOT NULL, n INTEGER NOT NULL CHECK (n >= 1),
  filename TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER CHECK (size IS NULL OR size >= 0),
  external TEXT, text TEXT, text_origin TEXT NOT NULL CHECK (text_origin IN ('ocr','description','none')),
  CHECK ((text_origin = 'none') = (text IS NULL)),
  PRIMARY KEY (source_id, version, n),
  FOREIGN KEY (source_id, version) REFERENCES source_version(source_id, version)) WITHOUT ROWID;
CREATE TRIGGER source_version_attachment_contiguous BEFORE INSERT ON source_version_attachment
WHEN NEW.n <> 1 + coalesce((SELECT max(n) FROM source_version_attachment WHERE source_id = NEW.source_id AND version = NEW.version), 0)
BEGIN SELECT RAISE(ABORT, 'attachment-gap'); END;

CREATE TABLE source_participant (              -- as delivered, sorted by name then address; version >= 1
  source_id TEXT NOT NULL REFERENCES source(id), version INTEGER NOT NULL CHECK (version >= 1),
  n INTEGER NOT NULL CHECK (n >= 1),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  address TEXT CHECK (address IS NULL OR (length(address) BETWEEN 3 AND 320 AND address = lower(address) AND instr(address, '@') > 1)),
  PRIMARY KEY (source_id, version, n)) WITHOUT ROWID;
CREATE TRIGGER source_participant_version BEFORE INSERT ON source_participant
WHEN NEW.version > 1 AND NOT EXISTS (SELECT 1 FROM source_version WHERE source_id = NEW.source_id AND version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'version-gap'); END;

CREATE TABLE source_event (                    -- no content; shown on the exceptions page
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES source(id),
  kind TEXT NOT NULL CHECK (kind IN ('deleted-upstream','restored-upstream','foreign-copy','link-unresolved')),
  actor TEXT NOT NULL,                         -- feeder:<id> or the grant id; approval channel and process log only
  ref TEXT,                                    -- rule/<id> for link-unresolved
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'),
  CHECK ((kind = 'link-unresolved') = (ref IS NOT NULL)));
CREATE INDEX source_event_at ON source_event(at);

CREATE TABLE rule_source_check (               -- which source version a rule version rests on, and how it fared
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id TEXT NOT NULL, rule_version INTEGER NOT NULL,
  source_id TEXT NOT NULL REFERENCES source(id), source_version INTEGER NOT NULL CHECK (source_version >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('proposed','quote-found','quote-lost','speaker-updated','speaker-suspect')),
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'),
  FOREIGN KEY (rule_id, rule_version) REFERENCES rule_version(rule_id, version),
  UNIQUE (rule_id, source_version));
CREATE TRIGGER rule_source_check_same_source BEFORE INSERT ON rule_source_check
WHEN NEW.source_id IS NOT (SELECT source_id FROM rule_version WHERE rule_id = NEW.rule_id AND version = NEW.rule_version)
BEGIN SELECT RAISE(ABORT, 'source-immutable'); END;

CREATE TABLE source_lane (                     -- a foreign grant's own copy of a known id; no reader in the knowledge path
  feeder TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES source(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  request_json TEXT NOT NULL, fulltext_sha256 TEXT NOT NULL,
  stored_at TEXT NOT NULL CHECK (stored_at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (feeder, source_id, version)) WITHOUT ROWID;
CREATE TRIGGER source_lane_guard BEFORE INSERT ON source_lane BEGIN
  SELECT RAISE(ABORT, 'version-gap') WHERE NEW.version <>
    1 + coalesce((SELECT max(version) FROM source_lane WHERE feeder = NEW.feeder AND source_id = NEW.source_id), 0);
  SELECT RAISE(ABORT, 'source-own-lane') WHERE NEW.feeder IS (SELECT feeder FROM source WHERE id = NEW.source_id);
END;
```

Plus the append-only pair on all seven tables (`<table>_no_update`, `<table>_no_delete`), `meta.schema_version`
= 8. `source_version.thread` does not exist: `kind`, `thread` and `auth` are identity, fixed by version 1 (§6.1).

### 5.4 Views

```sql
CREATE VIEW current_source AS
SELECT s.id, s.kind, coalesce(v.version, 1) AS version,
  CASE WHEN v.version IS NULL THEN s.title ELSE v.title END AS title,
  CASE WHEN v.version IS NULL THEN s.occurred_at ELSE v.occurred_at END AS occurred_at,
  CASE WHEN v.version IS NULL THEN s.sender ELSE v.sender END AS sender,
  s.thread,
  CASE WHEN v.version IS NULL THEN s.link ELSE v.link END AS link,
  CASE WHEN v.version IS NULL THEN s.excerpt ELSE v.excerpt END AS excerpt,
  CASE WHEN v.version IS NULL THEN s.fulltext_sha256 ELSE v.fulltext_sha256 END AS fulltext_sha256,
  CASE WHEN v.version IS NULL THEN s.fetched_at ELSE v.fetched_at END AS fetched_at,
  s.feeder
FROM source s LEFT JOIN source_version v ON v.source_id = s.id
  AND v.version = (SELECT max(w.version) FROM source_version w WHERE w.source_id = s.id);

CREATE VIEW current_source_segment AS
SELECT x.source_id, x.n, x.start_s, x.speaker, x.text FROM source_segment x
WHERE NOT EXISTS (SELECT 1 FROM source_version v WHERE v.source_id = x.source_id)
UNION ALL
SELECT x.source_id, x.n, x.start_s, x.speaker, x.text FROM source_version_segment x
WHERE x.version = (SELECT max(v.version) FROM source_version v WHERE v.source_id = x.source_id);

CREATE VIEW current_source_attachment AS
SELECT x.source_id, x.n, x.filename, x.media_type, x.size, x.external, x.text, x.text_origin FROM source_attachment x
WHERE NOT EXISTS (SELECT 1 FROM source_version v WHERE v.source_id = x.source_id)
UNION ALL
SELECT x.source_id, x.n, x.filename, x.media_type, x.size, x.external, x.text, x.text_origin FROM source_version_attachment x
WHERE x.version = (SELECT max(v.version) FROM source_version v WHERE v.source_id = x.source_id);
```

`CASE`, not `coalesce`: a later version may clear `sender` or `link`. A later version with no attachments
shows none; it never falls back to version 1. Readers moved to the views: `domain/quote-check.ts`,
`policy/classify.ts` (`readSourceFacts`), `approval/queries.ts`, `search/bundle.ts`, `graph/links.ts`
(`computedLinks`, `entryFor`), `structure/pending.ts`. `domain/provenance.ts` and `GET /v1/sources/:id?version=n`
read the named version through `readSourceVersion`. **Link endpoints stay on version 1:**
`attachment/<source>#<n>` in `link_endpoints` and `endpointExists` means `source_attachment`, so an attachment
that exists only in a later version cannot be linked (`reference-unknown`). Mails are stored complete
and meetings have no attachments, so this stays a rare limit, and the trigger stays untouched.

### 5.5 `rule_version` (in `build`)

`rule_version_transition` is read from `sqlite_master` (0006 may change it; unknown today). Three needles
must each occur exactly once, or the migration aborts: the `'terminal-state'` raise, the clause
`(NEW.status = 'superseded' AND`, and `(NEW.version > 1 AND NEW.status = 'proposed')`. Only the last one is
replaced; the other two already allow the new transitions and are checked so a changed trigger is not
extended blindly:

```sql
(NEW.version > 1 AND NEW.status = 'proposed' AND NOT (NEW.reason GLOB 'source-refresh:*' AND NEW.changed_by GLOB 'feeder-refresh@*'
   AND (SELECT status FROM rule_version WHERE rule_id = NEW.rule_id ORDER BY version DESC LIMIT 1) IN ('confirmed','proposed')))
```

Dropped and recreated with that text. A second trigger holds the content; it fires on `changed_by`, a
column no caller controls, not on `reason`, which a person may fill freely on a confirm:

```sql
CREATE TRIGGER rule_version_source_refresh BEFORE INSERT ON rule_version WHEN NEW.changed_by GLOB 'feeder-refresh@*' BEGIN
  SELECT RAISE(ABORT, 'invalid-transition') WHERE NEW.reason NOT GLOB 'source-refresh:*'
    OR NEW.status NOT IN ('confirmed','proposed') OR NEW.valid_until IS NOT NULL OR NEW.superseded_by IS NOT NULL;
  SELECT RAISE(ABORT, 'refresh-changed-content') WHERE NOT EXISTS (SELECT 1 FROM rule_version p
    WHERE p.rule_id = NEW.rule_id AND p.version = NEW.version - 1
      AND NEW.kind IS p.kind AND NEW.statement IS p.statement AND NEW.source_id IS p.source_id
      AND NEW.quote IS p.quote AND NEW.timestamp_s IS p.timestamp_s AND NEW.source_link IS p.source_link
      AND NEW.said_at IS p.said_at AND NEW.relations IS p.relations AND NEW.keywords IS p.keywords
      AND NEW.valid_from IS p.valid_from AND NEW.supersedes IS p.supersedes
      AND (
           (p.status = NEW.status AND p.status IN ('confirmed','proposed')
            AND NEW.speaker IS NOT p.speaker AND NEW.reason = 'source-refresh:speaker')
        OR (p.status = 'proposed' AND NEW.status = 'proposed' AND NEW.speaker IS p.speaker
            AND NEW.reason = 'source-refresh:reclassify')
        OR (p.status = 'confirmed' AND NEW.status = 'proposed' AND NEW.speaker IS p.speaker
            AND NEW.reason IN ('source-refresh:quote-lost','source-refresh:review','source-refresh:speaker-suspect'))));
END;
```

**A new column of `rule_version` has a duty here:** `writeVersion` in `source-refresh.ts` must copy it and this trigger must
hold it, or a refresh silently empties it or may change it, and a merge shows no conflict. `test/db/rule-version-columns.test.ts`
compares both against `PRAGMA table_info` and turns red until then.

The transitions `confirmed → proposed` and `proposed → proposed` are reachable only with both marks, and
only the allowed column differs. `source-refresh:reclassify` is the one row with no changed column: it
exists because `classification` is `UNIQUE (rule_id, version)` and `adopt` needs an `auto` row for the
version it adopts (D126). `confirmed → confirmed` was never forbidden; the new trigger is what limits it
when marked. `source-immutable` and `terminal-state` hold as before, so a refresh cannot touch a
superseded or rejected rule.

### 5.6 Redaction (`build`, only when `sqlite_master` has `redaction_apply`)

Redaction of `source/<id>` must reach the versions. Without this, an erased mail would stay readable in
`source_version` and `source_lane`.

| Rule (redaction.md §3.2) | Columns |
|---|---|
| `NULLIFY` | `source_version.sender`, `source_version.link`, `source_version_segment.speaker`, `source_version_attachment.external`, `source_participant.address` |
| `MARK` | `source_version.title`, `source_version.excerpt`, `source_version_segment.text`, `source_version_attachment.filename`, `source_version_attachment.text`, `source_participant.name`, `source_lane.request_json` |
| `EMPTY` | `source_version.fulltext_sha256`, `source_lane.fulltext_sha256` |
| frame | every other column of the new tables; `source_event` and `rule_source_check` hold no content |

- `source_version.excerpt` and `source_version_attachment.text` are `nullable: true` in the registry: `MARK` keeps their NULL
  with a `CASE`, which `CHECK ((text_origin = 'none') = (text IS NULL))` needs, and only they have one. The triggers are the
  printed literals of `redactionSql` (redaction.md §3.6), compared byte for byte with the redaction slice on 2026-11-06.
- `build` injects the matching `UPDATE`s into `redaction_apply` directly before `INSERT INTO redaction_seal
  (redaction_seq) VALUES (NEW.seq);` (`replaceOnce`). A second `AFTER INSERT` trigger would not do: the
  firing order is undefined, and after the seal the guards refuse the updates.
- The five content tables get `<table>_redaction_only` (redaction.md §3.3, rules 1–3) instead of
  `_no_update`, plus the `redacted` insert guard of §3.4.
- `REDACTION_COLUMNS` and `test/db/redaction-schema.test.ts` (0006) must also see the new columns: 0008
  exports `FEEDER_REDACTION_COLUMNS`, the test reads both lists.
- redaction.md §3.1 has `CHECK (target NOT GLOB '*@*')`. That refuses every `source/mail:<…@…>` and every
  `source/chat:…@thread.v2`, so the redaction slice must narrow it to the `rule/<id>@<n>` form before 0006 ships. It also
  still names its file `0005-redaction.ts`; the number is 0006.
- A redacted source gets no new version. **`POST` on a redacted id answers `409 source-conflict` for
  everybody, the only answer that differs from an unknown id** (redaction.md §3.4). The alternative, a lane
  copy, would bring erased content back. It tells a caller who already knows the id that a tombstone
  exists, nothing about content (threat model FE9).

### 5.7 Ops file (`migrations/ops/0006-feeders.ts`)

Ids only, never content. The tables are operational state, so not append-only.

```sql
CREATE TABLE feeder_job (
  seq INTEGER PRIMARY KEY,
  feeder TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('jamie-meeting','graph-mail','graph-chats','graph-chat-day','graph-lifecycle')),
  dedupe TEXT NOT NULL,                        -- signed:<t>,<v0>, meeting:<id>, <mailbox>/<message id>, <mailbox>/<chat>/<day>, a finding (below)
  locator TEXT NOT NULL CHECK (json_valid(locator)),   -- {start_time,user_id} | {meeting_id} | {mailbox,message_id} | {mailbox,chat,day} | {subscription,event}
  scope TEXT, source_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued','waiting','stored','empty','unrouted','ambiguous','parse-failed','conflict','foreign-copy','failed')),
  code TEXT,                                   -- stable code, no content
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_try TEXT CHECK (next_try IS NULL OR next_try GLOB '????-??-??T??:??:??*Z'),
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  UNIQUE (feeder, dedupe));
CREATE INDEX feeder_job_due ON feeder_job(state, next_try);

CREATE TABLE feeder_subscription (
  feeder TEXT NOT NULL, mailbox TEXT NOT NULL, folder TEXT NOT NULL CHECK (folder IN ('inbox','sentitems','chats')),
  subscription_id TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL CHECK (expires_at GLOB '????-??-??T??:??:??*Z'),
  renew_at TEXT NOT NULL CHECK (renew_at GLOB '????-??-??T??:??:??*Z'),
  state TEXT NOT NULL CHECK (state IN ('active','failing')), code TEXT,
  PRIMARY KEY (feeder, mailbox, folder));

CREATE TABLE feeder_watch (
  feeder TEXT NOT NULL, scope TEXT NOT NULL, source_id TEXT NOT NULL,
  external_id TEXT NOT NULL,                   -- meeting id | <mailbox>/<message id> | <mailbox>/<chat>/<day>
  stored_at TEXT NOT NULL CHECK (stored_at GLOB '????-??-??T??:??:??*Z'),
  next_check TEXT CHECK (next_check IS NULL OR next_check GLOB '????-??-??T??:??:??*Z'),
  step INTEGER NOT NULL CHECK (step BETWEEN 0 AND 3),
  last_sha TEXT NOT NULL CHECK (length(last_sha) = 64 AND last_sha NOT GLOB '*[^0-9a-f]*'),
  deleted_at TEXT CHECK (deleted_at IS NULL OR deleted_at GLOB '????-??-??T??:??:??*Z'),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),   -- looks in a row that failed, for the wait of §12
  PRIMARY KEY (feeder, scope, source_id));
CREATE INDEX feeder_watch_due ON feeder_watch(next_check) WHERE next_check IS NOT NULL;

CREATE TABLE feeder_cursor (                   -- stand of catch-up and the last event
  feeder TEXT NOT NULL, stream TEXT NOT NULL,  -- jamie:list | graph:<mailbox>:<folder> | graph:<mailbox>:chats | events
  at TEXT NOT NULL CHECK (at GLOB '????-??-??T??:??:??*Z'),
  PRIMARY KEY (feeder, stream));
```

`feeder_cursor` is an addition to the three tables of the brief: catch-up needs a stand, and a stand per job
row has no owner. Jobs in a final state are deleted after 30 days, so `feeder_job` stays bounded. **Findings are not
purged:** `refused:<id>`, `route-changed:<id>`, `watch:<id>`, `watch-failed:<id>`, `catch-up-auth` and `catch-up-failed` say something
is open right now, and the success of what they name removes them.
Counters of rejected events live in memory since start (§16.1): a table would let anyone cause a write
with a forged request.

### 5.8 Export, backup, counts

`EXPORTED_TABLES` gains `source_version`, `source_version_segment`, `source_version_attachment`,
`source_participant`, `source_event`, `rule_source_check` and `source_lane`, as source of truth. The ops
tables are not in a scope file. `appendOnlyTables` (`backup/inspect.ts`) finds the new tables by their
trigger, so verify and the probe count them unasked. After each committed write of the worker and of
refresh, the service raises `backup_state.version_count` as the routes do (invariant 7).

### 5.9 Single writer per field

| Table / column | Only writer | AT3 literal |
|---|---|---|
| `source_version*`, `source_participant`, `source_lane`, `source_event` (`recordSourceEvent`) | `src/domain/sources.ts` | `INSERT INTO <table>` |
| `rule_source_check` | `src/domain/proposals.ts` (`'proposed'`), `src/decision/policy/source-refresh.ts` | `INSERT INTO rule_source_check` |
| `rule_version` with `changed_by = feeder-refresh@…` | `src/decision/policy/source-refresh.ts` | `feeder-refresh@` |
| `classification` | `src/decision/policy/intake.ts` (`insertClassification` gains a `version` parameter and is exported) | unchanged |
| `rule_version` `confirmed` and `decision` `origin = 'auto'` | `src/decision/policy/adopt.ts`, generalized to the current `proposed` version | unchanged |
| `link` | `src/graph/links.ts` (`relinkSpeaker`, §13.5) | unchanged |
| `feeder_*` | `src/feeders/ops-tables.ts` | table names |

## 6. Sources API

### 6.1 `POST /v1/sources`

```ts
const ChatId = z.string().max(420).regex(/^chat:[A-Za-z0-9._:@-]{1,300}:[A-Za-z0-9._-]{1,100}$/);
export const Participant = z.object({ name: z.string().min(1).max(200), address: Address.nullable() }).strict();
const ChatSource = z.object({ kind: z.literal("chat"), id: ChatId, title: z.string().min(1).max(500),
  occurred_at: Instant, sender: z.string().max(500).nullable(), link: Link.nullable() }).strict();
// SourceRequest: source gains ChatSource; participants: z.array(Participant).max(500).optional()
// MailSource.title: z.string().min(1).max(500).nullable(): a mail may come without a subject (D412)
// superRefine: mail: text optional, no segments, no participants; jamie, chat ⇔ segments (start_s non-decreasing), no text
// content rule after the form (§6.1a): a mail has readable text or an attachment with readable text, else mail-no-text
const SourceStored = z.object({ created: z.boolean(), id: z.string(), version: z.number().int().min(1) });
```

`storeSource(db, request, {feeder, now})` in one transaction; callers go through `storeAndRefresh` (§13):

| # | Case | Effect | Answer |
|---|---|---|---|
| 1 | id unknown | version 1, participants, `auth` | `201 {created: true, id, version: 1}` |
| 2 | own feeder, `thread` or `auth` differs (absent vs present too) | nothing | `409 source-conflict`, reason in the log |
| 3 | own feeder, identical to the current version | nothing | `200 {created: false, id, version: n}` |
| 4 | own feeder, anything else differs | version n+1 with `changes`, then §13 | `201 {created: true, id, version: n+1}` |
| 5 | other feeder, lane has no row | lane version 1, `source_event foreign-copy`, log | `201 {created: true, id, version: 1}` |
| 6 | other feeder, lane differs in `thread` or `auth` | nothing | `409 source-conflict` |
| 7 | other feeder, identical to its newest lane row | nothing | `200 {created: false, id, version: n}` |
| 8 | other feeder, anything else differs | lane version n+1, `foreign-copy`, log | `201 {created: true, id, version: n+1}` |
| 9 | the id has a tombstone (after 0006) | nothing | `409 source-conflict` |

`auth` is fixed from version 1 on, so a sender cannot be upgraded later. Identity covers `title`,
`occurred_at`, `sender`, `link`, the full-text hash, the attachments by position and the participants after
sorting. "Other feeder" includes a `feeder:*` source against a grant and the reverse.

`changes` is computed, in the fixed order `speakers`, `headings`, `participants`, `text`, `metadata`, `attachments`:

| Entry | When |
|---|---|
| `speakers` | same number of segments, each with the same `start_s` and `text`, and a speaker differs |
| `headings` | same number of segments, each with the same `start_s` and `text`, and a heading path differs (Notion only, D402) |
| `text` | segments differ otherwise, or the mail text differs |
| `participants` | the sorted lists differ |
| `metadata` | `title`, `occurred_at`, `sender` or `link` differs |
| `attachments` | the list differs by position |

### 6.1a Control characters and size

`checkSourceRequest(body, limits)` in `domain/source-schemas.ts` is the one way into `SourceRequest` for a request that may be stored: `POST /v1/sources`, every
feeder job and watch, `sources import`. It has two stages. `checkSourceShape` runs before anything reads a source, so a foreign, an own and an unknown id answer
alike (R3). Order: control character, size, the rest of the schema. `checkSourceContent` then holds the rule on content: a mail needs readable `text` or at least
one attachment with readable `text`, readable meaning something other than spaces once forbidden controls are spaces; an attachment of spaces only is no text.
The route runs it after the access check and after Paperless filled the attachments (if the store's text breaks the limits, the request as sent is judged); Graph
runs it after the text layer of its PDFs is read (`checkProducedShape` builds the mail before). `mail-no-text` is no `SourceRefusal`: a feeder job ends `empty`. **The API stays strict, the producer corrects:** a caller of the route can correct its request. A provider or a file cannot, and a form feed in a real mail must not cost the mail.
So `buildMailRequest`, `buildChatRequest`, `buildJamieRequest` and `importedMail` go through `checkProducedRequest`, which first replaces each forbidden control character, in every string of the request, by one space.

| Rule | Answer of the route | Job of a feeder |
|---|---|---|
| A text field holds a Unicode control character (Cc: C0, DEL, C1) other than tab, CR, LF. Text fields: `title`, `sender`, `text`, `segments[].text`, `segments[].speaker`, `participants[].name`, `auth.authentication_results[]`, `attachments[].filename`, `.media_type`, `.external`, `.text` | `422 source-control-char`, fixed message, `issues[].path`; never a value | replaced by a space, stored; log `source-control-replaced` (feeder, kind, number) per source, no content |
| A label holds a format or default-ignorable character other than a variation selector (bidi controls, zero-width characters, soft hyphen, tag characters, fillers). Labels: `title`, `sender`, `segments[].speaker`, `participants[].name`, `attachments[].filename`. Running text keeps them: joiners are legitimate there | `422 source-control-char`, as above | removed, not replaced, and counted in the same `source-control-replaced`. A label left blank takes the value of a missing one (`NO_SUBJECT` and so on), so nothing is lost |
| A mail has neither readable `text` nor an attachment with readable `text` (D412) | `422 mail-no-text`, fixed message, no value | `empty`, `mail-no-text`; a blank body is left out, so the attachments alone decide |
| The UTF-8 bytes of `text`, `segments[].text` and `attachments[].text` together exceed `limits.source_max_bytes` (default 2 MiB), or their characters after NFKC do (D247), or one `segments[].text` exceeds `limits.segment_max_bytes` (default 64 KiB) | `422 source-too-large`, fixed message | `failed`, `source-too-large` |

The body limit of 10 MiB (`413`) and the schema's maxima stay: a segment over 10 000 characters but under `segment_max_bytes` is `400 validation-failed`. The size rule reads the raw body, so
a text over a schema maximum and over the limit is `source-too-large`. Ids, `thread`, `link` and addresses have shapes of their own and are `400`.

The replacement is deterministic, so the hash of §12 is taken over the cleaned request: a watch that sees the same bytes again writes no version. The quote check normalizes whitespace, so a quote reads across the replaced character. Blank checks (§9.2, §10.2) count a text that holds only such characters as blank. A control character in `Authentication-Results` or `From` gives no `auth` (§10.3), so nothing repairs a sender.

A request over the limits is **never cut to fit and stores nothing**. A first store ends as a job in `failed` with the code, visible in `job_codes` of `GET /ops/feeders`. A watch or a refresh leaves the
stored version standing and keeps a finding (`refused:<external id>`, `failed`, the code) until an answer can be stored again. `sources import` counts replacements per message in its answer (`replaced`) and goes on after a failed message; only the service knows its
limits, so `source-too-large` comes from its answer.

### 6.2 R3: a foreign grant sees what an unknown id would show

`POST` and `GET` for a foreign id work on that grant's lane, which `checkQuote`, `classify`, provenance,
bundles, search and the graph never read. The answer has the same fields, codes and message as cases 1, 2
and 3 for an unknown id. For a person, `source_event foreign-copy` shows it on the exceptions page; the
process log says `source-foreign-copy` (grant, scope, no id). `search_log` writes the same row as for any
store.

Named in the threat model (FE9, FE9a): a grant without `read` can test quotes only against sources it stored
itself, and `POST /v1/proposals` answers `source-unknown` for any other id (D248). So a grant without
`read` cannot quote a copy it holds on a lane, which tells it that the id was taken. `link_propose` /
`POST /v1/links` tells an existing `source/<id>` from `reference-unknown` (`src/graph/links.ts:109`). Both
stay oracles for an id, not for content, for holders of `propose`.

**First writer owns the id.** A grant that stores a guessed id before the real feeder holds the row, and the
feeder lands on the lane: its job says `foreign-copy`, the exceptions page shows it, rules can only quote the
first copy (threat model FE7, Q5).

### 6.3 `GET /v1/sources/:id`

Query gains `version: positive int`. Without it the current version. `SourceOut` gains `version`,
`latest_version` and `changes: string[] | null` (null for version 1); `kind` gains `chat`;
`include=text` adds `participants` for jamie and chat. `segment_count` applies to jamie and chat. Own
source: reads that version. Foreign id with a lane: reads the lane, same shape. An unknown version, a foreign
id without a lane, an unknown id, another scope's id: the same `404 not-found`. A lane row whose
`request_json` was redacted is `404` too. A `feeder:*` source is readable by no grant; a person reads it
through provenance. A mail without text (D412) answers `text: ""` and `text_chars: 0`, from its own source
and from a lane alike; `title` is `null` for a mail without a subject.

### 6.4 Proposals

```ts
z.object({ kind: z.literal("chat"), id: ChatId, quote: z.string().min(20).max(2000), link: Link.nullable() }).strict()  // in ProposalSource
```

`propose()` writes one `rule_source_check` row `proposed` with the current source version for every
non-manual proposal. An older rule has no row and rests on version 1. `quote-check.ts` gains the chat
evidence and `quoteSpan` (§13.2).

### 6.5 Contracts

| Contract | Owner | Breaking |
|---|---|---|
| `SourceStored.version` | `domain/sources.ts` | no, added |
| A changed repeat from the own grant answers `201`, was `409` | `domain/sources.ts` | **yes** for a client that treats `409` as "already stored" |
| A foreign grant's repeat answers `201`/`200`, was `409` | `domain/sources.ts` | **yes**, deliberately (R3) |
| `kind` `chat` in `SourceOut`, `ProposalSource`, `Head.source`, `Provenance.source`, entries | `domain/source-schemas.ts`, `search/schemas.ts` | added; breaks a client with a closed enum |
| A confirmed rule can return to `proposed` | `policy/source-refresh.ts` | **yes** in meaning: "confirmed stays until superseded" no longer holds |
| `Provenance.source.version`, `current_version`, `quote_state` | `domain/provenance.ts` | no, added |
| `source.feeder` may be `feeder:<id>` | `feeders/ingest.ts` | no, never leaves the service |

## 7. Chats

`kind = 'chat'`. **One source per chat and calendar day in `config.zone`.** A day is the unit people
reason in, the quote check has a bounded haystack, and a closed day does not grow. A quote across midnight
cannot be proposed; that is the price.

- **Id:** `chat:<provider chat id>:<id of the first message of the day>`. Keeps the id free of the zone, so
  changing `config.zone` or re-importing cannot produce a second id for the same conversation. "First" is the
  smallest `createdDateTime` among `messageType = 'message'` of that day, fixed at first store. Later lookups go
  through `feeder_watch.external_id` (`<mailbox>/<chat>/<day>`), so a deleted first message does not change the
  id.
- **Stored after the day closes:** the job gets `next_try` = start of the next zone day + 1 h (bounds from
  `dayBoundsInZone`, so 23 and 25 hour days hold). So the source is complete at first store, not one version per
  message; the watch of §12 catches later edits.
- **Segments:** one per message in `createdDateTime` order, `start_s` = whole seconds since `occurred_at` (the
  first message), `speaker` = `from.user.displayName`, or NULL for an application. `body` as text: `contentType
  html` is stripped by a deterministic function in `mail-parse.ts` (tags removed, entities decoded, whitespace
  collapsed). A message empty after that, or with `deletedDateTime`, gets no segment. A day with none is not
  stored (`empty`).
- **A lost notification:** with `chats: true` the job `chats:<mailbox>` also runs when `feeder_cursor graph:<mailbox>:chats` is 6 h old (§10.1), through `getAllMessages?$filter=lastModifiedDateTime gt {cursor − 1 h}`. It names the days; each day is still stored after it closes.
- **Fields:** `title` = `Chat <YYYY-MM-DD>`, `sender` NULL, `link` NULL, `occurred_at` = first message, participants
  from `/chats/{id}/members`, attachments as in §10.3. A member without a name or with one over 200 characters is left out alone (§9.4).
- **Quote check:** the normalized quote in all segments joined by a space. `rule_version.timestamp_s` is NULL, the
  CHECK `(source_id GLOB 'jamie:*') = (timestamp_s IS NOT NULL)` stays untouched; `said_at` as today.
- **Classification:** S (approval-modes.md §5.1) is all segments as `window`, longer than `SCAN_MAX_CHARS` adds
  `scan-truncated`. Sender always external, basis `sender-chat`.
- **Provenance:** `segments` is the quoted span with `CHAT_CONTEXT_SEGMENTS = 5` on each side.

Also touched: `graph/ids.ts` (`SOURCE_ID`), `domain/rules.ts:96`, `search/bundle.ts` (`kind` → `"chat"`),
`graph/links.ts`, `security/model-output.ts` (`SOURCE_KINDS`), `approval/views.ts`, `ops/cli-read.ts`.

## 8. Event routes (`src/http/routes/events.ts`)

| Route | Body limit | Check | Answer |
|---|---|---|---|
| `POST /v1/events/jamie/:feeder` | 10 MiB (the payload holds the transcript) | signature | `202 {accepted: true}`, `401 {error: "unauthorized"}`, `404`; `408`, `413`, `429` as below |
| `POST /v1/events/graph/:feeder` | 256 KiB | `clientState` per item | `202 {accepted: true}` or validation `200`; `404`; `503` if queueing failed; `408`, `413`, `429` as below |
| `POST /v1/events/graph/:feeder/lifecycle` | 256 KiB | the same | the same |

- **No grant:** `channelOf()` returns `undefined` for these paths, tested before the `/v1/` branch, so
  `authenticate` and `limitRates` do not run. `limitBodies` learns the jamie path.
- **Unknown id or wrong kind:** `404 not-found`, the same body, and a refusal on the address's budget. Known feeder ids can
  be told from unknown ones, but not faster than that budget; they carry nothing (threat model FE4).
- **Three budgets, `429` with `Retry-After` and `Connection: close`, nothing read:** `limits.event_rejections_per_minute` per
  client address (`clientAddress`, so `trusted_proxy` applies) counts refusals: unknown feeder, bad signature header, wrong
  HMAC, a read that failed, an oversized validation token, a Graph body that is no batch. An address over it is refused first, known
  feeder or not. `limits.events_per_minute` per feeder counts only what is proven: a delivery whose HMAC matched, a Graph batch with
  at least one item that passed `clientState`. Before a read it is only looked at, so garbage can never use it up.
  `limits.event_validations_per_minute` per address counts Graph validations (counter `validations_limited`): they prove nothing and
  come from Microsoft's shared addresses, so they spend neither of the other two.
- **A Graph batch in which no item passes `clientState` spends no budget:** `202`, counters `client_state_rejected` per item and
  `client_state_batch_rejected` per batch. The validation echoes for anyone, so any Microsoft tenant can aim a subscription at this
  URL, and its notifications come from the addresses the real ones come from; on the address's budget they would stop real batches.
  The `clientState` lies in the body, so such a batch is only known after its read, and its bound is the bound on open reads (threat model FE4).
- **The bound on open reads (`src/http/event-reads.ts`):** before the first byte a read takes a place, first per client address (IPv6 counts by its /64, like every per-address limit), then
  per feeder and over all event routes: `event_reads_per_address`, `event_read_bytes_per_address`, `event_reads_per_feeder`,
  `event_reads_total`, and the bytes `event_read_bytes_per_feeder`, `event_read_bytes_total`.
  It reserves the declared `Content-Length`, or the whole limit of the route without one, so the bound holds at every moment and a
  body longer than declared is `413`. No place: `429` with `Retry-After` (the read time, rounded up) and `Connection: close`,
  counter `address_reads_limited` or `reads_limited`, **the body unread**, and nothing on the address's budget of refusals, since a
  full place says nothing about the sender. A place comes back when the read ends, however it ends.
- **Why 4 reads and 20 MiB per address:** Microsoft and Jamie send from shared addresses, and the sources of §2 hold no figure for how
  many requests one address sends at once. A read of a normal delivery lasts milliseconds and reserves only its declared length, so
  four at once should be rare, while a bound of 2 would already refuse the third of three parallel batches. It still does its job: one
  address holds a quarter of a feeder's 16 places and half of its 40 MiB, so filling a feeder takes at least four addresses. The value
  is a judgement, not a measurement: `address_reads_limited` on real deliveries is the signal to raise it. Behind a proxy without
  `trusted_proxy` all senders are one address, so all of them share these four reads.
- **Read time:** `event_read_timeout_ms` (20 s, at most 29 s, since Jamie gives up after 30 s and retries) over the whole body.
  Past it `408 read-timeout`, the stream cancelled, the connection ended; a sender that went away is `400 request-aborted`,
  which nobody reads. Both count on the address's budget. A validation request reads no body and takes no place.
- **The listener (`src/http/listen.ts`):** `headersTimeout` 20 s, `requestTimeout` 120 s, checked every 5 s, for every public
  route; Node's defaults let a silent client keep a connection for 330 s. A connection without progress for 60 s is
  destroyed (D430, architecture.md §6); the read time of an event body stays below that, so its `408` still comes first.
- **A `401` here has no `remedy` and no `WWW-Authenticate`:** a grant does not help the sender (D128; D100 stays
  for every other 401). `errors.ts` needs a branch for it.
- **Operator:** these three paths need a Cloudflare Access **bypass**; the service does its own check. Behind a proxy set
  `limits.trusted_proxy`: without it every sender has the proxy's address and shares one budget of refusals, so garbage from anyone holds up real deliveries.

### 8.1 Jamie, in this order

1. The address's budget, feeder known and `kind = jamie`.
2. `x-jamie-signature` matches `^t=(\d{1,12}),v0=([0-9a-f]{64})$`, `|now − t| ≤ 300 s`. Else `401`, **body not read**. Then the
   feeder's budget.
3. A place, then read raw bytes under the limit and within the read time (`413`, `408`). HMAC-SHA256 with
   `GROUNDNOTE_FEEDER_<ID>_WEBHOOK_SECRET` over `${t}.` + the raw bytes, `timingSafeEqual`. Else `401`. A match spends the
   feeder's budget.
4. `jamie-event` other than `meeting.completed`: `202`, counter `event_ignored`.
5. Parse only `z.object({ data: z.object({ startTime: z.iso.datetime({offset: true}), user: z.object({ id: z.string().min(1).max(200) }) }) })`; Zod drops everything else, so nothing else leaves this function. Failure: `202`, counter
   `payload_invalid`: a retry cannot help, and the catch-up of §12 finds the meeting.
6. Job `jamie-meeting`, `dedupe = signed:<t>,<v0>`, `locator {start_time, user_id}`, `ON CONFLICT DO NOTHING` (a replay
   is a no-op). `feeder_cursor events` = now. `202`. **`jamie-delivery` is not read:** it is outside the HMAC, so whoever
   replays a signed request could name a new job with it. Whether Jamie signs a retry anew is not documented (§21 Q8). If it does, the retry is a job of its own and finds the watch of the first (§12); if it sends the same signature, an early retry is a no-op and one past the tolerance is a `401`.

**Nothing of the payload is stored, logged or hashed** except these two values and the signature `v0`, which needs the secret to mean anything.

### 8.1a Setting up the Jamie webhook (operator)

Facts, read 2026-11-06: [Getting started](https://docs.meetjamie.ai/developers/webhooks/getting-started.md),
[Security & verification](https://docs.meetjamie.ai/developers/webhooks/security-verification.md),
[Delivery & retries](https://docs.meetjamie.ai/developers/webhooks/delivery-retries.md).

- **Events:** `meeting.completed` is the only one. Jamie has no event for later changes to participants,
  speakers or the transcript, so the re-check after 2 h, 24 h and 3 days (§12) is the main way to notice them,
  not a safety net. `groundnote sources refresh` does the same at once.
- **Plan:** Plus or higher. HTTPS only.
- **Delivery carries no id:** the documented payload has no meeting id (`metadata.id` is the delivery), so the
  service takes `data.startTime` and `data.user.id`, looks the meeting up over the API (§9.1) and fetches the
  content itself. Nothing else from the payload is stored.

Steps:

1. In Jamie: **Settings → Integrations → Webhooks → Create Webhook**.
2. **URL:** `https://<public address>/v1/events/jamie/<feeder id>`. `<public address>` is the `public_url` of the
   instance, known only at rollout; `<feeder id>` is the `id` in `feeders` of `groundnote.json`.
3. **Events:** tick `meeting.completed`.
4. **Scope:** personal for your own meetings; workspace (admin) for everyone's. It must match `key_scope`.
5. **Authentication:** choose **Signature Verification**, not API key. The service checks only the signature.
6. Save the secret shown once as `GROUNDNOTE_FEEDER_<ID>_WEBHOOK_SECRET` in the service's environment, never in
   `groundnote.json`. Create an API key under **Settings → Developers → API Keys** ([docs](https://docs.meetjamie.ai/developers/api/getting-started.md)) and save it as `GROUNDNOTE_FEEDER_<ID>_API_KEY`. `<ID>` is the id
   upper-cased, `-` → `_`. Restart the service.
7. In Cloudflare Access: a **bypass** for `/v1/events/*`, because Jamie cannot sign in.
8. Send Jamie's test webhook, then look at `groundnote feeders status`. A test delivery fits no real meeting, so it
   shows as a waiting job, not as a stored source; the first real meeting proves the chain.

### 8.2 Graph, in this order

1. The address's budget, feeder known and `kind = graph`.
2. `?validationToken=`: `200 text/plain` with exactly that value, `X-Content-Type-Options: nosniff`, spending the validation budget of the address (`event_validations_per_minute`, 30: each new subscription validates two URLs, and a refused one fails its creation, which the worker repeats);
   longer than 1024 bytes → `400 validation-failed`, on the address's budget of refusals. No body is read.
3. The feeder's budget, a place, read under the limit and within the read time. Parse `{value: Item[1..1000]}`, failure: `202`,
   counter `payload_invalid`, on the address's budget.
4. First `clientState` over all items (constant time over SHA-256 digests), each failure counter `client_state_rejected`. No item
   passed: `202`, counter `client_state_batch_rejected`, no budget spent, nothing else looked at. Then per item that passed, each
   failure a counter and no effect, never a 4xx (contract): `tenantId` = `tenant_id` → `tenant_rejected`; `subscriptionId` is a stored
   row of this feeder → `unknown_subscription`.
5. **`resource` is never read.** The mailbox and folder come from the stored subscription. A mail job takes
   `resourceData.id`, which must match `^[A-Za-z0-9_=+/-]{1,1024}$` (else `id_rejected`) and is passed through
   `encodeURIComponent`. A chat item only queues `graph-chats`, using no id at all.
6. The feeder's budget, since `clientState` is proven. No job from any item: `202` (a notification of a subscription just removed is
   normal, and no refusal). Otherwise `feeder_job` per item, `202`. If the ops write fails: `503`, so Graph retries.

Lifecycle: the same steps, job `graph-lifecycle` with `{subscription, event}`.

## 9. Jamie ingest

### 9.1 Finding the meeting

`meetings.list` with `startDate = start_time`, all pages. A hit has the same instant in `startTime` and `userId =
user_id`.

| Hits | Job |
|---|---|
| 1 | `meeting_id` set, go on |
| 0 | `waiting`, `meeting-not-listed`, every 10 min up to 24 h, then `failed` |
| more than 1 | `ambiguous`, final, visible; the id is never guessed. The catch-up of §12 stores these meetings by id |

### 9.2 Ready, empty, broken

| `meetings.get` | Job |
|---|---|
| `summary` null or `markdown` blank (not finished) | `waiting`, `meeting-not-ready`, every 10 min up to 24 h, then `empty` if `transcript` is blank, else `failed` |
| finished, `transcript` blank | `empty`, nothing stored |
| `locked: true` | `waiting`, `meeting-locked`, as not ready; its meaning for the transcript is not verified |
| finished, transcript does not parse | `parse-failed` with the code, **nothing stored** |
| schema of §9.3 fails | `failed`, `source-invalid` |

### 9.3 Transcript (`parseTranscript`, pure)

```
transcript = block { "\n\n" block }
block      = name "\n\n" time "\n\n" text
name       = one line, 1–200 characters
time       = "###### " stamp " - " stamp
stamp      = [ hh ":" ] mm ":" ss            (mm, ss 00–59)
text       = everything up to the name line of the next block, or the end
```

CRLF becomes LF first. A time line is `^###### (\d{1,2}:)?\d{2}:\d{2} - (\d{1,2}:)?\d{2}:\d{2}$`; the name is the line two
above it. Codes: `transcript-block` (text before the first block, no name line, no blank line), `transcript-time`
(a stamp out of range), `transcript-order` (`start_s` decreases, `SourceRequest` refuses it),
`transcript-speaker` (name over 200), `transcript-empty-block`. No code carries text. A block over the 10 000
characters of `Segment.text` splits at the last whitespace (`splitLongBlock`), same `start_s` and `speaker`:
a monologue must not cost the meeting, and the quote check joins segments with a space anyway. A run without whitespace
splits at the limit, never inside a surrogate pair: no character is lost, and only a quote across that cut is not found, which fails closed.
A chat message takes the same way (§7), so one such message cannot cost its day.

### 9.4 Request (`buildJamieRequest`, pure)

`id = jamie:<id>`; `title = title`, else `generatedTitle`, else `parse-failed`/`meeting-no-title`, cut to 500
characters; `occurred_at = startTime` as UTC; `sender = user.email`; `link` from `link_template` when set, else null (Q1); `participants` from
`participants[]`, `address` = `email` with `A` to `Z` lowered if it passes `Address` **and equals an address of `event.attendees` that did not decline** (lowered the same way), else NULL, sorted by name, then address.
An invitation proves no presence, so `event.attendees` never adds a participant; it only vouches for an address, because Jamie does not say that `participants[].email` is more than a guest's own claim (§2.1). The consequence is wanted: **a meeting without a calendar entry has no address, so nobody in it counts as internal** (`sender-jamie-speaker-no-address`, §14), and the same goes for a guest who was not invited. **Limit:** the invitation is only as good as whoever wrote it. An external organizer can list an internal address, and `organizer` cannot show that: it was `false` on all 16 attendees of the two calendar meetings checked on 2026-11-06, so the organizer is not known (threat model FE6). `tags` only feed routing.

A participant without a name or with one over 200 characters is left out alone, counter `participant_dropped`, never the whole meeting: no label can match them, so
nobody counts as internal through them (§14). Addresses are lowered for `A` to `Z` only, as in §10.3: `toLowerCase()` would fold U+212A onto a listed `k`. A jamie import drops such a participant the same way, without a counter.

## 10. Graph ingest

### 10.1 Subscriptions

On each tick, for each configured mailbox and folder, with `Prefer: IdType="ImmutableId"` at creation:

| Situation | Action |
|---|---|
| no row | `POST /subscriptions`: `resource` `users/{mailbox}/mailFolders('{folder}')/messages` or `users/{mailbox}/chats/getAllMessages`; `changeType: created` (`created,updated` for chats); `notificationUrl`, `lifecycleNotificationUrl`, `clientState`, `expirationDateTime` = now + 10 080 min (mail) or 4 320 min (chats) |
| `now ≥ renew_at` | `PATCH /subscriptions/{id}` with a new expiry; `renew_at` = now + half of the time left. `404` → recreate |
| expired while the service was down | recreate, then catch up |
| row for a mailbox no longer configured | `DELETE /subscriptions/{id}`, drop the row |
| failure | `state = failing` with the code, retried; `doctor` warns |

Lifecycle: `reauthorizationRequired` → `POST /subscriptions/{id}/reauthorize`, on failure `PATCH`;
`subscriptionRemoved` → recreate and catch up; `missed` → catch up.

**Catch-up** per folder: `GET /users/{id}/mailFolders/{folder}/messages/delta?$filter=receivedDateTime ge {cursor − 1 h}`, all pages,
one `graph-mail` job per id (deduped). `@odata.nextLink` is followed only if it starts with
`https://graph.microsoft.com/v1.0/`, else `graph-bad-link`. No `deltaLink` is kept.

**The look every 6 h.** A lost notification comes with no `missed`, so each configured mailbox folder is read over the same path when its `feeder_cursor` (`graph:<mailbox>:<folder>`)
is 6 h old, whatever the state of its subscription: job `graph-lifecycle`, `dedupe` `catch-up:<mailbox>/<folder>`, queued after the due jobs of a tick, so a `missed` of that tick moves the stand first. A
mail with a watch gets no job, and a repeat is the same job, so a look writes no version. A run that failed for good stays visible and is not repeated before the next look. A mailbox with `chats: true` has the same look through its `chats:<mailbox>` job (§7), which has no limit and no parked run.

**The limit of 5 000 per run** ends a run at the end of the page that reaches it, with the whole page read (cutting inside it would lose mails, since the link goes on after it). The run is logged
(`feeder-catch-up-limit`) and parks in that job: `waiting`, `catch-up-limit`, `next_try` = now + 6 h, the `@odata.nextLink`, the run's start and the time of this step in `locator`. The next look reads on from
the link. Only the run's last page moves the stand, to the moment **the run began**, so what arrived meanwhile is read by the next run, which is then due at once. A `missed` during a parked run reads nothing: that run covers it.
A link Graph no longer reads (`400`, `404`, `410`) is dropped, `waiting`, `catch-up-restart`, and the run starts over from the stand; a repeat of ids is harmless. The link is a paging state of a folder, not a credential, and holds no content.

### 10.2 Fetching a mail

`GET /users/{m}/messages/{id}?$select=id,internetMessageId,subject,from,sentDateTime,receivedDateTime,isDraft,hasAttachments,body,internetMessageHeaders`, with `Prefer: outlook.body-content-type="text", IdType="ImmutableId"`. A mail is done only when:

| Check | Otherwise |
|---|---|
| `isDraft` false | job dropped as `empty`, `mail-draft` |
| `internetMessageId` passes `MailId` | `failed`, `mail-id-invalid`; never an invented id |
| `/attachments` read through every page | `waiting`, `attachments-pending` |
| `hasAttachments` true and the list not empty | `waiting`, `attachments-pending`, up to 1 h, then `failed`, `attachments-missing`, **nothing stored** |
| text not blank, or a PDF with a text layer (after §10.3 and the PDF read, `checkSourceContent`) | `empty`, `mail-no-text`: neither text nor an attachment with wording to quote; a blank body is left out of the request (D412). A mail stored for its PDF alone is extracted from the PDF's text layer, and a quote from it passes the quote check (D414) |

### 10.3 Mapping

| Field | From |
|---|---|
| `id` | `mail:<internetMessageId>` |
| `title` | `subject`, or the fixed text `(no subject)` |
| `occurred_at` | `sentDateTime`, else `receivedDateTime` |
| `sender` | `from.emailAddress` as `Name <address>` |
| `thread` | `threadOf(headers, id)`: first id of `References`, else `In-Reply-To`, else own id, in `MailId` form |
| `text` | `body.content` |
| `auth` | `mailAuthOf(headers)`: `from` = addr-spec of the `From` header, lowercased; `authentication_results` = the values of `Authentication-Results`, top first, at most 20. **No header, no parsable addr-spec, or a value over 4000 characters → no `auth`**, so `sender-no-auth`; no fallback |
| `attachments` | every entry, also inline: `filename = name`, `media_type = contentType`, `size`, `external = graph:<attachment id>`, `text` NULL (D127) |

The operator must limit the app in Exchange to the configured mailboxes (threat model FE12): `Mail.Read`
(Application) reads every mailbox of the tenant.

### 10.4 The same mail twice

A message id can appear in two mailboxes of one feeder, or in Inbox and Sent, with a different body or without
`Authentication-Results`. **The first copy holds the watch.** A later job with the same `source_id` in the same scope and
another `external_id` ends as `stored` with code `duplicate-copy` and calls no store: otherwise versions would flip
between two copies at every check. A copy from Sent first means `sender-no-auth` for good, because `auth` is fixed. Two
**feeders** on one scope are the case of §6.2 (`foreign-copy`).

## 11. Routing (`src/feeders/routing.ts`, pure)

| Input | Result |
|---|---|
| mailbox of a graph job | its `scope` (unique by validator) |
| jamie: tags matching routes (exact string after NFC), all to one scope | that scope |
| jamie: matching routes to two or more scopes | `unrouted`, reason `ambiguous-tags`, **also with a `default_scope`** |
| jamie: no match, `default_scope` set | `default_scope` |
| jamie: no match, no default | `unrouted`, reason `no-route` |

`unrouted`: nothing stored, `feeder_job.state = 'unrouted'` with the reason, log `feeder-unrouted` (feeder, job, reason, number
of candidates, no tag text). Retried on every catch-up, so a new tag or config takes effect without an operator step.
A **stored** meeting whose tags now route elsewhere stays where it is: log and status `route-changed`; a source cannot be
moved (P9, redaction R2/R3). A target scope without a file or locked: `waiting`, `scope-unavailable`.

## 12. Worker and watch (`worker.ts`, `watch.ts`)

`tick()` handles due subscriptions, due jobs, due watches, due catch-ups, one at a time, and awaits each. A tick
that finds one running returns at once. `refresh()` and the tick share one chain per source, so an older answer never
overrides a newer one.

| Provider answer | Effect |
|---|---|
| transport error, 5xx | `next_try` = now + min(2^attempts min, 6 h); after 24 h `failed`, `upstream-unavailable` |
| 429 | `next_try` from `X-RateLimit-Reset` or `Retry-After`, no attempt counted |
| 401, 403 | `waiting`, `auth-failed`; `doctor` fails |

Clients use `redirect: "error"`, a 30 s timeout, a response size limit of 50 MiB, a fixed host; errors carry a code, never
a URL with a token or a body.

**Watch.** Created at the first store. `step` 0 → check at `stored_at` + 2 h, 1 → + 24 h, 2 → + 72 h, then 3, `next_check` NULL. A
later correction comes only by `sources refresh`.

| Check | Effect |
|---|---|
| hash of the canonical request (§6.1 identity plus `auth`) = `last_sha` | step moves on, nothing else |
| differs | `storeAndRefresh`, new `last_sha` (`auth` differing: `conflict`, code `auth-changed`, visible until an answer fits the hash again) |
| provider says deleted | once: `deleted_at`, `source_event deleted-upstream`. **Nothing is removed**; removal is `redact` only |
| found again after that | `deleted_at` NULL, `source_event restored-upstream` |
| transcript blank now, or a parse failure | no version, code in the log; the stored version stands |
| refused by §6.1a | no version; the stored version stands; a finding with the code until an answer can be stored |
| unreachable, or an answer off the schema | retried, step stays, never read as deleted. Finding `watch-failed:<id>` (`failed`) with `upstream-unavailable`, `source-invalid`, `auth-failed` or `scope-unavailable`, until a look answers. The wait is min(10 min × 2^`failures`, 6 h) |
| exception in the store | the same, with code `internal` |
| 429 | the provider's time, no failure, no finding |

**Catch-up.** Jamie: every 6 h `meetings.list` since `feeder_cursor jamie:list − 1 day`; each meeting without a watch gets a job
`meeting:<id>`. A list refused for the key (`401`, `403`) leaves a finding `catch-up-auth` (`failed`, `auth-failed`), any other failure but a 429 `catch-up-failed` (`failed`, `upstream-unavailable` or `source-invalid`), since no job could say so; the next list that answers removes them. Graph: every 6 h per folder and for chats, and on `missed` (§10.1).

**A list names a job again.** A job in `failed` with a code an outage leaves (`upstream-unavailable`, `internal`, `attachments-pending`) starts over when a delta run or Jamie's list names it: `queued`, fresh deadline. Any other final job stays as it is, so an overlap is a no-op.

**A later attachment.** A mail subscription has `changeType: created` only, and a repeated notification of a mail job is a no-op, so the watch (2 h, 24 h, 3 d) and `sources refresh` are what find an attachment that came
later: `attachments` differ, a new version with `changes: ["attachments"]`, and §13 runs steps 1, 3 and 4 for each rule of the source. After the last watch only `sources refresh` finds it.

**`silent`:** a feeder without an event for 48 h shows as `silent` in `GET /ops/feeders` and `doctor` (contract: `/v1/status`, D128).

## 13. Rules after a new source version (`src/decision/policy/source-refresh.ts`)

`storeAndRefresh(db, request, ctx)`: `storeSource`, then for case 4 of §6.1 the steps below, in **one transaction**. Used by the
route and by `ingest.ts`, so a service grant's correction is followed up as well. AT2e: nothing else imports `storeSource`.

### 13.1 Per rule of the source, by `rule.seq`

The name in `changed_by` is `feeder-refresh@<source.feeder>`.

| Step | Condition | Effect |
|---|---|---|
| 0 | current status `rejected` or `superseded`, or a tombstone on the rule | entry `terminal`, no write |
| 1 | the quote check fails against **exactly this new version**, whatever `changes` says (mail: excerpt; jamie: window of `timestamp_s`; chat: all) | `confirmed`: demote, `source-refresh:quote-lost`, classification `uncertain` with pattern `quote-lost`. `proposed`: no version. Check `quote-lost`. End |
| 2 | jamie or chat, `changes` has `speakers` or `text`, the quote is located in both versions, the label at its start differs (§13.2), and the new label differs from `rule_version.speaker` | suspect (§13.3): `confirmed`: demote, `source-refresh:speaker-suspect`; `proposed`: no version; check `speaker-suspect`; end. Clean: a new version with the same status and the new speaker, `source-refresh:speaker`; `relinkSpeaker` (§13.5) |
| 3a | adopted: `confirmed` and the newest `confirm`/`review` decision is `auto` | `classifyFacts` with **no contradiction reads**, `resolve` with **limit not reached**. `review` → demote, `source-refresh:review`, classification row |
| 3b | open proposal: `proposed` and no version was ever `confirmed` | `classify` with the nightly gate (a red one raises `quality-gate`), `resolve` with the real limit, as intake, but the exceptions `quote-support` and `quality-gate` of any earlier classification of the rule are kept (D455). `auto`: if step 2 wrote nothing, a `source-refresh:reclassify` version; classification row; `adopt()`. `review`: a classification row only if step 2 wrote a version |
| 3c | anything else (confirmed by a person; demoted earlier) | no evaluation. If step 2 wrote a `proposed` version: classification row with outcome `review`, reason `review`, basis `source-refresh:person-required` |
| 4 | always, unless ended above, so step 1 found the quote | check `speaker-updated` if step 2 wrote, else `quote-found`, on the newest rule version and the new source version |
| 5 | every written rule | `reindexRule` in the same transaction |

Consequences that are meant:

- A rule a person confirmed keeps its status on a pure speaker change, and its `human-confirmed` mark: `adoptionOf` reads the newest
  decision up to the version, and **no step writes a `decision` row except `adopt()`**. The new speaker is not a server
  field, so it stays framed foreign text (invariant 11).
- A rule that was once `confirmed` is never adopted again by the policy, only by a person: otherwise a speaker label someone can edit
  could flip a rule in and out of validity.
- 3a leaves out contradictions and the limit on purpose: the source changed, not the scope. A later person-confirmed rule that
  overlaps must not demote an old rule because a name was corrected, and a full daily limit is no reason to take a rule back.
- 3a reads the **current** config. A scope turned to `manual` since the adoption demotes the rule at its next source change;
  fail-closed, and not a sweep.
- `metadata`, `participants` or `attachments` alone run steps 1, 3 and 4, since title, sender and attachments are in S, and the internal check
  reads the participants. Step 1 runs for them too: otherwise a title change would write `quote-found` over a rule whose quote is gone, clear the
  warning of a demoted rule and adopt an open proposal with no quote, and whoever edits a source could take a proposal through review in two steps.
- A missing quote therefore stops every adoption, and a demoted rule stays in review with its warning for as long as the source has no quote.
  The quote back: an open proposal is classified like a new one (step 3b), and a once-confirmed rule still waits for a person (step 3c), with `quote_state` `found` again.
- A person may confirm a rule despite the warning. That holds until the next version: if the quote is still gone, step 1 demotes it again, fail-closed.
- `said_at`, `source_link`, `quote`, `timestamp_s` never change (`source-immutable`). Times that shifted show as `text`
  and can lose the quote, since the window cannot move.

### 13.2 Locating the quote (`domain/quote-check.ts`)

```ts
/** First and last segment `n` the quote touches, in `n` order, or null. */
export function quoteSpan(segments: readonly WindowSegment[], quote: string): { first: number; last: number } | null;
```

Normalize each segment, skip the empty ones, join with a space, remember where each one starts, take the first occurrence. Same
window as the quote check. `approval/views.ts` `quotedSegment` is replaced by it. **"Said by" is the label of `first`**, set only when it
differs between the previous and the new version at that place, so an agent's free `speaker` ("Einkauf") stays until the source
actually changes there. A quote that occurs twice counts at its first occurrence, in both versions.

### 13.3 Suspect labels

Before `speaker` is set: `detectInjectionSignals(label)` and `findSecrets([label])`. A hit means no write of the label to the rule. The
classification row of a demotion names it: `injection` with `<signal-id>@speaker`, or `uncertain` with pattern `speaker-suspect`. A
secret-shaped label is never copied into `rule_version`.

### 13.4 `supersedes`

The demoted version keeps `supersedes = X`. X is `superseded` with `superseded_by` = this rule, and stays so (`terminal-state`), so
while the rule is in review neither counts, which is the honest state. `decide()` `confirm`:

```ts
const already = predecessor?.status === "superseded" && predecessor.superseded_by === row.rule_id;
// already: no predecessor version, no second supersede, no valid_from check against X
// otherwise exactly as today, including 409 predecessor-not-confirmed
```

Another `change.supersedes` takes the normal path. `reject` leaves X superseded. `decision_auto_guard` and `classification_guard` keep
such a rule from `auto`; 3a/3b cannot reach it anyway. The change is three lines in the person path, with its own tests.

### 13.5 Person links (`relinkSpeaker` in `src/graph/links.ts`)

No entity is ever created, nothing is fuzzy. `normalize` is `graph/normalize.ts`.

1. `from` (old speaker) not null: open links `rule/<id>` → `entity/<e>`, type in `concerns`, `belongs_to`, `mentions`, where `e` is currently type
   `person` and `normalize(name)` or a normalized alias equals `normalize(from)`. Set `valid_to = now`. Allowed: `link_end_once` of 0002 permits exactly
   this update. No route used it before.
2. `to` (new speaker) not null, for each closed link: `findCandidates(db, normalize(to), {type: "person"})` restricted to `match` `exact` or
   `alias`. **Exactly one:** a new link of the same type, `origin = 'deterministic'`, `created_by = 'code'`, `reason = 'source-refresh:speaker'`,
   `evidence = source/<id>@<version>`, unless one is open. **None or several:** `source_event link-unresolved` with `ref = rule/<id>`, and in the
   refresh answer.

A rule without such a link gets none. `contradicts` and `same_as` are not speaker links and stay. The old link keeps its `review` row.

The standing of a link never improves here (invariant 10). A link a person rejected is not touched and gets no replacement. An unreviewed `proposed` link is replaced by a `proposed` one with the same `confidence` and `created_by = source.feeder`, open for review. Only a confirmed link (verdict `confirm`, or origin `deterministic` or `human`) becomes `deterministic`.

## 14. Sender of a jamie source (`src/decision/policy/sender.ts`)

`classifySender(facts, config)`: `SenderFacts` gains, for jamie and chat, `speakers: (string | null)[]` (the labels of all segments
`quoteSpan` touches) and `participants: {name, address}[]` (current version); `config` gains `internalParticipants` of the scope. Never the
`speaker` of the request.

| # | Condition for internal | Basis id when it fails |
|---|---|---|
| 0 | the source is not mediated: `source.feeder` is `feeder:*`, `connector:*` or `service:*` (approval-modes.md §4 row 0, D494) | `sender-mediated` (a person grant's source, also an import) |
| 1 | `source.feeder` is `feeder:*` | `sender-jamie` (D75 stands for anything a service grant stored) |
| 2 | the current version has participants | `sender-jamie-no-participants` |
| 3 | the quote is located | `sender-jamie-quote-unlocated` |
| 4 | every touched segment has a label | `sender-jamie-speaker-missing` |
| 5 | each label equals, byte for byte, the name of a participant | `sender-jamie-speaker-unmatched` |
| 6 | of exactly one participant | `sender-jamie-speaker-ambiguous` |
| 7 | who has an address | `sender-jamie-speaker-no-address` |
| 8 | which is printable ASCII | `sender-unparsable` |
| 9 | and is in `approval.scopes.<s>.internal_participants` | `sender-jamie-speaker-not-listed` |
| — | all hold | `sender = internal`, `sender-jamie-internal` |

Chat: always external, `sender-chat` (`sender-mediated` when a person stored it, D494). Mail: approval-modes.md §4, condition 2 accepts `service:*` and `feeder:*`. S gains the labels of the touched
segments as field `speaker-label`, for the injection detector only.

A label proves less than DMARC: nothing authenticates who spoke, only that the name equals a participant the provider lists with that address, and that the invitation carries the address (§9.4, threat model FE6). So the mandatory exceptions and modes stay in force.

## 15. Provenance

`GET /v1/provenance/:id?version=`, `provenance`: the source version is that of the newest `rule_source_check` with `rule_version ≤ version`,
none = 1. `source`, `excerpt`, `segments`, `attachments` come from exactly that version. `Provenance.source` gains `version`, `current_version`
and `quote_state: "found" | "lost"` (`lost` iff that row's outcome is `quote-lost`).

## 16. Surfaces

### 16.1 Ops listener

| Route | Result |
|---|---|
| `POST /ops/sources/:scope/:id/refresh` | `200 RefreshAnswer`; scope without file `400 scope-unknown`; unknown source `404 not-found`; **no `feeder:*`, feeder no longer configured, or a graph source without a watch row** `409 not-refreshable` |
| `GET /ops/feeders` | `200 FeedersStatus` |

```ts
const RefreshAnswer = z.object({
  source: z.string(), version_before: z.number().int(), version_after: z.number().int(),
  upstream: z.enum(["ok", "deleted", "unreachable"]),
  changes: z.array(z.enum(["speakers", "headings", "participants", "text", "metadata", "attachments"])),
  rules: z.array(z.object({ ref: RuleRef,                     // one entry per written version, or per rule without a write
    action: z.enum(["none", "terminal", "speaker-updated", "moved-to-review", "reclassified", "adopted", "quote-lost", "speaker-suspect"]),
    links: z.array(z.object({ entity: z.string(), action: z.enum(["closed", "opened", "unresolved"]) })).optional() }).strict()),
}).strict();
const FeedersStatus = z.object({ feeders: z.array(z.object({
  id: z.string(), kind: z.enum(["jamie", "graph"]), scopes: z.array(ScopeName),
  last_event_at: Instant.nullable(), silent: z.boolean(),
  jobs: z.record(z.string(), z.number().int()),              // per state
  job_codes: z.array(z.object({ state: z.string(), code: z.string(), count: z.number().int() })),   // per state and code; what §6.1a and §16.4 read
  counters: z.record(z.string(), z.number().int()), counters_since: Instant,   // in memory, since start
  subscriptions: z.array(z.object({ mailbox: z.string(), folder: z.string(), expires_at: Instant, renew_at: Instant,
    state: z.enum(["active", "failing"]), code: z.string().nullable() })),
  watches: z.object({ due: z.number().int(), finished: z.number().int(), deleted: z.number().int() }),
  unrouted: z.array(z.object({ external_id: z.string().nullable(), reason: z.enum(["no-route", "ambiguous-tags"]),
    scopes: z.array(ScopeName), since: Instant })),
  route_changed: z.array(z.object({ source_id: z.string(), scope: ScopeName })),
})) });
```

The refresh reaches the provider once, with the same paths as a watch check, and does not move `step`. Answer and log follow D92: process log
`source-refresh` (scope, outcome, counts), no `search_log` row and no rebuild. A jamie source without a watch row takes its meeting id from `jamie:<id>`.

### 16.2 Exceptions page

A new section after the structure items, per scope, from `source_event`, newest first, at most 100: **deleted or no longer accessible at the provider** (Jamie tells the two apart in no answer, §2.1, Q2; source, time, number of rules
resting on it: current version `proposed` or `confirmed`; "nothing was removed; use redaction to remove"), **restored**, **foreign copy** (source, time, actor), **link unresolved** (rule, time). Counted in
"exceptions": deleted without a later restore, plus foreign copies and unresolved links of the last 30 days. Demoted rules show in sections 1–4 by their
classification. `/approval/auto` state gains `moved-to-review`. The rule page shows the `rule_source_check` history and, when the newest outcome is `quote-lost`, a
warning above the confirm form. `unrouted` entries have no scope, so they stay on `GET /ops/feeders`.

The rule page says "Confirm and replace X" only while X is `confirmed`. A demoted rule whose predecessor it already replaced (§13.4) shows the plain "Confirm rule" and says that confirming does not change X. A proposal whose X another rule replaced shows it too and says that confirming is refused (`predecessor-not-confirmed`).

### 16.3 CLI (`cli.md`)

```
groundnote sources import <file> --scope <s> [--json]
groundnote sources refresh <source-id> --scope <s> [--json]
groundnote feeders status [--json]
```

**Import** picks the format by extension: `.eml`, `.mbox` (`From ` lines, `>From ` unescaped), `.json` (exactly a `meetings.get` body); anything else is exit 2.
It parses locally, then sends one `POST /v1/sources` per message with the caller's credential, waits on `Retry-After`, and goes on after a failed
message. **An import never makes a new version:** it sends `POST /v1/sources?new_version=refuse`, so an identical repeat counts as `unchanged`, and a differing message under an id already stored for this grant, on its source or its lane, is `409 source-conflict`, that message's failure, nothing stored. Otherwise a mail with a copied `Message-ID` would become version 2 of the real one and run §13 on its rules; the principle of `duplicate-copy` (§10.4). **No `auth` from a file, ever**; with a person's credential every imported source is mediated, `sender-mediated` (D494), with a service token a mail is `sender-no-auth` and a jamie import `sender-jamie`. Missing `Message-ID`: `import-no-message-id`, never an
invented id; a value that is no `msg-id` is `mail-id-invalid`. Attachments as in §10.3 with `external` NULL. Answer per file: `{created, unchanged, failed: [{index, code}], replaced: [{index, count}]}` (`index` from 0; `replaced`: §6.1a); exit 1 if any
failed. Codes only, no text of the mail. Per message also: `mail-no-text` (an import reads no attachment text, so a mail without readable text stays refused), `source-invalid` before sending; `source-too-large`, `payload-too-large` or another code from the answer; `rate-limited` after five waits (each at most 300 s). A `.json` also: `meeting-locked`, `meeting-not-ready`, `transcript-blank`, `meeting-no-title`, `transcript-*`. A file that cannot be read is exit 1, `import-unreadable`.

**No new dependency.** `package.json` has no mail library. `mail-parse.ts` covers nested `multipart/*`, `text/plain` before stripped `text/html`, base64, quoted-printable,
charsets through `TextDecoder`, RFC 2047 words and RFC 2231 filenames; anything else is `import-unparsable` for that message. The project already
builds tar from node built-ins for the same reason (architecture §4.4), and a parser error here costs fidelity, never trust, since imports stay external.

**Refresh:** human output framed by `renderResultForModel`, since labels are foreign text. `upstream: unreachable` is exit 1, code `upstream-unreachable` (D98); `deleted` is exit 0.

### 16.4 `doctor`

| Id | Status |
|---|---|
| `feeders-secrets` | `fail`: a secret of a configured feeder missing (checks presence only) |
| `feeders-auth` | `fail`: jobs in `auth-failed`, or a subscription with that code: a feeder Graph refuses at the subscription has no job that could say so. A refused Jamie list or watch is a finding of §12, cleared by the next look that answers |
| `feeders-subscriptions` | `warn`: `failing` with its code, chat jobs in `chats-forbidden` (never `feeders-auth`, Q7), or `expires_at` in less than 24 h |
| `feeders-unrouted` | `warn`: entries in `unrouted` or `route_changed` |
| `feeders-failed` | `warn`: jobs in `failed`, `parse-failed`, `ambiguous`, `conflict`, `foreign-copy`, among them the findings `catch-up-failed` and `watch-failed:<id>` (§12) |
| `feeders-silent` | `warn`: a feeder is `silent` |
| `feeders-proxy` | `warn`: `limits.trusted_proxy` is off. Behind a tunnel all senders share one address budget (§8); with the service reachable directly the warning does not apply. Needs no service |

`skip` without feeders. The route table gains `feedersStatus` and `sourceRefresh` (channel `ops`).

## 17. Errors

| HTTP | `error` | When |
|---|---|---|
| 401 | `unauthorized` | events only, no `remedy`, no `WWW-Authenticate` (§8) |
| 404 | `not-found` | unknown feeder or wrong kind; §6.3 |
| 409 | `source-conflict` | §6.1 cases 2, 6, 9; the same generic message |
| 422 | `source-control-char`, `source-too-large`, `mail-no-text` | §6.1a |
| 409 | `not-refreshable` | ops (§16.1) |
| 408, 413, 429 | `read-timeout`, `payload-too-large`, `rate-limited` | events (§8); `Connection: close`, on 429 `Retry-After` |
| 400 | `request-aborted` | events, the sender went away during the read; nobody reads it |
| 503 | `internal` | Graph event not queued, so Graph retries |

Job codes (not HTTP, stable): `meeting-not-listed`, `meeting-not-ready`, `meeting-locked`, `meeting-no-title`, `transcript-*`, `source-invalid`, `scope-unavailable`,
`upstream-unavailable`, `auth-failed`, `auth-changed`, `attachments-pending`, `attachments-missing`, `mail-id-invalid`, `mail-no-text`, `mail-draft`, `graph-bad-link`,
`duplicate-copy`, `source-conflict`, `route-changed`, `internal`.

Job codes added by S5: `source-too-large` (§6.1a), `catch-up-limit`, `catch-up-restart` (§10.1).

Job codes added by S4: `chats-forbidden` (a 403 on chats, subscription row `failing`, visible in `GET /ops/feeders`), `chats-off`, `chat-day-empty`, `subscription-gone`. A subscription Graph refused has no id; the required column then holds the mark `not-created:…`, which §8.2 never accepts as a subscription.

## 18. Logging and secrets

Process log, ids and codes only (`src/log.ts`): `feeder-job` (feeder, kind, state, code, job seq), `feeder-unrouted`, `source-foreign-copy`, `source-refresh`, `feeder-auth-failed`, `event-rejected`
(feeder, counter name, at most once a minute per counter), `source-control-replaced` (feeder, kind, number). **Never:** a secret, a token, a payload, a transcript, a subject, a label, a tag, an address, a Message-ID.
Ops tables hold ids and addresses of configured mailboxes, no text. Tests assert this over the captured log and a dump of `ops.sqlite`.

## 19. Architecture tests (`test/arch/architecture.test.ts`)

- **AT1** unchanged; **AT1b** also forbids `src/feeders/**` in the policy closure.
- **AT2c** adds `src/http/routes/sources.ts`, `src/feeders/ingest.ts` as importers of `policy/source-refresh.ts`, and no other policy file for them.
- **AT2e** (new) the named import `storeSource` occurs only in `src/decision/policy/source-refresh.ts`.
- **AT3** `INSERT INTO rule_version` also in `source-refresh.ts`. **The literal `feeder-refresh@` occurs only in `src/decision/policy/source-refresh.ts` and migrations.** Writers per §5.9.
- **§14 module cut** gains `policy("source-refresh")`; `AT6 policy` stays literal: no `INSERT INTO link` in `policy/**`, the link write is `graph/links.ts`.
- **AT6** the CLI closure may reach of `src/feeders/**` only `jamie-transcript.ts` and `mail-parse.ts`, and those reach only schema modules. Route table per §16.4.
- **AT8** (new) `src/feeders/**` reaches none of `decide.ts`, `src/structure/**`, `src/approval/**`, `src/mcp/**`, `src/http/**`; `src/http/routes/events.ts` reaches no `decide.ts`.
- **AT9** (new) `beta-api.meetjamie.ai` only in `jamie-client.ts`, `graph.microsoft.com` and `login.microsoftonline.com` only in `graph-client.ts`; no bare `fetch(` under `src/feeders/**` (injected); no `setInterval`, `Date.now`, `new Date()` under `src/feeders/**`.
- **AT10** (new) `feeder_job`, `feeder_subscription`, `feeder_watch`, `feeder_cursor` only in `src/feeders/ops-tables.ts` and the migration; `source_lane` only in `domain/sources.ts`, `domain/source-read.ts`, migrations and the export list.
- **AT11** (new) `channelOf` returns `undefined` for exactly the three event paths, and a route handler there never calls `callerOf`.

## 20. Slices and required tests

Each slice ends green on `pnpm lint && pnpm typecheck && pnpm test`, one commit per step. Recordings live in `test/fixtures/feeders/`, invented throughout; a test fails on an
address outside `example.org`/`example.com`. The fetch in tests throws on any URL it does not know, so no real service is called. Property tests with `fast-check` as elsewhere in the repo.

| # | Slice | Files | Required tests |
|---|---|---|---|
| S1 | 0008, source versions, views, readers, POST/GET, R3 lane, chat. All of 0008 ships here, including the `rule_version` triggers: a released migration cannot be edited, and until S2 nothing writes the marks | `db/migrate.ts`, `migrations/scope/0008-feeders.ts`, `domain/{sources,source-read,source-schemas,proposal-schemas,schemas,quote-check,provenance,proposals,rules}.ts`, `graph/{ids,links}.ts`, `search/{bundle,schemas}.ts`, `security/model-output.ts`, `approval/{queries,views}.ts`, `structure/pending.ts`, `policy/classify.ts`, `export/export.ts`, `http/routes/sources.ts`, `ops/cli-read.ts` | `test/db/migrate-build.test.ts`: from 5 to 8 across the gap; `build` before `sql`; a throwing `build` rolls back, the file stays at 5. `test/db/migrations-0008.test.ts`: real data migrates with equal rows and rowids, `foreign_key_check` empty; a foreign trigger and index on `source` injected before survive and fire; an extra CHECK in the stored DDL survives; **needles at 0 and 2 occurrences abort, file unchanged** (kind list, each needle of §5.5, seal); `redaction_apply` present → injected once, a tombstone clears all five tables, absent → no error; UPDATE and DELETE abort on all seven tables; foreign feeder, gap, manual kind, wrong shape abort. **`rule_version` guards with counter-example, each pair the same INSERT:** every transition of §5.5 passes with both marks; **without marks, with one mark, with a changed `statement`, `keywords`, `kind`, `said_at`, `valid_from`, `relations`, `supersedes` it fails**; unchanged speaker on `source-refresh:speaker` fails; `proposed → confirmed`, `superseded` and `rejected` by this path fail; a person's confirm with `reason` starting `source-refresh:` passes and widens nothing. `test/domain/source-versions.test.ts`: all rows of §6.1 and of the `changes` table; property: speakers-only iff same count, `start_s`, `text`; views give the newest complete state, property against a model; attachments emptied in version 3 show none. `test/http/sources-r3.test.ts`: **property: for random request sequences, bodies and codes of `POST` and `GET` on a foreign and an unknown id are equal except id and time**; lane text never passes a quote check; no `source_version` row; event and log written; a redacted id answers 409 for everybody. `test/domain/quote-span.test.ts`: property `quoteSpan ≠ null ⇔ quoteFound`, Unicode fuzz, punctuation-only segments. Provenance: version from the check, old window, `quote_state`. Chat: POST, propose, quote over all segments, `timestamp_s` NULL, bundle and provenance. Export allowlist |
| S2 | `source-refresh`, classify jamie, `decide()` | `policy/{source-refresh,sender,classify,intake,adopt}.ts`, `decision/decide.ts`, `graph/links.ts`, `config/approval.ts`, `approval/{policy-queries,policy-views}.ts` | `test/decision/policy/sender-jamie.test.ts`: each row of §14; a quote over two segments, one external; the agent's `speaker` never read. `test/decision/policy/source-refresh.test.ts`: **each row of §13.1**; person-confirmed + name change = still confirmed, `human-confirmed` in MCP text, no `decision` row; auto-adopted + now external = `proposed`, gone from search, retract `409`; text changed + quote gone = `proposed`, also for person-confirmed; proposal + label now internal in A = adopted, with the limit, each mandatory exception still blocks it, payment in the statement stays review; demoted rule never re-adopted; injection and secret labels are not copied; overlap with a later rule does not demote (3a); `reindexRule` on each write. `test/decision/decide-readopt.test.ts`: **demote a rule with `supersedes`, confirm: no second X version, no `predecessor-not-confirmed`**; other `change.supersedes`; reject. `test/graph/relink-speaker.test.ts`: 0, 1, 2 hits; alias; archived; existing open link; only the three types; no entity created; `valid_to` set once. AT1b, AT2c, AT2e, AT3 (`feeder-refresh@`), §14 cut |
| S3 | Config, ops 0006, Jamie client, webhook, worker, watch, refresh route | `config/feeders.ts`, `migrations/ops/0006-feeders.ts`, `feeders/{jamie-client,jamie-transcript,routing,ops-tables,ingest,worker,watch}.ts`, `http/routes/events.ts`, `http/app.ts`, `http/errors.ts`, `ops/app.ts`, `main.ts` | `test/config/feeders.test.ts`: each validator row, each env rule, no value in a message. `test/feeders/jamie-transcript.test.ts`: `mm:ss`, `hh:mm:ss`, mixed; **round-trip property**; each code; one bad block in 2000 → nothing; label with `- Firma`; splitting: normalized join is unchanged, property. `test/feeders/jamie-client.test.ts`: URL encoding, `me` and `workspace`, paging with an empty last page, `429` with reset, key absent from errors. `test/http/events-jamie.test.ts`: good; wrong, missing, malformed and stale signature, tampered body → `401`, no job, **no body read for a bad header**; unknown and wrong-kind feeder `404`; `413`; `429`; replay no-op; no grant needed; fuzz on the header. **A dump of `ops.sqlite` and the log hold no substring of title, transcript, summary or participant.** `test/feeders/worker-jamie.test.ts`: 0, 1, >1 hits; not ready; `empty`; `parse-failed`; unrouted and retried after a config change; ambiguous tags with default; watch at 2 h, 24 h, 3 d with an injected clock; same hash writes nothing; deleted, restored, unreachable; catch-up after 6 h; route-changed; a scope locked. `test/ops/feeders-refresh.test.ts`: answer shape, `not-refreshable`, foreign source. AT8–AT11 |
| S4 | Graph | `http/routes/events.ts` (§8.2), `feeders/graph-client.ts`, `feeders/ingest.ts`, `feeders/worker.ts`, `feeders/mail-parse.ts` (`threadOf`, `mailAuthOf`) | `test/http/events-graph.test.ts`: validation echo, type, oversize; wrong `clientState` 202 with counter and no job; tenant and subscription mismatch; **SSRF: a hostile `resource` and hostile `resourceData.id` (`../`, `%2e`, absolute URL, `@host`) cause no request off the allow list**; `503` when queueing fails. `test/feeders/graph-client.test.ts`: token cache, 401 retry, `Retry-After`, foreign `nextLink` refused. `test/feeders/worker-graph.test.ts`: create, renew at half, 404 on renew, all three lifecycle events, catch-up; **attachments: paging, `hasAttachments` with an empty list waits, then fails, nothing stored**; headers → `auth`; no header → `sender-no-auth` in classify; no `contentBytes` in any URL; **Inbox and Sent copies: no version flip**; two feeders → `foreign-copy`; chats off by default, day grouping over a DST day, deleted message, `from.application`, edit after the watch |
| S5 | CLI, exceptions page, doctor, routing warning | `ops/cli-import.ts`, `ops/cli-routes.ts`, `ops/cli-help.ts`, `ops/doctor/**`, `feeders/mail-parse.ts`, `approval/{policy-queries,policy-views}.ts`, `docs/agents.md` (by the documenter) | `test/ops/cli-import.test.ts`: eml, mbox, Jamie body; **a forged `Authentication-Results` in a file sends no `auth`**; no Message-ID; `429` waits; a bad message does not stop the rest; fuzz on `mail-parse` (no throw, property on the header decoders). `test/ops/cli-feeders.test.ts`: status, refresh, exit codes, framed output. `test/approval/source-events.test.ts`: order, escaping, counts. `test/ops/doctor-feeders.test.ts`: each id. AT6 |
| S6 | E2E of 7e | `test/e2e/feeders-speaker.test.ts` over `test/e2e/stack.ts`, recordings, injected clock | **Meeting stored with a wrong speaker name by webhook and worker → propose with a verbatim quote → a person confirms → the recording now has the right name → clock + 2 h, `tick()` → `read_rule` names the right speaker, `versions[]` shows both, `decisions` unchanged (no new decision), status `confirmed`, nothing in `open_proposals`, MCP still `human-confirmed`, provenance shows version 2, `provenance?version=2` the old label; a feeder's source is readable by no grant (§6.3), so `GET /v1/sources/:id` stays 404.** The same with the text changed so the quote is gone → `proposed`, off search. Participant address listed → a proposal in mode A adopts on the correction |

## 21. Open questions to the operator

| # | Question | Recommendation |
|---|---|---|
| Q1 | Decided 2026-11-06: no invented link. `link` is nullable for jamie; `feeders[].link_template` (with `{id}`, no default) builds one once the operator gives the pattern. | Closed; the operator supplies the pattern when convenient. |
| Q2 | How does `meetings.get` answer for a deleted meeting? | Closed by measurement (§2.1): the meeting-level `403` reads as gone, because the outcome is only a notice. The notice says "deleted or no longer accessible". |
| Q3 | Microsoft's documented header has no authserv-id. If a recording confirms that, no Graph mail can ever be internal under approval-modes.md §4 (fail-closed: `sender-unparsable`). Checked 2026-11-06 on one real internal mail through the m365 MCP: it returns `inReplyTo` and `references` only, no `internetMessageHeaders`, so neither `Authentication-Results` nor `X-MS-Exchange-Organization-AuthAs`/`-AuthSource` could be read. | Decided: stays external until a recording from the feeder's own `$select=internetMessageHeaders` shows the values. A second trust rule (organisation headers that Exchange strips on inbound) is a proposal for then, not built here. |
| Q4 | A file at 8 never runs a later 0006/0007 (§5.1). | Decided: merge 0006 → 0007 → 0008 → 0009, also for every existing instance; `MigrationGapError` catches a violation (§5.1). |
| Q5 | First writer owns an id: a `propose` grant can squat a guessed id ahead of the real feeder (threat model FE7). | Accept for now: visible as `foreign-copy`. Later: a scope option that reserves `jamie:`/`chat:` ids for feeders. |
| Q6 | Inline parts count as attachments, so an external mail with a logo raises `attachment-unreadable` and goes to review. | Keep (fail-closed), watch the rate on `/approval/exceptions`; only then decide on images under a size. |
| Q7 | Does `getAllMessages` need a Protected API request or a payment model? | Stays off until the operator has checked it for the tenant. |
| Q8 | Does Jamie sign a retry anew? [Delivery & retries](https://docs.meetjamie.ai/developers/webhooks/delivery-retries.md) does not say. If it sends the same `t` and `v0`, the retries after 10 min and 1 h (§2) fall outside the 300 s tolerance, so each is a `401` on the budget of refusals of Jamie's address and only the catch-up of §12 finds a meeting whose first deliveries failed. | Record one retry (a test webhook answered with `503`) and compare the signatures before relying on either reading; §8.1 step 6 holds both. |

## 22. Sources

Jamie: docs.meetjamie.ai/developers, retrieved 2026-11-06. Microsoft Graph, retrieved 2026-11-06: learn.microsoft.com `graph/outlook-immutable-id`, `graph/delta-query-messages`,
`defender-office-365/message-headers-eop-mdo`, `graph/api/subscription-post-subscriptions`, `graph/change-notifications-lifecycle-events`, `graph/api/chats-getallmessages`. RFC 8601. SQLite: `lang_altertable`, `foreignkeys`.
