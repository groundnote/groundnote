# Connect Gmail

## What it does

The `gmail` feeder reads one Gmail mailbox over the Gmail API and stores each mail as a source in one scope. It asks for the `gmail.readonly` right only. It never sends, labels or deletes mail.

- It reads the labels you list (default `INBOX` and `SENT`).
- The first run reads back 7 days and no further. Older mail comes in through `groundnote sources import`.
- It polls every `poll_minutes` (default 15). With `topic` and `push_service_account` set, Google Pub/Sub also pushes a hint when mail arrives, so new mail is read within seconds. Polling stays the safety net.
- One mailbox has one feeder. A second feeder on the same address is refused at start.
- A mail counts as internal only when its `Authentication-Results` header was written by Gmail's receiving servers and passes. Otherwise it is external. See [approval and autonomy](../approval-and-autonomy.md).

## Prerequisites

- A running Groundnote instance ([Docker](../install-docker.md) or [bare metal](../install-bare-metal.md)) and a scope for the mail. `<scope>` below is the `name` of an entry in `scopes` of `groundnote.json`.
- A Google Cloud project with the Gmail API enabled, and an OAuth client of type "Web application" (needed for the playground route below; the token refresh works with any client type). The client ID ends in `.apps.googleusercontent.com`; Google also shows a client secret.
- A refresh token for the mailbox owner, granted for the scope `https://www.googleapis.com/auth/gmail.readonly` only. Groundnote does not obtain this token. One way: the Google OAuth 2.0 Playground (`https://developers.google.com/oauthplayground/`). In its settings tick "Use your own OAuth credentials" and enter your client ID and secret, authorise the scope `https://www.googleapis.com/auth/gmail.readonly` as the mailbox owner, then exchange the code. The playground shows the refresh token. Add `https://developers.google.com/oauthplayground` as an authorised redirect URI of the client first. This route follows Google's documentation of the playground and was not run against Groundnote. Keep the token out of version control.
- Optional, for push: a Pub/Sub topic that Gmail may publish to, and a service account whose identity signs the push. The topic path looks like `projects/<project>/topics/<topic>`. `<project>` is your Google Cloud project ID.
- For push, `public_url` must be reachable from Google over HTTPS.

> [!WARNING]
> The refresh token reads the whole mailbox. Treat it like a password. Groundnote reads it from the environment only and never writes it to a file or log.

## Steps

1. Pick a feeder ID. It is lower case, letters, digits and `-`. The examples use `gmail-main`. The ID decides the names of the environment variables: upper-case it and replace `-` with `_`.

2. Add the feeder to the `feeders` array of `groundnote.json`. Polling only:

   ```json
   {
     "feeders": [
       {
         "id": "gmail-main",
         "kind": "gmail",
         "mailbox": "anna@example.org",
         "scope": "acme",
         "labels": ["INBOX", "SENT"],
         "client_id": "000000000000-example.apps.googleusercontent.com",
         "poll_minutes": 15
       }
     ]
   }
   ```

   `mailbox` is the Gmail address in lower case. `scope` is `<scope>` from above. `client_id` is the OAuth client ID from Google. User labels are written `Label_<n>`, where `<n>` is the number in the label ID the Gmail API reports. System labels are upper case (`INBOX`, `SENT`).

3. Optional push. Add both keys, never one alone (`feeder-push-incomplete`):

   ```json
   {
     "topic": "projects/example-project/topics/groundnote-gmail",
     "push_service_account": "gn-push@example-project.iam.gserviceaccount.com"
   }
   ```

   Create a Pub/Sub push subscription on that topic. Its endpoint is `<public_url>/v1/events/gmail/gmail-main`. Switch on authentication with the service account above and set the audience to exactly that URL. Groundnote checks signature, audience and the service account's email on every push.

