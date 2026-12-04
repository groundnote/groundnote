# Operator guides

These pages are for the person who runs a Groundnote instance, ordered by task. Each guide states what
you need before you start, the exact commands, the output you should see, a check that the step worked
and how to undo it. The design documents under `docs/` explain why something works the way it does.

Commands assume the Docker setup of the quickstart, where the container is called `groundnote` and
the CLI runs as `docker exec groundnote groundnote …`. On a machine without Docker, run
`node dist/ops/cli.js …` from a checkout built with `pnpm install && pnpm build` instead.

## Start

| Task | Guide |
|---|---|
| Try Groundnote on your own machine | [Quickstart](quickstart.md) |
| Run it in production with Docker | [Install with Docker](install-docker.md) |
| Run it without Docker, choose hardware, encrypt the disk | [Install without Docker](install-bare-metal.md) |
| From SSH login on a fresh Linux server to the first approved rule that `search` finds | [First hit on a Linux server](server-first-hour.md) |
| Connect Claude, Cursor or VS Code | [Connect MCP clients](mcp-clients.md) |
| Bring mail and chats in through a Claude connector, your own MCP server, a script or a feeder | [Connect your channels](connect-channels.md) |

## Connect sources

| Task | Guide |
|---|---|
| See which source comes in how | [Sources overview](connectors/README.md) |
| Outlook mail and Teams chats | [Microsoft 365](../m365.md) |
| Gmail | [Gmail](connectors/gmail.md) |
| Proton Mail Bridge or another local IMAP server | [IMAP](connectors/imap.md) |
| Jamie meetings | [Jamie](connectors/jamie.md) |
| Notion pages | [Notion](connectors/notion.md) |
| Scanned documents from Paperless-ngx | [Paperless](connectors/paperless.md) |
| Links to ClickUp and HubSpot records | [ClickUp and HubSpot](connectors/clickup-hubspot.md) |

## Run it

| Task | Guide |
|---|---|
| Turn sources into proposals, choose a model, cap the cost | [Extraction](extraction.md) |
| Decide what a person approves and what the code adopts | [Approval and autonomy](approval-and-autonomy.md) |
| Check that tokens, keys and data are protected | [Security checklist](security.md) |
| Back up, restore, move and upgrade | [Backup, restore, upgrade](backup-restore-upgrade.md) |
| Open the key-holder channel of the sealed store and run the always-on holder, with its stop and resume (test instances only) | [Key-holder channel](keyholder-channel.md) |
| Install the root reporter that tells the always-on holder the host's integrity (test instances only) | [Host integrity](host-integrity.md) |
| Push every root session on the host to your notifier, and check your own machine for agent forwarding and signer keys (test instances only) | [Root-session push](root-session-push.md) |
| Read `doctor`, the nightly runs and the common failures | [Operations](operations.md) |
| Extraction profiles and stored tokens | [Profiles and vault](profiles-and-vault.md) |
| Quick answers | [FAQ](faq.md) |

## Reference

| Task | Page |
|---|---|
| Every key of `groundnote.json` | [Configuration reference](configuration-reference.md) |
| Environment variables, Cloudflare Access, explanations | [Configuration](../configuration.md) |
| Every CLI command and `doctor` line | [CLI](../cli.md) |
| Which text goes to which provider | [Providers](../providers.md) |
| Backup in depth, Litestream | [Backup](../backup.md) |
| What is protected and how | [Threat model](../security/threat-model.md), [data at rest](../security/data-at-rest.md) |
| Report a vulnerability | [security policy](../../SECURITY.md) |
