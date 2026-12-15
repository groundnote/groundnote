# Operate an instance

Daily care of a running instance: what `groundnote doctor` says, what runs at night, where the logs
are, and what to do when something fails.

## Prerequisites

- A running instance ([Install with Docker](install-docker.md) or [Install without Docker](install-bare-metal.md)).
- Shell access as the service user (bare metal) or `docker exec groundnote …` (Docker). The commands
  below are written without the `docker exec groundnote` prefix.

## Steps

1. Run `doctor` after every install, update or config change, and when something looks wrong.

   ```sh
   groundnote doctor
   groundnote doctor --json | jq '.checks[] | select(.status != "ok")'
   ```

   `doctor` only reads. It prints one line per check with a status and, for `warn` and `fail`, a remedy.
   Exit codes: `0` no `fail`, `3` at least one `fail`, `1` no report possible, `2` wrong usage. A
   `skip` means the check does not apply (for example no feeders configured) or the service could not
   be asked.

2. Make sure the nightly job runs: one timer calls `groundnote backup nightly --json` once a day
   ([Install with Docker](install-docker.md) step 8, [Install without Docker](install-bare-metal.md) step 7).
   It writes the copies, runs the restore probe and pings the dead-man URL, and pings only if both
   passed. The service never schedules a backup itself. The `--json` report is safe to keep in the
   journal; it holds paths, counts and hashes, no content.

   ```sh
   systemctl list-timers groundnote-nightly.timer
   journalctl -u groundnote-nightly --since yesterday
   ```

3. Read the logs. The server writes one JSON object per line to standard output with `at` (UTC),
   `level` (`info`, `warn`, `error`), `event` and fields. They carry ids, codes and counts, never
   tokens, quotes or request bodies. Times are UTC; Berlin time is one hour more in winter and two in summer.

   ```sh
   docker logs --since 1h groundnote | jq 'select(.level != "info")'
   journalctl -u groundnote --since "1 hour ago" -o cat | jq 'select(.level != "info")'
   ```

4. Set up an alert on the dead-man switch: if the nightly job fails or the service is down, no ping
   arrives and the switch alerts you.

## Doctor lines

The status columns follow `docs/cli.md` §6 (full conditions there). "Fix" is what to do first.

