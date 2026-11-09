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
- A service grant for the program that stores sources. List grants with `docker exec groundnote groundnote grants list`; the ID looks like `service:3`. `<grant>` below means such an ID.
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
   docker rm -f groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_FEEDER_PAPERLESS_API_TOKEN=<API token from Paperless>
   ```

4. Restart and check the secret:

   ```sh
   docker restart groundnote
   docker exec groundnote groundnote doctor
   ```

5. Store a source whose attachment names a Paperless document, using the credential of the listed grant. The attachment part of the request:

   ```json
   {
     "filename": "invoice.pdf",
     "media_type": "application/pdf",
     "size": null,
     "external": "paperless:42",
     "text": null,
     "text_origin": null
   }
   ```

> [!NOTE]
> The configuration file is mounted as a single file. If your editor replaces it instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

`doctor` (the real output pads the check names into one column):

```text
ok    feeders-secrets  every secret of every configured feeder is set
```

`feeders status` does not list this feeder; it has no runner. After step 5 the stored source shows the attachment with the recognised text and origin `ocr`. A miss leaves a log line `paperless-text-missed` with a `code`.

## Check

```sh
docker exec groundnote groundnote doctor
```

The line `feeders-secrets` is `ok`. To prove the fetch, store the source of step 5 and read it back; the attachment text must be set.

## Roll back

1. Remove the feeder from `feeders` and the variable `GROUNDNOTE_FEEDER_PAPERLESS_API_TOKEN`.
2. `docker restart groundnote` (recreate if the variable was removed).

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
