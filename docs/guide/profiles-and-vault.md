# Profiles and vault

> [!NOTE]
> A sealed vault for sensitive values and a user-facing profile feature do **not exist** in Groundnote today; no
> command or setting for them exists. This page says what exists now and what is planned, and grows with the feature.

## What exists today

Three things carry similar names. None of them is a general vault or profile feature.

| Name | What it is | Where |
|---|---|---|
| Extraction profile | The combination of prompt version, model and entry kinds. A change in any part creates new extraction jobs for all source versions; the secret ruleset is not part of it. It is derived from your `memory.extraction` settings; you do not manage profiles. | [Extraction](extraction.md) |
| Token vault of feeders | For Microsoft 365 feeders of kind `graph-delegated`, the refresh token of the signed-in person is kept in an `age`-encrypted file per feeder under `feeder-tokens/` in the data directory. It is encrypted to the current instance key and bound to feeder, tenant, app and mailbox. Only the service writes it. A moved file or a changed feeder reads as `login-required`. | [Microsoft 365](../m365.md) |
| Key vault copy | Your own second copy of the key files from `/keys`. This is an operating duty, not a Groundnote feature. | [Security checklist](security.md) |

To create or renew the Microsoft 365 token, run `docker exec groundnote groundnote feeders login <feeder-id>`,
where `<feeder-id>` is the `id` of the feeder in `groundnote.json`. The command prints a code to enter at
`https://microsoft.com/devicelogin`.

> [!WARNING]
> The token vault is encrypted to the **instance key**. Back up the key (and a second copy in your own vault), or a
> restore cannot read the tokens and each feeder asks for a new login.

## What is planned

Sealed entries are planned: values and documents such as a tax ID or the scan of an ID card that the host, its
backups and its exports cannot read, released only for one operation a person signed, by a key holder outside the
host. The design is the [sealed vault proposal](../proposals/sealed-vault.md); it is not built, so this page names no
commands yet. Until it exists, keep such values out of the sources Groundnote reads. Check the
[roadmap](../../ROADMAP.md) and the changelog for news.

Related: [Security checklist](security.md), [Configuration reference](configuration-reference.md).
