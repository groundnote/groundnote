# Configuration reference

> Generated from `src/config` by `pnpm docs:config`; do not edit by hand.

Groundnote reads one JSON file, `groundnote.json`, from the path in `GROUNDNOTE_CONFIG` (default
`./groundnote.json`). It holds no secrets: secrets come from environment variables. The file is validated
at start: an invalid file, an unknown key or a missing required key refuses the start and names the path of
every problem. This page lists every key with its type, default and limits. Checks that span several keys,
such as a scope named under `approval` that is not in `scopes`, are not shown here; the start names them
the same way. For explanations, examples and the environment variables, see [Configuration](../configuration.md).

Columns: **Required** means the key must be written when its parent is present; a key with a default can be
left out. **Default** is the value used when the key is left out. Keys under `<key>` belong to a map whose
keys you choose (a scope name, a status name).

## instance

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `instance` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Name of this instance; lower-case letters, digits and hyphens. |

## zone

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `zone` | string | yes |  |  | IANA time zone of the instance, such as `Europe/Berlin`; days and daily limits are counted in it. |

## public_url

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `public_url` | string | yes |  | format uri | URL under which clients and providers reach the service, without a trailing slash; `https` in `cloudflare-access` mode. |

## scopes

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `scopes` | array of object | yes |  | at least 1 item | The scopes that may exist, each a separate data file; names must be unique. |
| `scopes[].name` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Name of the scope; `groundnote scope create <name>` creates its file. |
| `scopes[].providers_allowed` | array of string | yes |  | each: one of `"local"`, `"voyage"`, `"openai"`, `"jina"`, `"typesafe"`, `"anthropic"` | Providers that may process this scope's data, such as `local` for stage b, `typesafe` for stage c and the extraction provider; empty allows none. |
| `scopes[].reranker` | boolean | no | `false` |  | `true` lets stage c run in this scope when `search.reranker` is on and `typesafe` is allowed. |
| `scopes[].search_order` | string | no | `"reranker"` | one of `"reranker"`, `"pool"` | Order of the heads stage c keeps in this scope's searches: `reranker` by its score, before the proposals; `pool` in the order of stages a and b. Stage c filters and judges the same in both. Without `reranker: true` it changes nothing. |
| `scopes[].accept_mcp_sources` | boolean | no | `false` |  | `true` lets the MCP tool `source_store` write mail and chat sources into this scope. |
| `scopes[].connected_externally` | array of string | no | `[]` | each: one of `"jamie"`, `"outlook"`, `"teams"`, `"gmail"`, `"proton"`, `"notion"`, `"clickup"` | Channels this scope reads through something outside Groundnote (a connector of the client, an own MCP server, a script); `not_connected` no longer names them. Display only: grants no right. |

## access

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `access` | object | no |  |  | Cloudflare Access settings; required in `cloudflare-access` mode, unused otherwise. |
| `access.team_domain` | string | yes |  | format uri | Your Cloudflare Access team URL; its JWKS and issuer verify the `Cf-Access-Jwt-Assertion` header. |
| `access.aud_mcp` | string | yes |  | at least 1 character | Audience tag of the Access application in front of `/mcp`. |
| `access.aud_approval` | string | yes |  | at least 1 character | Audience tag of the Access application in front of `/approval`; must differ from every other `aud_*`. |
| `access.aud_api` | string | yes |  | at least 1 character | Audience tag of the Access application in front of the rest of `/v1`; must differ from every other `aud_*`. |
| `access.aud_mcp_agent` | string | no |  | at least 1 character | Audience tag of a second Access application in front of `/mcp`, for agents only: a JWT with it is accepted only for an e-mail in `agent_emails` or for a Cloudflare service token with an agent grant (D433), never for anyone else's grant. Needs `agent_emails`; must differ from the other three. |
| `access.agent_emails` | array of string | no |  | 1 to 20 items | The only e-mails a JWT with `aud_mcp_agent` may carry; lowercase. Each still needs its own person grant. Needs `aud_mcp_agent`. |
| `access.delegate` | object | no |  |  | A front end of your own that may read open asks and answer them for the person signed in there, with one signed proof per request; without it no proof is accepted. |
| `access.delegate.aud` | string | yes |  | at least 1 character | Audience a proof must name, such as `groundnote`; a proof made for another service is refused. |
| `access.delegate.keys` | array of object | yes |  | 1 to 2 items | Public keys (JWK, EC P-256) a proof may be signed with; a second one only while you replace the first. A private key refuses the start. |
| `access.delegate.keys[].kty` | string | yes |  | `"EC"` | Key type; only `EC`. |
| `access.delegate.keys[].crv` | string | yes |  | `"P-256"` | Curve; only `P-256`. |
| `access.delegate.keys[].x` | string | yes |  | pattern `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$` | The point's x coordinate, base64url. |
| `access.delegate.keys[].y` | string | yes |  | pattern `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$` | The point's y coordinate, base64url. |
| `access.delegate.keys[].alg` | string | no |  | `"ES256"` | Algorithm the key is meant for, if the file names one. |
| `access.delegate.keys[].use` | string | no |  | `"sig"` | Use the key is meant for, if the file names one. |
| `access.delegate.keys[].kid` | string | no |  | at least 1 character | Your own name for the key; Groundnote does not read it. |
| `access.delegate.scopes` | array of string | yes |  | at least 1 item, each: pattern `^[a-z][a-z0-9-]{1,39}$` | Scopes the front end may reach; a person reaches one only if their own grant names it too. Each must be one of `scopes`. |

