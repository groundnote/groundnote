# Connect Paperless-ngx (scanned document text)

## What it does

The `paperless` feeder lets Groundnote take over the text that Paperless-ngx recognised in a scanned document. Groundnote does no OCR of its own.

- It is not a background reader. It acts when a source is stored (`POST /v1/sources` or `groundnote sources add`) with an attachment whose `external` is `paperless:<n>` and whose `text` is `null`. `<n>` is the document number in Paperless.
- Groundnote then reads `GET <base_url>/api/documents/<n>/?fields=content` and stores the text on the attachment with `text_origin: "ocr"`. The call is read-only.
- It happens only when the scope is listed in `scopes` and the caller's grant is listed in `grants`. For any other caller nothing is fetched, because the Paperless token sees every document.
- A miss never fails the request. The attachment keeps its name and no text.
- Only the first `paperless` feeder in `feeders` is used.

## Prerequisites

- A Paperless-ngx server and an API token (Paperless: user profile, API token).
- `base_url` is `https`, or `http` to `127.0.0.1`, `localhost` or `[::1]`. It has no credentials, query or fragment.
- A service grant for the program that stores sources. List grants with `docker exec groundnote groundnote grants list`; the ID looks like `service:3`. Create one with `docker exec groundnote groundnote grants add --kind service --scope <scope> --rights read,propose` (see the [quick start](../quickstart.md)); `sources add` and `sources get` need the right `propose`. The command prints the token once; keep it.
- A scope for the documents. `<scope>` below is the `name` of an entry in `scopes` of `groundnote.json`.

> [!WARNING]
> The token can read every document in Paperless. Keep `grants` to the single program that needs it.

## Steps

1. Pick a feeder ID, for example `paperless`. The variable name derives from it: upper-case, `-` becomes `_`.

2. Add the feeder to `feeders` in `groundnote.json`:

   ```json
   {
     "feeders": [
       {
         "id": "paperless",
         "kind": "paperless",
         "base_url": "https://paperless.example.org",
         "scopes": ["acme"],
         "grants": ["service:3"]
       }
     ]
   }
   ```

3. Put the token into the environment as `GROUNDNOTE_FEEDER_PAPERLESS_API_TOKEN` (Docker: recreate the container with your quick-start options plus this one):

   ```sh
   docker stop groundnote && docker rm groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_FEEDER_PAPERLESS_API_TOKEN=<API token from Paperless>
   ```

4. Check the secret:

   ```sh
   docker exec groundnote groundnote doctor
   ```

5. Store a source whose attachment names a Paperless document. Save this as `source.json`. It is a complete request: a mail with one attachment. The `scope` value must be a scope listed in the feeder's `scopes`:

   ```json
   {
     "scope": "acme",
     "source": {
       "kind": "mail",
       "id": "mail:<2026-11-09.paperless-test@example.org>",
       "title": "Invoice",
       "occurred_at": "2026-11-09T09:00:00Z",
       "sender": "anna@example.org",
       "thread": null,
       "link": null
     },
     "text": "Please find the invoice attached.",
     "attachments": [
       {
         "filename": "invoice.pdf",
         "media_type": "application/pdf",
         "size": null,
         "external": "paperless:42",
         "text": null,
         "text_origin": null
       }
     ]
   }
   ```

   `paperless:42` is the document number in Paperless. The `source` fields follow `MailSource` in `src/domain/source-schemas.ts`.

6. Send it with the credential of the service grant listed in `grants`. The CLI sends it over the API channel, so it needs `GROUNDNOTE_URL` and that grant's token in `GROUNDNOTE_API_TOKEN` (the token printed when the grant was created, see [operations](../operations.md)):

   ```sh
   docker exec -i -e GROUNDNOTE_URL=http://127.0.0.1:8794 -e GROUNDNOTE_API_TOKEN=<token of the service grant> groundnote groundnote sources add --body - < source.json
   ```

   Or with curl, on a host without Docker where the service listens on `127.0.0.1:8794`. Behind Cloudflare Access a bearer alone is stopped at the edge, and a Docker setup publishes no host port ([Install with Docker](../install-docker.md)), so use the command above there. Set both variables first: `GROUNDNOTE_URL` is the address of your instance (for example `http://127.0.0.1:8794`), `GROUNDNOTE_API_TOKEN` is the grant's token:

   ```sh
   curl -sf -X POST "$GROUNDNOTE_URL/v1/sources" -H "Authorization: Bearer $GROUNDNOTE_API_TOKEN" -H "Content-Type: application/json" --data @source.json
   ```

> [!NOTE]
> The configuration file is mounted as a single file. If your editor replaces it instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

`doctor` (the real output pads the check names into one column):

```text
ok    feeders-secrets  every secret of every configured feeder is set
```

`feeders status` does not list this feeder; it has no runner. After step 6 the stored source shows the attachment with the recognised text and origin `ocr`. A miss leaves a log line `paperless-text-missed` with a `code`.

## Check

```sh
docker exec groundnote groundnote doctor
```

The line `feeders-secrets` is `ok`. To prove the fetch, store the source of step 6, then read it back. The attachment must carry text with origin `ocr`:

```sh
docker exec -e GROUNDNOTE_URL=http://127.0.0.1:8794 -e GROUNDNOTE_API_TOKEN=<token of the service grant> groundnote groundnote sources get "mail:<2026-11-09.paperless-test@example.org>" --scope acme --include attachments --json
```

## Roll back

1. Remove the feeder from `feeders` and the variable `GROUNDNOTE_FEEDER_PAPERLESS_API_TOKEN`.
2. `docker stop groundnote && docker rm groundnote`, then run your `docker run` command again without the removed variables.

Texts already stored stay with their sources. Later sources keep the attachment name only. Revoke the token in Paperless.

## Error patterns

| Symptom | Cause | Fix |
|---|---|---|
| Start refused: `feeder-secret-missing` | Token variable unset | Set `GROUNDNOTE_FEEDER_<ID>_API_TOKEN` |
| Start refused: `config-invalid` with `feeder-base-url-invalid` | `base_url` is not https, remote http, credentials, query or fragment | Use `https://host` |
| Start refused: `feeder-scope-unknown`, `feeder-scope-duplicate` | Scope not in `scopes`, or listed twice | Fix `scopes` |
| Log `paperless-text-missed`, code `grant-not-allowed` | Caller's grant is not in `grants` | Use the listed service grant |
| code `not-found` | No document with that number | Check the number in `external` |
| code `auth-failed` | Paperless answered 401 or 403 | Create a new token, update the variable |
| code `unreachable` | Timeout (10 s), network or server error | Check `base_url` from the Groundnote host |
| code `invalid` | Answer not in the expected shape | Check the Paperless version and API |
| code `empty` | The document has no recognised text | Let Paperless finish OCR; a repeat store makes a new version when text appears |
| No log line and no text | Scope not in `scopes`, or attachment already has `text` | Fix the scope; send `text: null` |

Background: [feeders and memory](../../memory.md) (section 12), [security](../security.md).
