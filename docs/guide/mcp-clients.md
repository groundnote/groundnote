# Connect an MCP client

Groundnote speaks MCP over Streamable HTTP at `/mcp`. A client needs the URL and a way to log in.
What the assistant may then do is in [Guide for agents](../agents.md).

## Prerequisites

- A running instance: [Quickstart](quickstart.md) (local, bearer token) or
  [Install with Docker](install-docker.md) / [Install without Docker](install-bare-metal.md) (production, Cloudflare Access).
- A grant for the person or the service that connects, with the right scope and rights
  (`groundnote grants add …`). Without a grant every MCP call answers `unauthorized`. The rights are
  `read`, `propose` and `decide`; an assistant needs `read,propose`. The `decide` right belongs to the
  person who approves, and no MCP tool can approve anything.
- The URL: `http://127.0.0.1:8794/mcp` for the local quickstart, `https://<your host>/mcp` in production,
  where `<your host>` is the `public_url` host from `groundnote.json`, for example `groundnote.example.org`.

> [!WARNING]
> Keep tokens out of files you commit. Never publish the port of a dev-token instance on a public interface.

## Steps

### Claude Code

1. Add the server. `$GN_MCP_TOKEN` is the bearer token from the quickstart (`GROUNDNOTE_DEV_MCP_TOKEN`).

   ```sh
   claude mcp add --transport http groundnote http://127.0.0.1:8794/mcp \
     --header "Authorization: Bearer $GN_MCP_TOKEN"
   ```

2. For a production instance with a service token, create it on the server and use it the same way. The
   token is printed once.

   ```sh
   docker exec groundnote groundnote grants add --kind service --scope sales --rights read,propose
   ```

   ```sh
   claude mcp add --transport http groundnote https://groundnote.example.org/mcp \
     --header "Authorization: Bearer <token printed by grants add>"
   ```

   > [!NOTE]
   > Behind Cloudflare Access a bearer token only passes if the Access application accepts it. Whether
   > your policy allows service tokens is your Cloudflare configuration; see
   > [configuration reference](configuration-reference.md). The Access `common name` of a Cloudflare service
   > token can be named in `grants add --kind service --access-common-name <cn>`.

### Claude Desktop and claude.ai (custom connector)

1. Open Settings, Connectors, add a custom connector.
2. Enter `https://<your host>/mcp`. These clients need an address they can reach over HTTPS, so the
   local URL does not work.
3. Log in through Cloudflare Access when asked. This relies on **Managed OAuth** being enabled on the MCP
   application ([Install with Docker](install-docker.md) step 2). Groundnote serves
   `/.well-known/oauth-protected-resource` so the client finds the login.
4. The person who logs in needs a `person` grant for their email address.

### Cursor

Put this in `.cursor/mcp.json` (one project) or `~/.cursor/mcp.json` (all projects). Cursor reads the
token from the environment variable `GN_MCP_TOKEN`.

```json
{
  "mcpServers": {
    "groundnote": {
      "url": "http://127.0.0.1:8794/mcp",
      "headers": { "Authorization": "Bearer ${env:GN_MCP_TOKEN}" }
    }
  }
}
```

### VS Code

Put this in `.vscode/mcp.json`. VS Code asks for the token once and stores it.

```json
{
  "inputs": [
    { "type": "promptString", "id": "groundnote-token", "description": "Groundnote MCP token", "password": true }
  ],
  "servers": {
    "groundnote": {
      "type": "http",
      "url": "http://127.0.0.1:8794/mcp",
      "headers": { "Authorization": "Bearer ${input:groundnote-token}" }
    }
  }
}
```

### Other clients

Any client that supports Streamable HTTP and a custom `Authorization` header works the same way:
URL `…/mcp`, header `Authorization: Bearer <token>`. Clients that only speak stdio are not supported.
(The server has no stdio mode in `src/main.ts`; this follows from the code, not from a test with such a client.)

## Expected output

`claude mcp list` shows `groundnote` as connected. The client lists the Groundnote tools (for example
`scopes`, `search_rules`, `propose_rule`) and prompts such as `prepare_reply`.

## Check

1. Ask the assistant: "Which Groundnote scopes can you use?" It calls `scopes` and names your scope.
2. Ask it to file a rule from a short text, then open `https://<your host>/approval` (locally
   `http://127.0.0.1:8794/approval`) and confirm it as the approving person.
3. Ask a question the rule answers. `search_rules` returns the rule with quote, source and date.

If a call answers `unauthorized`, the token is right but the grant is missing or lacks the scope. If it
answers `channel-not-allowed`, the grant lacks the right (a `propose`-only grant cannot read).

## Roll back

- Claude Code: `claude mcp remove groundnote`.
- Desktop and web: remove the connector in Settings.
- Cut off a service token on the server: `groundnote grants list`, then `groundnote grants disable <grant-id>`
  (`<grant-id>` is the id column of the list, for example `service:3`).
