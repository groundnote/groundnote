# Configuration

Every key of `groundnote.json` with its type, default and limits is listed in the
[configuration reference](guide/configuration-reference.md), generated from the schema.

Groundnote is configured by one JSON file without secrets and by environment variables for
everything secret.

Groundnote reads `groundnote.json` (path from `GROUNDNOTE_CONFIG`, default `./groundnote.json`).
The file contains no secrets. It is validated at start; invalid configuration refuses to start.

```json
{
  "instance": "my-company",
  "zone": "Europe/Berlin",
  "public_url": "https://groundnote.example.org",
  "scopes": [
    { "name": "sales", "providers_allowed": [] }
  ],
  "access": {
    "team_domain": "https://my-team.cloudflareaccess.com",
    "aud_mcp": "<audience tag of the MCP application>",
    "aud_approval": "<audience tag of the approval application>",
    "aud_api": "<audience tag of the API application>"
  },
  "search": {
    "synonyms": [["hook", "bracket", "hanger"]],
    "languages": ["de", "en"],
    "min_coverage": 0,
    "semantic": { "enabled": false },
    "reranker": { "enabled": false },
    "passage_check": { "heads": 3, "timeout_ms": 1000 }
  },
  "recheck_after_days": 180,
  "approval": {
    "mode": "classified",
    "scopes": { "sales": { "mode": "classified", "internal_participants": ["anna@example.org"] } }
  },
  "feeders": [
    { "id": "jamie-main", "kind": "jamie", "key_scope": "me",
      "routes": [{ "tag": "sales", "scope": "sales" }] },
    { "id": "graph-main", "kind": "graph",
      "tenant_id": "00000000-0000-4000-8000-000000000000",
      "client_id": "00000000-0000-4000-8000-000000000001",
      "mailboxes": [{ "address": "sales@example.org", "scope": "sales",
                      "folders": ["inbox", "sentitems"], "chats": false }] }
  ],
  "backup": {
    "kind": "litestream",
    "target": "https://<account-id>.r2.cloudflarestorage.com/<bucket>",
    "prefix": "groundnote-prod",
    "deadman_url": "https://<your dead-man switch ping URL>",
    "retention_days": 30
  },
  "at_rest": { "kind": "volume" }
}
```

`at_rest` is required: put the data directory on an encrypted volume, then state it with
`{"kind": "volume"}`, optionally with `attested_at` where `groundnote doctor` cannot see the volume
([security/data-at-rest.md](security/data-at-rest.md)). Any other kind, such as `sqlcipher`, fails the start.

`keys.rotation_days` (30 to 3650, default 365) is the age from which `groundnote doctor` fails a current
backup key (`scope-keys`). Create the keys with `groundnote key create` after `scope create`
([backup.md](backup.md)).

`search.semantic` (`{enabled, model: "granite-embedding-311m-multilingual-r2" (default) | "granite-embedding-97m-multilingual-r2", model_dir}`; `bge-m3` and `qwen3-embedding-0.6b` are refused, D443) switches on
stage b for every scope whose `providers_allowed` names `local`; fetch the model once with
`groundnote model fetch` and check it with `groundnote doctor`. `search.reranker` (`{enabled,
monthly_cap_usd, monthly_cap_usd_per_grant, monthly_cap_usd_agents, timeout_ms, threshold, threshold_proactive}`) switches on stage c for scopes with `reranker: true`
and `typesafe` allowed; a search over several scopes reranks only when every one of them allows it. `search_order: "pool"` in a scope entry (default `"reranker"`) keeps the order stages a and b gave that scope's heads: stage c still runs there with the same request, thresholds and coverage verdict and drops the same heads, so `coverage` and the proactive decision stay as with `"reranker"`, which puts every head c scored before every proposal ([search/stages-b-c.md](search/stages-b-c.md) §17). Roll out the image before a configuration with `search_order`: the scope schema is strict, so an older image refuses the key and does not start. `monthly_cap_usd_agents` (default 1) caps all agent grants together, so agents cannot use up the month's stage c for persons (D435). Keys and defaults: [search/stages-b-c.md](search/stages-b-c.md) §8.
`accept_mcp_sources` (default `false`) in a scope entry lets the MCP tool `source_store` write mail and chat sources into
that scope, for person grants with `propose` ([agents.md](agents.md) §2, [architecture.md](architecture.md) §9). Without
it the tool answers `source-store-off` and stores nothing; `POST /v1/sources`, `source_known` and search do not read it.
An injected mail can ask the agent to store into another scope of the same grant, so open only the scopes a connector
import should reach:

```json
"scopes": [
  { "name": "sales", "providers_allowed": ["local"], "accept_mcp_sources": true },
  { "name": "board", "providers_allowed": [] }
]
```

`search.passage_check` (`{heads, timeout_ms}`) is the check before quoting (D408): a search over MCP or the API asks
Notion for the edit time of its first `heads` passage heads (0 to 10, default 3, `0` = off) within `timeout_ms` (200 to
5000, default 1000), with the token of each head's own ingest connector. A head beyond `heads` stays `unchecked`
(`beyond-limit`); a search serving a message is never checked, nor the search of an agent grant (`off`, D433).

The `scopes` list is what *may* exist. A scope file is only created by
`groundnote scope create <name>`. `recheck_after_days` (30 to 730) controls when a rule is shown
with "still valid?". `approval.mode` is `autonomous`, `classified` (the project default shown
here) or `manual`; without the `approval` block every scope runs `manual`, and the mandatory
exceptions are never configurable ([approval-modes.md](approval-modes.md) §3). Modes A and B also adopt entities and links ([structure-adoption.md](structure-adoption.md)): `approval.max_auto_structure_per_day` (default 200) bounds that per scope and day, `approval.max_auto_structure_per_grant_per_day` (default 50) per grant in a scope and day, and a move of more than `approval.subtree_max_nodes` entities (default 25, also without the block) waits as a request for a person. `approval.proposal_ttl_days` (default 14, 1–365, `null`: never) lets a proposal nobody touched for that many days expire from the queues; without an `approval` block nothing expires ([approval-modes.md](approval-modes.md) §2, D393). The `access` block is only used in `cloudflare-access` mode. `backup.kind` is `litestream` (needs `target`, `prefix`, `deadman_url`, `retention_days`) or
`copy` (needs `directory`, `deadman_url`, `retention_days`); see [backup.md](backup.md). `retention_days` is your restic or Litestream retention: approval pages name it as the erasure deadline, so it has no default. `max_plain_bytes` (default 1 GiB) bounds one file of a backup or export. With `litestream`, `bucket_encryption_attested_at` is the day you last checked the bucket's encryption, which Groundnote cannot see. Unknown keys
fail the start. The file in the example must match your auth mode: `access` is required in
`cloudflare-access` mode, together with an `https` `public_url`.

`connected_externally` (default `[]`) in a scope entry lists the channels that scope reads through something outside
Groundnote: a connector of the client, an MCP server of your own, a script that stores over `POST /v1/sources`. Values
are those of `not_connected`: `jamie`, `outlook`, `teams`, `gmail`, `proton`, `notion`, `clickup`. A declared channel no
longer appears in `not_connected` of that scope, in `search_rules`, `entity_knowledge`, `timeline`, `open_items` and
`POST /v1/search` alike; a search over several scopes still names it while one of them neither declares nor reads it.
The key only changes what the answers show: it grants no right, opens no write path and is read by no check of
`src/auth/` or of an MCP tool. Declare only what really reaches the scope, since an agent takes a channel missing from
`not_connected` as read:

```json
"scopes": [
  { "name": "sales", "providers_allowed": ["local"], "connected_externally": ["outlook"] }
]
```

