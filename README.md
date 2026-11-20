<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/wordmark-dark.svg">
    <img src="assets/brand/wordmark-light.svg" alt="Groundnote" width="340">
  </picture>
</p>

<p align="center">
  A self-hosted MCP server that keeps the rules from your meetings and mail
  with quote, source and date, so your assistant can find them again.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-2E6A4C"></a>
  <a href="https://github.com/groundnote/groundnote/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/groundnote/groundnote/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/groundnote/groundnote"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/groundnote/groundnote/badge"></a>
  <a href="https://github.com/groundnote/groundnote/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/groundnote/groundnote?color=2E6A4C"></a>
  <a href="#status"><img alt="Status: early, unreleased" src="https://img.shields.io/badge/status-early%2C%20unreleased-55615A"></a>
</p>

<p align="center">
  <img src="assets/readme/demo-search.svg" alt="A terminal sends a customer's question about a frame in RAL 9005 to a local Groundnote. The answer is a rule from a March meeting, with the quote, the speaker and the minute in the recording." width="668">
</p>

<p align="center"><sub>A real search against a local instance with invented data, formatted by <a href="examples/demo/hit.jq"><code>examples/demo/hit.jq</code></a>.</sub></p>

## Why

In a workshop meeting in March, Mara says: "matte black frames need two extra days in the oven."
In November a customer writes "Could you paint my frame in RAL 9005 by Friday?", and nobody
remembers the meeting, let alone that "RAL 9005" is the paint the workshop calls matte black.

Groundnote keeps that sentence as a rule, together with the meeting it came from and the minute
it was said. A person confirms it once. When the mail comes in, the assistant asks Groundnote and
gets the rule back with its quote and date, and a "still valid?" hint once nobody has confirmed
or reviewed it for 180 days (configurable). Groundnote decides nothing and sends nothing anywhere: it tells you what was said, by whom
and when.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/flow-dark.svg">
  <img src="assets/readme/flow-light.svg" alt="Four steps: capture a meeting or mail, an assistant proposes a rule with a quote, code adopts it by the scope's mode or a person approves it on a separate page, search answers with the rule and its source." width="640">
</picture>

1. **Capture.** The meeting transcript or the mail is posted to `POST /v1/sources`, and Groundnote
   stores it as it arrived. Feeders for Jamie and Microsoft Graph (mail, optional Teams chats) do this on their own
   ([docs/feeders.md](docs/feeders.md)); `groundnote sources import` loads files, and your own script can call the API.
2. **Propose.** An assistant reads it and calls `propose_rule` with a statement and a quote. The
   quote has to be in the stored source (for a meeting, within two minutes of the given time),
   otherwise the proposal is refused. A `manual` proposal, typed in without a stored source, has
   nothing to check against; the approval page marks it as unchecked.
3. **Approve.** What happens next is set per scope in `groundnote.json`. In mode **C `manual`**
   (the default without an `approval` block) every proposal waits for a person, who confirms,
   edits or rejects it on the approval page, a separate login. In mode **A `autonomous`** and
   **B `classified`** (B holds back rules that touch a sensitive class) deterministic code adopts
   the rest, never a model. Mandatory exceptions (payment data, access data, contradictions,
   injection signals, unchecked quotes, external senders with sensitive content, uncertain cases)
   wait for a person in every mode; a proposal that carries a password or key is refused. An
   auto-adopted rule is marked as such in every answer and can be retracted. None of the 18 MCP
   tools can confirm anything. Details: [docs/approval-modes.md](docs/approval-modes.md).
4. **Answer.** `search_rules` returns bundles: the rule, its quote and source, earlier and later
   versions, contradicting and related rules, and where it sits in your structure.

Rules are never edited in place. A change is a new version, and the old one points to its
successor.

