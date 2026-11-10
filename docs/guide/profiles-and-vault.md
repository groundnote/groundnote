# Profiles and vault

> [!NOTE]
> This page is a placeholder. A "sealed vault" for secrets and a user-facing "profile" feature do **not exist**
> in Groundnote today. No command or setting for them exists. The page will be written together with the feature.

## What exists today

Three things carry similar names. None of them is a general vault or profile feature.

| Name | What it is | Where |
|---|---|---|
| Extraction profile | The combination of prompt version, model, entry kinds and ruleset version. A change in any part creates new extraction jobs for all source versions. It is derived from your `memory.extraction` settings; you do not manage profiles. | [Extraction](extraction.md) |
| Token vault of feeders | For Microsoft 365 feeders of kind `graph-delegated`, the refresh token of the signed-in person is kept in an `age`-encrypted file per feeder under `feeder-tokens/` in the data directory. It is encrypted to the current instance key and bound to feeder, tenant, app and mailbox. Only the service writes it. A moved file or a changed feeder reads as `login-required`. | [Microsoft 365](../m365.md) |
| Key vault copy | Your own second copy of the key files from `/keys`. This is an operating duty, not a Groundnote feature. | [Security checklist](security.md) |

To create or renew the Microsoft 365 token, run `docker exec groundnote groundnote feeders login <feeder-id>`,
where `<feeder-id>` is the `id` of the feeder in `groundnote.json`. The command prints a code to enter at
`https://microsoft.com/devicelogin`.

> [!WARNING]
> The token vault is encrypted to the **instance key**. Back up the key (and a second copy in your own vault), or a
> restore cannot read the tokens and each feeder asks for a new login.

## What is planned

A sealed vault and profiles are planned. There is no design in this repository to document yet, so this page
names no commands. Check the [roadmap](../../ROADMAP.md) and the changelog for news.

Related: [Security checklist](security.md), [Configuration reference](configuration-reference.md).
