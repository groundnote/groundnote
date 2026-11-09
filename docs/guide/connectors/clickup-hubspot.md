# Connect ClickUp and HubSpot

## What it does

Two kinds of connector, both configured under `connectors`:

- **`link`** (ClickUp, HubSpot). Recognises a foreign record as an identifier of an entity and gives agents a link to the live record. Groundnote never calls the system when answering. An answer touching such an entity carries a `live` hint (URL and, if configured, an MCP tool), and the agent fetches the current state with its own rights.
  - ClickUp: a task, written as the bare ID (5 to 15 lower-case letters and digits) or as `https://app.clickup.com/t/<id>`.
  - HubSpot: a record, written as `contact:<n>`, `company:<n>`, `deal:<n>` or `ticket:<n>`, or as a record link of the configured portal. A link from another portal is not accepted.
- **`handoff`** (ClickUp only). Describes a ClickUp list that receives confirmed commitments as tasks, and receives status feedback by webhook.

A scope has at most one `link` connector per system and at most one `handoff` connector.

> [!WARNING]
> In the current code the service has an event route for ClickUp status feedback and an endpoint `POST /v1/handoff/report` for an external task writer. Nothing in the running service calls the step that creates ClickUp tasks (`HandoffService.handoff` is only called from tests). Configuring `handoff` therefore enables status feedback for tasks that were created and reported elsewhere, not automatic task creation. Verify this before you rely on it.

## Prerequisites

- A scope. `<scope>` below is the `name` of an entry in `scopes` of `groundnote.json`.
- For `link` with ClickUp: the workspace ID. For HubSpot: the portal (account) ID, the number in HubSpot URLs. `<workspace>` and `<portal>` below mean these.
- Optional `mcp` hint: the name of the MCP server your agents use for that system, the tool that reads a record, and the name of the tool argument that takes the record reference. Groundnote does not check these names.
- For `handoff`: a ClickUp personal token (it sees the whole workspace), the list ID, the space ID, the exact list name, and a custom field on the list that holds a unique key. Create that field once in the ClickUp interface; the API cannot. `<list>`, `<space>` and `<key-field>` below are the IDs from ClickUp.
- For status feedback: `public_url` reachable from ClickUp, and a webhook secret of at least 16 characters.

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

   `fields` maps `debtor` and `ref` to custom field IDs. `assignees` maps an entity to a ClickUp user ID. `status_map` maps a ClickUp status name to `open`, `done` or `dropped`; an unmapped status changes nothing. `status_feedback` defaults to `true` and then requires `webhook_secret_env`.

2. In ClickUp create a webhook for the events `taskStatusUpdated` and `taskDueDateUpdated` with the endpoint `<public_url>/v1/events/clickup/acme-tasks` (the last part is the connector ID). Groundnote checks the header `X-Signature` (hex HMAC-SHA256 of the body with the secret). Where ClickUp shows the secret is not covered by this repository; use ClickUp's webhook documentation.

3. Set token and secret, recreate the container (Docker, quick-start options plus the variables):

   ```sh
   docker rm -f groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_CONNECTOR_CLICKUP_ACME=<ClickUp personal token>
   #   -e GROUNDNOTE_CONNECTOR_CLICKUP_ACME_HOOK=<webhook secret, 16 characters or more>
   docker exec groundnote groundnote doctor
   ```

> [!NOTE]
> The configuration file is mounted as a single file. If your editor replaces it instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

Link connectors have no runner and no `doctor` line of their own. A start with a valid configuration prints no connector message. `doctor` shows only its generic lines, for example a `config-file` line that must not read `FAIL`. A ClickUp event that passes the signature is answered `204` and logged as `clickup-event` with the connector ID.

## Check

```sh
docker exec groundnote groundnote doctor
```

No `FAIL` line, in particular `config-file`. For a link connector, ask an agent about an entity that carries a ClickUp or HubSpot identifier and look for the `live` hint in the answer. For status feedback, change the status of a handed-off task in ClickUp and look for the log line `clickup-event`.

## Roll back

1. Remove the connector objects from `connectors`; remove the two `GROUNDNOTE_CONNECTOR_CLICKUP_ACME*` variables.
2. Delete the ClickUp webhook.
3. `docker restart groundnote` (recreate if variables were removed).

Identifiers already attached to entities stay. Tasks already created in ClickUp stay; Groundnote never closes or changes a task. The ledger `outbound_log` keeps what was handed off.

## Error patterns

| Symptom | Cause | Fix |
|---|---|---|
| Start refused: `connector-secret-missing` | Token or webhook secret variable unset | Set it |
| Start refused: `connector-secret-too-short` | ClickUp webhook secret under 16 characters | Use a longer secret |
| `config-invalid`: `connector-webhook-secret-missing` | `status_feedback` is on without `webhook_secret_env` | Add it or set `status_feedback` to `false` |
| `config-invalid`: `connector-link-duplicate` | Two links for the same system and scope | Keep one |
| `config-invalid`: `connector-handoff-duplicate` | Two handoff targets for a scope | Keep one |
| `config-invalid`: `connector-scope-unknown`, `connector-id-duplicate` | Unknown scope or reused ID | Fix |
| `config-invalid` on `token_env` | Variable name does not start with `GROUNDNOTE_CONNECTOR_` | Rename it |
| ClickUp webhook shows `404` | Connector ID unknown, `status_feedback` off, or secret unset or too short | Check ID, setting and variable |
| ClickUp webhook shows `401` | Wrong secret or malformed `X-Signature` | Set the secret ClickUp signs with |
| Handoff write stops with `list-lock` | The list's ID, name or space differs from the configuration (list renamed or moved) | Fix `list_name`, `space` or `list` |
| Handoff error `http` with status 401 | ClickUp refused the token | New token |
| A record link is not recognised | HubSpot link of another portal, or ClickUp URL not of the form `https://app.clickup.com/t/<id>` | Use the plain reference (`deal:123`, task ID) |

Background: [feeders and memory](../../memory.md) (sections 7 and 8), [output package](../../memory/output.md).
