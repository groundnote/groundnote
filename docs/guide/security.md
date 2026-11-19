# Security for operators

Groundnote stores what your company knows and lets agents read it. This page lists what **you** must do to run
it safely. The design reasons are in the [threat model](../security/threat-model.md).

## Checklist

Work through this list before real data goes in. `groundnote doctor` checks several items for you.

```sh
docker exec groundnote groundnote doctor
```

- [ ] **Put Cloudflare Access in front** and run with `GROUNDNOTE_AUTH_MODE=cloudflare-access`.
- [ ] **Create three Access applications** with separate audiences: `/mcp`, `/approval` and the rest of `/v1/*`.
- [ ] **Give grants the minimum rights**, per scope. Service tokens never get `decide`.
- [ ] **Create keys** (`/keys`), keep them outside the data and backup folders, and **keep a second copy** in a vault.
- [ ] **Encrypt the disk** under the data directory and state it with `"at_rest": {"kind": "volume"}`.
- [ ] **Limit providers per scope** with `providers_allowed`. Start with `[]` or `["local"]`.
- [ ] **Leave stage c (reranker) off** unless the scope may send text to TypeSafe AI in the USA.
- [ ] **Decide on extraction** and its provider before switching it on ([Extraction](extraction.md)).
- [ ] **Back up and test a restore** ([Backup, restore, upgrade](backup-restore-upgrade.md)).
- [ ] **Keep secrets out of files and logs**: environment variables only.
- [ ] **Know how to erase a person's data** (redaction, below).

### 1. Access and authentication

Run Groundnote behind Cloudflare Access with Managed OAuth on the MCP application. The service verifies the
`Cf-Access-Jwt-Assertion` header against your team's keys. Create three Access applications with **separate
audiences** for `/mcp`, `/approval` and the other `/v1/*` paths, so an MCP token is useless on the approval routes.
If you use feeders, add a bypass policy for `/v1/events/*`, because mail and meeting providers cannot sign in; the
service checks their signatures itself. Configuration keys: `access.team_domain`, `access.aud_mcp`,
`access.aud_approval`, `access.aud_api` ([Configuration reference](configuration-reference.md)).

An agent that signs in on its own (for example with a one-time PIN) can get a fourth Access application on its own
hostname in front of `/mcp`, with a policy that admits only the agent's address. Put its audience in
`access.aud_mcp_agent` and the same addresses in `access.agent_emails`: Groundnote then accepts that audience only
for those addresses, on `/mcp` only, so a person who signs in there never reaches their own grant. Each agent
address still needs its own person grant with the rights you give it; on `/approval` it is refused whatever its
grant says. Turn on Managed OAuth on this application as well, so MCP clients can sign in there, and route only
`/mcp` of its hostname to Groundnote. Groundnote's `401` names the protected-resource metadata under `public_url`,
which sits behind the first MCP application, not behind this one. A program that needs no address of its own reads
with an agent grant and a Cloudflare service token instead (section 2).

> [!WARNING]
> `dev-token` mode (a shared bearer token) is for local tests only. Never publish its port on a public interface.
> Its approval sessions cannot be revoked before they expire (8 hours); only changing `GROUNDNOTE_SESSION_SECRET`
> ends all of them.

The default bind is `127.0.0.1:8794`. The operations socket is a Unix socket in the data directory with its own
token and has no network port.

### 2. Tokens and grants with minimum rights

A **grant** gives a person or a service access to named scopes with named rights. Rights are `read`, `propose`,
`decide`, `redact`, `extract` and `handoff`. Give each token only what it needs.