| Line | Checks | If `warn` or `fail`: fix |
|---|---|---|
| `config-file` | `groundnote.json` parses and is owned by you or root, not writable by others; `cli.json` has mode 0600 | Fix the JSON error shown; `chmod go-w` the file |
| `data-dir` | Data folder is a real folder, owned by the service user, mode exactly `0700`; `ops.sock` path fits the socket limit (104 bytes macOS, 108 Linux) | `chmod 700`; choose a shorter `GROUNDNOTE_DATA_DIR` |
| `data-files` | Folders `0700`, files `0600`, right owner | `chmod 700` folders, `chmod 600` files |
| `stale-temp` | No old temporary files (`.verify-*`, `.probe-*`, `.backup-*`, `.standing-*`, `.tmp-*`) older than 1 hour | Delete the named leftovers after a crash |
| `disk-space` | Free space at least 10 % and 1 GiB | Free space; fails below 2 %, 256 MiB, or twice the largest SQLite file |
| `at-rest` | The data folder is on an encrypted volume | Encrypt it; where undetectable (container, cloud) set `at_rest.attested_at` and renew within 365 days ([Install without Docker](install-bare-metal.md#encrypt-the-disk)) |
| `ops-socket` | The ops socket accepts connections | Start the service as the data folder's owner (`ops-unreachable`); a socket owned by someone else is refused (`ops-socket-untrusted`) |
| `ops-token` | `GROUNDNOTE_OPS_TOKEN` is set, 32+ characters, and accepted | Set the same token the service runs with |
| `backup-age` | The newest copy of `ops.sqlite` and every scope is younger than 26 hours | Check the nightly timer; run `groundnote backup run` |
| `restore-probe` | The newest restore probe passed and is younger than 26 hours | `groundnote backup probe`; read its failed checks |
| `api-credentials` | The CLI can reach `/health` and `/v1/status` with its credential | Fix `GROUNDNOTE_URL`/`GROUNDNOTE_API_TOKEN` or `groundnote config init`; renew an expired `access_jwt` |
| `version` | CLI and service have the same version | Update the older one |
| `stage-b-model` | The embedding model files match their checksums | `groundnote model fetch --model <id>` where `<id>` is `granite-embedding-311m-multilingual-r2` or `granite-embedding-97m-multilingual-r2` |
| `stage-c-budget` | Reranker spending is below 80 % of the monthly cap, and the agent grants together are below their cap | Raise `search.reranker.monthly_cap_usd` (or `monthly_cap_usd_agents`, or reduce the searches of agent grants) or accept that stage c answers `budget` |
| `secure-delete` | SQLite secure-delete is on for every handle and search index | Unexpected: update; report a bug |
| `redaction-journal`, `redaction-purge`, `redaction-complete`, `redaction-backup` | Erasures are complete in files, backups and indexes | Follow the remedy; Litestream users must reseed ([Backup, restore, upgrade](backup-restore-upgrade.md)) |
| `key-dir` | `GROUNDNOTE_KEY_DIR` is set, outside data and backup folders, right modes | Set it; move it; `chmod` |
| `scope-keys` | Every scope and the instance have a usable current key; the key is younger than `keys.rotation_days` (365) | `groundnote key create …` or `key rotate …` |
| `backup-encrypted` | Every copy and archive is `age` ciphertext; no plaintext or identity in the backup folders | Delete the plaintext file named in the message |
| `age-cli` | `age` or `rage` is on `PATH` (for manual restores) | Install one; only a warning |
| `feeders-*` (`secrets`, `auth`, `subscriptions`, `unrouted`, `failed`, `silent`, `proxy`, `delegated`) | Meeting and mail feeders: secrets set, logins valid, subscriptions active, jobs routed, events arriving | Follow the remedy; see `groundnote feeders status`. [Feeders](../feeders.md) |
| `approval-participants` | Scopes with `internal_participants` keep sensitive classes on review | Set the classes back to `review` or the scope to `classified` |
| `approval-expiry` | Number of open proposals the next expiry run would let expire (`approval.proposal_ttl_days`, default 14) | Decide them first, or set `proposal_ttl_days: null` |
| `memory-runners` | Gmail, IMAP and Notion runners have no failure code | `groundnote feeders status --json`; the next pass retries |
| `extraction-overdue` | No overdue extraction job | Check the extraction runner: `groundnote extraction status <scope>` |
| `extraction-failed` | No job ended by a service fault or a lost lease | `groundnote extraction backfill <scope> --expired` |
| `extraction-job-limit` | No job waits for the token limit of its kind | Raise `memory.extraction.max_tokens_per_job` for that kind to the need it names; the jobs run on their own |
| `extraction-token-limit` | No job ended at the token limit of its kind of source | Raise `memory.extraction.max_tokens_per_job` for that kind |
| `extraction-estimate-exhausted` | No job ran out of the estimate in force below the token limit of its kind of source | Recalibrate the estimate (`EXTRACTION_CHARS_PER_TOKEN`, `EXTERNAL_INPUT_FACTOR`, log line `extraction-estimate`); once the estimate in force gives another mark (status `estimate_mark`), `extraction backfill <scope> --cut` queues the jobs again; a higher limit would not carry them (D451) |
| `extraction-batch` | No batch open longer than 25 h, none left undeleted or lost, none with 10 or more failed steps in a row (that one fails the line) | Read the service log (`extraction-batch-*`); keep the API key until the batch is deleted |
| `quality` | The nightly quality run (if configured) is recent and green | Look at the named scope's last run |
| `notion-verification` | No Notion verification token waits | Enter the token in Notion (`groundnote notion verification` shows it), then set the connector's webhook secret |
| `sealed-recipients` | Every scope under `sealed.scopes` has a strict chain that passes the check from epoch 1, its tier and `min_tier` match the signed chains, `/usr/bin/ssh-keygen` is executable; a chain without pin evidence warns, and so does a registered key holder that the sealing head of no sealed chain names | The line names the fix: `groundnote sealed chain draft <scope> --tier strict`, sign, `sealed chain submit`; a rebase for a wrong epoch; the interactive holder's confirmation for the warning; for a holder no epoch names, add it to the recipients of the next epoch of its scope (`sealed chain draft <scope> --tier <tier> --from <recipients.json>`), or revoke it with `groundnote keyholder disable <h-id>` if it is no longer meant to hold a key. A root host can forge this check; the pins on the holders and on your machine (`sealed chain verify`) are what protects |
| `sealed-channel` | With `sealed.channel` set, the key-holder channel listens; the line names the address and the pin of its key | `sealed-channel-tls-missing`: `groundnote keyholder channel init`, then restart; `sealed-channel-tls-unreadable`: mode 0700 and 0600 of the service user; `sealed-channel-tls-expired`: `init --force`, restart and a new pin on every holder; the service runs without the config's channel: restart. [Key-holder channel](keyholder-channel.md) |
| `sealed-holder-same-machine` | No key holder looks like it runs on the host's machine (peer address loopback or the host's own, or the same machine id) | Run the always-on holder on a machine of its own; only a warning, and blind behind a VM, a bridge or Docker's gateway |
| `sealed-holder-duplicate` | No holder id is used by two processes (their `process` values alternate within 15 minutes) | Stop one of them: each holder id runs once, with one `state_dir` |
| `sealed-holder-busy` | Within 24 hours no key holder had 3 second long polls refused busy, and none 100 busy refusals outside a re-seal (about 2 a day are normal at rest; refusals during a re-seal never warn) | `warn`: second polls: check `sealed-holder-duplicate` and the peer in `groundnote keyholder list`, and stop every second `keyholder run` with that holder file; window refusals: check `sealed-holder-duplicate` and `groundnote keyholder list` (count, peer, last contact), and whether another machine sends from the holder's address (NAT, a gateway), run host and holder of the same release; the holder's log names failed rounds (`holder-channel`) |
| `sealed-holder-verify-off` | The always-on holder verifies the blobs it is served | Its `identity` or `age` failed the check, so it runs without verification and attests nothing: on the holder's machine fix the paths and rights of `identity`, `age.bin` and `age.plugin` (its log names the code under `holder-verify-off`), then restart `keyholder run` |
| `sealed-holder-integrity` | The always-on holders' integrity gate matches `sealed.integrity` of `groundnote.json`, as each holder's last hello said it | `fail`: a holder runs the gate (`integrity_gate`) but the host has no `sealed.integrity`, so it stops at its first check: set up the reporter (guide [host-integrity.md](host-integrity.md)) or turn the gate off and restart `keyholder run`. `warn`: the host has the report but a holder runs without the gate, a holder seen has not reported its gate in a hello yet (host and holder of different releases, or no poll yet), or no holder was seen since the service started: run host and holder of the same release, set `integrity_gate` to true and restart `keyholder run`. The row repeats the holder's word and proves nothing |
| `sealed-holder-release-unreported` | Every release into an endpoint of the last 30 days has the holder's delivery report on the host, or is younger than an hour | `warn`: named releases have none. The holder's events say why: `sealed-endpoint-failed` (the value did not arrive), `sealed-release-unreported` or `sealed-release-report-refused` (the report was dropped, with its reason). Without one of them the report is still in the holder's `spool/reports.jsonl`: check that `keyholder run` runs with its `release` block and that the host answers its channel. A sealed scope the host cannot open is named too, its reports unknown: `groundnote status` names the lock reason |
| `sealed-holder-release` | No always-on holder runs release, as each holder's last hello said it | `warn`: a holder says `release: on`, so it releases values to its sinks. The `release` block stands in a holder's file only for the operator proof on a test instance: remove it after the proof and restart `keyholder run` |
| `sealed-unverified` | Every new `standard` blob gets a full attestation from the always-on holder within minutes; warns after 24 hours, fails after 7 days | Check that `groundnote keyholder run` runs on the holder's machine and reaches the channel (`groundnote keyholder list` shows its last contact). Nothing outside Groundnote is scrubbed before a full attestation |
| `sealed-verify-failed` | No holder reported a failed verification | Treat it as an alarm: the holder could not open the blob, or its envelope differs from what the host stores. Read the holder's events, scrub no original, seal the value again from its source |
| `sealed-blob-partly-readable` | No blob opens for one holder and fails for another | Seal the value again from its source so that every holder of the chain can open it. Cannot fire before the interactive holder verifies (PR 6) |
| `sealed-dates-unbound` | Every dated version sealed with `groundnote sealed create` carries days signed by a signer; versions the host sealed are counted, no finding | Seal the value again with `groundnote sealed create --valid-until/--document-date --key <file.pub>`, which signs the days |
| `agent-grants` | No active agent grant, or none of them expires within 7 days and none is an `agent-bearer` grant unless the service reports `auth_mode` `dev-token` (the mode from `GET /ops/status`, never from doctor's own environment) | Expires within 7 days: `grants add --kind agent …`, switch the client, then `grants disable <id>`. Expired and still active: `grants disable <id>`, a new grant for a client that still needs access. `agent-bearer` while the service reports `cloudflare-access`: `grants disable <id>`, behind Access a service token with `--access-common-name`. `agent-bearer` while an older service reports no `auth_mode`: update the service to the CLI's version (see `version`); in `cloudflare-access` mode `grants disable <id>`. A grant list doctor cannot read (`grant-answer-unknown`): run the CLI of the service's version |
| `sealed-release-mcp` | No active grant holds the right `sealed-release-mcp` | A grant holds it: its MCP client can take a value released to `caller` into its model's context. Keep the right only where that client may hold the value; otherwise `grants disable <id>` and add the grant again without `sealed-release-mcp`. A grant list doctor cannot read (`grant-answer-unknown`): run the CLI of the service's version |

## Common problems

| Symptom | Cause | Fix |
|---|---|---|
| Container exits at start, log or `docker logs` names a code like `secret-missing` | A required environment variable is missing | Set `GROUNDNOTE_AUTH_MODE`, `GROUNDNOTE_SESSION_SECRET`, `GROUNDNOTE_OPS_TOKEN` (and the dev variables in dev-token mode) |
| Start refused: `secret-too-short` or `secrets-equal` | A secret has under 32 characters, or two secrets are equal | `openssl rand -hex 32` for each |
| Start refused: `dev-variable-in-access-mode` | A `GROUNDNOTE_DEV_*` variable is set with `cloudflare-access` | Unset it |
| Start refused: `dev-token-format`, "GROUNDNOTE_DEV_MCP_TOKEN must not have the format of a gn_ or gna_ bearer" | `GROUNDNOTE_DEV_MCP_TOKEN` looks like a service bearer (`gn_` and 43 characters) or an agent bearer (`gna_` and 43 characters), so `/mcp` could not tell it from a grant token | Set a new value in another format, for example `openssl rand -hex 32`; give an agent its own bearer with `groundnote grants add --kind agent` |
| Start refused: `non-loopback-host` | Dev-token mode bound to a non-loopback address | Use `127.0.0.1`, or in a container set `GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK=true` and publish only on `127.0.0.1` |
| Start refused: `config-invalid` | `groundnote.json` has an unknown key or a wrong value (including a missing `at_rest`) | Read the message; the file is strict and unknown keys fail |
| Start refused: `access-missing`, `public-url-not-https`, `team-domain-not-https` | `cloudflare-access` mode needs the `access` block and https URLs | Fix the config |
| Start refused: `data-dir-permissions` | Data folder or a SQLite file is open to group or others | `chmod 700` folders, `chmod 600` files; for a bind mount the owner must be uid 10001 |
| Start refused: `data-dir-not-writable` | The service user cannot write the data folder | Change owner or mode |
| Start refused: `key-dir-invalid` | `GROUNDNOTE_KEY_DIR` is relative, overlaps the data or backup folder, or (container) is not a mounted volume | Mount a volume on `/keys` and use an absolute path outside the other folders |
| Start refused: `ops-socket-path-too-long` | `<data dir>/ops.sock` exceeds the socket path limit | Use a shorter `GROUNDNOTE_DATA_DIR` |
| Start refused: `invalid-env` mentioning `GROUNDNOTE_OPS_PORT` | The old variable is set | Unset it; ops uses a Unix socket now |
| Start refused: `reranker-key-missing` | Stage c is on but `TYPESAFE_API_KEY` is missing | Set it, or turn `search.reranker` off |
| Start refused: `feeder-secret-missing` (or `connector-secret-missing`) | A configured feeder or connector lacks its secret variable | Set the variable named in the message |
| Every MCP call answers `unauthorized` | No grant for this identity | `groundnote grants add --kind person --email … --scope … --rights read,propose` |
| `channel-not-allowed` | The grant lacks the right (a `propose`-only grant cannot read) | Add the right with a new grant |
| `503 scope-locked` | The scope file failed a check: fewer versions than remembered, failed `quick_check`, unknown schema version, missing file, or redaction replay failed | Do not repair by hand. Restore from backup: [Backup, restore, upgrade](backup-restore-upgrade.md#restore). A scope listed in the config but not created also answers this: `groundnote scope create <name>` |
| CLI says `ops-unreachable` | Service not running, or wrong `GROUNDNOTE_DATA_DIR` | Start the service; use the same data folder |
| `key-missing` on backup, verify, probe or export | `GROUNDNOTE_KEY_DIR` unset, or no current key | Set it; `groundnote key create --instance` and `--scope <name>` |
| `backup-directory-invalid` | Backup folder is missing, not `0700`, inside the data folder, or (container) on the container's own layer | Mount a volume on `/backups`; fix mode |
| `copy-unauthenticated` | A copy has no valid `.mac` file next to it | Keep `.mac` with each `.age` file in your backup tool; if the file is foreign, find who wrote it |
| `backup nightly` exits 1 with `deadman-failed` | The ping URL did not answer | Check `backup.deadman_url` and the network; the copies were still made |
| `backup nightly` exits 3 | The restore probe failed | Read the failed checks in the JSON; fix before relying on the backup |
| Approval login fails (dev-token) | The wrong token was typed | Sign in with the value of `GROUNDNOTE_DEV_APPROVAL_TOKEN`, not the MCP token |
| Search finds nothing but rules exist | Wrong scope in the request, or the grant covers another scope | Name the scope; check `groundnote grants list` |
| Search never uses stage b or c | Both are off by default | See [Configuration reference](configuration-reference.md); check `stages` in the answer (`off`, `failed`, `budget`, `not-allowed`, `skipped`) |

## Expected output

A healthy instance: `doctor` exits 0. Right after install it shows `fail` for `backup-age` and
`restore-probe` until a backup copy and a restore probe exist (`groundnote backup run` and `groundnote backup probe`, or
the first `backup nightly`, which does both: `src/ops/doctor/service-checks.ts`); afterwards, `ok` on all lines that apply.

## Check

```sh
groundnote doctor; echo "exit $?"
curl -sf http://127.0.0.1:8794/health
```

Exit 0 and a `/health` answer mean the service runs and nothing fails. In a Docker setup the container publishes no host
port: run `docker exec groundnote groundnote doctor` and read the health with
`docker inspect --format '{{.State.Health.Status}}' groundnote` (`healthy`), or `curl -sf https://<public address>/health`.

## Roll back

Operations steps change nothing, except the nightly job writing copies. To stop it:
`systemctl disable --now groundnote-nightly.timer`. Restoring data: [Backup, restore, upgrade](backup-restore-upgrade.md).