## search

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `search` | object | yes |  |  | Search settings for all scopes. |
| `search.synonyms` | array of array of string | no | `[]` | each: at least 2 items, each: at least 1 character | Extra synonym groups for stage a, each a list of at least two words that find each other. |
| `search.languages` | array of string | no | `"de"`, `"en"` | at least 1 item, each: one of `"de"`, `"en"` | Languages whose stop words stage a ignores. |
| `search.lexical` | object | no | `{}` |  | Switches and weights of the lexical stage a; every key falls back to the built-in value. |
| `search.lexical.features` | object | no | `{}` |  | Switches of the measures of stage a; an unset switch takes the built-in value. |
| `search.lexical.features.stem` | boolean | no |  |  | Snowball stems (German and English) as their own sub-index. |
| `search.lexical.features.decompound` | boolean | no |  |  | Splits German compounds and indexes the parts with the stems; needs `stem`. |
| `search.lexical.features.normalize` | boolean | no |  |  | Spelling variants (ae/ä, ss/ß, hyphen joins) and canonical tokens for codes, numbers and units. |
| `search.lexical.features.trigram` | boolean | no |  |  | Trigram sub-index for substrings of rare and unknown words. |
| `search.lexical.features.fuzzy` | boolean | no |  |  | Corrects typos in unknown query words against the vocabulary by edit distance. |
| `search.lexical.features.synonyms` | boolean | no |  |  | Synonym groups (built-in list plus `search.synonyms`) as their own sub-query. |
| `search.lexical.features.validity` | boolean | no |  |  | Ranks current and newer versions higher and superseded ones lower. |
| `search.lexical.features.keyterms` | boolean | no |  |  | Takes only key terms from long texts (rarity, codes, nouns, no mail boilerplate). |
| `search.lexical.features.prf` | boolean | no |  |  | Pseudo-relevance feedback: expands the query with characteristic terms of the first top hits. |
| `search.lexical.field_weights` | array of 4 numbers | no |  | exactly 4 items, each: 0 to 10 | bm25 weights of the columns keywords, statement, relations and quote, in this order. |
| `search.lexical.fusion` | string | no |  | one of `"score"`, `"rrf"` | How the rankings of the sub-indexes are combined: by score or by reciprocal rank fusion. |
| `search.lexical.rrf_k` | integer | no |  | 1 to 1000 | Constant k of reciprocal rank fusion; used with `fusion: "rrf"`. |
| `search.lexical.sub_weights` | object | no | `{}` |  | Weight of each sub-query in the fusion; an unset weight takes the built-in value. |
| `search.lexical.sub_weights.word` | number | no |  | 0 to 10 | Fusion weight of the whole words sub-query. |
| `search.lexical.sub_weights.stem` | number | no |  | 0 to 10 | Fusion weight of the stems sub-query. |
| `search.lexical.sub_weights.tri` | number | no |  | 0 to 10 | Fusion weight of the trigrams sub-query. |
| `search.lexical.sub_weights.fuzzy` | number | no |  | 0 to 10 | Fusion weight of the typo corrections sub-query. |
| `search.lexical.sub_weights.syn` | number | no |  | 0 to 10 | Fusion weight of the synonyms sub-query. |
| `search.lexical.sub_weights.prf` | number | no |  | 0 to 10 | Fusion weight of the pseudo-relevance feedback sub-query. |
| `search.lexical.max_key_terms` | integer | no |  | 1 to 12 | Terms kept from a long query text when `keyterms` is on. |
| `search.lexical.long_text_tokens` | integer | no |  | 1 to 10000 | Token count above which a query text counts as long for `keyterms`. |
| `search.lexical.max_fuzzy_terms` | integer | no |  | 0 to 12 | Query words checked for typos per search; each check costs a vocabulary scan. |
| `search.min_coverage` | number | no | `0` | 0 to 1 | Least term coverage a candidate needs to be returned; `0` is off, and where stage c ran in a scope its threshold applies instead. |
| `search.semantic` | object (variants) | no | `{"enabled":false}` |  | Stage b, semantic search with a local embedding model. |
| `search.reranker` | object (variants) | no | `{"enabled":false}` |  | Stage c, reranking by an external service. |
| `search.passage_check` | object | no | `{}` |  | The check before quoting: asks Notion whether the first passage heads changed (D408). |
| `search.passage_check.heads` | integer | no | `3` | 0 to 10 | Number of leading passage heads of an answer checked against Notion before quoting; `0` switches the check off. |
| `search.passage_check.timeout_ms` | integer | no | `1000` | 200 to 5000 | Time in milliseconds the check before quoting may take; heads not checked in time stay `unchecked`. |

### `search.semantic` with `enabled: false`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `search.semantic.enabled` | boolean | yes |  | `false` | `false` switches this search stage off. |

### `search.semantic` with `enabled: true`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `search.semantic.enabled` | boolean | yes |  | `true` | `true` switches stage b on for every scope whose `providers_allowed` names `local`. |
| `search.semantic.model` | string | no | `"granite-embedding-311m-multilingual-r2"` | one of `"granite-embedding-311m-multilingual-r2"`, `"granite-embedding-97m-multilingual-r2"` | Local embedding model of stage b; fetch it with `groundnote model fetch`. |
| `search.semantic.model_dir` | string | no |  | at least 1 character | Directory of the model files, absolute or relative to `GROUNDNOTE_DATA_DIR`; default `<data dir>/models`. |

### `search.reranker` with `enabled: false`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `search.reranker.enabled` | boolean | yes |  | `false` | `false` switches this search stage off. |

### `search.reranker` with `enabled: true`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `search.reranker.enabled` | boolean | yes |  | `true` | `true` switches stage c on for scopes with `reranker: true` and `typesafe` in `providers_allowed`; needs `TYPESAFE_API_KEY`. |
| `search.reranker.provider` | string | no | `"typesafe"` | `"typesafe"` | Reranking service of stage c; only `typesafe` is supported. |
| `search.reranker.model` | string | no | `"jev-1.14.0"` | one of `"jev-1.14.0"` | Pinned reranker model; a new model is a code change with a new measurement. |
| `search.reranker.monthly_cap_usd` | number | no | `5` | 0 to 1000 | Monthly spending cap in USD for stage c over the whole instance; once reached, searches skip stage c. |
| `search.reranker.monthly_cap_usd_per_grant` | number | no | `1` | 0 to 1000 | Monthly spending cap in USD for stage c per grant; once reached, that grant's searches skip stage c. |
| `search.reranker.monthly_cap_usd_agents` | number | no | `1` | 0 to 1000 | Monthly spending cap in USD for stage c over all agent grants together; once reached, agent searches skip stage c. |
| `search.reranker.timeout_ms` | integer | no | `1000` | 100 to 5000 | Time in milliseconds stage c may take before a search answers without it. |
| `search.reranker.threshold` | number | no | `0.3` | 0 to 1 | Relevance score a hit must reach for a person looking something up; tuned for recall. |
| `search.reranker.threshold_proactive` | number | no | `0.5` | 0 to 1 | Relevance score a hit must reach for a message nobody asked about; tuned for few false alarms (docs/providers.md). |

## backup

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `backup` | object (variants) | yes |  |  | How backups are made; the service never schedules them, `groundnote backup nightly` runs from an OS timer. |

