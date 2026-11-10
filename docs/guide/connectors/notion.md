# Connect Notion

## What it does

The `ingest` connector for Notion reads pages and database rows under roots you name and stores each as a source `notion:<page-id>` in one scope.

- It is read-only. It never writes to Notion. The Notion connection needs only the capability "read content".
- Search finds Notion pages by passages (a page is cut per heading section, about 900 characters). An answer that quotes a passage first asks Notion for the page's edit time (the check before quoting). A page changed or deleted since is marked as such and queued for a new read. Only `GET /v1/pages/<id>` leaves, with no query or passage text.
- `extract` decides whether pages also go to the extractor that proposes rules. It is `"off"` by default, because a page is already found and quoted from its passages. Set `"all"` to send every new version to the extractor; that costs a model run per version.
- Change detection polls every `poll_minutes` (default 60). A signed webhook only speeds this up.
- A deleted or moved page leaves a note on the source. Nothing is removed from Groundnote.
- Notion sources are never internal.

> [!NOTE]
> Older configurations used a boolean for `extract`. Now `true` is `"all"` and `false` is `"off"`. A boolean is refused with a message that says so.

## Prerequisites

- A Notion workspace where you may create an internal connection (integration), and the right to share pages with it.
- One internal connection per scope, with the capability "read content" only. Share with it only the pages and databases of that scope.
- The connection's token. `<token>` below means that secret.
- Optional, for webhooks: `public_url` reachable from Notion over HTTPS.
- A scope. `<scope>` below is the `name` of an entry in `scopes` of `groundnote.json`.

> [!WARNING]
> One token, one webhook secret and one root belong to exactly one connector. The configuration refuses a second connector that names the same variable or root.

## Steps

1. Choose a connector ID, for example `acme-notion`.

2. Find the roots. A root is `page:<id>`, `data_source:<id>`, or `workspace` (everything shared with the connection, and then the only root). `<id>` is a Notion ID, with or without dashes. For a page it is the 32 hex characters at the end of the page URL. For a database it is the data source ID, which differs from the ID in the database URL: in Notion open the database's settings menu, then "Manage data sources", then "Copy data source ID". Background: Notion upgrade guide for API version 2025-09-03, retrieved 2026-11-09.

3. Add the connector to the `connectors` array of `groundnote.json`:

   ```json
   {
     "connectors": [
       {
         "id": "acme-notion",
         "kind": "ingest",
         "system": "notion",
         "scope": "acme",
         "roots": ["page:00000000-0000-0000-0000-000000000001"],
         "extract": "off",
         "poll_minutes": 60,
         "token_env": "GROUNDNOTE_CONNECTOR_NOTION_ACME",
         "webhook_secret_env": "GROUNDNOTE_CONNECTOR_NOTION_ACME_HOOK"
       }
     ]
   }
   ```

   `token_env` and `webhook_secret_env` name environment variables; they must start with `GROUNDNOTE_CONNECTOR_`. Leave out `webhook_secret_env` to poll only. `poll_minutes` is 5 to 1440.

4. Set the token and recreate the container (Docker; use your quick-start options plus the variable):

   ```sh
   docker stop groundnote && docker rm groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_CONNECTOR_NOTION_ACME=<token>
   docker exec groundnote groundnote doctor
   ```

5. Optional webhook. In Notion create a webhook subscription with the URL `<public_url>/v1/events/notion/acme-notion`. Notion sends a one-time verification token. Read it, enter it in Notion, and set it as the webhook secret:

   ```sh
   docker exec groundnote groundnote notion verification
   ```

   Then add `-e GROUNDNOTE_CONNECTOR_NOTION_ACME_HOOK=<verification token>` and recreate the container as in step 4. The service starts without the webhook secret, because the token arrives before it exists.

> [!NOTE]
> The configuration file is mounted as a single file. If your editor replaces it instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

`doctor` while a verification token waits (the real output pads the check names into one column):

```text
WARN  notion-verification  a verification token waits for: acme-notion
```

Its remedy reads: enter it in Notion (`groundnote notion verification` shows it), then set the connector's webhook secret. When all is set:

```text
ok    memory-runners         1 runner(s) without failure
ok    notion-verification    no Notion verification token waits
```

`feeders status --json` lists the runner under `runners` with `"kind": "notion"` and `"owner": "connector:acme-notion"`.

## Check

```sh
docker exec groundnote groundnote feeders status --json
```

The runner entry has `"failing": null`, a `last_success_at` timestamp and `items.present` above zero. The Notion pages then appear in search results as passages.

## Roll back

1. Remove the connector object from `connectors`, and its variables from the container.
2. Delete the webhook subscription in Notion and remove the connection's access to the pages.
3. `docker stop groundnote && docker rm groundnote`, then run your `docker run` command again without the removed variables.

Stored Notion sources and their passages stay and stay searchable. The check before quoting finds no connector for them (`no-connector`), so they are quoted without a freshness check. To erase pages, name them as a redaction target (`source/notion:<page-id>`; see [security](../security.md)).

## Error patterns

| Symptom | Cause | Fix |
|---|---|---|
| Start refused: `connector-secret-missing` | Token variable is unset | Set it |
| Start refused: `connector-token-shared` | Two Notion connectors hold the same token value | One connection per scope |
| `config-invalid`: `connector-token-shared`, `connector-webhook-secret-shared` | A variable name is used twice | Give each connector its own variables |
| `config-invalid`: `connector-root-shared`, `connector-root-duplicate` | A root appears in two connectors, or twice in one | Name each root once |
| `config-invalid`: `connector-workspace-not-alone` | `workspace` listed next to other roots | Use `workspace` alone |
| `config-invalid`: `connector-scope-unknown`, `connector-id-duplicate` | Scope not in `scopes`, or ID reused | Fix the name |
| `config-invalid`: `extract takes "all" or "off"` | Old boolean value | `true` is `"all"`, `false` is `"off"` |
| `memory-runners` FAIL, `failing: "auth-failed"` | Notion refused the token (401, or 403) | Check the token and that the roots are shared with the connection |
| `failing: "rate-limited"` | Notion's limit | Wait; raise `poll_minutes` |
| `failing: "token-missing"` | Variable empty at run time | Set it |
| `failing: "too-many-pages"`, `"answer-too-large"` | A root is too big for one pass or an answer exceeded the size limit | Narrow the roots |
| `failing: "id-invalid"` | A root ID is not a Notion ID | Fix the root |
| WARN `notion-verification` | A verification token waits | Run `groundnote notion verification`, enter it in Notion, set the webhook secret |
| Webhook deliveries refused (401) | Wrong webhook secret, or `X-Notion-Signature` does not match | Set the verification token as the webhook secret |
| Search answer shows a passage as stale or unchecked | Notion changed since the last read, or did not answer in `search.passage_check.timeout_ms` | The page is queued; wait for the next pass. `search.passage_check.heads: 0` turns the check off |

Background: [feeders and memory](../../memory.md) (section 7), [Notion retrieval](../../proposals/notion-retrieval.md), [extraction](../extraction.md).