| Who | Rights | Notes |
|---|---|---|
| Program that searches on `/mcp` | `read` (agent grant) | One agent grant per program, with an expiry (below). A service grant does not work on `/mcp`. |
| Assistant that files proposals | `read`, `propose` | The person grant of the person it works for. Cannot confirm, reject or revoke. No MCP tool can. |
| Program on the HTTP API `/v1/*` | `read`, `propose` (service grant) | Feeders, scripts, the paperless connector. |
| Approver | `read`, `decide` | A person, signed in through Access. |
| Person who erases data | `redact` (plus `decide` to approve) | `redact` is for persons only; a service grant with it is refused. |
| Extraction runner | `extract` | Nothing else ([Extraction](extraction.md)). |

```sh
( umask 077
  mkdir -p ~/.config/groundnote-service
  docker exec groundnote groundnote grants add --kind service --scope sales --rights read --label "report script" > ~/.config/groundnote-service/report-script.token )
docker exec groundnote groundnote grants list
docker exec groundnote groundnote grants disable service:3
```

The token file is readable only by you (`umask 077`, kept to these lines by the parentheses) and lies outside any project folder, so that no commit or sync
picks it up. `service:3` stands for the id printed by `grants list`. Service tokens are shown once and stored only as SHA-256
hashes. A leaked token is disabled with `grants disable`.

**Agent grants** (`--kind agent`) are how a program reads on `/mcp` without a person who signs in. A service
grant never applies on `/mcp`, and its token or Cloudflare service token there answers `401`: on `/mcp` a
service token works only together with an agent grant for its Client ID. An agent grant

- holds only `read`, never more; there is no `--rights` for it;
- always expires, after 1 to 90 days (`--expires-in`); `groundnote doctor` warns 7 days ahead and for an expired
  grant that is still active (`agent-grants`);
- may call only an allow-list of twelve read tools and is offered only the prompt `prepare_reply`; a read tool added
  later stays closed to it until it is listed;
- writes nothing but its `search_log` rows (the audit of every call) and stage c spend booked to its own grant,
  capped by `monthly_cap_usd_per_grant` and, with all other agents together, by `monthly_cap_usd_agents`. It runs no
  check before quoting and fills no shared cache.

