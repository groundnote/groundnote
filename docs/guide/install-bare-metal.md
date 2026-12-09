# Install without Docker

This guide runs Groundnote as a normal service on Linux or macOS. Docker is the better-tested path
([Install with Docker](install-docker.md)); the project's CI runs on Linux only.

## Prerequisites

- Linux or macOS, on an encrypted disk (see [Encrypt the disk](#encrypt-the-disk)).
- Node.js 22.13 or newer (`engines.node` is `>=22.13`; the PDF reader needs Node's `--permission`), `git`, `openssl`.
- `corepack`, which ships with Node. It installs the exact pnpm version the project pins
  (`pnpm@11.10.0` in `package.json`).
- The `age` or `rage` command line tool. The service encrypts backups with its own library and does not need it. You need it to open a backup by
  hand and to restore `ops.sqlite` in an emergency (`doctor` line `age-cli` warns without it).
- The access setup from [Install with Docker](install-docker.md) (Cloudflare Access, steps 2 and 3) for production. For a test, use [Quickstart](quickstart.md) instead.

### Hardware

The repository states no minimum. What it measures:

| Item | Value | Source |
|---|---|---|
| Local embedding model (stage b), memory | whole process after loading about 1.6 GB (`granite-embedding-311m-multilingual-r2`, default) or 0.85 GB (`granite-embedding-97m-multilingual-r2`) | `docs/search/stages-b-c.md`, `eval/semantic/results/model-comparison.md` |
| Local embedding model, disk | 348 MB (`granite-embedding-311m-multilingual-r2`), 124 MB (`granite-embedding-97m-multilingual-r2`) | same |
| Peak memory of the whole evaluation process with the model loaded | 6.6 GB | same |
| Search time with stage a only (300 rules) | 95th percentile 1.7 ms | `README.md` |
| Free disk the service demands | at least 10 % and 1 GiB, and twice the largest SQLite file (`doctor` line `disk-space` fails below 2 %, 256 MiB or that double) | `docs/cli.md` §6 |

Rules of thumb that are **not measured** by the project: stage a alone is light, so a small virtual
server or a mini PC is enough for a team; plan the memory for stage b from the table, and keep a
second disk or a mounted volume for backups so that a dead disk does not take the copies with it.
Choose x86-64 or arm64 (the Docker image is built for these two).

## Steps

1. Create a service user and the folders. Data, backups and keys are three separate folders.
   Keys must lie outside the other two.

   ```sh
   sudo useradd --system --home-dir /var/lib/groundnote --shell /usr/sbin/nologin groundnote
   sudo install -d -o groundnote -g groundnote -m 0700 \
     /var/lib/groundnote /var/lib/groundnote/data /var/lib/groundnote/backups /var/lib/groundnote/keys
   sudo install -d -o root -g root -m 0755 /etc/groundnote
   ```

   The data folder must be `0700` and owned by the service user, or the server refuses to start
   (`data-dir-permissions`). On macOS use `sysadminctl` or your own account and `mkdir -m 0700`.

2. Build the program.

   ```sh
   sudo install -d -o "$USER" -m 0755 /opt/groundnote
   git clone https://github.com/groundnote/groundnote.git /opt/groundnote && cd /opt/groundnote
   corepack enable && corepack install
   pnpm install --frozen-lockfile
   pnpm build
   chmod 0755 dist/ops/cli.js
   sudo ln -s /opt/groundnote/dist/ops/cli.js /usr/local/bin/groundnote
   groundnote help
   ```

   Build as your own login user, not as root: `/opt/groundnote` belongs to you and is readable by everyone, so
   the service user can run it but not change it. `pnpm build` compiles to `dist/`. The program `dist/ops/cli.js` is both the CLI and the server
   (`groundnote serve`). It needs `node_modules` next to it, so keep `/opt/groundnote` in place.

3. Write `/etc/groundnote/groundnote.json` as in [Install with Docker](install-docker.md) step 3, with
   one change: `"directory": "/var/lib/groundnote/backups"`. The file holds no secrets. Make it readable
   by the service user and not writable by others (`doctor` line `config-file` fails otherwise).

   ```sh
   sudo chown root:groundnote /etc/groundnote/groundnote.json && sudo chmod 0640 /etc/groundnote/groundnote.json
   ```

4. Create the environment file with the secrets. The two secrets must differ and have 32 or more characters.

   ```sh
   OPS_TOKEN="$(openssl rand -hex 32)"
   SESSION_SECRET="$(openssl rand -hex 32)"
   printf '%s\n' \
     "GROUNDNOTE_AUTH_MODE=cloudflare-access" \
     "GROUNDNOTE_DATA_DIR=/var/lib/groundnote/data" \
     "GROUNDNOTE_CONFIG=/etc/groundnote/groundnote.json" \
     "GROUNDNOTE_KEY_DIR=/var/lib/groundnote/keys" \
     "GROUNDNOTE_HOST=127.0.0.1" \
     "GROUNDNOTE_SESSION_SECRET=$SESSION_SECRET" \
     "GROUNDNOTE_OPS_TOKEN=$OPS_TOKEN" | sudo install -m 0600 -o root -g root /dev/stdin /etc/groundnote/ops.env
   printf '%s\n' \
     "GROUNDNOTE_DATA_DIR=/var/lib/groundnote/data" \
     "GROUNDNOTE_CONFIG=/etc/groundnote/groundnote.json" \
     "GROUNDNOTE_KEY_DIR=/var/lib/groundnote/keys" \
     "GROUNDNOTE_OPS_TOKEN=$OPS_TOKEN" | sudo install -m 0600 -o groundnote -g groundnote /dev/stdin /etc/groundnote/cli.env
   unset OPS_TOKEN SESSION_SECRET
   ```

   `ops.env` is for the service and stays root-only (systemd reads it as root). `cli.env` is for the
   `groundnote` CLI that the service user runs. It holds the same ops token and the paths the CLI reads, but not
   the session secret, so a CLI call never needs the full secret set.
   `/etc/groundnote/ops.env` is also the file name that [`examples/systemd/groundnote-nightly.service`](../../examples/systemd/groundnote-nightly.service) expects.
   `GROUNDNOTE_HOST` defaults to `127.0.0.1`; keep it when a tunnel or reverse proxy on the same host
   forwards to port 8794. Know the limit: while the service restarts, any local user can take that port and receive
   what the tunnel forwards, and the public listener has no Unix socket to use instead. On a host with other login
   users prefer [Install with Docker](install-docker.md), where the tunnel reaches the container on a network of its own.

5. Run the server as a system service. The repository ships no unit for the server itself, only for
   the nightly backup. Create `/etc/systemd/system/groundnote.service`:

   ```ini
   [Unit]
   Description=Groundnote
   After=network-online.target
   Wants=network-online.target

   [Service]
   User=groundnote
   EnvironmentFile=/etc/groundnote/ops.env
   WorkingDirectory=/opt/groundnote
   ExecStart=/usr/bin/node /opt/groundnote/dist/ops/cli.js serve
   Restart=on-failure
   LimitCORE=0

   [Install]
   WantedBy=multi-user.target
   ```

   ```sh
   sudo systemctl daemon-reload && sudo systemctl enable --now groundnote.service
   ```

   `LimitCORE=0` keeps a crash from writing the process memory to a core file: a value released to the sink
   `caller` waits there in memory for its one fetch. For the same reason run the host without swap
   (`swapon --show` prints nothing), or with encrypted swap only. Node cannot lock its memory against either.

   On macOS, run the same command under launchd (`KeepAlive`, the same environment variables) in a
   plist modelled on [`examples/launchd/local.groundnote.nightly.plist`](../../examples/launchd/local.groundnote.nightly.plist).
   Keep the secrets out of the plist, as that example does with the login Keychain.

6. Create the scope, keys and first grant as the service user. The CLI reads `cli.env`.
   The shell loads it inside the service user's own process, so no secret appears in a process list.

   ```sh
   sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
     groundnote scope create sales
     groundnote key create --instance
     groundnote key create --scope sales
     groundnote grants add --kind person --email anna@example.org --scope sales --rights read,propose,decide'
   ```

   `sales` is a scope name from the config's `scopes` list. Copy the identities in `/var/lib/groundnote/keys`
   to a vault now. A lost key folder without a second copy makes every backup unreadable.

7. Install the nightly timer from the examples.

   Linux:

   ```sh
   sudo cp examples/systemd/groundnote-nightly.service examples/systemd/groundnote-nightly.timer /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now groundnote-nightly.timer
   ```

   macOS: edit `YOUR_USER` in `examples/launchd/local.groundnote.nightly.plist`, store the ops token
   once in the Keychain (`security add-generic-password -a "$USER" -s groundnote-ops -w`), then
   `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.groundnote.nightly.plist`.

## Encrypt the disk

Groundnote does not encrypt its SQLite files. The data folder must lie on an encrypted volume, and
`groundnote.json` must say so with `"at_rest": { "kind": "volume" }`. Without that block the service does not start,
and any other kind (such as `sqlcipher`) is refused. Background: [Security checklist](security.md).

| System | How | Does `doctor` see it? |
|---|---|---|
| Linux, LUKS | Encrypt the partition that holds `/var/lib/groundnote`, for example `cryptsetup luksFormat /dev/<device>`, `cryptsetup open /dev/<device> groundnote`, `mkfs.ext4 /dev/mapper/groundnote`, mount it on `/var/lib/groundnote`. `<device>` is the empty partition; the commands erase it. | Yes: the device or a parent has a `CRYPT-` mapping (or ZFS `encryption` is on). |
| macOS, FileVault | System Settings, Privacy & Security, FileVault. Check with `fdesetup status`. | Yes, for the boot or data volume (`fdesetup isactive`), or a volume that `diskutil` reports as encrypted. |
| Windows, BitLocker | Not a documented host for Groundnote. If you run it in a Linux VM on a BitLocker drive, the VM cannot see the host encryption. | No. |
| Cloud block volume, network file system | Encryption set up with the provider. | No (undetectable). |
| Container | The data volume lies on a LUKS disk of the host. | Yes, when `/sys` shows the `CRYPT-` mapping of the device under `/data` (Docker on Linux does). |

Where `doctor` cannot see the encryption, check it yourself and put the day in the config. Renew it at least yearly:
older than 365 days is a `fail` of the `at-rest` line. `attested_at` is a calendar day, `YYYY-MM-DD`.

```json
"at_rest": { "kind": "volume", "attested_at": "2026-11-09" }
```

On a detected unencrypted disk outside a container `doctor` fails `at-rest`.

## Expected output

`systemctl status groundnote` shows `active (running)`. The log (`journalctl -u groundnote`) has JSON lines,
one per event. `groundnote doctor` run as the service user prints one line per check; see
[Operations](operations.md#doctor-lines).

## Check

```sh
curl -sf http://127.0.0.1:8794/health
sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a; groundnote doctor'
```

The first run fails `backup-age` and `restore-probe` until `groundnote backup nightly` has run once.
Run it by hand to see it work: `sudo systemctl start groundnote-nightly.service`.

## Roll back

- Stop and disable: `sudo systemctl disable --now groundnote.service groundnote-nightly.timer`.
- Remove the program: delete `/opt/groundnote` and the symlink. Data, backups and keys stay in
  `/var/lib/groundnote`; delete them only on purpose.
- Update to a new version: [Backup, restore, upgrade](backup-restore-upgrade.md#upgrade).
