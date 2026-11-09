# Back up, restore and upgrade

How backups work, how to prove they work, how to move to a new machine and how to update safely.
The reference with every option is [Backup](../backup.md). Command syntax: [CLI](../cli.md) §5.

Commands below are written for a bare-metal install. In Docker prefix them with `docker exec groundnote`
(except where a step says otherwise).

## Prerequisites

- A configured `backup` block with `"kind": "copy"` (the recommended way) in `groundnote.json`, a mounted
  folder for `backup.directory`, and the key folder `GROUNDNOTE_KEY_DIR`. See [Install with Docker](install-docker.md).
- Keys created with `groundnote key create --instance` and `--scope <scope>`, and **a second copy of every
  key identity in a vault**. A backup without its key cannot be read.
- A nightly timer for `groundnote backup nightly` ([Operations](operations.md)). The service never schedules backups itself.
- Litestream users: the `litestream` kind is not encrypted by Groundnote, and the service does not supervise it.
  Read [Backup](../backup.md#litestream) before choosing it. The rest of this guide describes `copy`.

## Steps

### Back up

1. Run one backup by hand (the timer does this at night). It writes an encrypted copy of `ops.sqlite` and of every
   scope into `backup.directory`: `ops.sqlite.age` and `scopes/<scope>.sqlite.age`, each with a `.sha256` and a `.mac` file.

   ```sh
   groundnote backup run
   ```

2. Let your own backup tool (restic, borg, snapshots) pick up `backup.directory`. It holds only ciphertext.
   Keep the `.mac` files with their copies: without them `verify`, `probe` and `restore` refuse the copy.

   > [!CAUTION]
   > Do not copy the live `*.sqlite`, `*.sqlite-wal` or `*.sqlite-shm` files with a plain file copy: the set is
   > inconsistent while the service runs. Never put the key folder into the same backup as the data.

3. The nightly command does three things in order: `backup run`, `backup probe`, then a request to `backup.deadman_url`.
   It pings only if both succeeded.

   ```sh
   groundnote backup nightly --json
   ```

### Verify and probe

4. `probe` restores the newest copy into a throw-away directory through the real restore path and compares it with the live file.
   `verify` compares the newest copy of every scope (or one) with a snapshot of the live scope.

   ```sh
   groundnote backup probe
   groundnote backup verify --scope <scope>
   ```

   `<scope>` is a scope name from your config, for example `workshop`. Exit codes: `0` all checks passed, `3` a check failed
   (each failed check is printed), `1` the call failed, `2` wrong usage.

5. Once a quarter, restore on another machine and start a throw-away Groundnote on the result, as in [Restore](#restore) below.
   A backup that has never been restored is not a backup.

### Restore

6. Restore a scope to a new file. `restore` needs no running service. It reads the keys from `GROUNDNOTE_KEY_DIR`, checks the copy
   and applies the erasures (tombstones) of the newest journal, so that erased content does not come back. The target must be a
   private path on the encrypted volume, not inside `backup.directory`, and it is never overwritten.

   ```sh
   mkdir -m 0700 -p /var/lib/groundnote/restore
   groundnote restore --to /var/lib/groundnote/restore/<scope>.sqlite --scope <scope>
   ```

   In Docker: `docker exec groundnote sh -c 'mkdir -m 0700 -p /data/restore && groundnote restore --to /data/restore/<scope>.sqlite --scope <scope>'`.

7. To replace a live scope: stop the service, move the result to `<data dir>/scopes/<scope>.sqlite`, remove stale
   `<scope>.sqlite-wal` and `<scope>.sqlite-shm` next to it, set mode `0600` and the service user as owner, start the service,
   then run `groundnote doctor`.

   If the restore refuses with `journal-not-newer`, the journal (`<data dir>/ops.sqlite`) lacks an erasure the copy holds, or no journal exists.
   Supply the newest `ops.sqlite` with `--journal <path>`. Only if you accept that erased content may return, add `--accept-lost-tombstones`.

8. Only if the restore warned that the service would lock the file (it holds fewer or more versions than `ops.sqlite` remembers), bring back
   `ops.sqlite` too, after the scope files:

   ```sh
   groundnote restore --ops --to /var/lib/groundnote/restore/ops.sqlite
   ```

   Move the result to `<data dir>/ops.sqlite`, remove stale `-wal`/`-shm` files, and disable every grant that the warning names
   (`disabled grants are active again: …`) before you start the service. Details and the total-loss case: [Backup](../backup.md#restore).

### Move to a new machine

9. On the old machine run `groundnote backup nightly` and stop the service. Copy these to the new machine over a trusted channel:
   `groundnote.json`, `backup.directory` (all `.age`, `.sha256` and `.mac` files), and the key folder (the identities).
   The secrets (`GROUNDNOTE_SESSION_SECRET`, `GROUNDNOTE_OPS_TOKEN`) can be new.

10. On the new machine install as in [Install with Docker](install-docker.md) or [Install without Docker](install-bare-metal.md) up to starting the container,
    but **without creating scopes or keys**. Put the key folder in place, then restore `ops.sqlite` first (it holds the grants, the key registry
    and the erasure journal), then each scope, with the order and warnings of step 8 and `--accept-lost-tombstones` only if no journal is newer.
    Start the service, run `groundnote doctor` and `groundnote backup verify`.

    > [!NOTE]
    > Moving by this route was assembled from the restore procedure in `docs/backup.md`; the project has no tested migration script.
    > Do a rehearsal first and keep the old machine until `verify` passes on the new one.

### Upgrade

11. Read the [changelog](../../CHANGELOG.md) for changes that need action. Entries marked as breaking (`!`) or "Existing instances" tell you what to change in `groundnote.json` or the environment first.
    The project is unreleased: every change sits under "Unreleased".

12. Take a fresh backup and prove it. Tag the current image so that you can start it again.

    ```sh
    groundnote backup nightly --json
    groundnote backup verify
    docker tag groundnote groundnote:previous
    ```

13. Fetch the new version and replace the program. Docker:

    ```sh
    git pull --ff-only && docker build -t groundnote .
    docker stop groundnote && docker rm groundnote
    ```

    Then run the `docker run` command of your install again with the same volumes. Bare metal:
    `git pull --ff-only && pnpm install --frozen-lockfile && pnpm build && sudo systemctl restart groundnote`.

14. Migrations run by themselves. At start the service migrates `ops.sqlite`; each scope file is migrated when the service first opens it
    (`src/db/ops-store.ts:309`, `src/db/scope-store.ts:215`). Each migration runs in its own transaction. There is no separate migrate command.
    Run `groundnote doctor`; its `version` line should be `ok`.

## Expected output

- `backup run`: one `ok` line per file, for example `ok     workshop → /backups/scopes/workshop.sqlite.age`.
- `backup probe` and `verify`: every check `ok`; the last line of `restore` names the target, for example `restored workshop to /data/restore/workshop.sqlite`.
- `backup nightly`: ends with a line `dead-man ping to <host>: sent` (`<host>` is the host of `backup.deadman_url`) and exit 0 (wording from `src/ops/cli-backup-run.ts:146`; the failure line was seen in a real run, the success line was not). If the ping URL does not answer, the copies exist but the command prints `deadman-failed: …` and exits 1.
  (The quickstart's placeholder `https://example.org/ping` answers 404 and therefore gives exit 1.)
- After an upgrade: `doctor` shows no new `fail`.

A `backup verify` run prints these checks per scope (real run, shortened): `fetch-copy`, `copy-current`, `schema-expected`, `integrity`, `meta-scope`, `sample-query`, `tombstones-subset`, `not-ahead-of-live`, `export-hashes`.

## Check

```sh
groundnote doctor
groundnote backup verify
```

The lines `backup-age`, `restore-probe`, `backup-encrypted`, `key-dir` and `scope-keys` are `ok`. Search a rule you know: it is found.

## Roll back

A failed upgrade cannot be undone by starting the old program on the migrated files. A newer schema version is unknown to the old program:
the old service refuses to start on a newer `ops.sqlite` (`schema_version … is newer than the known …`) and locks a scope file with a newer schema
(`503 scope-locked`, reason `schema-unknown`) (`src/db/migrate.ts:95`, `src/db/scope-store.ts:209`). So go back to the old program **and** the data from before the upgrade:

1. Stop the new service.
2. Put the old program back: Docker `docker tag groundnote:previous groundnote` (or check out the old commit and build); bare metal `git checkout <old commit>`, `pnpm install --frozen-lockfile`, `pnpm build`. `<old commit>` is the commit you ran before.
3. Restore `ops.sqlite` and every scope from the backup you took in step 12, as in steps 6 to 8. Rules written after that backup are lost; export or note them first if needed.
4. Start the service and run `doctor`.

An interrupted start does not leave half a migration in a file: each migration is one transaction (`src/db/migrate.ts`). If a start fails midway, fix the cause and start again.
