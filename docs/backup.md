# Backup

Groundnote stores each scope in its own SQLite file (`data/scopes/<scope>.sqlite`) plus
`data/ops.sqlite`, all in WAL mode, each with exactly one writer (the service). Choose **one**
backup way per instance in `groundnote.json`:

```json
{
  "backup": {
    "kind": "copy",
    "directory": "/backups",
    "deadman_url": "https://<your dead-man switch ping URL>",
    "retention_days": 30
  }
}
```

`copy` requires `directory`, `deadman_url` and `retention_days`; `litestream` requires `target`,
`prefix`, `deadman_url` and `retention_days`. `retention_days` is the retention of your restic or
Litestream: approval pages name it as the erasure deadline, so it has no default. Unknown keys fail
the start.

> **Status.** The service never schedules a backup. `groundnote backup run` makes the `copy`
> copies through the ops socket, `groundnote backup probe` runs the restore drill, and
> `groundnote backup nightly` (run, probe, dead-man ping to `backup.deadman_url`) is meant for one
> OS timer a day ([cli.md](cli.md) §5 and §8, examples in `examples/systemd/` and
> `examples/launchd/`). The service does not start or supervise **Litestream**: run it
> yourself with [examples/litestream.yml](../examples/litestream.yml); supervision follows in
> Phase 2 ([architecture.md](architecture.md), section 12).

| `backup.kind` | What it does | Use when |
|---|---|---|
| `copy` | Consistent copies, encrypted with `age` to a key per scope, into a directory. A backup run (restic, borg, snapshots) picks that directory up. | **Recommended default**, and the only way a discarded key reaches old states. |
| `litestream` | Continuous replication of the WAL to S3-compatible storage, one prefix per scope. **Not encrypted by Groundnote or Litestream.** | You need a low recovery point (seconds) and the bucket operator is trusted. |

The container image ships the service, `sqlite3`, `age` and Litestream. Never run both ways against the
same files.

## What the operator must do

`groundnote doctor` checks each of these and names a remedy.

1. **Put the data directory on an encrypted volume.** This is mandatory: `at_rest: {"kind": "volume"}`
   is required in `groundnote.json`, without it the service does not start, and `sqlcipher` is
   refused. The live files are not encrypted by Groundnote ([redaction.md](redaction.md) section 10).
   Where doctor cannot see the volume (container, network file system), check it yourself and set
   `at_rest.attested_at`; older than 365 days is a `fail` of `at-rest`.
2. **In a container, mount a volume on `/backups` and on `/keys`.** The image creates both folders so
   that a named volume inherits their owner and mode, and sets `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1`:
   a backup, export or key folder on the same device as `/` is refused (`backup-directory-invalid`,
   `export-directory-invalid`, `key-dir-invalid`, and `fail` in `backup-encrypted` and `key-dir`),
   because copies and keys on the container's own layer would be gone with the container.
3. **Set `GROUNDNOTE_KEY_DIR` and create the keys**, one for the instance and one per scope, after
   `groundnote scope create`:

   ```sh
   groundnote key create --instance
   groundnote key create --scope acme
   ```

4. **Keep a second copy of every identity in a vault.** A lost disk without it makes every backup
   unreadable.
5. **Run `groundnote backup nightly` from one OS timer a day** ([cli.md](cli.md) §8).
6. **Keep an `age` or `rage` CLI on the restoring host.** The service uses its own library and works
   without one, but `ops.sqlite` is restored by hand with it, so `age-cli` warns for `copy` without
   either on `PATH`.

Without `GROUNDNOTE_KEY_DIR` the service still starts and reads keep working, but everything that
would let data leave fails closed: `key-missing` on run, verify, probe and export, no dead-man ping,
and doctor fails `key-dir`.

## Encryption