### `backup` with `kind: "litestream"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `backup.kind` | string | yes |  | `"litestream"` | Continuous replication with Litestream to S3-compatible storage. |
| `backup.target` | string | yes |  | format uri | URL of the S3-compatible bucket your Litestream setup replicates to. Groundnote does not read it; it must match the replica in Litestream's own config (`LITESTREAM_CONFIG` or `/etc/litestream.yml`). |
| `backup.prefix` | string | yes |  | at least 1 character | Path prefix inside the bucket under which the replicas of this instance lie. Groundnote does not read it; it must match the replica in Litestream's own config (`LITESTREAM_CONFIG` or `/etc/litestream.yml`). |
| `backup.deadman_url` | string | yes |  | format uri | URL that `groundnote backup nightly` pings after a successful run, for your dead-man switch. |
| `backup.export_directory` | string | no |  |  | Absolute directory for the nightly encrypted export archives; without it no export is written. |
| `backup.retention_days` | integer | yes |  | 1 to 3650 | Days your restic or Litestream keeps old backups; approval pages name it as the erasure deadline, so it has no default. |
| `backup.max_plain_bytes` | integer | no | `1073741824` | at least 1 | Largest unencrypted size in bytes of one backup or export file; a larger one fails the run. |
| `backup.bucket_encryption_attested_at` | string | no |  |  | Day you last checked that the bucket encrypts at rest, which Groundnote cannot see (`doctor` check `backup-encrypted`); format `YYYY-MM-DD`. |

### `backup` with `kind: "copy"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `backup.kind` | string | yes |  | `"copy"` | Consistent copies encrypted with `age` to each scope key, into a directory that restic or similar picks up. |
| `backup.directory` | string | yes |  | at least 1 character | Directory the encrypted copies are written to; must lie outside the data and key directories. |
| `backup.deadman_url` | string | yes |  | format uri | URL that `groundnote backup nightly` pings after a successful run, for your dead-man switch. |
| `backup.export_directory` | string | no |  |  | Absolute directory for the nightly encrypted export archives; without it no export is written. |
| `backup.retention_days` | integer | yes |  | 1 to 3650 | Days your restic or Litestream keeps old backups; approval pages name it as the erasure deadline, so it has no default. |
| `backup.max_plain_bytes` | integer | no | `1073741824` | at least 1 | Largest unencrypted size in bytes of one backup or export file; a larger one fails the run. |

## at_rest

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `at_rest` | object | yes |  |  | Your statement that the data directory is encrypted at rest; required. |
| `at_rest.kind` | string | yes |  | `"volume"` | The data directory lies on an encrypted volume; the only kind accepted. |
| `at_rest.attested_at` | string | no |  |  | Day you last checked the encrypted volume, where `groundnote doctor` cannot see it; format `YYYY-MM-DD`. |

## doctor

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `doctor` | object | no | `{}` |  | Age limits that `groundnote doctor` checks. |
| `doctor.max_backup_age_hours` | integer | no | `26` | 1 to 336 | Hours after which `groundnote doctor` reports the newest backup as too old. |
| `doctor.max_probe_age_hours` | integer | no | `26` | 1 to 336 | Hours after which `groundnote doctor` reports the newest restore probe of a scope as too old. |

## keys

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `keys` | object | no | `{}` |  | Rotation of the backup keys. |
| `keys.rotation_days` | integer | no | `365` | 30 to 3650 | Age in days from which `groundnote doctor` fails a current backup key (`scope-keys`). |

## recheck_after_days

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `recheck_after_days` | integer | no | `180` | 30 to 730 | Days after which a rule is shown with "still valid?", unless `memory.kinds.rule.recheck_days` is set. |

## limits

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `limits` | object | no | `{}` |  | In-process abuse limits (token buckets); every key has a safe default. |
| `limits.requests_per_minute` | integer | no | `60` | 1 to 100000 | Requests per minute per grant on `/v1`; failed quote checks on both channels, and refused proofs of a front end per client address, count in buckets of the same size. |
| `limits.grant_requests_per_minute` | integer | no | `600` | 1 to 100000 | Requests per minute per grant on `/mcp`, and proposals per grant over `/v1` and `/mcp` together; handshake and list messages get twice this. |
| `limits.decisions_per_minute` | integer | no | `60` | 1 to 100000 | Approval decisions (also in bulk), structure reviews, restores and redactions per minute per grant. |
| `limits.login_attempts_per_minute` | integer | no | `5` | 1 to 100000 | Login attempts per minute per client address on the approval login. |
| `limits.exports_per_hour` | integer | no | `6` | 1 to 10000 | Scope exports per hour per grant on `GET /v1/export/:scope`. |
| `limits.trusted_proxy` | boolean | no | `false` |  | `true` takes the last `X-Forwarded-For` entry as the client address on the login page, `/v1/events/*` and `/v1/asks`; set it behind a proxy. |
| `limits.events_per_minute` | integer | no | `600` | at least 1 | Proven event deliveries per minute per feeder id (docs/feeders.md §8). |
| `limits.event_rejections_per_minute` | integer | no | `60` | at least 1 | Refused event requests per minute per client address, so garbage cannot use up a feeder's budget. |
| `limits.event_validations_per_minute` | integer | no | `30` | at least 1 | Microsoft Graph subscription validations per minute per client address (two per new subscription). |
| `limits.event_reads_per_address` | integer | no | `4` | at least 1 | Event bodies one client address may read at once. |
| `limits.event_read_bytes_per_address` | integer | no | `20971520` | at least 10485760 | Bytes the event reads of one client address may hold at once, reserved up front; at least the largest body (10 MiB). |
| `limits.event_reads_per_feeder` | integer | no | `16` | at least 1 | Event bodies read at once per feeder id. |
| `limits.event_reads_total` | integer | no | `32` | at least 1 | Event bodies read at once over all event routes. |
| `limits.event_read_bytes_per_feeder` | integer | no | `41943040` | at least 10485760 | Bytes the event reads of one feeder id may hold at once, reserved up front; at least the largest body (10 MiB). |
| `limits.event_read_bytes_total` | integer | no | `62914560` | at least 10485760 | Bytes all event reads may hold at once, reserved up front; at least the largest body (10 MiB). |
| `limits.event_read_timeout_ms` | integer | no | `20000` | 1 to 29000 | Time in milliseconds to read one event body; below the 30 s after which Jamie gives up and retries. |
| `limits.source_max_bytes` | integer | no | `2097152` | at least 1 | Largest source in UTF-8 bytes over text, segments and attachment texts; a larger one is refused with `source-too-large` (docs/feeders.md §6.1a). |
| `limits.segment_max_bytes` | integer | no | `65536` | at least 1 | Largest text of one segment in UTF-8 bytes. |

