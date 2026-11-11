# Connect an MCP client

Groundnote speaks MCP over Streamable HTTP at `/mcp`. A client needs the URL and a way to log in.
What the assistant may then do is in [Guide for agents](../agents.md).

## Prerequisites

- A running instance: [Quickstart](quickstart.md) (local, bearer token) or
  [Install with Docker](install-docker.md) / [Install without Docker](install-bare-metal.md) (production, Cloudflare Access).
- A grant for whoever connects, with the right scope and rights (`groundnote grants add …`). A person signs in
  with their own `person` grant; an assistant working for that person needs `read,propose`. A program that reads
  on its own, without a person who signs in, needs an **agent grant** ([below](#a-program-of-its-own-agent-grant)).
  A service grant (`--kind service`) never works on `/mcp`: it is for the HTTP API `/v1/*` only, and its token or
  service token on `/mcp` answers `401 unauthorized`. Without a grant every MCP call answers `unauthorized`. The
  `decide` right belongs to the person who approves, and no MCP tool can approve anything.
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

### A program of its own: agent grant

A program that reads without a person who signs in (a nightly report, a support bot) gets an **agent grant**: its
own identity on `/mcp`, only the right `read`, an expiry of 1 to 90 days, and only the twelve read tools and the
prompt `prepare_reply` ([Guide for agents](../agents.md#agent-grants)). It works only on `/mcp`. How the program
logs in depends on the mode: behind Cloudflare Access with a Cloudflare service token, without Access with a
`gna_` bearer token. Each mode accepts only its own way.

#### Behind Cloudflare Access (`cloudflare-access`)

1. **Create a service token in Cloudflare.** In Zero Trust open Access, Service credentials, Service Tokens, and
   create one, for example `groundnote-report`. Cloudflare shows the **Client ID** (ending in `.access`) and the
   **Client Secret** once. Keep both in your password manager. To use them in a shell, read them in without echo
   and without an entry in the shell history (paste, then Enter; the shell shows nothing):

   ```sh
   read -r CF_ACCESS_CLIENT_ID
   read -rs CF_ACCESS_CLIENT_SECRET
   ```

2. **Admit exactly this token on `/mcp`.** Open the Access application in front of `/mcp` (or the agent
   application whose audience is `access.aud_mcp_agent`) and add a policy with the action **Service Auth** that
   includes only this service token.

   > [!WARNING]
   > Groundnote tells a service token by its `common_name`, and a `common_name` from a client certificate (mTLS)
   > looks the same. Put no mTLS rule and no other rule that yields a `common_name` on this application.

3. **Create the agent grant** with the Client ID as common name.

   ```sh
   docker exec groundnote groundnote grants add --kind agent --scope sales --expires-in 30 \
     --access-common-name 0123456789abcdef0123456789abcdef.access --label "nightly report"
   ```

   Expected output, on the error stream, and nothing on standard output:

   ```
   created grant agent:2, expires 2026-12-11T09:00:00.000Z
   ```

4. **Configure the client.** It sends both headers on every request; Access turns them into the
   `Cf-Access-Jwt-Assertion` that Groundnote checks. In Claude Code the headers come from a `headersHelper`, a
   command Claude Code runs when it connects, so neither the command line nor Claude Code's configuration holds
   the secret. Write both values once to a file only you can read, outside any project folder (`printf` is built
   into the shell, so the values stand in no command line), and point the helper at it:

   ```sh
   ( umask 077
     mkdir -p ~/.config/groundnote-agent
     printf '{"CF-Access-Client-Id":"%s","CF-Access-Client-Secret":"%s"}\n' \
       "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" > ~/.config/groundnote-agent/access-headers.json )
   claude mcp add-json --scope user groundnote "{\"type\":\"http\",\"url\":\"https://groundnote.example.org/mcp\",\"headersHelper\":\"cat $HOME/.config/groundnote-agent/access-headers.json\"}"
   ```

   The parentheses keep `umask 077` to these lines, so your shell creates its other files as before. Add the server
   with `--scope user`: in the default scope (local), Claude Code runs a `headersHelper` only after you have trusted
   the folder, and a run without that trust, such as `claude -p` in a new folder, connects without the headers. `claude mcp get groundnote` shows the server as connected; any other
   status means the headers did not reach Groundnote (see the check below).

   In Cursor or VS Code put the same two entries under `headers` instead of `Authorization`, never as literal
   values. Cursor reads them from the environment it starts in, so export the two variables from step 1 and start
   Cursor from that shell:

   ```sh
   export CF_ACCESS_CLIENT_ID CF_ACCESS_CLIENT_SECRET
   cursor .   # the shell command of Cursor; starting it from the Dock does not pass the variables
   ```

   and in its configuration:

   ```json
   "headers": {
     "CF-Access-Client-Id": "${env:CF_ACCESS_CLIENT_ID}",
     "CF-Access-Client-Secret": "${env:CF_ACCESS_CLIENT_SECRET}"
   }
   ```

   VS Code asks for both once and stores them; the secret is a password input:

   ```json
   "inputs": [
     { "type": "promptString", "id": "cf-client-id", "description": "Cloudflare service token Client ID" },
     { "type": "promptString", "id": "cf-client-secret", "description": "Cloudflare service token Client Secret", "password": true }
   ],
   ```

   and under the server `"headers": { "CF-Access-Client-Id": "${input:cf-client-id}", "CF-Access-Client-Secret": "${input:cf-client-secret}" }`.

**Check.** Call `scopes` over MCP with the two headers. They go to curl on standard input (`-H @-`), so the secret
never stands in a command line that `ps` shows (`printf` is built into the shell):

```sh
printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" |
  curl -s https://groundnote.example.org/mcp -H @- \
    -H "content-type: application/json" -H "accept: application/json, text/event-stream" \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"scopes","arguments":{}}}'
```

The answer is a JSON-RPC `result` that names `"scope":"sales"`. `docker exec groundnote groundnote grants list`
shows the grant:

```
active   agent:2 access-agent 0123456789abcdef0123456789abcdef.access scopes=sales rights=read "nightly report" since 2026-11-11T09:00:00.000Z expires 2026-12-11T09:00:00.000Z
```

A `401 unauthorized` means no active agent grant for this Client ID: a service token whose common name has only a
service grant is refused on `/mcp`. A `403` page from Cloudflare means the policy of step 2 does not admit the
token.

**Renew** before `expires`, which `groundnote doctor` names 7 days ahead (`agent-grants`): create a new service
token, add exactly this new token to the Service Auth policy of step 2 (next to the old one), `grants add` a new
agent grant for its Client ID and write its values to `access-headers.json` as in step 4. Then `groundnote grants disable agent:2`, remove the old
token from the policy and delete it in Cloudflare. Never widen the policy to **Any Access Service Token** for the
switch: that admits every service token of the account, not only this program's.

**Roll back:** `docker exec groundnote groundnote grants disable agent:2` (the next request answers `401`), then
delete the service token in Cloudflare, delete `~/.config/groundnote-agent/access-headers.json` and remove the server
from the client (`claude mcp remove groundnote`).

#### Without Access (`dev-token`)

Only for a local instance. Never publish the port of a `dev-token` instance on a public interface.

1. **Create the agent grant.** Without `--access-common-name` the new `gna_` token goes to standard output once.
   Save it to a file only you can read, outside any project folder, so that no commit or sync picks it up:

   ```sh
   ( umask 077
     mkdir -p ~/.config/groundnote-agent
     docker exec groundnote groundnote grants add --kind agent --scope sales --expires-in 30 \
       --label "support bot" > ~/.config/groundnote-agent/agent.token )
   ```

   Expected output, on the error stream:

   ```
   created grant agent:1, expires 2026-12-11T09:00:00.000Z
   ```

   `agent.token` holds one line, `gna_` followed by 43 characters, and has mode `0600`. Groundnote stores only its
   SHA-256 hash.

2. **Configure the client** with the token as bearer. In Claude Code a `headersHelper` reads it when it connects,
   so neither the command line nor Claude Code's configuration holds the token:

   ```sh
   ( umask 077
     printf '{"Authorization":"Bearer %s"}\n' "$(cat ~/.config/groundnote-agent/agent.token)" \
       > ~/.config/groundnote-agent/bearer-headers.json )
   claude mcp add-json --scope user groundnote "{\"type\":\"http\",\"url\":\"http://127.0.0.1:8794/mcp\",\"headersHelper\":\"cat $HOME/.config/groundnote-agent/bearer-headers.json\"}"
   ```

   As behind Access, `--scope user` lets the helper run without a trusted folder, and `claude mcp get groundnote`
   shows the server as connected.

**Check.** Call `scopes` over MCP. The header goes to curl on standard input (`-H @-`), so the token never stands
in a command line that `ps` shows:

```sh
printf 'Authorization: Bearer %s\n' "$(cat ~/.config/groundnote-agent/agent.token)" |
  curl -s http://127.0.0.1:8794/mcp -H @- \
    -H "content-type: application/json" -H "accept: application/json, text/event-stream" \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"scopes","arguments":{}}}'
```

The answer names `"scope":"sales"`. `grants list` shows the grant by fingerprint, never by token:

```
active   agent:1 agent-bearer sha256:3f2a9c0b1d4e scopes=sales rights=read "support bot" since 2026-11-11T09:00:00.000Z expires 2026-12-11T09:00:00.000Z
```

A `gna_` token works only in `dev-token` mode and only on `/mcp`. If you later switch to `cloudflare-access`,
`/mcp` reads no bearer at all and `grants add` without `--access-common-name` answers
`agent-bearer-needs-dev-token`; `groundnote doctor` names every `agent-bearer` grant left over (`agent-grants`).

**Renew** before `expires`, which `groundnote doctor` names 7 days ahead (`agent-grants`): create a new grant with
the same redirection as in step 1 (it overwrites `agent.token` with the new token), then write `bearer-headers.json`
again as in step 2, so that the client sends the new token from its next connection on. Then lock the old grant
with `docker exec groundnote groundnote grants disable agent:1`; the new one has its own id (`created grant agent:3,
…`).

**Roll back:** `docker exec groundnote groundnote grants disable agent:1`, delete
`~/.config/groundnote-agent/agent.token` and `~/.config/groundnote-agent/bearer-headers.json`, and remove the server
from the client (`claude mcp remove groundnote`).

## Expected output

`claude mcp list` shows `groundnote` as connected. The client lists the Groundnote tools (for example
`scopes`, `search_rules`, `propose_rule`) and prompts such as `prepare_reply`.

## Check

1. Ask the assistant: "Which Groundnote scopes can you use?" It calls `scopes` and names your scope.
2. Ask it to file a rule from a short text, then open `https://<your host>/approval` (locally
   `http://127.0.0.1:8794/approval`) and confirm it as the approving person.
3. Ask a question the rule answers. `search_rules` returns the rule with quote, source and date.

If a call answers `unauthorized`, no active grant matches the login or token (for an agent grant also: it has
expired). If it answers `scope-not-allowed`, the grant lacks the scope; `channel-not-allowed`, the grant lacks the
right (a `propose`-only grant cannot read).

## Roll back

- Claude Code: `claude mcp remove groundnote`.
- Desktop and web: remove the connector in Settings.
- Cut off a grant on the server: `groundnote grants list`, then `groundnote grants disable <grant-id>`
  (`<grant-id>` is the id column of the list, for example `person:3` or `agent:2`).
