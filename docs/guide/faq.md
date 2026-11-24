# FAQ

Short answers for operators. Each links to the page with the steps.

## Data and privacy

**Where is my data stored?**
On the machine that runs Groundnote, in the data directory: one SQLite file per scope plus one for the instance.
Nothing is sent anywhere unless you switch on an outside provider.
See [Security checklist](security.md).

**Which providers see my text?**
Only those you enable, and only for scopes that list them in `providers_allowed`. Stage c (reranker) sends queries,
candidate rule texts and Notion passages to TypeSafe AI in the USA. Extraction sends source text to Anthropic.
Search stages a and b run locally. Default: nothing leaves.
See [Security checklist](security.md#5-providers-per-scope) and [Providers](../providers.md).

**Is the data encrypted?**
Groundnote does not encrypt its SQLite files. You put the data directory on an encrypted disk and declare it with
`at_rest`. Backups and exports are encrypted by Groundnote with a key per scope.
See [Security checklist](security.md).

**How do I delete everything about one person?**
Use redaction on the approval page, as a person with the right `redact`. It replaces content, removes search
entries and archives, and keeps a record. Older backups keep the text until their key is discarded or they expire.
There is no CLI command for it. See [Security checklist](security.md#6-redaction-erasing-a-persons-data).

## Operation

**Can I run it without Cloudflare?**
The code knows two authentication modes: `cloudflare-access` and `dev-token`. The second is a shared bearer token for
local tests and is not for production. A production setup without Cloudflare Access is not documented.
See [Security checklist](security.md#1-access-and-authentication).

**Can I run several companies or teams on one instance?**
Use one **scope** per company or team. Each scope has its own SQLite file, grants and approval settings; a grant
names its scopes. Search over several scopes needs an explicit flag.
See [Configuration reference](configuration-reference.md).

**What happens if the server is down?**
Agents get no answers meanwhile, and nothing is lost that is already stored. Feeders run catch-up passes on a schedule once the service is back ([Feeders](../feeders.md)). Run `doctor` after an outage. See [Operations](operations.md).

**How do I know something is wrong?**
Run `docker exec groundnote groundnote doctor`. It checks configuration, keys, backups, extraction and more, and
exits non-zero on a failed check. See [Operations](operations.md).

**How do I back up and restore?**
Run `groundnote backup nightly` from a timer; restores are checked by a probe. A backup without a passed restore does
not count. See [Backup, restore, upgrade](backup-restore-upgrade.md).

**How do I upgrade?**
Back up first, then pull the new release's image by its digest (bare metal: build) and restart. Read the changelog for breaking changes before you do,
for example changed defaults in the release's section. See [Backup, restore, upgrade](backup-restore-upgrade.md).

## Features

**What does extraction cost?**
Defaults to off. With it on, the cap is 10 US dollars per scope and month unless you change it. No measured price per
mail exists. See [Extraction](extraction.md#what-it-costs).

**Do I need a Claude subscription or an API key?**
Either, for extraction only: a subscription for the external runner, an API key for the internal runner. Search and
filing by agents need neither. See [Extraction](extraction.md).

**Will Groundnote change rules without asking?**
By default no: without an `approval` block every proposal waits for a person. Automatic adoption is opt-in, per
scope and per sensitive class, and mandatory exceptions (payments, secrets, contradictions, suspected injection)
always go to a person. See [Approval and autonomy](approval-and-autonomy.md).

**Which AI clients work?**
Any client that speaks MCP over Streamable HTTP at `/mcp`, or the HTTP API. See [Connect MCP clients](mcp-clients.md).

**Which sources can it read?**
Meetings (Jamie), Microsoft 365 mail and Teams chats, Notion pages, and anything an agent or script files over the
API. ClickUp and HubSpot are linked, not read. See [Sources overview](connectors/README.md) and
[Microsoft 365](../m365.md).

**Is there a vault for secrets or a profile feature?**
Not yet. See [Profiles and vault](profiles-and-vault.md).

## Project

**What is the license?**
Apache License 2.0 (`LICENSE`).

**Who maintains it and how do I report a security problem?**
One maintainer. Report privately as described in [security policy](../../SECURITY.md).

**Where do I get help?**
See [support](../../SUPPORT.md).
