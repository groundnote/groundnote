# Connect Jamie (meeting notes)

## What it does

The `jamie` feeder stores finished Jamie meetings as sources: title, summary, transcript and participants.

- Jamie sends the webhook event `meeting.completed`. The event carries no meeting ID, only the start time and the user. Groundnote looks the meeting up through the Jamie API and fetches the content itself. Nothing else from the event is stored.
- A catch-up every 6 hours lists recent meetings, so a lost webhook loses nothing.
- Each stored meeting is checked again 2 hours, 24 hours and 3 days later. A correction in Jamie (speaker names, transcript) then becomes a new version of the source. `groundnote sources refresh` does the same check on demand.
- Routing decides the scope: a meeting goes to the scope whose route `tag` matches one of the meeting's tags. A meeting with no matching tag goes to `default_scope`. Without either, it is listed as unrouted and not stored.
- A meeting deleted in Jamie is marked as deleted upstream. Nothing is removed from Groundnote.

## Prerequisites

- A Jamie plan with webhooks (Plus or higher) and an API key (Jamie: Settings, Developers, API Keys).
- An HTTPS address that Jamie can reach: the `public_url` of the instance. `<public_url>` below means that value from `groundnote.json`. If an access proxy sits in front of Groundnote, exempt the path `/v1/events/*` from its sign-in. Jamie cannot sign in; the signature is the proof.
- A scope for the meetings. `<scope>` below is the `name` of an entry in `scopes` of `groundnote.json`.
- The decision whether the key is personal (`me`: your own meetings) or workspace-wide (`workspace`, needs a Jamie admin: everyone's meetings).

## Steps

1. Pick a feeder ID, for example `jamie`. Environment variable names derive from it: upper-case, `-` becomes `_`.

2. Add the feeder to the `feeders` array of `groundnote.json`:

   ```json
   {
     "feeders": [
       {
         "id": "jamie",
         "kind": "jamie",
         "key_scope": "me",
         "routes": [{ "tag": "acme", "scope": "acme" }],
         "default_scope": "acme",
         "link_template": "https://jamie.example.org/meetings/{id}"
       }
     ]
   }
   ```

   `key_scope` must match the scope of the Jamie webhook and key. `routes` maps a Jamie tag (exact match) to a scope; a tag may appear once. `default_scope` catches the rest. At least one of `routes` and `default_scope` is required (`feeder-no-route`). `link_template` is optional: an `https` URL with `{id}` outside the host name, used for the link back to the meeting. Replace the example host with the meeting page URL of your Jamie.

3. In Jamie create the webhook (Settings, Integrations, Webhooks, Create Webhook):

   - URL: `<public_url>/v1/events/jamie/jamie`. The last part is the feeder ID.
   - Event: `meeting.completed`.
   - Scope: the same as `key_scope`.
   - Authentication: Signature Verification (not API key).

   Jamie shows the signing secret once. Copy it.

4. Put both secrets into the environment of the service. The webhook secret must have at least 16 characters. Docker: recreate the container with your quick-start options plus:

   ```sh
   docker stop groundnote && docker rm groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_FEEDER_JAMIE_API_KEY=<API key from Jamie>
   #   -e GROUNDNOTE_FEEDER_JAMIE_WEBHOOK_SECRET=<signing secret from the webhook>
   ```

5. Check:

   ```sh
   docker exec groundnote groundnote doctor
   docker exec groundnote groundnote feeders status
   ```

6. Do not send Jamie's test webhook to prove the chain. A test event matches no real meeting, so it becomes a job that waits with `meeting-not-listed`, retries every 10 minutes and after 24 hours ends as `failed`. That job stays in the status and makes `doctor` warn on `feeders-failed`. The first real meeting proves the chain.

> [!NOTE]
> The configuration file is mounted as a single file. If your editor replaces the file instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

`doctor` after a clean start (the real output pads the check names into one column):

```text
ok    feeders-secrets  every secret of every configured feeder is set
ok    feeders-auth     no job in auth-failed
ok    feeders-unrouted none
```

`feeders status --json` has an entry under `feeders` with `"id": "jamie"`, `"kind": "jamie"`, `"scopes": ["acme"]`, a `jobs` count per state, `last_event_at` (null until the first event) and `silent`. The human form of `feeders status` is framed text whose exact layout is not fixed here.

Refresh of one stored source (the answer shape comes from the code, not from a recorded run):

```sh
docker exec groundnote groundnote sources refresh "jamie:<meeting-id>" --scope acme
```

`<meeting-id>` is the Jamie meeting ID; the source ID is `jamie:` followed by it. The answer lists `version_before`, `version_after`, `upstream` (`ok`, `deleted` or `unreachable`) and what happened to each rule.

## Check

```sh
docker exec groundnote groundnote feeders status --json
```

After the first real meeting: `last_event_at` is set, `jobs` has no state `failed`, `unrouted` is an empty list. (A test webhook leaves a `failed` job, see the table below.) The feeder shows `"silent": true` and `doctor` warns on `feeders-silent` when no event arrived for 48 hours.

## Roll back

1. Delete the webhook in Jamie, so it stops sending.
2. Remove the feeder from `feeders` in `groundnote.json` and the two `GROUNDNOTE_FEEDER_JAMIE_*` variables from the container.
3. `docker stop groundnote && docker rm groundnote`, then run your `docker run` command again without the removed variables.

Stored meetings stay as sources with their rules. Nothing is deleted; to erase a meeting, use redaction ([security](../security.md)). Meetings held while the feeder was off are not fetched later by themselves; add the feeder again and the 6-hour catch-up lists meetings from one day before its last list, older ones need `groundnote sources import`.

## Error patterns

| Symptom | Cause | Fix |
|---|---|---|
| Start refused: `feeder-secret-missing` | API key or webhook secret unset | Set both variables and recreate the container |
| Start refused: `feeder-secret-too-short` | Webhook secret under 16 characters | Use the secret exactly as Jamie shows it |
| Start refused: `feeder-secret-reused` | A secret equals another secret of the service | Use distinct values |
| Start refused: `feeder-no-route` | Neither `routes` nor `default_scope` | Add one |
| Start refused: `feeder-scope-unknown`, `feeder-tag-duplicate`, `feeder-link-template-invalid`, `feeder-id-duplicate` | The field named in the message is wrong | Fix it at the config path given |
| Jamie shows `401` for deliveries | Wrong webhook secret, or system clock more than 5 minutes off | Copy the secret again; check the time on the host |
| Jamie shows `404` | Feeder ID in the URL is wrong or the feeder is not of kind `jamie` | Use `/v1/events/jamie/<feeder id>` |
| Jamie shows `429` | Too many deliveries or refused requests from one address | Wait for `Retry-After`; behind a proxy set `limits.trusted_proxy` to `true` (`doctor` line `feeders-proxy`) |
| `doctor` FAIL `feeders-auth`, jobs `auth-failed` | Jamie refused the API key (revoked, wrong `key_scope`) | Create a new key, update the variable, recreate the container |
| Job `waiting` with `meeting-not-listed`, later `failed` | The meeting is not in Jamie's list; the job retries every 10 minutes for up to 24 hours. A webhook test event always ends this way | Wait; for a test event no fix is needed, the job stays listed |
| `doctor` WARN `feeders-failed` | Jobs in `failed`, `parse-failed`, `ambiguous`, `conflict` or `foreign-copy` | Read the codes in `feeders status`; a failed test-event job is expected |
| Job `waiting` with `meeting-not-ready` | Summary not finished | Wait; after 24 hours it ends as `empty` or `failed` |
| Job `failed` with `source-invalid` | The Jamie answer did not match the expected shape | Report it with the job code |
| Job `ambiguous` | Two meetings share the start time and user | The catch-up stores them by ID |
| `doctor` WARN `feeders-unrouted` | A meeting has no matching tag and there is no `default_scope`, or its tags match two scopes | Add a route or `default_scope`; an already stored source does not move |
| `doctor` WARN `feeders-silent` | No event for 48 hours | Check the Jamie webhook and the access proxy exemption |

Background: [feeders](../../feeders.md) (sections 8.1a, 9, 12 and 16), [operations](../operations.md).