**Key directory.** `GROUNDNOTE_KEY_DIR` is an absolute path outside the data directory,
`backup.directory` and `backup.export_directory`; an overlap refuses the start (`key-dir-invalid`).
Layout: `instance/<key-id>.key` for `ops.sqlite` copies, `scopes/<scope>/<key-id>.key` per scope;
each file holds one line `AGE-SECRET-KEY-1…`, mode `0600` (`0400` accepted), directories `0700`
(`0500` accepted), owner the service user. The service only reads it, so it may be a read-only mount;
`groundnote key` writes the files. Identities are never logged and never in an answer.

**What is written.** `groundnote backup run` writes `<directory>/ops.sqlite.age` to the instance key
and `<directory>/scopes/<scope>.sqlite.age` to the scope's current key, each with a `.sha256` of the
ciphertext and a `.mac` that proves it came from a holder of the key. Keep the `.mac` with its copy, in
restic too: without it `verify`, `probe` and `restore` refuse the copy (`copy-unauthenticated`, no flag), and only
a manual `age -d` still reads it. Older pairs stay valid until their key is discarded. A `backup run` that
fails with `previous copy unreadable: copy-unauthenticated` found a copy that is not its own: find out who
wrote it, then remove that `.age` and run again. The `VACUUM INTO` snapshot stays in `<data dir>/.backup-*`, so no plaintext enters
`backup.directory`; there the temporary name holds ciphertext too. A file above
`backup.max_plain_bytes` fails with `backup-too-large`. Before a copy is replaced, the previous one
is decrypted, so the run also proves each day that the copy can be read.

**Readable without Groundnote**, with the standard `age` format:

```sh
age -d -i <key dir>/scopes/acme/<key-id>.key acme.sqlite.age > restored.sqlite
age -d -i <key dir>/scopes/acme/<key-id>.key acme-export-<stamp>.tar.gz.age | tar xz
```

**Upgrading from plaintext copies and archives.**

- `groundnote backup run` writes the `.age` copy and leaves a plaintext copy at the old path where it
  is: its `detail` in the run says `plaintext copy left: delete <path> by hand`, and `doctor` fails
  `backup-encrypted` until you have. A run never deletes it, because a folder that was swapped since the
  start of the run would turn that name on another file. Fetching a plaintext copy is refused
  (`copy-not-encrypted`); so is a `.age` name that holds a plain SQLite file.
- Old `*.tar.gz` archives in `backup.export_directory` stay until you remove them. They are outside
  every key and a redaction does not reach them. `doctor` fails `backup-encrypted` until they are
  gone: delete each with its `.sha256` once `groundnote backup nightly` has written a `.tar.gz.age`
  of the scope.
- Plaintext that restic or Litestream already took stays outside every key; it goes when that
  retention ends.

## What to back up, and what not

Have your backup run pick up `backup.directory`, which holds only ciphertext, or
replicate with Litestream. Do **not** copy the live `*.sqlite`, `*.sqlite-wal` or `*.sqlite-shm`
files with a plain file copy (the set is inconsistent while the service runs) and do not back up
Litestream's hidden metadata directories (`.<file>-litestream`). **Never** put the key directory
into the same backup: the identities must not travel with what they protect. `groundnote.json` holds
no secrets; keep it in version control. Secrets live only in your environment or secret manager.

`groundnote export`, `groundnote backup run|probe|nightly|verify` and `groundnote restore --to`
exist (sections below and [cli.md](cli.md) §5). Schedule `groundnote backup nightly --json` once a
day from an OS timer ([cli.md](cli.md) §8): it copies, runs the restore probe with the nightly
export, and pings the dead-man switch only when both succeeded.

## Export