| Variable | Meaning |
|---|---|
| `GROUNDNOTE_AUTH_MODE` | `cloudflare-access` or `dev-token`. No default: without it the server refuses to start. |
| `GROUNDNOTE_CONFIG` | Path to `groundnote.json` (default `./groundnote.json`). |
| `GROUNDNOTE_DATA_DIR` | Data directory (default `./data`). Created `0700`; SQLite files are created `0600`. The server refuses to start (`data-dir-permissions`) if the directory, `scopes/` or any SQLite file in them is group- or world-accessible; fix with `chmod 700` on directories, `chmod 600` on files. Holds the ops socket `ops.sock`. With a bind mount instead of a named volume, the host directory must be owned by uid 10001 and have mode `0700`. |
| `GROUNDNOTE_KEY_DIR` | Absolute path of the age identities for backups and exports (`instance/<key-id>.key`, `scopes/<scope>/<key-id>.key`; directories `0700` or `0500`, files `0600` or `0400`). Must lie outside the data directory, `backup.directory` and `backup.export_directory` (`key-dir-invalid`). Without it the service starts and reads work, but backup runs, probes, verifies and exports fail with `key-missing`, and no dead-man ping is sent. The service only reads it. |
| `GROUNDNOTE_REQUIRE_MOUNTED_DIRS` | `1` (set by the container image; default off): `backup.directory`, `backup.export_directory` and `GROUNDNOTE_KEY_DIR` must not lie on the same device as `/`. A key folder without a mount refuses the start (`key-dir-invalid`), a backup or export folder refuses the run (`backup-directory-invalid`, `export-directory-invalid`), and an export folder without a mount keeps a purge `pending` ([redaction.md](redaction.md) 4.4). |
| `GROUNDNOTE_SESSION_SECRET` | Signs approval sessions and CSRF tokens. |
| `GROUNDNOTE_HOST`, `GROUNDNOTE_PORT` | Public listener (default `127.0.0.1`, `8794`). |
| `GROUNDNOTE_OPS_TOKEN` | Required, at least 32 characters. Bearer for the ops socket used by the `groundnote` CLI. `GROUNDNOTE_OPS_PORT` no longer exists; setting it refuses the start. |
| `GROUNDNOTE_DEV_MCP_TOKEN` | Dev-token mode: bearer for `/mcp`. At least 32 characters. |
| `GROUNDNOTE_DEV_APPROVAL_TOKEN` | Dev-token mode: password for the approval login. At least 32 characters, different from the MCP token. |
| `GROUNDNOTE_DEV_IDENTITY` | Dev-token mode: email of the single approving person. |
| `GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK` | Dev-token mode: allow a non-loopback bind (container use only). |
| `TYPESAFE_API_KEY` | Stage c only: required as soon as a scope can run the reranker (`search.reranker.enabled`, `reranker: true` and `typesafe` in its `providers_allowed`); otherwise the start is refused with `reranker-key-missing`. |
| `GROUNDNOTE_FEEDER_<ID>_API_KEY`, `_WEBHOOK_SECRET` | Jamie feeder, `<ID>` = its id upper-cased with `-` → `_`: the REST key and the webhook secret (≥ 16 characters). A configured feeder without them refuses the start. |
| `GROUNDNOTE_FEEDER_<ID>_CLIENT_SECRET`, `_CLIENT_STATE` | Graph feeder: the app's client secret and the `clientState` of its subscriptions (32–128 characters). A configured feeder without them refuses the start. |

The default bind is `127.0.0.1:8794`; any two secrets that are equal, or too short, refuse the start. Secrets come only from the environment, never from the
config file, and are never logged.

## The CLI

`groundnote help` lists every command; the full reference is [cli.md](cli.md). The api commands
use the caller's own credential (`GROUNDNOTE_URL` with `GROUNDNOTE_API_TOKEN`, or `cli.json` from
`groundnote config init`). The ops commands talk to the ops listener on the Unix socket `ops.sock`
in the data directory (mode `0600`, no TCP port) and read `GROUNDNOTE_DATA_DIR` and
`GROUNDNOTE_OPS_TOKEN`; they refuse to send the token to a socket that another user owns.
`groundnote doctor` checks the setup and names a remedy for each finding. In dev-token mode,
never publish the server port on a public interface.

## Production: Cloudflare Access

