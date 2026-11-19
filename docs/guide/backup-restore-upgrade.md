# Back up, restore and upgrade

How backups work, how to prove they work, how to move to a new machine and how to update safely.
The reference with every option is [Backup](../backup.md). Command syntax: [CLI](../cli.md) §5.

Commands below are written for a bare-metal install. In Docker prefix the commands that need the running
service (`backup run`, `probe`, `verify`, `nightly`, `doctor`) with `docker exec groundnote`. `restore` needs no
service and is often run while the container is stopped; then use the throw-away container shown in step 6.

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

   In Docker, with the container running: `docker exec groundnote sh -c 'mkdir -m 0700 -p /data/restore && groundnote restore --to /data/restore/<scope>.sqlite --scope <scope>'`.
   With the container stopped, run `restore` in a throw-away container on the same volumes. The image runs as user 10001,
   which owns the volumes, so the result has the right owner. `<config>` is the absolute path of your `groundnote.json` on the host; run it from the directory with the `image-digest.txt` of your install.

   ```sh
   docker run --rm -v groundnote-data:/data -v groundnote-backups:/backups -v groundnote-keys:/keys \
     -v <config>:/app/groundnote.json:ro -e GROUNDNOTE_CONFIG=/app/groundnote.json -e GROUNDNOTE_KEY_DIR=/keys \
     --entrypoint sh "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)" -c 'mkdir -m 0700 -p /data/restore && groundnote restore --to /data/restore/<scope>.sqlite --scope <scope>'
   ```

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

10. On the new machine install as in [Install with Docker](install-docker.md) or [Install without Docker](install-bare-metal.md) up to,
    but not including, starting the service, and **without creating scopes or keys**. Put the key folder and `backup.directory` in place.
    Do not start the service yet: this is the total-loss case of [Backup](../backup.md#restore). Restore `ops.sqlite` first (it holds the
    grants, the key registry and the erasure journal) into a private path, then each scope with that file as the journal:

    ```sh
    groundnote restore --ops --to /var/lib/groundnote/restore/ops.sqlite
    groundnote restore --to /var/lib/groundnote/restore/<scope>.sqlite --scope <scope> --journal /var/lib/groundnote/restore/ops.sqlite
    ```

    In Docker use the throw-away container of step 6 for both commands (paths under `/data/restore/`). Then move each scope result to
    `<data dir>/scopes/<scope>.sqlite` and the `ops.sqlite` result to `<data dir>/ops.sqlite`, set mode `0600` and the service user as owner,
    disable every grant that a warning names, start the service, and run `groundnote doctor` and `groundnote backup verify`.
    `redaction-journal` and `redaction-complete` must be `ok`. A `journal-not-newer` refusal means the copies lack an erasure that the
    journal knows: take a newer copy. Do not use `--accept-lost-tombstones` for a move, because it can bring erased content back.

    > [!NOTE]
    > Moving by this route was assembled from the restore procedure in `docs/backup.md`; the project has no tested migration script.
    > Do a rehearsal first and keep the old machine until `verify` passes on the new one.

### Upgrade

11. Read the [changelog](../../CHANGELOG.md) for changes that need action. Entries marked as breaking (`!`) or "Existing instances" tell you what to change in `groundnote.json` or the environment first.
    Each release has its own section; the section above the newest release holds what no release has shipped yet.

12. Take a fresh backup, prove it and set it aside. `backup.directory` keeps only one file per scope and the next nightly run
    overwrites it, so stop the timer until you have decided about the upgrade. Docker: keep the digest you run
    (`image-digest.txt` of your install) so that you can start it again; run the commands from that directory.
    Bare metal: note the commit with `git rev-parse HEAD`.

    ```sh
    systemctl stop groundnote-nightly.timer
    groundnote backup nightly --json
    groundnote backup verify
    cp -a /var/lib/groundnote/backups /var/lib/groundnote/backups-before-upgrade
    cp image-digest.txt image-digest-previous.txt
    ```

    The `cp -a` keeps every `.age`, `.sha256` and `.mac` file together (run these commands as root or the service user). In Docker copy the volume instead:
    `docker run --rm -v groundnote-backups:/from -v groundnote-backups-before-upgrade:/to alpine cp -a /from/. /to/`.

13. Fetch the new version and replace the program. Docker:

    ```sh
    curl -fsSLO https://github.com/groundnote/groundnote/releases/download/v<version>/image-digest.txt
    docker pull "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)"
    docker stop groundnote && docker rm groundnote
    ```

    Then run the `docker run` command of your install again with the same volumes. Bare metal:
    `git pull --ff-only && pnpm install --frozen-lockfile && pnpm build && sudo systemctl restart groundnote`.

14. Migrations run by themselves. At start the service migrates `ops.sqlite`; each scope file is migrated when the service first opens it.
    Each migration runs in its own transaction. There is no separate migrate command.
    Run `groundnote doctor`; its `version` line should be `ok`. If the upgrade is good, start the timer again (`systemctl start groundnote-nightly.timer`).

## Expected output

- `backup run`: one `ok` line per file, for example `ok     workshop → /backups/scopes/workshop.sqlite.age`.
- `backup probe` and `verify`: every check `ok`; the last line of `restore` names the target, for example `restored workshop to /data/restore/workshop.sqlite`.
- `backup nightly`: ends with a line `dead-man ping to <host>: sent` (`<host>` is the host of `backup.deadman_url`) and exit 0. If the ping URL does not answer, the copies exist but the command prints `deadman-failed: …` and exits 1.
  (The quickstart's placeholder `https://example.org/ping` answers 404 and therefore gives exit 1.)
- After an upgrade: `doctor` shows no new `fail`.

A `backup verify` run prints these checks per scope (shortened): `fetch-copy`, `copy-current`, `schema-expected`, `integrity`, `meta-scope`, `sample-query`, `tombstones-subset`, `not-ahead-of-live`, `export-hashes`.

## Check

```sh
groundnote doctor
groundnote backup verify
```

The lines `backup-age`, `restore-probe`, `backup-encrypted`, `key-dir` and `scope-keys` are `ok`. Search a rule you know: it is found.

## Roll back

A failed upgrade cannot be undone by starting the old program on the migrated files. A newer schema version is unknown to the old program:
the old service refuses to start on a newer `ops.sqlite` (`schema_version … is newer than the known …`) and locks a scope file with a newer schema
(`503 scope-locked`, reason `schema-unknown`). So go back to the old program **and** the data from before the upgrade:

1. Stop the new service. Docker: `docker stop groundnote && docker rm groundnote`; the volumes stay.
2. Put the old program back, without starting it yet: Docker `cp image-digest-previous.txt image-digest.txt`, so step 3 and step 4 use the old digest; bare metal `git checkout <old commit>`, `pnpm install --frozen-lockfile`, `pnpm build`. `<old commit>` is the commit you ran before.
3. Restore `ops.sqlite` and every scope from the copy you set aside in step 12 (put its files back into `backup.directory` first, because later nightly runs overwrote it), as in steps 6 to 8. Rules written after that backup are lost; export or note them first if needed.
4. Start the service (Docker: the `docker run` command of your install, which now starts the old digest) and run `doctor`.
5. Start the backup timer again (`systemctl start groundnote-nightly.timer`, or the timer you set up), so nightly backups resume.

An interrupted start does not leave half a migration in a file: each migration is one transaction. If a start fails midway, fix the cause and start again.
