# Operator guides

These pages are for the person who runs a Groundnote instance. Each guide states what you need
before you start, the exact commands, the output you should see, a check that the step worked and how
to undo it. The other documents under `docs/` are design documents and contracts: read them when you
want to know why something works the way it does.

Commands assume the Docker setup of the quickstart, where the container is called `groundnote` and
the CLI runs as `docker exec groundnote groundnote …`. On a machine without Docker, drop the
`docker exec groundnote` prefix.

## Start

| Task | Page |
|---|---|
| Try Groundnote on your own machine | [Quickstart](../../README.md#quickstart) |
| Connect Claude, Cursor or VS Code | [Connect your MCP client](../../README.md#connect-your-mcp-client) |

## Configure

| Task | Page |
|---|---|
| Write `groundnote.json` and set the environment | [Configuration](../configuration.md) |
| Look up a CLI command or a `doctor` line | [CLI](../cli.md) |
| Decide which text may go to which provider | [Providers](../providers.md) |

## Sources

| Task | Page |
|---|---|
| Bring Outlook mail and Teams chats in | [Microsoft 365](../m365.md) |

## Keep it safe

| Task | Page |
|---|---|
| Back up, verify and restore | [Backup](../backup.md) |
| Understand what is protected and how | [Threat model](../security/threat-model.md), [data at rest](../security/data-at-rest.md) |
| Report a vulnerability | [SECURITY.md](../../SECURITY.md) |
