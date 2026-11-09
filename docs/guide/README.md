# Operator guides

These pages are for the person who runs a Groundnote instance, ordered by task. A guide states what
you need before you start, the exact commands, the output you should see, a check that the step worked
and how to undo it. Where a task has no guide of its own yet, the table points to the reference page
that covers it. The design documents under `docs/` explain why something works the way it does.

Commands assume the Docker setup of the quickstart, where the container is called `groundnote` and
the CLI runs as `docker exec groundnote groundnote …`. On a machine without Docker, run
`node dist/ops/cli.js …` from a checkout built with `pnpm install && pnpm build` instead.

## Start

| Task | Page |
|---|---|
| Try Groundnote on your own machine | [Quickstart](../../README.md#quickstart) |
| Connect Claude, Cursor or VS Code | [Connect your MCP client](../../README.md#connect-your-mcp-client) |

## Configure

| Task | Page |
|---|---|
| Look up every key of `groundnote.json` | [Configuration reference](configuration-reference.md) |
| Write `groundnote.json` and set the environment | [Configuration](../configuration.md) |
| Look up a CLI command or a `doctor` line | [CLI](../cli.md) |
| Decide which text may go to which provider | [Providers](../providers.md) |

## Sources

| Task | Page |
|---|---|
| See which source comes in how | [Sources overview](connectors/README.md) |
| Bring Outlook mail and Teams chats in | [Microsoft 365](../m365.md) |
| Gmail | [Gmail](connectors/gmail.md) |
| Proton Mail Bridge or another local IMAP server | [IMAP](connectors/imap.md) |
| Jamie meetings | [Jamie](connectors/jamie.md) |
| Notion pages | [Notion](connectors/notion.md) |
| Scanned documents from Paperless-ngx | [Paperless](connectors/paperless.md) |
| Links to ClickUp and HubSpot records | [ClickUp and HubSpot](connectors/clickup-hubspot.md) |

## Keep it safe

| Task | Page |
|---|---|
| Back up, verify and restore | [Backup](../backup.md) |
| Understand what is protected and how | [Threat model](../security/threat-model.md), [data at rest](../security/data-at-rest.md) |
| Report a vulnerability | [SECURITY.md](../../SECURITY.md) |
