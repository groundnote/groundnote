# Package `sources`

Connector runtime `ingest` with Notion, the feeders Gmail and Proton (IMAP), and measure 7 of the review:
the text layer of PDF attachments is read here, the text of scanned documents comes from Paperless, and
there is no OCR of Groundnote's own. Contract: [docs/memory.md](../memory.md) §7, §8, §11.

## What is built

| Part | Where | Note |
|---|---|---|
| Source kind `notion`, `text_origin = text-layer` | `src/domain/source-schemas.ts`, scope migration 0020 | 0020 rebuilds `source`, `source_attachment`, `source_version_attachment` with the wider CHECKs; no new column. |
| State of the new feeders | ops migration 0017, `src/connectors/runtime/state.ts` | `memory_cursor`, `memory_item` (with `content_sha` and `edited_at`), `memory_pending`; owner `feeder:<id>` or `connector:<id>`. |
| Ingest runtime | `src/connectors/runtime/{ingest,runner}.ts` | One pass at a time; nothing is asked of the connector while the scope is unavailable. Pending refs first (a ref the connector cannot read is dropped and counted: the reconciliation finds it again), then the reconciliation when due: cursor moved only after the store, a change no newer than the stored `edited_at` and read after that edit's minute was over is not read again and holds no budget, a document failing three polls in a row with a lasting code is passed over (`skipped:<code>`; `rate-limited`, `unreachable`, `timeout`, `http-5xx` count no attempt, but one document troubled so for a day is passed over too), a failed pass waits for the next poll. "Unchanged" by `content_sha`; gone and restored as `source_event`, nothing removed. A failure of the connector becomes its code, a fault of the store is thrown to the timer. |
| Notion | `src/connectors/notion/**`, `src/http/routes/events-notion.ts` | API 2025-09-03; roots `workspace`, `data_source:<id>`, `page:<id>`; webhook by `X-Notion-Signature`, ids only. |
| Gmail | `src/feeders/gmail/**`, `src/http/routes/events-gmail.ts` | `history.list` from `historyId`, full list from the last success when it expired, `watch` renewed daily; push by Google OIDC token. |
| Proton | `src/feeders/imap/**` | imapflow 2.12.2 against the Bridge on loopback; `EXAMINE`, `RFC822.SIZE`, `BODY.PEEK[]` only. |
| PDF text layer | `src/attachments/{pdf,read}.ts` | pdf.js 6.5.438 in a worker thread of a short-lived process of its own, one file at a time; at most 25 MiB, 500 pages, 2 000 000 characters, 30 s, and 256 MiB growth of that process's resident memory (the decoded streams lie outside the worker's heap), measured every 10 ms from its main thread. The process keeps the time and memory bounds itself and exits at its first answer, so it stops even while the service's event loop is blocked; the service also kills it at the time limit and takes only the answers it can give (shape, pages, characters), anything else is `unreadable`. It runs with an empty environment and Node's permission model: it may read the pdf.js package and nothing else, write nothing, start no process and load no addon; the network (Unix sockets too) and the user stay the service's. Not a worker of the service: under glibc the freed pages of a stopped parse stayed in the worker thread's malloc arena, eight 400 MB bombs left the service at 490–498 MB instead of 45 MB, given back only by `malloc_trim` (2026-11-18, arm64). With the process the service grows by at most 13 MB over the eight (59 MB to 63–72 MB in the probe), and service plus parsing process peak at 369–377 MB. |
| Paperless | `src/attachments/paperless.ts`, hook in `src/http/routes/sources.ts` | `GET /api/documents/<id>/?fields=content` for attachments named `paperless:<id>`. |
| Raw mails | `src/feeders/{ingest,mail-parse}.ts` | One parser for Gmail and IMAP (`parseRawMail`), the request built as Graph builds one. |
| Extractor hook | `notifyStored` in `src/feeders/ingest.ts` | `SourceVersionListener.stored` in the store transaction, for every new version from every path. |

## Departures D321–D330