`groundnote export <scope> [--out <file>] [--json]` downloads `GET /v1/export/:scope` (approval
channel, persons with `decide` on the scope) as `<scope>-export-<UTC stamp>.tar.gz.age`, encrypted
to the **scope's current key only** (there is no `recipient=`; decision 2 of
[redaction.md](redaction.md)). Inside: `INDEX.md`, one Markdown file per rule, `history.jsonl` with
every row of the allowlisted knowledge and graph tables, tombstones included, and `manifest.json`
with counts and a SHA-256 per file ([architecture.md](architecture.md), section 4.4). The archive is
written with mode `0600` and never overwrites a file. A person who holds no identity cannot read it;
the key holder decrypts it with `age`. No current key answers `409 key-missing`, an archive above
`backup.max_plain_bytes` `409 backup-too-large`. The service never reads an export back.
Credentials: `GROUNDNOTE_URL` and `GROUNDNOTE_ACCESS_JWT` (a person's token, `cloudflared access
token -app <url>`), or `~/.config/groundnote/cli.json` with `{"url": …, "access_jwt": …}` and mode
`600`. Service tokens cannot export; machine backups use `backup verify` and the copies.

## Verify

`groundnote backup verify [--scope <scope>] [--json]` asks the running service over the ops
socket to check every created scope (or one):

1. a `VACUUM INTO` snapshot of the live file (read only) as the baseline;
2. the newest backup in a temporary file: for `copy` the file `<directory>/scopes/<scope>.sqlite.age`,
   decrypted with the scope's identities, for `litestream` `litestream restore -o <tmp>
   data/scopes/<scope>.sqlite` (Litestream reads its config from `LITESTREAM_CONFIG` or
   `/etc/litestream.yml`);
3. on both: `PRAGMA integrity_check` = `ok`, `meta.scope` matches, a search for a word of the newest
   rule finds it; the baseline has at least the versions `ops.sqlite` remembers; the backup has
   at least the append-only rows of the last passed verification and not more than live;
4. `tombstones-subset`: the backup holds no tombstone the journal lacks. The journal's tombstones are
   then applied to the temporary file, so both sides compare like with like;
5. both are exported and the SHA-256 of every rule file compared. Rules changed after the backup's
   newest write are listed as `exceptions`, every other difference fails.

The result is stored in `backup_state` in `ops.sqlite`. Exit codes: `0` all passed, `3` a check
failed (each failed check is printed with its detail), `1` the call failed (for example
`ops-unreachable`, `scope-unknown`, `key-missing`), `2` wrong usage. Temporary files live in the
private data directory and are removed afterwards.

## Restore

**The journal.** Tombstones live in the scope file and in `redaction_log` in `ops.sqlite`. An older
copy still holds what was erased later, so a restore must apply the newest journal, or erased content
comes back. `groundnote restore` does that by itself:

```
groundnote restore --to <path> --scope <scope> [--from litestream|copy] [--journal <path>] [--accept-lost-tombstones] [--json]
```

It runs without the service, reads the identities from `GROUNDNOTE_KEY_DIR` and takes its journal from
`--journal <path>` (an `ops.sqlite`, opened read-only) or else from `<data dir>/ops.sqlite`.

- It **refuses** with `journal-not-newer` (exit 3, failed check `journal-newer`, named by count, not by
  target) when there is no such file, when the journal lacks a tombstone the restored copy holds, or
  when it lacks an entry that the newest readable `ops.sqlite.age` of `backup.directory` holds for this
  scope. Nothing is linked to the target.
- **`--accept-lost-tombstones`** turns that refusal into the report's warning `tombstones may be lost:
  no journal newer than the restored state` and restores with whatever journal exists. Use it only when
  you accept that erased content may be back. `backup probe` knows no such flag; it always uses the live
  journal.

The result is written only after the checks of "Verify" step 3 passed, compared with the last passed
verification in `ops.sqlite`, and after the tombstones are in the file. It never writes into
`data/scopes/`, refuses `backup.directory` and `backup.export_directory` (`target-in-backup-dir`: a restored file is
plaintext) and never overwrites a file (also not `-wal`/`-shm` next to it). Restoring from an
export (`--from export`) follows in a later phase.

**Order: scope files first, rewind `ops.sqlite` afterwards.** The restore needs the journal as it is
now, and the service needs a version count that fits:

1. `groundnote restore --to <tmp> --scope <scope>` for every scope you restore, while `ops.sqlite`
   is untouched.
2. Stop the service. Move each result to `data/scopes/<scope>.sqlite` and remove stale `-wal`/`-shm`.
3. Only if the restore warned `the service would lock this file: <n> versions, ops.sqlite remembers
   <m>; restore ops.sqlite afterwards, tombstones are kept`: bring `ops.sqlite` back, move the result to
   `data/ops.sqlite` and remove its stale `-wal`/`-shm`:

   ```sh
   groundnote restore --ops --to <tmp>
   ```

   It takes the path of a scope copy: the `.mac` is checked before anything is decrypted
   (`copy-unauthenticated`), the schema is compared with the ops migrations (`schema-expected`), and an
   existing target is never overwritten. Why this matters: `ops.sqlite` holds the grants and the keys, and
   age proves no origin, so whoever may write to `backup.directory` can author an `ops.sqlite.age` with a
   grant of their own.

   It also compares the copy with the live `ops.sqlite` and with `--journal`. A copy that lacks a journal entry or
   a key discard fails `journal-not-newer`; here, with the scopes already restored, `--accept-lost-tombstones` is the
   expected answer, because a tombstone in a scope file returns to the journal at its first open. A discard does not
   return by itself: the warning names how many keys count as usable again, so discard them again
   (`groundnote key discard`). Disable every grant named by `disabled grants are active again: …` before you start the
   service.

4. Start the service. Each scope's first open compares file and journal: a tombstone only in the file
   goes back into the journal, and the other way round. Check with `groundnote doctor`
   (`redaction-journal`, `redaction-complete`).

A rewound `ops.sqlite` can name an older current key. `scope-keys` reports a missing identity; run
`groundnote key rotate` for that owner, because new copies must not depend on it.

**Total loss** (no live `ops.sqlite`): `groundnote restore --ops --to <private path on the encrypted volume>`,
which has nothing to compare with unless you give it `--journal`, restore the scopes with `--journal <that path>`, then follow steps 2 to 4 with it.
A redaction starts a backup at once, so the newest copies hold it; `redaction-backup` fails if that
run failed ([redaction.md](redaction.md) 7.1). If nothing newer than the restored state exists at all,
only `--accept-lost-tombstones` restores, and only a discarded key protects what the journal cannot
reach: someone who decrypts a copy by hand bypasses all of this.

**Emergency path, only without a working Groundnote:** `age -d -i <key dir>/instance/<key-id>.key
ops.sqlite.age > <private path>`. It checks neither the `.mac` nor the schema: a forged copy comes back with
the grants of whoever wrote it, and the service trusts them at its next start. Compare the `.mac` of the
file with one computed on another host first, or take the file from a backup you trust.

**`journal-unreadable`** ends `restore` and `restore --ops` before anything is read: `--journal` is missing or
unreadable, or the live `ops.sqlite` exists and is unreadable or has another schema. These files say which keys are
discarded, so a restore without them could open a destroyed key again. Give a readable `--journal`, or move the broken
file away if you have lost it for good, and then treat the restore like a total loss.

**The warning `the newest ops copy was not read: <code>`** (also the report's field `ops_copy_unread`) means the
journal was not compared with the newest `ops.sqlite.age`, so `journal-newer` rests on the journal alone. Do not
go on until you know why:

| Code | Meaning | What to do |
|---|---|---|
| `copy-missing` | no `ops.sqlite.age` in `backup.directory` | a restore without `backup.directory`: give the newest copy back, or `--journal` with one you know is newest; on a running host, `groundnote backup run` |
| `copy-not-encrypted` | a plaintext copy | `groundnote backup run` writes the `.age` copy, then delete the plaintext by hand; otherwise treat it like an unauthenticated one |
| `copy-not-regular` | the name holds a FIFO, link or other non-file | treat it as tampering, see below |
| `copy-unauthenticated` | its `.mac` does not prove it | treat it as tampering: compare `backup.directory` with your restic history, take the newest authentic pair, restore again |
| `copy-undecryptable`, `key-missing`, `backup-too-large` | this host cannot read it | bring the identity under `<key dir>/instance/` (or raise `backup.max_plain_bytes` to what the copy needs), restore again |
| `copy-unreadable` | it opened, but no journal could be read from it | an ops copy older than the journal: take a newer one, or `--journal` |

## Rotate and discard

The scope key is the way to make old backup states unreadable. After an `erasure-request` redaction
the recommendation is to rotate and discard; the alternative is waiting until `readable_until`.

1. `groundnote key rotate --scope <s>`: a new identity becomes current, the previous key gets
   `rotated_at`, and new copies and exports use only the new key.
2. `groundnote backup run`, then `groundnote backup probe --scope <s>` (or the next `backup nightly`):
   a copy to the new key must pass the restore probe. `backup run` has no `--scope`; it copies every
   scope.
3. `groundnote key discard --scope <s> --key <old-id> --confirm <old-id>`: every copy and export of the
   scope encrypted before the rotation becomes unreadable, **every backup state older than the
   rotation, also content unrelated to the erasure**. The service refuses a current key
   (`409 key-is-current`) and refuses until the new key is proven (`409 discard-needs-verified-backup`).
   The CLI deletes the file. **Destroy the vault copy yourself**; Groundnote cannot verify that.

`--instance` replaces `--scope <s>` for the instance key. Without an erasure request, doctor warns when
a rotated key may go (`rotated_at` + `backup.retention_days`) and fails `scope-keys` when the current key
is older than `keys.rotation_days` (default 365). An operator's restic copies from before the
encryption are outside every key.

## Litestream

Reference: [Litestream configuration](https://litestream.io/reference/config/), retrieved
2026-11-05; [S3-compatible services](https://litestream.io/guides/s3-compatible/), retrieved
2026-11-05. The example file is [examples/litestream.yml](../examples/litestream.yml).

- **Credentials only from the environment.** Litestream reads `LITESTREAM_ACCESS_KEY_ID` and
  `LITESTREAM_SECRET_ACCESS_KEY` itself, and expands `$VAR` / `${VAR}` in the config file before
  parsing. Create a bucket-scoped key with object read and write permission.
- **Cloudflare R2.** Use `type: s3`, `endpoint: <account-id>.r2.cloudflarestorage.com`
  (`<account-id>.eu.r2.cloudflarestorage.com` for EU jurisdiction) and `region: auto`.
- **One prefix per scope.** The example uses `dir: /data/scopes` with `pattern: "*.sqlite"` and
  `watch: true`. Litestream namespaces each replica by the file's relative path, so every scope
  gets its own prefix (`<prefix>/scopes/<scope>.sqlite/`), and scopes created after start are
  picked up within seconds. `ops.sqlite` is replicated to `<prefix>/ops`.
- **Snapshots.** Litestream takes a full snapshot every 24 h by default and keeps it 24 h. The
  example sets `snapshot.interval: 1h` and `retention: 168h` to shorten restores and keep a week
  of history ([tips](https://litestream.io/tips/), retrieved 2026-11-05).
- **SQLite settings.** Litestream needs WAL mode and recommends `PRAGMA busy_timeout = 5000`
  so the application tolerates Litestream's short checkpoint locks. `PRAGMA synchronous = NORMAL`
  is safe in WAL mode. Groundnote sets WAL and a busy timeout itself. Do not run manual
  checkpoints or delete `-wal` files; Litestream controls checkpointing. Disabling autocheckpoint
  is only advised for tens of thousands of small writes per second, far above Groundnote's load.
- **Asynchronous.** Replication is asynchronous: the last moments before a crash can be lost.
  On a clean stop Litestream flushes outstanding changes.

### Litestream encryption

Litestream **does not encrypt client-side**. Since v0.5.1 a replica with an `age:` block that sets
`identities` or `recipients` makes it exit at start with `age encryption is not currently
supported` (v0.5.0 accepted the block but silently ignored it)
([configuration reference](https://litestream.io/reference/config/), retrieved 2026-11-05; no
newer version with client-side encryption is documented there). The replicated pages are
therefore **plaintext to the bucket operator**, and the scope keys do not reach them. Mitigate with
bucket-side encryption (S3 SSE-C/SSE-KMS, or R2 encryption at rest), a bucket-scoped key, and
versioning or object lock. Do not put an `age:` block in the file. If the bucket operator is not
trusted, use `copy`.

Groundnote cannot see the bucket. After you have checked it, state it with
`backup.bucket_encryption_attested_at` (a calendar day). Without it `backup-encrypted` fails; with it
the check stays at `warn`, since it cannot be verified from here.

Run Litestream as a supervisor of the service (`litestream replicate -exec "groundnote serve"`)
or as a second process in the container, with `-config` pointing to your file.

### Reseed after a redaction

Litestream holds a read transaction and keeps copies of the pages in its local metadata and the
replica, so a redaction completes logically and answers `purge: "litestream"`. The replica keeps the
old pages until its retention ends, and `redaction-purge` warns until you reseed. This discards the
replica's history:

1. Stop Litestream.
2. Delete the scope's prefix in the bucket (`<prefix>/scopes/<scope>.sqlite/`) and the local metadata
   directory `.<scope>.sqlite-litestream`.
3. `groundnote backup reseeded --scope <scope>`. The service compacts the file and moves the scope's
   tombstones from `litestream` to `purged`. `409 litestream-running` means Litestream still reads. This
   records your statement about the bucket, which Groundnote cannot verify.
4. Start Litestream: a new snapshot without history.

### Litestream restore

Stop the service, then restore each database to an empty path
([restore reference](https://litestream.io/reference/restore/), retrieved 2026-11-05):

```sh
litestream restore -config /etc/litestream.yml -o /data/scopes/sales.sqlite \
  s3://<bucket>/<prefix>/scopes/sales.sqlite
litestream restore -config /etc/litestream.yml -o /data/ops.sqlite \
  s3://<bucket>/<prefix>/ops
```

Add `-timestamp <RFC3339>` for a point in time, `-integrity-check full` to check the result and
`-dry-run` to preview. Restoring to an existing file requires `-force`. Remove stale `-wal` and
`-shm` files next to the target first. Then start the service.

A restore by Litestream itself bypasses `groundnote restore`: restore the pair from one time only if
no redaction happened since. Otherwise use `groundnote restore --from litestream` with the current
`ops.sqlite` as the journal ([Restore](#restore)). Groundnote remembers the version count per scope in
`ops.sqlite` (`backup_state`). A scope file with **fewer versions than remembered** is locked and
answers `503 scope-locked` instead of silently serving older decisions (deviation D18 in
[abweichungen.md](abweichungen.md)). The same happens for a failed `quick_check`, a missing file of a
created scope or an unknown schema version.

### Restore drill

`groundnote backup probe` is the daily drill, through the real restore path. In addition, restore into
a scratch directory on another machine from time to time and start a throwaway Groundnote against the
result to confirm that a known rule is found. A backup that has never been restored is not a backup.

## Copy

`groundnote backup run` (`POST /ops/backup/run`, [architecture.md](architecture.md) 11.1) makes
the service write a consistent, encrypted copy of each database to
`directory/scopes/<scope>.sqlite.age` and `directory/ops.sqlite.age`, safe while the service runs;
`backup nightly` includes it. The directory must exist, belong to the service user with mode `0700`, and
neither lie inside the data directory nor hold it (`backup-directory-invalid`); `doctor` checks copies, modes and headers
as `backup-encrypted`. Your existing backup run then picks that directory up. Restore as in
[Restore](#restore). The same daily drill applies.