## Search

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/search-dark.svg">
  <img src="assets/readme/search-light.svg" alt="Stage a (lexical, local) and stage b (a local embedding model, off by default) are fused; stage c, a reranker in the USA, is off by default. Every answer says which stages ran." width="640">
</picture>

Stage **a** runs on your machine and is always on. It handles spelling, word forms, German compound
words, typos and your synonym list, which is how "RAL 9005" finds "matte black" in the demo.
Stage **b** embeds rules and queries with a local ONNX model (IBM's
`granite-embedding-311m-multilingual-r2`, fetched once with `groundnote model fetch`) and fuses its ranks with stage
a; nothing leaves your machine. Stage **c** sends the best candidates to TypeSafe AI's JEV reranker,
which re-orders them, within a monthly cap. Both are off by default and switched on in
`groundnote.json` (`search.semantic`, `search.reranker`, see
[docs/search/stages-b-c.md](docs/search/stages-b-c.md)). Every response lists each stage as `ran`,
`off`, `failed`, `budget`, `not-allowed` or `skipped`, so you can tell when a stage did not run.

Measured on the held-out set in [`eval/`](eval/lexical/results/latest.md): 300 invented rules and
137 queries that were written after tuning and never used for it.

| | Plain full-text | Stage a, defaults |
|---|---|---|
| Relevant rules in the top ten (recall@10) | 67 % | 75 % |
| Rank of the first relevant hit (MRR, 1.0 = always first) | 0.66 | 0.80 |
| Outdated version ranked above the current rule | 86 % | 7 % |
| Questions without an answer that still get a confident hit | 17 % | 25 % |
| Search time, 95th percentile | 1.2 ms | 1.7 ms |

The last two rows got worse, which is the price of the extra variants.
[docs/search/lexical.md](docs/search/lexical.md) shows every set and what each step adds.

Stages b and c, measured on the synthetic set in [`eval/semantic/`](eval/semantic/results/latest.md)
(300 rules, 180 queries, through the real search), still with `bge-m3`, the default before granite; granite-311m
matched or beat it on stages a + b ([model comparison](eval/semantic/results/model-comparison.md)):

| | a | a + b | a + b + c |
|---|---|---|---|
| Relevant rules in the top five (recall@5) | 73 % | 84 % | 90 % |
| Rank of the first relevant hit (MRR) | 0.83 | 0.89 | 0.98 |
| Questions without an answer that still get a hit | 16 of 16 | 16 of 16 | 5 of 16 |
| Search time, median / 95th percentile | 5 / 8 ms | 25 / 114 ms | 241 / 309 ms |

Stage b helps most with paraphrases (recall@5 30 % → 54 %) and with questions asked in the other
language, German or English (48 % → 85 %). Only stage c filters questions without an answer. The
JEV calls of the whole run cost 0.06 USD; with the model loaded the measuring process used 6.6 GB
of memory.

On real data (52 queries, 12 of them without an answer, no content published) the hit rate in the
top five is 0.83 for a, 0.88 for a + b and 0.85 for a + b + c at threshold 0.3, with 11, 11 and 5
false alarms of 12. That is why a lookup uses 0.3 and a search for an incoming message 0.5
(`search.reranker.threshold` and `threshold_proactive`, [docs/providers.md](docs/providers.md)).