| Number | Contract | Built | Why |
|---|---|---|---|
| D321 | `text_origin` knows `ocr`, `description`, `none`. | New value `text-layer` (scope 0020) for text read from a PDF's own text layer. Text taken from Paperless stays `ocr`. | The two have different trust: a text layer is the document's own text, OCR is a recognition. |
| D322 | `changes()` over `last_edited_time` per root is the truth. | Every pass lists the last minute before the cursor again. A repeat whose `edited_at` is no newer than the one stored in `memory_item`, and that was read at least two minutes after it, is not read again (a read within the minute is read once more, so a second edit of that minute is found); an edit of the time alone is found unchanged by `content_sha` and makes no version. The check before quoting compares by the same rule (D408). | Notion keeps `last_edited_time` to the minute; a cursor of time and id alone loses a page edited later in the same minute with a lower id. |
| D323 | Webhooks yield ids only. | The route keeps page ids, `data_source:<id>` and `database:<id>` (at most 50 per event). A data source or database event only makes the reconciliation due. A page is read only when its page, block and database parents lead to a configured root (unless the root is `workspace`). Outside the roots it counts as gone. With a secret set, an unsigned body is refused, also one shaped as the verification. | A signed event can name any page shared with the integration, also one outside the roots. |
| D324 | (no shape) | Own ops tables `memory_cursor`, `memory_item`, `memory_pending` (ops 0017) instead of the `feeder_*` tables. | The `feeder_*` tables are shaped for Graph subscriptions and jobs; the new feeders need a cursor per stream, a state per foreign item and a queue of refs. |
| D325 | Gmail: "only with a checked `Authentication-Results`". | Only the topmost `Authentication-Results` counts, and only when its authserv-id is `mx.google.com`; never for a mail labelled `SENT` or `DRAFT`. The first sync reads 7 days, Proton's reads every folder whole. A mail whose answer is over 50 MiB (about 37 MiB of mail in base64) is refused as `mail-too-large`, and the history moves on. | A header further down, or one with a foreign authserv-id, can come from the sender; a sent mail never passed Gmail's checks on receipt. |
| D326 | Proton: `EXAMINE` and `BODY.PEEK` only. | Also `UID FETCH … RFC822.SIZE` before the body; a message over 50 MiB (the bound of a Gmail answer) is refused as `mail-too-large` and never read. Sender always external (no auth stored), as the contract says. | The size is a read too, and without it one mail could fill the memory of the process. |
| D327 | (measure 7) Text of scanned UG receipts from Paperless. | Only for `POST /v1/sources` requests whose attachment names `paperless:<id>` and has no text, for a scope the Paperless feeder serves, and only for a grant in its mandatory list `grants`. A miss leaves the attachment a name and never fails the request. | Without the list any caller allowed to store in the scope could have Paperless read any document id for it (confused deputy). |
| D328 | "An architecture test finds no database access in `src/connectors/**`." | Read as `src/connectors/<system>/**`: the Notion package has no import that reaches the database (`test/connectors/notion/boundary.test.ts`). The runtime under `src/connectors/runtime/**` is the host that stores, as the package table gives it to `sources`. Notion is called with `POST` only for search and data source queries, both reads. | The contract puts the runtime under `src/connectors/runtime/**` itself; the rule is meant for the system packages. |
| D329 | A mail becomes a source. | A raw mail without Message-ID (`mail-no-id`), without a readable date (`mail-no-date`) or without text (`mail-no-text`) is refused and counted, the cursor moves past it. Notion attachments are names only (no download). Notion segments keep their text and their heading path (D402); `anchor` has no field and is dropped. | Same behaviour as the Graph feeder; a Notion file URL is signed and short-lived, and fetching it is a second read path. |
| D330 | Only the files of the package line. | Changes in foreign files approved by the maintainers: types in `src/decision/policy/source-refresh.ts:92`, `src/domain/provenance.ts:17` and `:44`, the `notion` variant in `src/domain/proposal-schemas.ts`, the type of `src/ops/doctor/feeder-checks.ts:18`; files handed to `sources`: `src/decision/policy/sender.ts`, `src/feeders/graph-client.ts`, `src/feeders/graph-worker.ts`, `src/feeders/mail-parse.ts`. They are not yet in `ownership.json`, so the ownership check names them. | Needed for the new kind and for one parser of all raw mails. |

## For the integration

- Register scope migration 0020 and ops migration 0017. Then `test/db/redaction-schema.test.ts` needs the rows
  `memory_cursor: [owner, stream, value, updated_at]`, `memory_item: [owner, external_id, scope, source_id, state, content_sha, edited_at, seen_at]`,
  `memory_pending: [owner, ref, requested_at]` in `OPS_TABLES` (ids, codes and times, like `feeder_watch`); 0020 adds no column.
  `forged-copy`, `scope-store`, `migrations-0008` and AT3 move to derived versions (package `kinds`).
- Wire `registerSources(app, deps, { listener, attachmentText })`, `registerNotionEvents`, `registerGmailEvents`, the runner
  ticks of `ingestRuntime`, `gmailRunner`, `imapRunner` and their `status()`. `FeedersStatus.kind` is left as it was.
- The `SourceVersionListener` is a mandatory point: without it no new version reaches the extractor.
- The `doctor` reports missing secrets of gmail, imap and paperless through `feederSecretNames`; there is no new key in `file.ts`.
- The Notion verification token is kept in `memory_cursor` (`webhook-verification`) until a secret is set; the operator needs a
  way to read it (CLI or `doctor`).
- `notion` is still missing in the kinds of package `kinds` (`classify.ts` injection scan, `views.ts`), in `identity` and in
  `output`; reported to the maintainers.

## Open points

- **Notion cursor length.** The cursor holds one mark per root and is refused above 2 000 characters, enough for about 15
  data source roots (`workspace` alone is shorter); the contract allows more roots. Needs a longer cursor or fewer roots per
  connector.
- **IMAP TLS.** STARTTLS to the Bridge runs without a certificate check (`rejectUnauthorized: false`), because the Bridge
  has a self-signed certificate. Pinning it needs a config field (fingerprint), which is a contract change. The host is
  loopback only (`127.0.0.1`, `::1`, `localhost`), so the connection does not leave the machine.
- **Gmail labels.** `labelAdded` (a mail moved into a watched label later) and `TRASH` are not handled; such a mail is found by
  the next full list only. `labelFilterBehavior: include` of `watch` is not proven against the real API.
- **Gmail imports.** A mail brought in by Gmail's mail fetcher or by an import can carry an `Authentication-Results` of
  `mx.google.com` on top that Gmail did not write. Feeders on such mailboxes should not count as checked.
- **Before building (§13).** Pub/Sub push needs a public path (`/v1/events/gmail/<feeder>`) with OIDC; whether pull is
  enough is not decided. The Bridge's headers and port were not read from a real Bridge.
- **Notion replay.** `X-Notion-Signature` covers the body without a time, so a recorded event can be sent again. It only makes a
  page within the roots be read again; nothing changes.
- **Paperless re-OCR.** When Paperless recognises a document again, a repeat of the same request can give a new text and so a
  new version.
- **Autonomy rate.** Not measurable in this package: it stores sources and decides nothing itself.