## graph

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `graph` | object | no | `{}` |  | Entity types, relation kinds and tree depth of the entity graph. |
| `graph.entity_types` | array of string | no | `"organisation"`, `"department"`, `"project"`, `"customer"`, `"object"`, `"person"`, `"case"`, `"topic"`, `"partner"`, `"authority"`, `"broker"`, `"supplier"`, `"system"` | at least 1 item, each: pattern `^[a-z][a-z0-9_]{1,29}$` | Types an entity may have; lower-case names, unique. |
| `graph.relation_kinds` | array of string | no | `"customer"`, `"product"`, `"supplier"`, `"partner"`, `"authority"`, `"broker"`, `"system"` | at least 1 item, each: pattern `^[a-z][a-z0-9_]{1,29}$` | What a rule can be about, each kind once; writes are checked against this list, stored rows stay as they are. The extraction names every kind in its prompt and drops a relation of another kind, never its statement. A front end (`access.delegate`) can answer an ask only while every relation of its statement has one of these kinds, so taking one off the list sends such asks to the approval page. |
| `graph.max_depth` | integer | no | `16` | 2 to 64 | Levels of the entity tree, the top level included; a deeper attach or move is refused (`depth-limit`). |
| `graph.proposed_min_confidence` | number or null | no | `null` | 0 to 1 | Confidence from which a proposed link already counts in search bundles; `null`: only confirmed links count. |

## approval

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `approval` | object | no |  |  | Approval modes and their limits; without it every scope runs `manual` and nothing expires. |
| `approval.mode` | string | yes |  | one of `"autonomous"`, `"classified"`, `"manual"` | Approval mode of every scope without its own: `autonomous` (A), `classified` (B) or `manual` (C). |
| `approval.scopes` | map of object | no | `{}` |  | Settings per scope, keyed by a configured scope name. |
| `approval.scopes.<key>.mode` | string | yes |  | one of `"autonomous"`, `"classified"`, `"manual"` | Approval mode of this scope; overrides `approval.mode`. |
| `approval.scopes.<key>.classes` | map of string | no |  | values: one of `"auto"`, `"review"` | Verdict per sensitive class (`personal-data`, `legal`, `pricing`, `access`); unset classes are `auto` in `autonomous`, else `review`. Not allowed in `manual`. |
| `approval.scopes.<key>.internal_participants` | array of string | no | `[]` | at most 200 items, each: at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Exact addresses, no domains, of people whose meeting speech counts as internal (docs/feeders.md §14). |
| `approval.scopes.<key>.trust` | array of string | no | `[]` | at most 2 items, each: one of `"operator-self"`, `"two-sources"` | Grounds that may confirm a proposal of this scope without a person (architecture.md §17.3, §17.4): `operator-self`, `two-sources`; empty adopts nothing by a ground, in any mode. |
| `approval.scopes.<key>.auto_sample` | object | no | `{}` |  | The weekly sample of this scope (D458, D490). |
| `approval.scopes.<key>.auto_sample.judge` | object | no | `{}` |  | The external sample judge for this scope (D490); off by default. |
| `approval.scopes.<key>.auto_sample.judge.enabled` | boolean | no | `false` |  | `true` hands this scope's weekly sample to the external sample judge (D490): statements and source windows go to the provider of `approval.auto_sample.judge`. |
| `approval.max_auto_per_day` | integer | no | `20` | 0 to 10000 | Rules adopted automatically per scope and day in the instance zone; beyond it proposals wait for a person (`daily-limit`); `0` never adopts. |
| `approval.max_auto_structure_per_day` | integer | no | `200` | 0 to 100000 | Entities and links adopted automatically per scope and day in modes A and B. |
| `approval.max_auto_structure_per_grant_per_day` | integer | no | `50` | 0 to 100000 | Entities and links adopted automatically per grant, scope and day in modes A and B. |
| `approval.amount_threshold_eur` | number | no | `1000` | 0 to 1000000000 | Amount from which a proposal's money mention counts as `payment` (always waits for a person); a smaller amount counts as `pricing`. |
| `approval.subtree_max_nodes` | integer | no | `25` | 1 to 100000 | Entities a move may carry before it waits for a person (`large-subtree`); applies without the block too. |
| `approval.internal_senders` | array of string | no | `[]` | at most 200 items, each: pattern `^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$`; or at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Lower-case domains or addresses whose authenticated mail counts as internal; empty makes every mail external. Needs `authserv_ids`. |
| `approval.authserv_ids` | array of string | no | `[]` | at most 10 items, each: pattern `^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$` | authserv-ids of your mail servers whose topmost `Authentication-Results` header is trusted for `internal_senders`. |
| `approval.operator_mailboxes` | array of object | no | `[]` | at most 10 items | The operator's own mailboxes: mail a feeder finds in the sent folder of one of them is the signal of the trust ground `operator-self`. Each must be read by a feeder with its sent folder. |
| `approval.operator_mailboxes[].address` | string | yes |  | at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Address of the mailbox, lower case. |
| `approval.operator_mailboxes[].senders` | string | yes |  | `"person-only"` | Required: your declaration that only a person sends from this mailbox, no agent or app with send rights, no delegate, no rule that moves mail to Sent. |
| `approval.model_classifier` | boolean | no | `false` | `false` | Reserved; only `false`: no model decides on adoption (D81). |
| `approval.digest` | null | no | `null` |  | Reserved; only `null`: there is no daily digest (D82). |
| `approval.proposal_ttl_days` | integer or null | no | `14` | 1 to 365 | Days an untouched proposal stays in the queues before it expires (D393); `null`: never. |
| `approval.auto_sample` | object | no | `{"size":10}` |  | The weekly sample of adoptions without a person (docs/approval-modes.md §2 row 4b, D458). |
| `approval.auto_sample.size` | integer | no | `10` | 1 to 50 | Adoptions without a person drawn per scope and zone week for a person to judge (D458); the brake thresholds are fixed in code. |
| `approval.auto_sample.judge` | object | no |  |  | The external sample judge (D490); required once a scope sets `auto_sample.judge.enabled`. |
| `approval.auto_sample.judge.provider` | string | yes |  | `"anthropic"` | Provider the external runner sends statement and window to; must be in `providers_allowed` of every scope that switches the judge on. |
| `approval.auto_sample.judge.model` | string | yes |  | 1 to 100 characters | Model the external runner asks; named to it with every fetch (D490). |

## feeders

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `feeders` | array of object (variants) | no | `[]` | at most 20 items | Sources that deliver meetings, mail and documents into scopes; at most 20. |

