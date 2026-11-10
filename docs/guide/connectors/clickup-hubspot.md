# Connect ClickUp and HubSpot

## What it does

Two kinds of connector, both configured under `connectors`:

- **`link`** (ClickUp, HubSpot). Recognises a foreign record as an identifier of an entity and gives agents a link to the live record. Groundnote never calls the system when answering. An answer touching such an entity carries a `live` hint (URL and, if configured, an MCP tool), and the agent fetches the current state with its own rights.
  - ClickUp: a task, written as the bare ID (5 to 15 lower-case letters and digits) or as `https://app.clickup.com/t/<id>`.
  - HubSpot: a record, written as `contact:<n>`, `company:<n>`, `deal:<n>` or `ticket:<n>`, or as a record link of the configured portal. A link from another portal is not accepted.
- **`handoff`** (ClickUp only). Intended for ClickUp tasks that a task writer outside Groundnote created for commitments: the writer reads `GET /v1/open?handoff=pending` and reports each task with `POST /v1/handoff/report`. ClickUp can send status and due-date changes of tasks of one list to a webhook of Groundnote. Today the webhook is only verified and logged; see the warning.

A scope has at most one `link` connector per system and at most one `handoff` connector.

> [!WARNING]
> Groundnote does not create tasks yet, and a status change of a reported task is logged but does not change the commitment. A reported task is stored under the connector `report:clickup`, while the webhook looks only for tasks of the connector's own ID. `status_map` is read by the schema but has no effect today.

## Prerequisites

- A scope. `<scope>` below is the `name` of an entry in `scopes` of `groundnote.json`.
- For `link` with ClickUp: the workspace ID. For HubSpot: the portal (account) ID, the number in HubSpot URLs. `<workspace>` and `<portal>` below mean these.
- Optional `mcp` hint: the name of the MCP server your agents use for that system, the tool that reads a record, and the name of the tool argument that takes the record reference. Groundnote does not check these names.
- For `handoff`: a ClickUp personal token, the list ID, the space ID, the exact list name, and a custom field ID for the key. These are required by the schema. `<team_id>` below is the ClickUp Workspace ID.
- For status feedback: `public_url` reachable from ClickUp over HTTPS. ClickUp creates the webhook secret; you do not choose it.

## Steps

### Link connectors

1. Add them to `connectors` in `groundnote.json`:

   ```json
   {
     "connectors": [
       { "id": "acme-clickup", "kind": "link", "system": "clickup", "scope": "acme", "workspace": "0000001" },
       {
         "id": "acme-hubspot", "kind": "link", "system": "hubspot", "scope": "acme", "portal": "0000002",
         "mcp": { "server": "hubspot", "tool": "get_record", "ref_arg": "ref" }
       }
     ]
   }
   ```

   `mcp` is optional (default `null`). With it, the live hint names the tool and passes the record reference in the argument `ref_arg`.

2. No secret is needed. Restart and check:

   ```sh
   docker restart groundnote
   docker exec groundnote groundnote doctor
   ```

### Handoff connector

1. Add the connector:

   ```json
   {
     "connectors": [
       {
         "id": "acme-tasks",
         "kind": "handoff",
         "system": "clickup",
         "scope": "acme",
         "list": "0000003",
         "space": "0000004",
         "list_name": "Tasks",
         "key_field": "00000000-0000-0000-0000-000000000005",
         "token_env": "GROUNDNOTE_CONNECTOR_CLICKUP_ACME",
         "fields": { "debtor": "00000000-0000-0000-0000-000000000006" },
         "assignees": { "entity/acme-e0001": "1234567" },
         "status_feedback": true,
         "status_map": { "complete": "done" },
         "webhook_secret_env": "GROUNDNOTE_CONNECTOR_CLICKUP_ACME_HOOK"
       }
     ]
   }
   ```

   `fields` maps `debtor` and `ref` to custom field IDs. `assignees` maps an entity to a ClickUp user ID. `status_map` maps a ClickUp status name to `open`, `done` or `dropped`; it has no effect yet (see the warning). `status_feedback` defaults to `true` and then requires `webhook_secret_env`.