Behind Access it logs in with a Cloudflare service token, admitted by a Service Auth policy on the `/mcp`
application; without Access with a `gna_` bearer token, which `cloudflare-access` mode never reads. Steps, check
and way back for both: [Connect an MCP client](mcp-clients.md#a-program-of-its-own-agent-grant).

```sh
docker exec groundnote groundnote grants add --kind agent --scope sales --expires-in 30 \
  --access-common-name 0123456789abcdef0123456789abcdef.access --label "nightly report"
docker exec groundnote groundnote grants disable agent:2
```

### 3. Keys and their second copy

Backups and exports are encrypted to one `age` key per scope. The key files live under `GROUNDNOTE_KEY_DIR`
(`/keys` in the container), **outside** the data and backup folders.

```sh
docker exec groundnote groundnote key create --instance
docker exec groundnote groundnote key create --scope sales
docker exec groundnote groundnote key list
```

> [!CAUTION]
> Keep a second copy of every key file in a vault (password manager or hardware-protected store). Losing the disk
> without the copy makes every backup unreadable. Groundnote cannot restore a lost key.

Rotation and discarding: [Backup, restore, upgrade](backup-restore-upgrade.md).

### 4. Encrypted disk

Groundnote does not encrypt its SQLite files. Put the data directory on an encrypted volume (LUKS on Linux,
FileVault on macOS, an encrypted cloud disk) and state it with `"at_rest": {"kind": "volume"}`. Without
`at_rest` the service does not start. Where `doctor` cannot see the volume, set `at_rest.attested_at` to a date and
renew it within 365 days. The data directory is mode `0700` and the files `0600`; the service refuses to start
otherwise. Details: [Data at rest](../security/data-at-rest.md).

A value released to the sink `caller` is held in memory only, for at most `sealed.release.delivery_ttl_s`. Node cannot
lock memory, so run the host without swap (or with encrypted swap only) and without core dumps (`LimitCORE=0` in the
unit, see [Install without Docker](install-bare-metal.md); `--ulimit core=0` or `ulimits: { core: 0 }` for the
container, see [Install with Docker](install-docker.md)).

### 5. Providers per scope

`providers_allowed` lists which outside services may process a scope's text. Allowed values: `local`, `voyage`,
`openai`, `jina`, `typesafe`, `anthropic`. A stage or extraction job whose provider is not listed does not run for
that scope. What each provider sees:

| Feature | Provider | What leaves your server |
|---|---|---|
| Full-text search (stage a) | none | Nothing. |
| Local embeddings (stage b) | `local` | Nothing. |
| Reranker (stage c) | `typesafe` (USA) | The query, candidate rule texts and candidate Notion passages. Never a passage that contains a secret, never proposals. |
| Check before quoting | Notion | Only a request for a page's edit time. No text. |
| Extraction | `anthropic` | Source text, window by window. |

Stage c also needs `"reranker": true` on the scope. Set it only for scopes whose text may go to the USA, and
read the provider's terms yourself: [Providers](../providers.md).

### 6. Redaction: erasing a person's data

When a person asks you to delete data about them (GDPR Article 17), use redaction. It replaces the content with a
marker, keeps a record that a redaction happened, and removes search entries and archives.

- It is **only** available on the approval page, to a signed-in person with the right `redact`, in two steps: a
  preview, then a confirmation where the target is typed again. There is **no CLI command**, no MCP tool and no
  API route for service tokens.
- Open `/approval/redact?scope=<scope>` and enter the target, for example `rule/<id>` or `source/<id>`.
  `<scope>` is the scope name; `<id>` is the id shown on the rule or source page.
- Backups made before the redaction still hold the old text. Rotate the scope key and discard the old one, or let
  the copy expire (`backup.retention_days`). A Litestream replica needs a reseed.
- `groundnote doctor` checks the redaction state (`redaction-*`, `secure-delete`).

Details: [Redaction](../redaction.md) and [Data at rest](../security/data-at-rest.md).

### 7. Logs without secrets

The service logs method, route, status, duration, grant id, scope names and error codes. It never logs request
bodies, source text, quotes, tokens, cookies or provider keys. Secrets come from environment variables only; the
config file refuses to hold them. Do not paste tokens into tickets or chat. When you share logs, they already
contain no content, but check them before posting.

## What stays risky

- **Prompt injection.** Mail and transcripts are untrusted. They can only create proposals. Mandatory exceptions
  send suspicious ones to a person. A person who confirms without reading is the weak point.
- **Autonomy is a trade-off.** In `autonomous` or with classes on `auto`, a forged meeting participant can get a
  sensitive rule adopted ([Approval and autonomy](approval-and-autonomy.md)).
- **Outside providers.** Once text goes to Anthropic or TypeSafe AI, their terms apply.
- **Backups of erased data** exist until their key is discarded or retention ends.
- **No encryption by Groundnote itself.** A running host with the disk unlocked exposes everything on it.
- **Single maintainer.** Fixes can take days. Read [security policy](../../SECURITY.md) to report a problem
  privately.

## Sealed store: what stays risky on the host

The sealed store keeps values such as tax ids out of the host's reach: the host holds no private key and no value,
and nothing is released without an operation a signer signed ([SECURITY.md](../../SECURITY.md#sealed-store),
[architecture.md §16.1](../architecture.md)). These limits stay, by design. The ones that concern the always-on
holder's machine (host and holder on one machine, root on the holder's machine, a fresh holder state) stand in the
holder's release guide ([What stays risky on the always-on holder's
machine](holder-release.md#what-stays-risky-on-the-always-on-holders-machine)), which stays in the repository.

- **Revocations can be withheld.** A revocation (`revoke-op`, `lock`, `delete`) reaches the holder through the host and
  over the direct path of the signer tool ([Open the key-holder channel](keyholder-channel.md#the-direct-path-for-revocations)).
  A `revoke-op` the host withholds and the direct path does not deliver binds at the latest when its operation
  expires, at most 7 days after signing. A `lock` or `delete` a holder never got does not bind operations signed
  before it until they expire, and another signer whose tool does not know the revocation, or a signer tool that lost
  its list, may sign a new operation naming that value. Against an active root on the host, and against both of
  these, only two things work: the **holder stop** on the holder's own machine
  ([Stop and resume](keyholder-channel.md#stop-and-resume)) and switching the host off at the provider (against a
  wrongly signed operation, the holder's caps limit the damage as well). Check the receipts with
  `groundnote sealed revocations status`: it exits 1 with `sealed-revoke-unreceipted` while a holder lacks a receipt
  or cannot be reached, and in the first release it always names the interactive holders, which have no direct path
  yet ([The direct path for revocations](keyholder-channel.md#the-direct-path-for-revocations)).
- **Renames and labels.** Whoever may call `entity_update` (an agent with `propose` included), or a host under active
  root, can rename the subject a sealed value belongs to. A new name binds only after two acts of a person: a single
  confirmation of the name and a confirmation in `display`. A person who accepts a misleading name twice is not
  caught, so read the name and the sealed label the signer tool shows before you confirm
  ([architecture.md §16.6, §16.8](../architecture.md)). The first release has no `display` yet: after a confirmed
  rename the host refuses releases of that value with `409 sealed-unconfirmed` until the name is again the one a
  signer confirmed and a person has confirmed that name again.
- **The integrity manifest sees only what it covers.** The served report is the service's word, a change made and
  taken back between two runs is never reported, and binaries, PAM modules and `/etc/shadow` are not in it. The full
  list is in [Report the host's integrity](host-integrity.md#what-the-report-does-not-show).
- **Root-session push without status and binding.** In the first release `groundnote doctor` does not show whether the
  journal service of the root-session push runs, and the manifest does not bind its files. A root who stops or swaps
  the service is noticed at best by the missing heartbeat at your dead-man check, and not at all if it keeps pinging
  with the service's credentials ([Push every root session to your notifier](root-session-push.md#6-turn-on-the-journal-service)).
- **A new epoch from an online signer stays unpinned.** The always-on holder and the CLI on your machine (`groundnote sealed chain pin`) pin a new epoch,
  strict or standard, that an online signer signed only after an interactive holder confirmed it, and the first
  release has no interactive holder. Such an epoch stays unpinned: the holder keeps the one before, and once the host
  holds the new epoch, `groundnote sealed create` and `groundnote sealed op sign` stop with `sealed-pin-behind`. So sign
  every new epoch with the recovery signer before you run `groundnote sealed chain submit`; the holder and the CLI pin
  that one at once ([architecture.md §16.14 P4](../architecture.md)).
- **Two checks are not yet proven on real hardware.** Spike S8: the signer tool shows what it signs, rendered from the
  bytes it signs, before Secretive asks for Touch ID; the tests check the rendering, and the manual proof with a
  Secretive key on a Mac is still open. Read what the tool prints before you type `ja`. Spike S2b, whether a process of
  another macOS user can trigger the Touch ID prompt of `age-plugin-se`, concerns the interactive holder, which comes in
  a later release ([architecture.md §16.12](../architecture.md)).
- **No hardening against root on the host beyond the contract.** Root on the host can change what the host serves:
  the reports, the labels, which revocations it relays and which requests it hands on. As long as no holder runs on
  the same machine, it cannot decrypt a value the host stores, and it cannot make a holder release without an
  operation a signer signed. A value or document the host seals itself (through `sealed_create`, or in the body of
  `POST /v1/sealed`) passes through the host's memory in plain text, where such a root can read it; seal what root on
  the host must not see with `groundnote sealed create` on your own machine, which encrypts it there. Groundnote adds
  no defence against such a root beyond that (decided 2026-11-17).
  When the host looks changed, set the holder stop first and look second.

Related: [Threat model](../security/threat-model.md), [FAQ](faq.md), [Operations](operations.md).
