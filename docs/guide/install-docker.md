# Install with Docker (production)

This guide sets up a production instance from the container image. For a throwaway test on your
own machine use [Quickstart](quickstart.md). Without Docker see [Install without Docker](install-bare-metal.md).

The result: one container behind Cloudflare Access, three volumes, and a nightly backup timer.

> [!NOTE]
> Every release publishes the image at `ghcr.io/groundnote/groundnote`. Start it by the release's digest, not by a
> tag: [Report the host's integrity](host-integrity.md) needs the digest. The image runs as the unprivileged user `10001` and holds the service, `sqlite3`, `age` and Litestream.

## Prerequisites

- A Linux host with Docker, on a disk you have encrypted (LUKS or a cloud volume). Groundnote does not
  encrypt its SQLite files and refuses to start without `at_rest` in the config. See
  [Install without Docker](install-bare-metal.md#encrypt-the-disk) for the disk part.
- A Cloudflare account with Cloudflare Access (Zero Trust) and a hostname you control, for example
  `groundnote.example.org`.
- An HTTPS ping URL from a dead-man switch service. `backup nightly` calls it only after a successful backup.
- `curl`, `openssl`.

## Steps

1. Pull the image of the release by its digest. The release carries the digest as `image-digest.txt`, one line
   `sha256:<64 hex>`.

   ```sh
   curl -fsSLO https://github.com/groundnote/groundnote/releases/download/v0.5.0/image-digest.txt
   docker pull "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)"
   ```

   Keep `image-digest.txt`: step 5 starts the container by it.

2. Create the Cloudflare Access applications. Use three applications with **separate audiences**,
   one each for `/mcp`, `/approval` and the rest of `/v1/*`. Enable **Managed OAuth** on the MCP
   application. If you use feeders, add a bypass policy for `/v1/events/*`, because a provider
   cannot log in; the service checks the signature itself. Note the team domain
   (`https://<team>.cloudflareaccess.com`) and the three audience tags. Background:
   [configuration reference, Cloudflare Access](../configuration.md#production-cloudflare-access).

3. Write the configuration. It holds no secrets. `<team>` is your Cloudflare team name and each
   `aud_…` value is the audience tag of the matching application. `<dead-man ping URL>` is the URL from the prerequisites.

   ```sh
   mkdir -p /srv/groundnote && cat > /srv/groundnote/groundnote.json <<'EOF'
   {
     "instance": "example",
     "zone": "Europe/Berlin",
     "public_url": "https://groundnote.example.org",
     "scopes": [{ "name": "sales", "providers_allowed": [] }],
     "access": {
       "team_domain": "https://<team>.cloudflareaccess.com",
       "aud_mcp": "<audience tag of the MCP application>",
       "aud_approval": "<audience tag of the approval application>",
       "aud_api": "<audience tag of the API application>"
     },
     "backup": {
       "kind": "copy",
       "directory": "/backups",
       "deadman_url": "<dead-man ping URL>",
       "retention_days": 30
     },
     "at_rest": { "kind": "volume", "attested_at": "<today, YYYY-MM-DD>" }
   }
   EOF
   ```

   Before you write the date, check that the host disk under Docker's volumes is encrypted
   ([Install without Docker, Encrypt the disk](install-bare-metal.md#encrypt-the-disk)). `doctor` in the container sees
   a LUKS (dm-crypt) device under `/data`, also below LVM or RAID, and then reports `ok`; encryption by the provider of
   a cloud volume it cannot see, and there it fails `at-rest` without `attested_at`. `<today, YYYY-MM-DD>` is the day you checked, for example
   `2026-11-09`. Renew it at least yearly (older than 365 days fails again).

   `zone` is an IANA time zone name. `scopes` lists the scopes that may exist; a scope file is only created in step 6.
   Without an `approval` block every scope runs mode C (every proposal waits for a person); see
   [Approval and autonomy](approval-and-autonomy.md).

4. Create the secrets once and keep them in an env file that only root can read. The values must differ and have at least 32 characters.

   ```sh
   umask 077
   printf 'GROUNDNOTE_SESSION_SECRET=%s\nGROUNDNOTE_OPS_TOKEN=%s\n' \
     "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > /srv/groundnote/groundnote.env
   ```

5. Start the container, from the directory that holds `image-digest.txt` of step 1. Do not set any `GROUNDNOTE_DEV_*` variable: in this mode they refuse the start.

   ```sh
   docker network create groundnote-net
   docker run -d --name groundnote --network groundnote-net --restart unless-stopped --ulimit core=0 \
     -v groundnote-data:/data -v groundnote-backups:/backups -v groundnote-keys:/keys \
     -v /srv/groundnote/groundnote.json:/app/groundnote.json:ro \
     --env-file /srv/groundnote/groundnote.env \
     -e GROUNDNOTE_CONFIG=/app/groundnote.json -e GROUNDNOTE_KEY_DIR=/keys \
     -e GROUNDNOTE_AUTH_MODE=cloudflare-access \
     "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)"
   ```

   `--ulimit core=0` keeps a crash from writing the process memory to a core file: a value released to the sink
   `caller` waits there in memory for its one fetch. In a compose file the same is `ulimits: { core: 0 }` under the
   service. Run the host without swap, or with encrypted swap only; Node cannot lock its memory against either.

   The container publishes no host port. A port on `127.0.0.1` could be taken by any local user while the service
   restarts, and that user would then receive every request. Run `cloudflared` on the same network and point the
   route of the Cloudflare Tunnel at `http://groundnote:8794`; the tunnel setup itself is Cloudflare's
   ([create a remote tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)).
   [First hit on a Linux server](server-first-hour.md) shows the commands for `cloudflared`.

6. Create the scope, the keys and the first grant. `key create` needs the scope to exist.
   `anna@example.org` is the person who may read, propose and decide.

   ```sh
   docker exec groundnote groundnote scope create sales
   docker exec groundnote groundnote key create --instance
   docker exec groundnote groundnote key create --scope sales
   docker exec groundnote groundnote grants add --kind person --email anna@example.org \
     --scope sales --rights read,propose,decide
   ```

7. Copy each key identity to a vault (password manager, offline medium). The identities are in the
   volume `groundnote-keys`; list them with `docker exec groundnote groundnote key list`, which prints no identity.
   Copy them as in [First hit on a Linux server, step 7](server-first-hour.md#7-scope-keys-and-the-first-grants).

   > [!CAUTION]
   > A lost key volume without a second copy makes every backup unreadable. Never store the keys in
   > the same backup as the data.

8. Schedule the nightly backup on the **host**. Create `/etc/systemd/system/groundnote-nightly.service`:

   ```ini
   [Unit]
   Description=Groundnote nightly backup, restore probe and dead-man ping
   After=docker.service

   [Service]
   Type=oneshot
   ExecStart=/usr/bin/docker exec groundnote groundnote backup nightly --json
   ```

   and `/etc/systemd/system/groundnote-nightly.timer`:

   ```ini
   [Unit]
   Description=Daily Groundnote backup

   [Timer]
   OnCalendar=*-*-* 03:30:00 Europe/Berlin
   RandomizedDelaySec=15min
   Persistent=true

   [Install]
   WantedBy=timers.target
   ```

   ```sh
   systemctl daemon-reload && systemctl enable --now groundnote-nightly.timer
   ```

   The 03:30 time exists once on both daylight-saving change days. `doctor` accepts a backup or
   probe up to 26 hours old, so a run may slip by two hours. Both files follow
   [`examples/systemd/`](../../examples/systemd/groundnote-nightly.timer); there the service runs the host binary instead of `docker exec`.
   `docker exec` sets the ops token from the container's own environment, so no token goes into the unit.

9. Pick up the backup folder with your own backup tool (restic, borg, snapshots). The folder
   `/backups` holds only ciphertext; its volume is `groundnote-backups`. Find the host path with
   `docker volume inspect groundnote-backups`.

## Expected output

`docker ps` shows the container as `healthy` after about 20 seconds. Before the first nightly run `doctor`
ends with exit code 3: `backup-age` and `restore-probe` fail until that run has happened. `at-rest` also fails
until you set `at_rest.attested_at` (step 3), unless `doctor` sees a dm-crypt device under `/data`.
After the first run and the attestation `doctor` ends with exit code 0; `at-rest` is then `ok` with a dm-crypt device
under `/data`, otherwise it stays `warn`, because the attestation is your statement, not a measurement.

## Check

```sh
curl -sf https://groundnote.example.org/health
docker exec groundnote groundnote backup nightly --json
docker exec groundnote groundnote doctor
```

- `/health` answers without login.
- The first `backup nightly` run writes the first copies, runs the restore probe and pings the
  dead-man URL. It prints `"deadman":"sent"` when all went well.
- Run `doctor` after it. Every line should be `ok`, or `warn` with a reason you accept. What each line
  means: [Operations](operations.md#doctor-lines).
- Connect a client: [Connect MCP clients](mcp-clients.md).

## Optional: stage b (semantic search)

Stage b finds rules by meaning, with a local embedding model. Without it only stage a (keyword search) runs. The
image carries the runtime but not the model. The model runs inside the container; no text leaves the host
([Providers](../providers.md)). Do this after the check above is green.

> [!WARNING]
> `groundnote model fetch` downloads the model files once from `huggingface.co` and checks each file by SHA-256.
> This is the only step that needs that outbound connection. Get the operator's agreement before you run it.

1. Allow `local` in the scope and switch stage b on. In `/srv/groundnote/groundnote.json` change the scope to
   `{ "name": "sales", "providers_allowed": ["local"] }` and add a `search` block:

   ```json
   "search": { "semantic": { "enabled": true, "model": "granite-embedding-311m-multilingual-r2" } }
   ```

   Use `granite-embedding-97m-multilingual-r2` instead if the host is small. `model_dir` is optional;
   the default `<data dir>/models` lies in the volume `groundnote-data`.

2. Fetch the model into the data volume. The command is repeatable and prints one line per file.

   ```sh
   docker exec groundnote groundnote model fetch
   docker exec groundnote groundnote model verify
   ```

   Expected: every line starts with `ok`, exit code 0. Disk: 348 MB for the 311m model, 124 MB for the 97m model.
   To fetch the other model pass `--model <id>`.

3. Give the container enough memory. After loading, the process takes about 1.6 GB (311m) or 0.85 GB (97m).
   Each PDF attachment is read by a short-lived process of its own, which takes up to about 0.35 GB while a large
   one is read and gives it all back when it ends (measured in this image). Set a limit of at least 3 GB for the
   311m model, or use the 97m model on a smaller host, then restart so the service reads the new config:

   ```sh
   docker update --memory 3g --memory-swap 3g groundnote
   docker restart groundnote
   ```

   Add `--memory 3g --memory-swap 3g` to the `docker run` command of step 5 as well, so a rebuilt container keeps it.

4. Check. The rules of each scope are embedded in the background after the start.

   ```sh
   docker exec groundnote groundnote doctor
   docker exec groundnote groundnote vector-index status
   ```

   `doctor` shows `stage-b-model` as `ok`. `vector-index status` prints one line per scope, such as
   `sales granite-embedding-311m-multilingual-r2: 120 of 120 embedded, 0 of another model`; wait until
   `embedded` equals `of`. If the model is missing, the start logs `semantic-unavailable` and search answers
   with stage a alone (`stages.b` is `failed`); repeat step 2. Switching the model later re-embeds every scope.

To go back, set `search.semantic.enabled` to `false` (or remove `local` from `providers_allowed`), then
`docker restart groundnote`. Stage b is off again and search uses stage a alone. The model files stay in the
volume; delete `/data/models` there to free the disk, and remove the memory limit if you no longer need it.

## Update the image

Back up first, then pull the new release by its digest and replace the container with the same volumes. Migrations run when the
new version starts. Details and the way back: [Backup, restore, upgrade](backup-restore-upgrade.md#upgrade).

```sh
docker exec groundnote groundnote backup nightly --json
cp image-digest.txt image-digest-previous.txt
curl -fsSLO https://github.com/groundnote/groundnote/releases/download/v<version>/image-digest.txt
docker pull "ghcr.io/groundnote/groundnote@$(cat image-digest.txt)"
docker stop groundnote && docker rm groundnote
```

Then run the `docker run` command of step 5 again.

## Roll back

- Remove the instance but keep the data: `docker rm -f groundnote`. The volumes stay.
- Remove everything, data included: `docker rm -f groundnote` and
  `docker volume rm groundnote-data groundnote-backups groundnote-keys`.
- A failed update: [Backup, restore, upgrade](backup-restore-upgrade.md#roll-back).

Security background: [Security checklist](security.md). All settings: [Configuration reference](configuration-reference.md).
