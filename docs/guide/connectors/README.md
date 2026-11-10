# Connect sources

Groundnote reads from outside systems in two ways. A **feeder** delivers sources (mail, meetings, chats, document text) into a scope. A **connector** is configured under `connectors` and covers reading pages (Notion), linking records (ClickUp, HubSpot) and handing commitments off (ClickUp). Both are set in `groundnote.json`; secrets come from the environment only, never from the file.

| Source | Key and `kind` | Feeder or connector | How it gets data | Guide |
|---|---|---|---|---|
| Microsoft 365 mail and Teams chats | `feeders`: `graph`, `graph-delegated` | Feeder | Webhooks plus look every 6 h, or polling | [Microsoft 365](../../m365.md) |
| Gmail | `feeders`: `gmail` | Feeder | Polling, optional Pub/Sub push | [Gmail](./gmail.md) |
| Proton Mail (Bridge) | `feeders`: `imap` | Feeder | Polling over local IMAP | [IMAP](./imap.md) |
| Jamie meetings | `feeders`: `jamie` | Feeder | Webhook plus catch-up | [Jamie](./jamie.md) |
| Paperless-ngx document text | `feeders`: `paperless` | Feeder (no runner) | Fetched when a source names `paperless:<n>` | [Paperless](./paperless.md) |
| Notion | `connectors`: `kind` `ingest`, `system` `notion` | Connector | Polling plus webhook | [Notion](./notion.md) |
| ClickUp, HubSpot | `connectors`: `kind` `link` or `handoff` | Connector | Links, status webhook | [ClickUp and HubSpot](./clickup-hubspot.md) |

Every guide has the same parts: what it does, prerequisites, steps, expected output, check, roll back, error patterns. Commands run in Docker as `docker exec groundnote groundnote …`.

Common to all:

- A scope must exist before a feeder or connector names it. See [quickstart](../quickstart.md) and [configuration reference](../configuration-reference.md).
- Secrets are environment variables. Feeder variables are `GROUNDNOTE_FEEDER_<ID>_<NAME>` (`<ID>` is the feeder ID, upper-case, `-` as `_`). Connector variables are named in the config and start with `GROUNDNOTE_CONNECTOR_`. A new variable needs a recreated container ([Docker install](../install-docker.md)); a changed config needs a restart.
- `groundnote doctor` checks secrets and runners. `groundnote feeders status [--json]` shows jobs and runners. See [operations](../operations.md).
- Removing a feeder or connector stops reading. It deletes nothing. Erasing stored data is redaction ([security](../security.md)).
- Mail from a feeder is judged internal or external by the rules in [approval and autonomy](../approval-and-autonomy.md). Whether text goes to the extractor is covered in [extraction](../extraction.md). Backups: [backup, restore, upgrade](../backup-restore-upgrade.md). Questions: [FAQ](../faq.md).