In production run Groundnote behind **Cloudflare Access** (`GROUNDNOTE_AUTH_MODE=cloudflare-access`)
with **Managed OAuth** enabled on the MCP application. Groundnote verifies the
`Cf-Access-Jwt-Assertion` header (RS256 against your team's JWKS, issuer and audience) and serves
`/.well-known/oauth-protected-resource` (RFC 9728) so clients can discover the login. Use three
Access applications with **separate audiences** for `/mcp`, `/approval` and the rest of `/v1/*`;
an MCP token is rejected on the approval routes. With feeders, set a **bypass** policy for `/v1/events/*`: a provider
cannot log in, and the service checks the signature or `clientState` itself ([feeders.md](feeders.md) §8). Dev-token mode with a bearer token is for local
tests only.

### A front end of your own (`access.delegate`)

People confirm statements on the approval page. If they already work in a front end of yours, `access.delegate` lets it
read the open asks and pass on the person's answer, and nothing else. Leave the block out if you have no such front end:
without it no proof is accepted.

```json
"access": {
  "team_domain": "https://my-team.cloudflareaccess.com",
  "aud_mcp": "<audience tag of the MCP application>",
  "aud_approval": "<audience tag of the approval application>",
  "aud_api": "<audience tag of the API application>",
  "delegate": {
    "aud": "groundnote",
    "keys": [{ "kty": "EC", "crv": "P-256", "x": "Z1_X7iD2D57gaOVkKrr8BnVG4fe1nLQicD3MTxjN0cM", "y": "kLdWTiUiYFw0Fcj5gLu3k_UqhVpfp31Ejvux3MnICYo" }],
    "scopes": ["sales"]
  }
}
```

- `aud`: the name a proof must carry, so a proof your front end signs for another service is refused here.
- `keys`: one or two **public** keys (JWK, EC P-256; `alg`, `use` and `kid` may stay in). The front end keeps the private
  key. A key with the private part `d`, on another curve or off the curve refuses the start; the message names no key
  value. To replace a key, add the new one as the second, switch the front end, then remove the old one.
- `scopes`: the scopes the front end may reach, each one of the top-level `scopes` and named once; any other name refuses the start.

For every request the front end signs one proof and sends it once in the header `x-groundnote-proof`:
`v2.<payload>.<signature>`, both parts in base64url without padding, the signature ECDSA P-256 with SHA-256 (r and s, 64
bytes) over the text `v2.<payload>`. The payload is JSON:

| Field | Value |
|---|---|
| `aud` | the `aud` configured above |
| `m`, `p` | method in upper case; path with query exactly as Groundnote receives it |
| `h` | SHA-256 of the body, base64url; without a body that of the empty body |
| `sub` | e-mail of the signed-in person |
| `iat`, `exp` | Unix seconds, at most 60 apart |
| `jti` | an id never used before, such as a UUID |

A proof counts once. The front end's clock may run at most 5 seconds ahead. Used proofs are kept in memory, at most 1000
at a time; while that is full, further proofs are refused. After a start Groundnote refuses proofs issued before it or
within the first 5 seconds after it, because a restart forgets the used ones.

`sub` must hold an active person grant with `decide` in the scope, and the scope must be in the grant and in
`delegate.scopes`. An address in `agent_emails` and the grants of agents and services are never accepted. A refused proof
or person always gets the same `401 unauthorized`; the reason is in the log (`access-denied`, channel `delegate`), without
proof, key or e-mail. Groundnote cannot see how the person signed in at the front end: **whoever controls the front end
or its private key can answer for every person with `decide` in these scopes.** The block works only in
`cloudflare-access` mode.

The front end reads `GET /v1/asks?scope=<scope>&limit=<1 to 20>` and answers with `POST /v1/asks/<id>/answer` and
`{"scope", "ref", "answer": "yes" | "no"}` ([architecture.md](architecture.md) §17.6a with every refusal). Reason,
statement, quote, source title and the names in `confirms` are foreign text: escape them, make hidden characters visible
and show them as a quotation. A yes confirms more than the sentence: **show everything `confirms` holds** (who owes what
until when, who was there, from when, whom it is about, who said it) beside the statement, and mark the quote where
`quote_doubted` is `true`. Do not shorten a name or a date: Groundnote delivers any valid day, and `0027-01-04` must not
read as a day of 2027, so write years in full and offer no answer where one lies outside a sensible range (such as 1900
to 2199). Where `decidable` is `false`, link to `approval_url` instead of offering an answer.

Roll out the image before a configuration with `delegate`: the `access` schema is strict, so an older image refuses the
key and does not start.

## Limits

`limits` are in-process token buckets ([architecture.md](architecture.md) §3); every key is optional. Besides the request, decision, login
and export budgets, feeders add `events_per_minute` (600, proven deliveries per feeder id), `event_rejections_per_minute` (60, refused event
requests per client address), `event_validations_per_minute` (30, Graph validations per client address), `event_reads_per_address` (4) and
`event_read_bytes_per_address` (20 MiB, at least 10 MiB) for what one client address may read at once, `event_reads_per_feeder` (16) and `event_reads_total` (32) bodies read at once, `event_read_bytes_per_feeder`
(40 MiB) and `event_read_bytes_total` (60 MiB, each at least 10 MiB), `event_read_timeout_ms` (20 000, at most 29 000), `source_max_bytes`
(2 MiB) and `segment_max_bytes` (64 KiB). `source_max_bytes` counts the UTF-8 bytes received and, against the same number, the
characters of text, segments and attachments after NFKC, which can lengthen a text eighteenfold (`422 source-too-large`, D247).
`requests_per_minute` (60) is per grant on `/v1` and on the asks page `GET /approval/asks`; `/mcp` counts `grant_requests_per_minute` (600) per grant, with a bucket of twice
that for handshake and list messages (D241, D242). `POST /v1/proposals` and `propose_rule` share one bucket per grant of
`grant_requests_per_minute`, each message of a batch counted (D243). Failed quote checks take from a bucket of their own,
`requests_per_minute` per grant on both channels, because one failed check costs a whole probe (D245). The quote budget itself is
fixed: one probe compares at most 16 MiB of characters and then answers `quote-not-found` (D245). **`trusted_proxy`** (default `false`) makes the last `X-Forwarded-For` entry the client address; it
applies to the login page, to `/v1/events/*` and to refused proofs of a front end, which count per client address in a bucket of the
size of `requests_per_minute` (D500). Behind a proxy without it, all event requests share the proxy's address: one bad
sender uses up the budget of refusals of the rest, and all senders together get the four reads of one address.

## Feeders

`feeders` connects meetings and mail ([feeders.md](feeders.md); built). Each entry has an `id` and a `kind`:

- `jamie`: `key_scope` (`me` or `workspace`), `routes` (`[{tag, scope}]`), optional `default_scope`. Needs Jamie's Plus plan for the webhook.
- `graph`: `tenant_id`, `client_id`, `mailboxes` (`[{address, scope, folders, chats}]`). `chats` is off by default: whether Teams chats need a
  Protected API request or a payment model is not verified. The app proves itself with `CLIENT_SECRET` or `CLIENT_CERTIFICATE`
  (recommended); `scripts/m365/setup-app.sh` creates the app ([m365.md](m365.md), way 1).
- `graph-delegated`: `tenant_id`, `client_id` of an existing app, `mailbox`, `scope`, `folders` (default inbox and sent items), `chats`
  (default off), `poll_minutes` (default 15). One person's own mailbox after `groundnote feeders login <id>`; no secret in the
  environment, the refresh token is kept encrypted to the instance key ([m365.md](m365.md), way 2).

The same tag twice in a feeder or the same mailbox twice refuses the start. Several tags pointing at different scopes, or no match without a
`default_scope`, stores **nothing**: the job is `unrouted`, with a warning in the log, `GET /ops/feeders`, `groundnote feeders status` and
`groundnote doctor`, and it is retried once the tag or config is fixed. `approval.scopes.<s>.internal_participants` lists exact addresses; only a
speaker matched to one of them counts as internal.

**Trust grounds** ([architecture.md](architecture.md) §17.3, §17.4). `approval.operator_mailboxes` lists your own mailboxes, at most 10,
each as `{"address": "<exact lower-case address>", "senders": "person-only"}`: `senders` is required and is your declaration
that only a person sends from that mailbox, no agent or app with send rights, no delegate, no rule that moves mail to Sent.
Groundnote cannot check it; `groundnote doctor` shows it (`operator-mailboxes`), and whatever breaks it is a residual risk
(architecture.md §17.9 S2, R1). Do not list a mailbox an agent may send from; `approval.scopes.<s>.trust` switches the grounds `operator-self` and `two-sources` on for one
scope (default `[]`: no ground confirms anything, in any mode). Every feeder of a mail notes where it found each mail: the
folder `sent` is Graph `sentitems`, a Gmail message with label `SENT` and without `DRAFT`, and an IMAP folder with
`"role": "sent"` (default `"received"`; give your Sent folder that role). The start is refused when an operator mailbox is read
by no feeder with its sent folder (`operator-mailbox-unread`: a Graph mailbox with `sentitems`, a Gmail feeder whose `labels`
hold `SENT`, an IMAP feeder with a `sent` folder whose `username` is its `mailbox`), when a scope names `operator-self` without an operator mailbox
(`trust-operator-without-mailbox`), when it names `operator-self` without `"support"` in `memory.scopes.<s>.jev_uses`
(`trust-operator-without-support`: the quote-support judge must find each statement supported by its quote), when it names `two-sources` without it (`trust-two-sources-without-support`: both statements of a pair must be supported by their own quotes), when it names a ground twice (`trust-duplicate`) and when an address stands twice in `operator_mailboxes` (`operator-mailbox-duplicate`).
`operator-self` adopts a statement only when it quotes your own text of a mail sighted in your Sent folder, read as plain
text (a mail sent as HTML only does not count), and the judge found it supported; `two-sources` changes nothing until V9. A note of the folder `sent` counts only with its proof: Graph compares the
message's folder id with the id of the Sent folder, the delegated Graph feeder lists that folder with the signed-in owner's token, Gmail's profile must name the
configured mailbox, and the IMAP server must flag the folder `\Sent` itself (SPECIAL-USE, RFC 6154; a name like "Sent" is not enough); without the proof the mail is stored but not noted as
sent. Notes written before this proof existed never count. An IMAP feeder notes only when its `username` is its `mailbox`.

```json
"approval": {
  "mode": "manual",
  "operator_mailboxes": [{ "address": "anna@example.org", "senders": "person-only" }],
  "scopes": { "sales": { "mode": "manual", "trust": ["operator-self"] } }
},
"memory": { "scopes": { "sales": { "jev_uses": ["support"] } } }
```

Quote support sends quote windows to the scope's reranker provider (`jev_uses`, [memory](memory.md)), so the scope needs
`reranker: true` and that provider in `providers_allowed`, whatever its `search_order`.

`Mail.Read` (Application) reads every mailbox of the tenant: limit the app in Exchange to the configured mailboxes (the setup script
does it with RBAC for Applications, [m365.md](m365.md) §2).

## Connectors

`connectors` binds Notion, ClickUp and HubSpot to scopes ([memory.md](memory.md) §7). Secrets are named, never written: a
`token_env` or `webhook_secret_env` must start with `GROUNDNOTE_CONNECTOR_`.

For Notion, create one internal connection per scope in your own workspace (Notion's Developer Terms cover integrations made
for use by third parties; Groundnote ships none) and share with it only the pages and data sources of that scope. A Notion
token, webhook secret or root belongs to one connector: naming one twice (`connector-token-shared`,
`connector-webhook-secret-shared`, `connector-root-shared`, `connector-root-duplicate`), `workspace` beside other roots
(`connector-workspace-not-alone`) or the same token value under two variables (`connector-token-shared` at start) refuses the
start. ClickUp handoffs of several scopes may share one token.

`extract` of a Notion connector is `"off"` by default (D407): its pages are found and quoted from their passages, and no
extractor run restates them. `"all"` sends every new version of its pages to the extractor as before. The switch belongs to
the connector that fed a page, not to the scope; a boolean is refused with a message naming the new value.

## Backup

Each scope is one SQLite file in WAL mode. **The service never schedules a backup.**
`groundnote backup nightly` (copy, restore probe with the nightly export, then the dead-man ping
to `backup.deadman_url`) is meant for one OS timer a day ([cli.md](cli.md) §8); the service does
not start or supervise Litestream yet. Around it: `groundnote export <scope>` (complete Markdown
archive encrypted to the scope key, persons with `decide` only), `groundnote backup verify` (compares the newest backup with
the live scope) and `groundnote restore --to <file>`. Choose one way per instance with `backup.kind`:
`copy` (consistent copies, encrypted with `age` to a key per scope, into a directory that restic or
similar picks up, **the recommended default**) or
`litestream` (continuous replication to S3-compatible storage for a low recovery point).
Copies and exports are refused without a key (`key-missing`); the live data directory must lie on an
encrypted volume. Litestream 0.5.x cannot encrypt client-side: replicated pages are plaintext to the
bucket operator, so use it only with a trusted bucket and bucket-side encryption.
The container image ships `sqlite3`, `age` and Litestream. See [backup.md](backup.md) and
[examples/litestream.yml](../examples/litestream.yml).