### `feeders[]` with `kind: "jamie"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `feeders[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{0,38}[a-z0-9]$` | Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`). |
| `feeders[].kind` | string | yes |  | `"jamie"` | Meetings from Jamie, delivered by webhook. |
| `feeders[].key_scope` | string | yes |  | one of `"me"`, `"workspace"` | Scope of the Jamie API key: `me` for your own meetings, `workspace` (admin) for everyone's; must match the key. |
| `feeders[].routes` | array of object | no | `[]` | at most 200 items | Which tag sends a meeting into which scope; a meeting matching several scopes is stored nowhere (`unrouted`). |
| `feeders[].routes[].tag` | string | yes |  | 1 to 200 characters | Jamie tag of a meeting. |
| `feeders[].routes[].scope` | string | yes |  |  | Configured scope that meetings with this tag go to. |
| `feeders[].default_scope` | string | no |  |  | Scope for meetings without a matching tag; without it they stay `unrouted`. |
| `feeders[].link_template` | string | no |  |  | `https` link to a meeting with `{id}` outside the host; without it a meeting source has no link. |

### `feeders[]` with `kind: "graph"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `feeders[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{0,38}[a-z0-9]$` | Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`). |
| `feeders[].kind` | string | yes |  | `"graph"` | Mailboxes of a Microsoft 365 tenant over an app of its own, with webhooks (docs/m365.md, way 1). |
| `feeders[].tenant_id` | string | yes |  | format uuid | Microsoft Entra tenant id. |
| `feeders[].client_id` | string | yes |  | format uuid | Application (client) id of the app; it proves itself with `CLIENT_SECRET` or `CLIENT_CERTIFICATE`. |
| `feeders[].mailboxes` | array of object | yes |  | 1 to 100 items | Mailboxes read and the scope of each; a mailbox may appear only once. |
| `feeders[].mailboxes[].address` | string | yes |  | at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Address of the mailbox, lower case. |
| `feeders[].mailboxes[].scope` | string | yes |  |  | Configured scope the mail of this mailbox goes to. |
| `feeders[].mailboxes[].folders` | array of string | yes |  | 1 to 2 items, each: one of `"inbox"`, `"sentitems"` | Mail folders read. |
| `feeders[].mailboxes[].chats` | boolean | no | `false` |  | `true` also reads the Teams chats of this mailbox's user. |

### `feeders[]` with `kind: "graph-delegated"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `feeders[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{0,38}[a-z0-9]$` | Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`). |
| `feeders[].kind` | string | yes |  | `"graph-delegated"` | One person's own Microsoft 365 mailbox, signed in once with `groundnote feeders login <id>` (docs/m365.md, way 2). |
| `feeders[].tenant_id` | string | yes |  | format uuid | Microsoft Entra tenant id. |
| `feeders[].client_id` | string | yes |  | format uuid | Application (client) id of an app the company already has. |
| `feeders[].mailbox` | string | yes |  | at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Address of the signed-in person's mailbox, lower case. |
| `feeders[].scope` | string | yes |  |  | Configured scope the mail goes to. |
| `feeders[].folders` | array of string | no | `"inbox"`, `"sentitems"` | 1 to 2 items, each: one of `"inbox"`, `"sentitems"` | Mail folders read. |
| `feeders[].chats` | boolean | no | `false` |  | `true` also reads the person's Teams chats. |
| `feeders[].poll_minutes` | integer | no | `15` | 1 to 1440 | Minutes between two polls of the mailbox. |

### `feeders[]` with `kind: "gmail"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `feeders[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{0,38}[a-z0-9]$` | Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`). |
| `feeders[].kind` | string | yes |  | `"gmail"` | One mailbox over the Gmail API with `gmail.readonly` only. |
| `feeders[].mailbox` | string | yes |  | at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Address of the Gmail mailbox, lower case. |
| `feeders[].scope` | string | yes |  |  | Configured scope the mail goes to. |
| `feeders[].labels` | array of string | no | `"INBOX"`, `"SENT"` | 1 to 10 items, each: pattern `^(?:[A-Z_]{2,40}\|Label_[0-9]{1,20})$` | Label ids read: system labels in upper case (`INBOX`, `SENT`), user labels as `Label_<n>`. |
| `feeders[].client_id` | string | yes |  | pattern `^[0-9A-Za-z._-]{10,200}\.apps\.googleusercontent\.com$` | OAuth client id of the installed app; its secret and the refresh token come from the environment. |
| `feeders[].topic` | string | no |  | pattern `^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][A-Za-z0-9._~%+-]{2,254}$` | Pub/Sub topic `projects/<p>/topics/<t>` that `users.watch` publishes to; without it the feeder only polls. |
| `feeders[].push_service_account` | string | no |  | at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Service account that signs the push of the subscription (OIDC); required with `topic`. |
| `feeders[].poll_minutes` | integer | no | `15` | 1 to 1440 | Minutes between two polls of the mailbox. |