2. Create the ClickUp webhook through the ClickUp API. ClickUp has no screen for this. `<token>` is the ClickUp personal token from Prerequisites, `<team_id>` the Workspace ID:

   ```sh
   curl -s -X POST "https://api.clickup.com/api/v2/team/<team_id>/webhook" \
     -H "Authorization: <token>" -H "Content-Type: application/json" \
     -d '{"endpoint": "<public_url>/v1/events/clickup/acme-tasks", "events": ["taskStatusUpdated", "taskDueDateUpdated"], "list_id": "<list>"}'
   ```

   The last part of the endpoint is the connector ID. `<list>` is the list ID from the connector config. Without `list_id` ClickUp reports events of the whole workspace, and every proven delivery spends the connector's `limits.events_per_minute`. The answer holds `webhook.secret`. That value is the webhook secret. Groundnote checks it with the header `X-Signature` (hex HMAC-SHA256 of the body).

3. Set the token and the secret from step 2, then recreate the container (Docker, quick-start options plus the variables):

   ```sh
   docker stop groundnote && docker rm groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_CONNECTOR_CLICKUP_ACME=<ClickUp personal token>
   #   -e GROUNDNOTE_CONNECTOR_CLICKUP_ACME_HOOK=<webhook.secret from step 2>
   docker exec groundnote groundnote doctor
   ```

   The start refuses a secret shorter than 16 characters. ClickUp's secrets are longer.

> [!NOTE]
> The configuration file is mounted as a single file. If your editor replaces it instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

Link connectors have no runner and no `doctor` line of their own. A start with a valid configuration prints no connector message. `doctor` shows only its generic lines, for example a `config-file` line that must not read `FAIL`. A ClickUp event that passes the signature is answered `204`. An event whose task can be read in the configured list is logged as `clickup-event` with the connector ID, whether or not the task was reported; any other signed event gets `204` without a log line.

## Check

```sh
docker exec groundnote groundnote doctor
```

No `FAIL` line, in particular `config-file`. For a link connector, ask an agent about an entity that carries a ClickUp or HubSpot identifier and look for the `live` hint in the answer. For status feedback, change the status of any task in the configured list and look for the log line `clickup-event`. The commitment does not change (see the warning).

## Roll back

1. Remove the connector objects from `connectors`; remove the two `GROUNDNOTE_CONNECTOR_CLICKUP_ACME*` variables.
2. Delete the ClickUp webhook.
3. `docker stop groundnote && docker rm groundnote`, then run your `docker run` command again without the removed variables.

Identifiers already attached to entities stay. Tasks in ClickUp stay; Groundnote never closes or changes a task.

## Error patterns

| Symptom | Cause | Fix |
|---|---|---|
| Start refused: `connector-secret-missing` | Token or webhook secret variable unset | Set it |
| Start refused: `connector-secret-too-short` | The variable is shorter than 16 characters, so it is not the `webhook.secret` ClickUp returned | Copy the value of `webhook.secret` unchanged |
| `config-invalid`: `connector-webhook-secret-missing` | `status_feedback` is on without `webhook_secret_env` | Add it or set `status_feedback` to `false` |
| `config-invalid`: `connector-link-duplicate` | Two links for the same system and scope | Keep one |
| `config-invalid`: `connector-handoff-duplicate` | Two handoff targets for a scope | Keep one |
| `config-invalid`: `connector-scope-unknown`, `connector-id-duplicate` | Unknown scope or reused ID | Fix |
| `config-invalid` on `token_env` | Variable name does not start with `GROUNDNOTE_CONNECTOR_` | Rename it |
| ClickUp webhook shows `404` | Connector ID unknown, `status_feedback` off, or secret unset or too short | Check ID, setting and variable |
| ClickUp webhook shows `401` | Wrong secret or malformed `X-Signature` | Set the variable to `webhook.secret` of this webhook |
| A record link is not recognised | HubSpot link of another portal, or ClickUp URL not of the form `https://app.clickup.com/t/<id>` | Use the plain reference (`deal:123`, task ID) |

Background: [feeders and memory](../../memory.md) (sections 7 and 8), [output package](../../memory/output.md). ClickUp API reference "Create Webhook" (`POST /v2/team/{team_id}/webhook`, request `endpoint` and `events`, response `webhook.secret`), developer.clickup.com, retrieved 2026-11-09.