4. Put the two secrets into the service's environment. Docker: recreate the container with the same options as in the [Docker guide](../install-docker.md) plus two more `-e` options:

   ```sh
   docker stop groundnote && docker rm groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_FEEDER_GMAIL_MAIN_CLIENT_SECRET=<client secret from Google>
   #   -e GROUNDNOTE_FEEDER_GMAIL_MAIN_REFRESH_TOKEN=<refresh token of the mailbox owner>
   ```

   The two values must differ from each other and from every other secret of the service (`feeder-secret-reused`).

5. Run the checks:

   ```sh
   docker exec groundnote groundnote doctor
   ```

> [!NOTE]
> The configuration file is mounted into the container as a single file. If your editor replaces the file instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

`doctor` prints one line per check; the real output pads the check names into one column. After a first successful pass:

```text
ok    feeders-secrets  every secret of every configured feeder is set
ok    memory-runners   1 runner(s) without failure
```

The runner is listed by `feeders status --json` under `runners`, with `"kind": "gmail"` and `"owner": "feeder:gmail-main"`. Its `last_success_at` is set once the first pass finished. The exact human layout of `feeders status` is not documented here; use `--json` for stable fields.

## Check

```sh
docker exec groundnote groundnote feeders status --json
```

Look for the entry in `runners` with `"owner": "feeder:gmail-main"`: `failing` is `null`, `last_success_at` is a timestamp, `items.present` grows as mail is stored. Also run `docker exec groundnote groundnote doctor`; the line `memory-runners` must not read `FAIL`.

## Roll back

1. Remove the feeder object from `feeders` in `groundnote.json`.
2. Remove the two `GROUNDNOTE_FEEDER_GMAIL_MAIN_*` variables (recreate the container without them). If you leave them set with no feeder, they are ignored.
3. `docker stop groundnote && docker rm groundnote`, then run your `docker run` command again without the removed variables.
4. Optional: delete the Pub/Sub subscription and revoke the OAuth grant in the Google account.

Mail already stored stays as sources with their rules; stopping the feeder deletes nothing. To erase stored mail, use redaction ([security](../security.md)).

## Error patterns

| Symptom | Cause | Fix |
|---|---|---|
| Start refused: `feeder-secret-missing` | A variable named in the message is unset or empty | Set `GROUNDNOTE_FEEDER_<ID>_CLIENT_SECRET` and `…_REFRESH_TOKEN`, then recreate the container |
| Start refused: `feeder-secret-reused` | Two secrets have the same value, or one equals `GROUNDNOTE_OPS_TOKEN` or `GROUNDNOTE_SESSION_SECRET` | Use the real Google values; never reuse a service secret |
| Start refused: `config-invalid` with `feeder-push-incomplete` | Only one of `topic` and `push_service_account` is set | Set both or neither |
| Start refused: `config-invalid` with `feeder-mailbox-duplicate` | Another feeder already reads this address | Keep one feeder per mailbox |
| Start refused: `config-invalid` with `feeder-scope-unknown` | `scope` is not in `scopes` | Create the scope or fix the name |
| `memory-runners` FAIL, `failing: "auth-failed"` | Google refused the client secret or refresh token (revoked, expired, wrong client) | Create a new refresh token for the same OAuth client, update the variable, recreate the container |
| `failing: "rate-limited"` | Google limit reached | Nothing to do; the next pass retries after the time Google names |
| `failing: "http-<status>"`, `"transport"` | Google or the network failed | Check outbound access to `gmail.googleapis.com` and `oauth2.googleapis.com` |
| `failing: "invalid"` | Google answered in a shape Groundnote does not accept | Open an issue with the log line `gmail-run-failed` |
| Mails arrive only every 15 minutes | Push is off or not delivered | Check the Pub/Sub subscription, its audience and `public_url`; a rejected push is counted as `signature_rejected` |
| Log `gmail-watch-failed` | `users.watch` refused (topic missing, Gmail may not publish to the topic) | Allow Gmail's publisher on the topic, check the topic path |
| Counter `refused_mail-too-large` or `refused_mail-unparsable` | One mail was skipped on purpose | No action; a retry cannot change the mail |

Background: [feeders and memory](../../memory.md) (sections 8 and 11), [operations](../operations.md), [FAQ](../faq.md).