### `feeders[]` with `kind: "imap"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `feeders[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{0,38}[a-z0-9]$` | Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`). |
| `feeders[].kind` | string | yes |  | `"imap"` | Proton Mail over the Proton Mail Bridge, read-only (`EXAMINE`, `BODY.PEEK`). |
| `feeders[].mailbox` | string | yes |  | at most 320 characters, pattern ``^[a-z0-9.!#$%&'*+/=?^_`{\|}~-]{1,64}@[^@\s]+$`` | Address of the Proton mailbox, lower case. |
| `feeders[].host` | string | no | `"127.0.0.1"` | one of `"127.0.0.1"`, `"::1"`, `"localhost"` | Loopback host the Bridge listens on; a password never crosses a network. |
| `feeders[].port` | integer | no | `1143` | 1 to 65535 | IMAP port of the Bridge. |
| `feeders[].tls` | string | no | `"starttls"` | one of `"starttls"`, `"none"` | `starttls` with the Bridge's own certificate; `none` only for a loopback test server. |
| `feeders[].username` | string | yes |  | 1 to 320 characters | IMAP user name the Bridge shows; the password comes from the environment. |
| `feeders[].folders` | array of object | yes |  | 1 to 20 items | Folders read and the scope of each. |
| `feeders[].folders[].path` | string | yes |  | 1 to 200 characters | IMAP folder path. |
| `feeders[].folders[].scope` | string | yes |  |  | Configured scope the mail of this folder goes to. |
| `feeders[].folders[].role` | string | no | `"received"` | one of `"received"`, `"sent"` | `sent` for the folder of mail sent from this mailbox, the signal of the trust ground `operator-self`; otherwise `received`. |
| `feeders[].poll_minutes` | integer | no | `5` | 1 to 1440 | Minutes between two polls of the mailbox. |

### `feeders[]` with `kind: "paperless"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `feeders[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{0,38}[a-z0-9]$` | Unique id of the feeder; names its secrets as `GROUNDNOTE_FEEDER_<ID>_…` (upper case, `-` → `_`). |
| `feeders[].kind` | string | yes |  | `"paperless"` | Texts of scanned documents from Paperless-ngx, for attachments that carry `external: paperless:<n>`. |
| `feeders[].base_url` | string | yes |  |  | Paperless-ngx URL: `https`, or `http` to a loopback host, without credentials, query or fragment. |
| `feeders[].scopes` | array of string | yes |  | 1 to 100 items | Configured scopes whose attachments may get texts from Paperless. |
| `feeders[].grants` | array of string | yes |  | 1 to 20 items, each: pattern `^service:\d{1,9}$` | Service grants (`service:<n>`) allowed to name a Paperless document; for any other caller nothing is fetched. |

## memory

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `memory` | object | no | `{}` |  | Entry kinds, extraction, budgets and output thresholds of the memory. |
| `memory.kinds` | object | no | `{}` |  | Recheck interval per entry kind. |
| `memory.kinds.rule` | object | no | `{}` |  | Rules. |
| `memory.kinds.rule.recheck_days` | integer | no |  | 1 to 3650 | Days after which a rule is due for a recheck; unset follows `recheck_after_days`. |
| `memory.kinds.note` | object | no | `{}` |  | Notes. |
| `memory.kinds.note.recheck_days` | integer | no | `90` | 1 to 3650 | Days after which an entry of this kind is due for a recheck. |
| `memory.kinds.fact` | object | no | `{}` |  | Facts. |
| `memory.kinds.fact.recheck_days` | integer | no | `365` | 1 to 3650 | Days after which an entry of this kind is due for a recheck. |
| `memory.kinds.resolution` | object | no | `{}` |  | Resolutions; never stale. |
| `memory.kinds.resolution.recheck_days` | null | no | `null` |  | Always `null`: time never makes this kind stale. |
| `memory.kinds.commitment` | object | no | `{}` |  | Commitments. |
| `memory.kinds.commitment.recheck_days` | integer | no | `30` | 1 to 3650 | Days after which an entry of this kind is due for a recheck. |
| `memory.kinds.question` | object | no | `{}` |  | Open questions. |
| `memory.kinds.question.recheck_days` | integer | no | `30` | 1 to 3650 | Days after which an entry of this kind is due for a recheck. |
| `memory.kinds.trait` | object | no | `{}` |  | Traits. |
| `memory.kinds.trait.recheck_days` | integer | no | `365` | 1 to 3650 | Days after which an entry of this kind is due for a recheck. |
| `memory.kinds.event` | object | no | `{}` |  | Events; never stale. |
| `memory.kinds.event.recheck_days` | null | no | `null` |  | Always `null`: time never makes this kind stale. |
| `memory.extraction` | object | no | `{}` |  | Turning sources into proposals with a model; off until switched on. |
| `memory.extraction.enabled` | boolean | no | `false` |  | `true` turns new source versions into extraction jobs; needs `model`. |
| `memory.extraction.runner` | string | no | `"external"` | one of `"external"`, `"internal"` | `external`: a runner program outside the service claims the jobs (subscription runner); `internal`: the service calls the provider's API itself. |
| `memory.extraction.provider` | string | no | `"anthropic"` | one of `"anthropic"`, `"openai"`, `"local"` | Provider the extraction sends sources to; must be in a scope's `providers_allowed`, else the job ends as `skipped(provider-not-allowed)`. |
| `memory.extraction.model` | string | no |  | 1 to 100 characters | Model id of the extraction; required once extraction is on. |
| `memory.extraction.api_key_env` | string | no |  | pattern `^GROUNDNOTE_EXTRACTION_[A-Z0-9_]{1,64}$` | Name of the environment variable that holds the provider API key; required for the internal runner and for batch extraction. |
| `memory.extraction.price` | object | no |  |  | Price the usage is booked at against the monthly cap; required for the internal runner and for a model without a built-in list price. |
| `memory.extraction.price.input_usd_per_mtok` | number | yes |  | 0 to 1000 | USD per million input tokens. |
| `memory.extraction.price.output_usd_per_mtok` | number | yes |  | 0 to 1000 | USD per million output tokens. |
| `memory.extraction.price.cache_read_usd_per_mtok` | number | no |  | 0 to 1000 | USD per million cached input tokens read; default: the model's list rate, else the input price. |
| `memory.extraction.price.cache_write_usd_per_mtok` | number | no |  | 0 to 1000 | USD per million input tokens written to the cache; default: the model's list rate, else twice the input price. |
| `memory.extraction.kinds` | array of string | no | `"rule"`, `"note"`, `"fact"`, `"resolution"`, `"commitment"`, `"question"`, `"trait"`, `"event"` | at least 1 item, each: one of `"rule"`, `"note"`, `"fact"`, `"resolution"`, `"commitment"`, `"question"`, `"trait"`, `"event"` | Entry kinds the extraction may propose; unique. |
| `memory.extraction.max_tokens_per_job` | integer or object | no | `{}` | 1000 to 2000000 | Tokens of all model calls of one job together as charged, cache reads and writes at their price over the input price (D449), per kind of source; one number holds for every kind. A job measured above it, or over 200 windows, waits in `budget` as `job-limit` without a call and runs once the limit allows its need; `failed(token-limit:<limit>)` is only the emergency brake; a job whose whole estimated need ran out below it ends as `failed(token-estimate-exhausted:<mark>)` (D451). |
| `memory.extraction.max_tokens_per_job.jamie` | integer | no | `400000` | 1000 to 2000000 | Token limit of a job for a Jamie meeting. |
| `memory.extraction.max_tokens_per_job.mail` | integer | no | `1000000` | 1000 to 2000000 | Token limit of a job for a mail, attachments read whole. |
| `memory.extraction.max_tokens_per_job.chat` | integer | no | `400000` | 1000 to 2000000 | Token limit of a job for a chat day. |
| `memory.extraction.max_tokens_per_job.notion` | integer | no | `400000` | 1000 to 2000000 | Token limit of a job for a Notion page. |
| `memory.extraction.claim_seconds` | integer | no | `900` | 60 to 3600 | Seconds a runner holds a claimed job; must cover every window of a long source, else the job fails with `lease-expired`. |
| `memory.budgets` | object | no | `{}` |  | Default cost caps of every scope. |
| `memory.budgets.extraction_usd_month` | number | no | `10` | 0 to 10000 | Monthly extraction cap in USD per scope, unless the scope sets its own. |
| `memory.scopes` | map of object | no | `{}` |  | Memory settings per scope, keyed by a configured scope name. |
| `memory.scopes.<key>.budgets` | object | no | `{}` |  | Cost caps of this scope. |
| `memory.scopes.<key>.budgets.extraction_usd_month` | number | no |  | 0 to 10000 | Monthly extraction cap in USD for this scope; overrides `memory.budgets.extraction_usd_month`. |
| `memory.scopes.<key>.jev_uses` | array of string | no | `[]` | at most 2 items, each: one of `"support"`, `"relation"` | Uses beyond reranking that may send data to JEV: `support` sends quote windows, `relation` unconfirmed proposals; needs the scope's reranker. |
| `memory.scopes.<key>.trait_keys` | array of string | no | `[]` | at most 500 items, each: pattern `^[a-z][a-z0-9_.]{1,63}$` | The vocabulary of `key` for facts and traits in this scope. |
| `memory.scopes.<key>.extraction_batch` | boolean | no | `false` |  | `true` runs backfill and re-extraction of this scope over the Message Batches API at half the price; needs `memory.extraction.api_key_env` and `provider: anthropic`. Data terms: see the extraction guide. |
| `memory.identity` | object | no | `{}` |  | Additions to the built-in lists that decide what an address says about a person or an organisation. |
| `memory.identity.freemail_domains` | array of string | no | `[]` | at most 200 items, each: pattern `^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$` | Domains added to the built-in freemail list; an address there never identifies an organisation. |
| `memory.identity.role_local_parts` | array of string | no | `[]` | at most 200 items, each: pattern `^[a-z0-9._-]{1,64}$` | Local parts added to the built-in role list (`info`, `support` …); such an address identifies only the organisation. |
| `memory.knowledge_page` | object | no | `{}` |  | The knowledge page of an entity. |
| `memory.knowledge_page.summary` | boolean | no | `false` |  | `true` adds a short model-written summary with refs to an entity's knowledge page. |
| `memory.knowledge_page.section_limit` | integer | no | `20` | 1 to 200 | Entries per section of a knowledge page. |
| `memory.output` | object | no | `{}` |  | Relevance thresholds of answers. |
| `memory.output.relevance_conversation` | number | no | `0.3` | 0 to 1 | Stage c score from which an answer to a person's question counts as `covered`, not `partial`. |
| `memory.output.relevance_proactive` | number | no | `0.5` | 0 to 1 | Stage c score from which an unasked message counts as `covered`, not `partial`. |

## connectors

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `connectors` | array of object or object (variants) | no | `[]` | at most 100 items | Connections to Notion, ClickUp and HubSpot, each bound to one scope; at most 100. |

### `connectors[]` with `kind: "ingest", system: "notion"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `connectors[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Unique id of the connector. |
| `connectors[].kind` | string | yes |  | `"ingest"` | Reads pages into the scope as sources. |
| `connectors[].system` | string | yes |  | `"notion"` | Notion, over an internal connection of your own workspace. |
| `connectors[].scope` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Configured scope the connector belongs to. |
| `connectors[].roots` | array of string | yes |  | 1 to 100 items, each: pattern `^(?:workspace\|(?:data_source\|page):[0-9A-Za-z-]{8,64})$` | Pages and data sources read (`page:<id>`, `data_source:<id>`), or `workspace` alone for everything shared with the connection. |
| `connectors[].extract` | string | no | `"off"` | one of `"all"`, `"off"` | `all` sends every new page version to the extractor; `off` only finds and quotes pages from their passages (D407). |
| `connectors[].poll_minutes` | integer | no | `60` | 5 to 1440 | Minutes between two reconciliation runs over the roots. |
| `connectors[].token_env` | string | yes |  | pattern `^GROUNDNOTE_CONNECTOR_[A-Z0-9_]{1,64}$` | Name of the environment variable holding the connection's token; one token per connector. |
| `connectors[].webhook_secret_env` | string | no |  | pattern `^GROUNDNOTE_CONNECTOR_[A-Z0-9_]{1,64}$` | Name of the environment variable holding the webhook's `verification_token`; without it the connector only polls. |
| `connectors[].mcp` | object or null | no | `null` |  | Where an agent reads the live state over a foreign MCP server; `null`: no hint. |
| `connectors[].mcp.server` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Name of the MCP server the agent uses for this system. |
| `connectors[].mcp.tool` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Tool on that server that reads one item. |
| `connectors[].mcp.ref_arg` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Argument of that tool that takes the foreign id. |

### `connectors[]` with `kind: "link", system: "clickup"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `connectors[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Unique id of the connector. |
| `connectors[].kind` | string | yes |  | `"link"` | Recognises foreign ids on entities and points agents at the live state; never calls the system. |
| `connectors[].system` | string | yes |  | `"clickup"` | ClickUp tasks. |
| `connectors[].scope` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Configured scope the connector belongs to. |
| `connectors[].workspace` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Id of the ClickUp workspace this connector stands for; recorded only, not checked or read. |
| `connectors[].mcp` | object or null | no | `null` |  | Where an agent reads the live state over a foreign MCP server; `null`: no hint. |
| `connectors[].mcp.server` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Name of the MCP server the agent uses for this system. |
| `connectors[].mcp.tool` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Tool on that server that reads one item. |
| `connectors[].mcp.ref_arg` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Argument of that tool that takes the foreign id. |

### `connectors[]` with `kind: "link", system: "hubspot"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `connectors[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Unique id of the connector. |
| `connectors[].kind` | string | yes |  | `"link"` | Recognises foreign ids on entities and points agents at the live state; never calls the system. |
| `connectors[].system` | string | yes |  | `"hubspot"` | HubSpot records. |
| `connectors[].scope` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Configured scope the connector belongs to. |
| `connectors[].portal` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | HubSpot portal id; links of another portal are not this connector's. |
| `connectors[].mcp` | object or null | no | `null` |  | Where an agent reads the live state over a foreign MCP server; `null`: no hint. |
| `connectors[].mcp.server` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Name of the MCP server the agent uses for this system. |
| `connectors[].mcp.tool` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Tool on that server that reads one item. |
| `connectors[].mcp.ref_arg` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Argument of that tool that takes the foreign id. |

### `connectors[]` with `kind: "handoff", system: "clickup"`

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `connectors[].id` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Unique id of the connector. |
| `connectors[].kind` | string | yes |  | `"handoff"` | Hands confirmed open commitments with a due date over as tasks. |
| `connectors[].system` | string | yes |  | `"clickup"` | ClickUp tasks. |
| `connectors[].scope` | string | yes |  | pattern `^[a-z][a-z0-9-]{1,39}$` | Configured scope the connector belongs to. |
| `connectors[].list` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Id of the ClickUp list the tasks are created in. |
| `connectors[].space` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Id of the space the list must lie in; checked before every write. |
| `connectors[].list_name` | string | yes |  | 1 to 200 characters | Name the list must have; checked before every write. |
| `connectors[].key_field` | string | yes |  | pattern `^[A-Za-z0-9._:-]{1,200}$` | Id of the custom field that holds Groundnote's key, so a retry finds the task instead of creating a second. |
| `connectors[].token_env` | string | yes |  | pattern `^GROUNDNOTE_CONNECTOR_[A-Z0-9_]{1,64}$` | Name of the environment variable holding the ClickUp token. |
| `connectors[].fields` | map of string | no | `{}` | keys: one of `"debtor"`, `"ref"`, values: pattern `^[A-Za-z0-9._:-]{1,200}$` | Custom field ids for what a task carries beyond name and due date: `debtor`, `ref`. |
| `connectors[].assignees` | map of string | no | `{}` | keys: pattern `^entity\/[a-z][a-z0-9-]{1,39}-e\d{4,}$`, values: pattern `^[A-Za-z0-9._:-]{1,200}$` | ClickUp user id per entity (`entity/<scope>-e<n>`) that a task of that debtor is assigned to. |
| `connectors[].status_feedback` | boolean | no | `true` |  | `true` takes status and due date changes from ClickUp back by webhook; needs `webhook_secret_env`. |
| `connectors[].status_map` | map of string | no | `{}` | keys: 1 to 100 characters, values: one of `"open"`, `"done"`, `"dropped"` | Commitment state (`open`, `done`, `dropped`) per ClickUp status name; an unmapped status changes nothing. |
| `connectors[].webhook_secret_env` | string | no |  | pattern `^GROUNDNOTE_CONNECTOR_[A-Z0-9_]{1,64}$` | Name of the environment variable holding the webhook's `X-Signature` secret; required with `status_feedback`. |

## sealed

| Key | Type | Required | Default | Allowed values / limits | Description |
|---|---|---|---|---|---|
| `sealed` | object | no |  |  | Sealed entries: tiers per scope and kinds (architecture.md §16.3); without it nothing is sealed. Keep it absent in production for now. |
| `sealed.scopes` | map of object | yes |  | keys: pattern `^[a-z][a-z0-9-]{1,39}$` | Scopes with sealed entries and their tier; a scope not listed has none. |
| `sealed.scopes.<key>.tier` | string | yes |  | one of `"standard"`, `"strict"` | Which recipient chains the scope has: `strict` only the strict chain, `standard` also the standard chain with one always-on holder. |
| `sealed.scopes.<key>.detection` | string | no | `"off"` | `"off"` | Detection of sealed values at intake; only `off` until detectors are built. |
| `sealed.kinds` | map of object | yes |  | keys: pattern `^[a-z][a-z0-9-]{1,39}$` | Kinds of sealed entries by name, such as `tax-id`, with their form and floor. |
| `sealed.kinds.<key>.form` | string | yes |  | one of `"value"`, `"document"` | `value` for a short value such as a tax ID, `document` for a file such as an ID card scan; a `document` kind needs `min_tier: "strict"`. |
| `sealed.kinds.<key>.min_tier` | string | no |  | `"strict"` | `strict` keeps the kind off the standard chain in every scope; drafts of the strict chain carry it as `kind_floors`. Required for a `document` kind. |
| `sealed.kinds.<key>.valid_until` | boolean | no |  |  | `true` lets an entry of the kind carry a `valid_until` day, such as the expiry of an ID card. |
| `sealed.subject_types` | array of string | no | `"person"`, `"organisation"` | at least 1 item, each: pattern `^[a-z][a-z0-9_]{1,29}$` | Entity types a sealed entry may name as its subject; `person` and `organisation` unless set. |
| `sealed.max_document_bytes` | integer | no | `20971520` | 1 to 20971520 | Largest document in bytes on `POST /v1/sealed`; its multipart body may be 16 KiB larger, a JSON value keeps 256 KiB. 20 MiB unless set, never more. |
| `sealed.purposes` | map of object | no | `{}` | keys: pattern `^[a-z][a-z0-9-]{1,39}$` | Purposes an operation may name, by code, such as `tax-filing`; an operation with a code not listed is refused. None unless set. |
| `sealed.purposes.<key>.basis` | string | yes |  | one of `"art-6-1-b"`, `"art-6-1-c"`, `"art-6-1-f"`, `"art-2-2-c"` | The legal basis of the purpose under the GDPR. |
| `sealed.purposes.<key>.scopes` | array of string | no |  | each: pattern `^[a-z][a-z0-9-]{1,39}$` | Scopes the purpose may be used in; every scope under `sealed.scopes` unless set. |
| `sealed.release` | object | no | `{"operation_max_days":7,"auto_wait_s":20,"delivery_ttl_s":30}` |  | Bounds of releases under signed operations. |
| `sealed.release.operation_max_days` | integer | no | `7` | 1 to 7 | Days an operation may run after it was drafted and after its signer's clock; only lowers the bound of 7 days the signer tool and the holders hold. |
| `sealed.release.auto_wait_s` | integer | no | `20` | 0 to 30 | Seconds a release request waits for the key holder's outcome before it answers `202 release-pending`; 0 answers at once. 20 unless set, never more than 30. |
| `sealed.release.delivery_ttl_s` | integer | no | `30` | 1 to 120 | Seconds the host holds a value released to the sink `caller` in memory for the requesting grant's one fetch; then it is zeroed. 30 unless set, never more than 120. |
| `sealed.channel` | object | no |  |  | The key-holder channel on a private interface (HTTPS, holders pin its key); closed unless set. |
| `sealed.channel.listen` | object | yes |  |  | Where the key-holder channel listens; it opens only with the TLS key of `groundnote keyholder channel init`. |
| `sealed.channel.listen.host` | string | yes |  |  | Address the key-holder channel binds: loopback, RFC 1918, 100.64.0.0/10 or fc00::/7; any other address is refused. Under Docker publish the port on this private address only. |
| `sealed.channel.listen.port` | integer | yes |  | 1 to 65535 | TCP port of the key-holder channel (HTTPS). |
| `sealed.integrity` | object | no |  |  | The host's integrity report, written by the root-owned reporter on the host (architecture.md §16.16); not read unless set, and doctor fails while `channel` is set without it. |
| `sealed.integrity.report_dir` | string | yes |  |  | Directory inside the container that holds the reporter's `report.json`, mounted read-only (`-v <dir>:<dir>:ro`); the service reads the report from it at each request and refuses it unless the directory is a read-only mount and the file belongs to root. |