**Our recommendation: switch stage c on.** It stays optional and off by default, because it sends text to
a service in the USA (see [Privacy and the JEV reranker](#privacy-and-the-jev-reranker)). In the
measurements above it is the only stage that filters questions without an answer (16 of 16 → 5 of 16 still
get a hit on the synthetic set, 11 → 5 false alarms of 12 on real data), and on the synthetic set it raises
recall@5 from 84 % to 90 % and MRR from 0.89 to 0.98. On real data the hit rate in the top five dropped
slightly, 0.88 → 0.85. The price was about 200 ms per search and 0.06 USD for the whole measuring run.
The same service can also judge whether a quote carries the statement drawn from it
(`memory.scopes.<s>.jev_uses` with `support`, [docs/memory.md](docs/memory.md)); the trust rules
`operator-self` and `two-sources` need it. We run both in every scope of our own instance.

## Data model

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/schema-dark.svg">
  <img src="assets/readme/schema-light.svg" alt="A scope is one SQLite file. It holds an entity tree, rules with versions, and sources with the quote each rule came from." width="640">
</picture>

Each **scope** (a team, a customer area, a project) is its own SQLite file, with no joins across
files. Searching several scopes has to be asked for and is only allowed when the grant
covers all of them. Inside a scope, **entities** (customers, projects, topics, people) form one tree
of any depth, and **links** tie them to rules and sources. More in [docs/graph.md](docs/graph.md).

## Quickstart

There is no published image before the first release, so build it from this repository. This runs
in **dev-token mode**, which is meant for your own machine only.

```sh
git clone https://github.com/groundnote/groundnote.git && cd groundnote
docker build -t groundnote .

cat > groundnote.json <<'EOF'
{
  "instance": "local",
  "zone": "Europe/Berlin",
  "public_url": "http://127.0.0.1:8794",
  "scopes": [{ "name": "workshop", "providers_allowed": [] }],
  "search": {
    "synonyms": [["matte black", "ral 9005"]],
    "semantic": { "enabled": false },
    "reranker": { "enabled": false }
  },
  "backup": { "kind": "copy", "directory": "/backups", "deadman_url": "https://example.org/ping", "retention_days": 30 },
  "at_rest": { "kind": "volume" }
}
EOF

export GN_MCP_TOKEN="$(openssl rand -hex 32)" GN_APPROVAL_TOKEN="$(openssl rand -hex 32)"
docker run -d --name groundnote -p 127.0.0.1:8794:8794 -v groundnote-data:/data \
  -v groundnote-backups:/backups -v groundnote-keys:/keys -e GROUNDNOTE_KEY_DIR=/keys \
  -v "$PWD/groundnote.json:/app/groundnote.json:ro" -e GROUNDNOTE_CONFIG=/app/groundnote.json \
  -e GROUNDNOTE_AUTH_MODE=dev-token -e GROUNDNOTE_HOST=0.0.0.0 -e GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK=true \
  -e GROUNDNOTE_DEV_MCP_TOKEN="$GN_MCP_TOKEN" -e GROUNDNOTE_DEV_APPROVAL_TOKEN="$GN_APPROVAL_TOKEN" \
  -e GROUNDNOTE_DEV_IDENTITY=you@example.org \
  -e GROUNDNOTE_SESSION_SECRET="$(openssl rand -hex 32)" -e GROUNDNOTE_OPS_TOKEN="$(openssl rand -hex 32)" \
  groundnote

curl -sf --retry 30 --retry-all-errors --retry-delay 1 localhost:8794/health >/dev/null
docker exec groundnote groundnote scope create workshop
docker exec groundnote groundnote key create --instance
docker exec groundnote groundnote key create --scope workshop
docker exec groundnote groundnote grants add --kind person --email you@example.org \
  --scope workshop --rights read,propose,decide
```

The volumes on `/backups` and `/keys` are mandatory: without them the image refuses to start or to
back up, because keys and copies on the container's own layer would be gone with the container. The
port is published on `127.0.0.1` only; the `ALLOW_NON_LOOPBACK` switch is there because the
process listens on all interfaces inside the container. Never publish the port on a public
interface in dev-token mode. The grant lets the dev identity use the
scope; without it every MCP call answers `unauthorized`. The config has no `approval` block, so
the scope runs mode C and every proposal waits for you. `at_rest` is required and states that the
data directory lies on an encrypted volume: use a machine with an encrypted disk, or `docker exec
groundnote groundnote doctor` tells you what is missing. Backups and exports are encrypted to the keys
in `/keys`, which stay outside the data and backup folders; keep a second copy of each in a vault. Nothing is
backed up until an OS timer runs `groundnote backup nightly` ([docs/backup.md](docs/backup.md)); only
that command pings `deadman_url`.

Then connect Claude Code to it:

```sh
claude mcp add --transport http groundnote http://127.0.0.1:8794/mcp \
  --header "Authorization: Bearer $GN_MCP_TOKEN"
```

Ask Claude to file a rule from a text you paste, then open <http://127.0.0.1:8794/approval>, sign
in with `$GN_APPROVAL_TOKEN` and confirm it. For Claude on the web or desktop, add a custom
connector with `https://<your host>/mcp`; in production that means Cloudflare Access in front,
described in [docs/configuration.md](docs/configuration.md#production-cloudflare-access).
The next section shows the same connection for other clients.
[docs/agents.md](docs/agents.md) shows example conversations, and
`docker exec groundnote groundnote help` lists all CLI commands ([docs/cli.md](docs/cli.md)).

To search from a terminal as in the demo above, create a read-only service token and send the text
to the HTTP API:

```sh
GN_TOKEN="$(docker exec groundnote groundnote grants add --kind service --scope workshop --rights read)"
curl -s localhost:8794/v1/search -H "authorization: Bearer $GN_TOKEN" \
  --json '{"scopes":["workshop"],"text":"Could you paint my frame in RAL 9005 by Friday?"}'
```

## Connect your MCP client

Groundnote speaks Streamable HTTP at `/mcp`, so a client needs the URL and a token. The examples
use the local server from the quickstart. In production the URL is `https://<your host>/mcp`
behind Cloudflare Access ([docs/configuration.md](docs/configuration.md#production-cloudflare-access)).
Keep the token out of files you commit.

**Claude Code**

```sh
claude mcp add --transport http groundnote http://127.0.0.1:8794/mcp \
  --header "Authorization: Bearer $GN_MCP_TOKEN"
```

**Claude Desktop and claude.ai:** add a custom connector with `https://<your host>/mcp`. These
clients need an address they can reach over HTTPS, so the local URL does not work here.

**Cursor:** `.cursor/mcp.json` in your project, or `~/.cursor/mcp.json` for all projects. Cursor
reads the token from the environment.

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

**VS Code:** `.vscode/mcp.json`. VS Code asks for the token once and stores it.

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "groundnote-token",
      "description": "Groundnote MCP token",
      "password": true
    }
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

## Security

Text from mails and transcripts is treated as untrusted. It can only become a proposal, quotes
and names leave the server inside marked blocks, and the approval page shows a warning next to a
quote that looks like an instruction. The MCP, approval and API routes each need their own
Cloudflare Access audience, so a stolen MCP token cannot approve anything; in modes A and B only
code can adopt a proposal, and the mandatory exceptions still wait for a person. Secrets come only from
the environment, and the server refuses to start when the data directory is readable by others.
The threat model is in [docs/security/threat-model.md](docs/security/threat-model.md); report
vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Privacy and the JEV reranker

Stage c sends the search query **and the candidate rule texts** to TypeSafe AI, which processes
them in the **USA**. It is off by default, and a scope can only use it when it sets
`reranker: true` and its `providers_allowed` list names `typesafe`; the API key comes from the
environment. With `jev_uses` holding `support`, a quote window of each proposal goes there as well: a
header with sender, title and date, and the quote with up to two segments or paragraphs of context on each
side, at most 4000 characters ([docs/memory.md](docs/memory.md), "Quote support"). With `relation`
unconfirmed proposals go; attachments never go. Each use is switched per scope and off by default.
Emptying a scope's `jev_uses` stops these uses; if the scope trusts `operator-self` or `two-sources`
(`approval.scopes.<s>.trust`), remove those first, since they need `support` and the configuration does not
load without it (`trust-operator-without-support`, `trust-two-sources-without-support`). To stop stage c
as well, then remove `typesafe` or `reranker: true`; `jev_uses` without the scope's reranker does not load
either (`memory-jev-needs-reranker`).
Stages a and b never send text anywhere: b runs a local model, and API providers for
it are not built. Read
[docs/providers.md](docs/providers.md) for the data flow and the provider's terms before you
switch it on.

## Status

Groundnote is early and unreleased; the API may still change.

**Built:** search stages a, b (local embeddings) and c (JEV reranker with a monthly cap), the approval
page with approval modes A, B and C for rules and for structure
([docs/structure-adoption.md](docs/structure-adoption.md)), the knowledge graph with its review page,
the feeders for Jamie and Microsoft Graph ([docs/feeders.md](docs/feeders.md)), the MCP server
(27 tools, 7 prompts), the HTTP API, Markdown export, the `groundnote` CLI as a thin API client with
`doctor`, and backup runs, restore probes and `backup nightly` for an OS timer, plus `backup verify`
and `restore --to`; erasure with a tombstone from the approval page
([docs/redaction.md](docs/redaction.md)), and backups and exports encrypted to a key per scope.

**Sealed store, for test instances only:** values and documents sealed to key holders, with the always-on
holder, the signer tool and the direct path for revocations; the state of each part is in
[docs/architecture.md §16.14 and §16.15](docs/architecture.md). The first release ships it
without the interactive holder: its window and local socket, `lock` and `delete`, intake and the DMS,
`display` and `restore` follow in a later release. Until then no software answers for an interactive holder, so
`groundnote sealed revocations status` names every interactive holder as without a receipt and exits 1. The `sealed` block stays out
of a production `groundnote.json` until the store is complete
([Open the key-holder channel](docs/guide/keyholder-channel.md)).

**Not built yet:** API providers for stage b, a digest and a model classifier for the approval modes,
Litestream supervision by the service, the interactive holder of the sealed store and what depends on it. What comes
next and in which order is in [docs/architecture.md §15](docs/architecture.md#15-next-slices);
proposals measured on real data are in [docs/roadmap.md](docs/roadmap.md), changes in the
[changelog](CHANGELOG.md).

## Documentation

- [Operator guides](docs/guide/README.md): install, configure, connect sources, back up and run an instance; [llms.txt](llms.txt) is the entry point for AI assistants
- [Configuration](docs/configuration.md): `groundnote.json`, environment variables, Cloudflare Access, backup
- [Architecture](docs/architecture.md): the contract for data model, API and authentication
- [Approval modes](docs/approval-modes.md) A/B/C, classification and retract
- [CLI](docs/cli.md): every command, `doctor` and the nightly backup run
- [Knowledge graph](docs/graph.md) and [guide for agents](docs/agents.md)
- [Lexical search](docs/search/lexical.md) and its measurements; [stages b and c](docs/search/stages-b-c.md) and [their measurement](eval/semantic/results/latest.md)
- [Backup](docs/backup.md), [threat model](docs/security/threat-model.md), [data at rest](docs/security/data-at-rest.md)
- [Glossary](docs/glossary.md) of the German contract terms, and the [deviations](docs/abweichungen.md) from that contract

## Contributing

Bug reports, questions and pull requests are welcome. Every commit needs a DCO sign-off
(`git commit -s`); [CONTRIBUTING.md](CONTRIBUTING.md) explains the setup and the tests, and the
[Code of Conduct](CODE_OF_CONDUCT.md) applies everywhere in the project. What comes next is in the
[roadmap](ROADMAP.md), and [GOVERNANCE.md](GOVERNANCE.md) says who decides.

## Maintained by

Groundnote is maintained by Ruben Sylvester ([`rubensyv` on GitHub](https://github.com/rubensyv)).

## License

[Apache License 2.0](LICENSE). Copyright 2026 Ruben Sylvester.

[Kurzfassung auf Deutsch](README.de.md)
