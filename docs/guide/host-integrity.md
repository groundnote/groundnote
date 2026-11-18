# Report the host's integrity

> The sealed store is not for production data yet: the `sealed` block stays out of a production `groundnote.json`
> until it is complete ([architecture.md §16.14](../architecture.md)). This guide is for a test instance with
> invented values.

The integrity reporter is a root script on the Docker host. Every 15 minutes it writes `report.json`: the image and
start parameters of the Groundnote container, every running container, the accounts that reach root or a login, the
hashes of the configuration that opens one, the setuid, setgid and capability files, and the overlay stores. The
service serves that report to the always-on holder, which compares it with the signed manifest and stops on a
deviation ([architecture.md §16.16](../architecture.md), 4f-1b).

It writes no secret. Files appear as SHA-256 hashes, key files as fingerprints, the container's start arguments and its
environment values only inside one SHA-256 each, and a volume's options (a CIFS password among them) only inside an
HMAC-SHA-256 with the reporter's own key.

## Prerequisites

- A Linux host with systemd, Docker and the Groundnote container from [Install with Docker](install-docker.md),
  started by the release's image digest (`ghcr.io/groundnote/groundnote@sha256:<digest>`), not by a tag: the report
  needs the digest, and a run without one writes no report.
- On your own machine, for step 7: the [GitHub CLI](https://cli.github.com/) `gh` with the command
  `gh attestation verify` and its flags `--cert-identity`, `--source-ref` and `--deny-self-hosted-runners`
  (`gh attestation verify --help` lists them), logged in (`gh auth status`), to
  check the release's image digest.
- `jq` and `getfacl`. On Debian and Ubuntu:

  ```sh
  sudo apt-get install jq acl
  ```

  `perl`, GNU `find` and coreutils are part of every Debian and Ubuntu installation. The reporter reads file
  capabilities itself on x86_64 and aarch64; on another architecture the walk stops with exit 6.
- `fs.protected_hardlinks` at 1, the default on Debian and Ubuntu (`sysctl fs.protected_hardlinks` shows it), so no
  account can link a root setuid file under a name of its choice. The reporter checks it and writes no report without
  it (exit 8). A link an account made while the setting was still 0 stays, so before the installation list every
  setuid or setgid file with more than one name, per mounted file system (`-xdev` stays on one):

  ```sh
  sudo find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -links +1 -exec ls -li {} +
  ```

  The first column is the inode; `sudo find / -xdev -inum <inode>` shows every name of it. Remove a name that lies in
  a directory of an account (`sudo rm <path>`); a file listed here only by names in root's directories is fine.
- In `/etc/ssh/sshd_config` the line `AuthorizedKeysFile .ssh/authorized_keys`, so the hash of `sshd_config` binds
  where sshd looks for keys.
- The reporter reads every account's key and principals files with the rights of that account, as sshd does, also
  those below `/etc/ssh`: a file there the account cannot read stands as `refused` `unreadable` without owner and
  mode, as sshd cannot read it either. `id` gives it the account's groups. An account without a shell is listed too
  once it has such a file, since sshd takes its keys for tunnels. Leave `user_allow_other` out of `/etc/fuse.conf`
  (`grep -n '^[[:space:]]*user_allow_other' /etc/fuse.conf` shows nothing) and `allow_sys_admin_access` of the `fuse`
  module at `N` (`cat /sys/module/fuse/parameters/allow_sys_admin_access` shows `N`; while the module is not loaded,
  `grep -rni 'allow.sys.admin.access' /etc/modprobe.d /run/modprobe.d /usr/local/lib/modprobe.d /usr/lib/modprobe.d
  /lib/modprobe.d /proc/cmdline` shows nothing at all, a comment or the value `N` included, since the reporter does not
  read modprobe's syntax and stops at any mention; or load the module with `sudo modprobe fuse`, after which the value
  in `/sys` counts, but not on a kernel before 6.0, which has no such value, where only removing the mention helps):
  with
  either, an account's FUSE mount is visible to other processes, and its daemon may answer the reporter otherwise than
  sshd, so the reporter writes no report while one is set (exit 10). `/etc/fuse.conf` must be root's alone
  (`sudo chown root:root /etc/fuse.conf`, `sudo chmod go-w /etc/fuse.conf`; `/etc` and `/` are checked earlier with
  the configuration's directory, exit 3), and so must the directories of
  modprobe.d, every file in them and every symlink's target with its directories; a symlink to exactly `/dev/null`
  (a masked file) and a subdirectory of root are passed over, as kmod does. A FUSE mount an account made with
  `allow_other` while the option was set stops the run as well until it is unmounted, also one in the mount namespace
  of a running sshd with `PrivateTmp=` or `ProtectSystem=` (restart sshd);
  `awk '$3 ~ /^fuse(blk)?(\.|$)/ && $4 ~ /allow_other/ && $4 !~ /user_id=0(,|$)/' /proc/self/mounts` lists such
  mounts. FUSE mounts of root, such as `lxcfs` or `snapfuse`, are fine. The report binds `/etc/fuse.conf` under
  `files.fuse`, so a later change shows. A key file reached through a magic link below
  `/proc` (such as `/proc/self/root/…`) stands as `refused` `unsafe-path`; when the link or a symlink loop is a
  directory on the way, such as `~/.ssh`, owner and mode stay empty as well. Other paths below `/proc` the account
  may not open, such as `map_files` or a process hidden by `hidepid`, stand as `refused` `unreadable`. None of these stops the run. An empty shell in `/etc/passwd` counts as `/bin/sh`, a
  login shell.
- Linux 5.6 or newer, with `openat2` not refused by a seccomp filter: the reporter resolves every account path with
  it and writes no report without it (exit 5).
- On RHEL-like systems the account `operator` (gid 0) has the home `/root`. If root keeps an `authorized_keys`
  there, `operator` shows it as `refused` `unreadable`, and signing refuses a report with `refused`.
- The report lists at most 256 accounts under `login`. On a host with more accounts with a login shell, key files or principals files,
  say through NSS from a directory service, the service refuses the report and says so.
- The report is a snapshot: a run can be seen from outside (timer, process list, inotify), and an account can show a
  harmless `authorized_keys` while it runs.
- No secret in the container's arguments: put secrets into the environment or a file, never on the `docker run`
  command line after the image. The arguments are hashed, but a short value can be guessed from its hash.
- No secret in the arguments of an `AuthorizedKeysCommand` or `AuthorizedPrincipalsCommand` either: the key settings
  of `sshd -T`, both commands and the users they run as stand in plain in the report, and once more for each login
  account where a `Match User` or `Match Group` block sets them otherwise. While either command is set globally, or
  `TrustedUserCAKeys` without `AuthorizedPrincipalsFile`, the report lists every account, also those without a login
  shell, since sshd may let each in; past 256 accounts the run stops with exit 7 and names that cause.
- On a host with snaps: `sudo snap refresh --hold` for the snaps you keep, or plan the refresh. A refreshed snap is a
  new revision in the report, and the always-on holders stop until a new manifest is signed.

## Steps

1. Install the script and its configuration. Run these from a checkout of the release you install:

   ```sh
   sudo install -o root -g root -m 0755 deploy/integrity-reporter/groundnote-integrity-report /usr/local/sbin/
   sudo install -d -o root -g root -m 0755 /etc/groundnote /var/lib/groundnote-integrity
   sudo install -o root -g root -m 0644 deploy/integrity-reporter/integrity-reporter.conf.example /etc/groundnote/integrity-reporter.conf
   sudoedit /etc/groundnote/integrity-reporter.conf
   ```

   Set `CONTAINER=<container>` to the name `docker run --name` gave the container, and `UNITS` to Groundnote's own
   units and those of its backup. Keep `REPORT_DIR=/var/lib/groundnote-integrity`, or change it here and in the
   service's `ReadWritePaths=` together. The reporter refuses a configuration that does not belong to root or that
   group or others may write, an unknown or repeated key and a quoted value; it refuses a report directory unless that
   directory and every level above it belong to root and only root may write them.

2. Make the reporter's key once, from the system's random source, never as an argument of a command:

   ```sh
   sudo sh -c 'umask 077 && head -c 32 /dev/urandom > /etc/groundnote/integrity-reporter.key'
   ```

   The key is 32 bytes, root, 0600. A run never makes it: without it the reporter stops and names the missing file.
   Put the key into the host's backup beside `/etc/groundnote`. A lost key changes every `options_sha256`, and the
   manifest needs a new signature.

3. Install the units and run the reporter once by hand:

   ```sh
   sudo install -o root -g root -m 0644 deploy/integrity-reporter/groundnote-integrity-report.service deploy/integrity-reporter/groundnote-integrity-report.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl start groundnote-integrity-report.service
   sudo journalctl -u groundnote-integrity-report.service -n 20
   ```

   The service runs with `ProtectSystem=strict`, no network and `ReadWritePaths=` for the report directory alone.

4. Mount the report directory into the container, read-only. Add this beside the existing `-v` options of the
   `docker run` command and start the container again:

   ```sh
   -v /var/lib/groundnote-integrity:/var/lib/groundnote-integrity:ro
   ```

   Mount the directory, never the file: the reporter replaces `report.json` by `rename`, and a file mount keeps the
   old file. Name the directory inside the container as `sealed.integrity.report_dir` in `groundnote.json`
   ([Configuration reference](configuration-reference.md)).

5. Start the timer:

   ```sh
   sudo systemctl enable --now groundnote-integrity-report.timer
   ```

6. After every update of the container (and after setting `sealed.channel`), run `groundnote doctor` once more.
   `sealed-integrity-report` fails while `sealed.channel` is set and no valid report is there: with the channel open,
   the reporter is required, so install it before the update that opens the channel, or expect this line red until
   its first run (step 3 runs it at once). `sealed-manifest` warns until a signed manifest is stored and fails once
   the report or the stored heads differ from it; it also names every signer whose key is a holder's key, and every
   holder that only superseded epochs name and that is not revoked (`groundnote keyholder disable <id>`).

7. Before the first manifest is signed, write the expectation file on your own machine, never on the host.
   `groundnote sealed manifest verify --expect` and `sign --expect` compare a draft with it
   ([CLI reference](../cli.md)). The first manifest otherwise signs whatever the host reports. Every value comes from
   outside the host:

   - `image_digest`: the line of `image-digest.txt` attached to the release you installed. The file is authoritative;
     the same digest in the release notes under "Image digest" is only a reading aid, since notes can be edited.
   - `keys`: per login account, the fingerprint of every SSH key you put into that account's `authorized_keys` when
     you set the host up. Take each from your own record of that setup, or with `ssh-keygen -lf` of the public key on
     the machine that holds the private key. Never take one from the host, the report or a draft. List every account
     that has keys, the admin and root included, and also deploy or backup accounts.
   - `ca_keys`: the fingerprint of every CA key you put into `TrustedUserCAKeys`, from the same record; `[]` without
     one.

   With `--expect`, an `AuthorizedKeysCommand` or `AuthorizedPrincipalsCommand` other than `none` is an alarm, globally
   or for one account. sshd accepts keys or certificates through such a command that no key or principals file shows,
   so the fingerprints could not cover them. An account's own `TrustedUserCAKeys` file must hold exactly the keys of
   `ca_keys`, as the global one does.

   ```sh
   mkdir -m 700 ~/groundnote-expect
   cd ~/groundnote-expect
   curl -fsSLO https://github.com/groundnote/groundnote/releases/download/v<version>/image-digest.txt
   cat image-digest.txt
   ssh-keygen -lf ~/.ssh/<admin-key>.pub
   ```

   Before you take the digest, check it against the release workflow
   ([releasing.md](../releasing.md#releases-with-and-without-attestation)). The repository's visibility decides
   whether that check is required, not the files of the release: anyone who may write to the repository can attach
   files of their own to a release made by hand.

   ```sh
   gh repo view groundnote/groundnote --json visibility --jq .visibility
   gh release download v<version> --repo groundnote/groundnote --pattern attestation.txt --output -
   ```

   - `PUBLIC` (or any answer other than `PRIVATE`, or a failed command): the check is required. The second command
     must fail with `no assets match the file pattern`. If it prints a line instead, stop: do not take the digest,
     and report the release to the maintainers ([SECURITY.md](../../SECURITY.md)). Then check the digest, with the
     line `cat` printed:

     ```sh
     gh attestation verify oci://ghcr.io/groundnote/groundnote@sha256:<64 hex> -R groundnote/groundnote \
       --cert-identity https://github.com/groundnote/groundnote/.github/workflows/release.yml@refs/tags/v<version> \
       --source-ref refs/tags/v<version> --deny-self-hosted-runners
     ```

     It prints `✓ Verification succeeded!` and exits 0. A line with `✗` or another exit code: do not take the
     digest, and report the release as above. A missing `attestation.txt` alone proves nothing; this check decides.
   - `PRIVATE`: releases are not attested, and `gh attestation verify` finds nothing. The second command prints one
     line `not attested: <reason>`. If it fails instead, stop and report the release as above. `attestation.txt`
     counts only while the repository is private; the digest then rests on `image-digest.txt` alone, an asset that
     cannot change after publication, so take it only from a release you trust.

   The check proves where the digest comes from, not that it is current. Compare `<version>` with the newest release:

   ```sh
   gh release view --repo groundnote/groundnote --json tagName --jq .tagName
   ```

   It prints the tag of the newest release, for example `v<version>`. If it differs from yours, stop, unless you
   choose an older release on purpose; then the residual risk is yours, since only the latest release receives
   security fixes ([SECURITY.md](../../SECURITY.md)).

   These commands only read; there is no way back to take. If you stopped, write no expectation file and sign no
   manifest until the maintainers have answered.

   Run `ssh-keygen -lf` for each further key and CA key. Then write the file, closed to group and others:

   ```sh
   (umask 077 && cat > ~/groundnote-expect/expect.json) <<'EOF'
   {
     "format": "groundnote-sealed-manifest-expect/1",
     "instance": "<instance>",
     "image_digest": "sha256:<64 hex from image-digest.txt>",
     "keys": [
       { "account": "<admin>", "fingerprint": "SHA256:<43 characters from ssh-keygen -lf>" },
       { "account": "root", "fingerprint": "SHA256:<43 characters from ssh-keygen -lf>" }
     ],
     "ca_keys": []
   }
   EOF
   ```

   `<instance>` is the name you give `--instance`. Write each fingerprint whole, with `SHA256:`. A key the draft holds
   that the file does not name, and a key the file names that the draft lacks, are both an alarm.

8. Turn on the integrity gate of the always-on holder, on the holder's machine, once `doctor` shows
   `sealed-integrity-report` green and a signed manifest is stored (`groundnote sealed manifest submit`). The gate is
   off until you set it: a holder with the gate on asks the host for the report and the manifest at its start and
   every 60 minutes, and stops when the host answers without them. A host without `sealed.integrity` answers
   `503 absent`, which stops the holder at once, so turn the gate on only after steps 1 to 7. Add the key to
   `groundnote-holder.json` ([Key holder channel](keyholder-channel.md)) and restart the holder as you started it:

   ```json
   "integrity_gate": true
   ```

   With the gate the holder reads the public half of its `auth_key`: the path itself where it ends in `.pub`,
   otherwise `<auth_key>.pub` beside it. If that file is missing or holds no single OpenSSH public key, the holder does
   not start and names the path with `sealed-holder-config-invalid`; put the `.pub` there and start it again. The
   `.pub` must be a regular file, not a symlink, and must belong to `auth_key`: the holder cannot tell, and a wrong
   one leaves its own key unguarded in the check. Compare the two on the holder's machine as the holder user (for a
   private key file; it may ask for the passphrase):

   ```sh
   ssh-keygen -y -f /path/to/auth_key | cut -d' ' -f1,2
   cut -d' ' -f1,2 /path/to/auth_key.pub
   ```

   Both lines are the same, for example `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA…`. For a key in an agent (an
   `auth_key` that ends in `.pub`), the line of `ssh-add -L` for that key is the one in the file.

   Check on the host after the holder's first poll (within a minute):

   ```sh
   groundnote doctor
   ```

   The row `sealed-holder-integrity` is `ok`. It is `fail` while a holder says `integrity: on` and `groundnote.json`
   has no `sealed.integrity` (go back to step 1), and `warn` while `groundnote.json` has it and a holder still says
   `off` (the holder runs an older file or was not restarted). Host and holder must run the same release: a host of an
   older release refuses the holder's hello, and every poll then ends in `sealed-holder-channel-failed`.
   `groundnote keyholder resume --config groundnote-holder.json` on the holder's machine (service stopped) shows
   `integrity gate on` and the manifest it accepted last.

   The holder then checks the manifest against its own pins and the report. A manifest it accepts is written to
   `manifest.json` in its `state_dir`; a deviation, a missing or stale report, or 2 hours without an accepted check
   add a stop by the holder that only `groundnote keyholder resume` lifts. A manifest whose epochs differ from the
   holder's pins (a scope pinned since, an epoch the manifest does not name yet) closes the gate without a stop and
   raises `sealed-manifest-pin-skew`; sign a manifest that names the holder's pins within 2 hours. The 2 hours count
   from the last accepted check, or from the start that turned the gate on, and a restart of the holder does not set them
   back; a gate that was off, or a holder that did not run, for more than 2 hours starts them anew at its next start
with the gate on. The holder notes every round (each minute) in `seen_at`, so a stop of the holder of less than 2
hours keeps them. While the stop stands for this reason, the alarm comes again at most once an hour, also when the
holder restarts. A `since` in
   `manifest.json` ahead of the holder's clock counts as overdue: set the clock right and let a check be accepted.

## Expected output

The manual run in step 3 ends with `Finished groundnote-integrity-report.service` and nothing from the script. The report
is one line of JSON:

```sh
sudo jq '.at, (.values | keys)' /var/lib/groundnote-integrity/report.json
```

```text
"2026-11-15T09:30:00Z"
["accounts","containers","docker_group","docker_socket","files","image","overlays_unguarded","snaps","special","start","stores","units"]
```

In step 7, `cat image-digest.txt` prints one line `sha256:` followed by 64 hex characters. `ssh-keygen -lf`
prints one line per key, with the fingerprint as its second field:

```text
256 SHA256:<43 characters> <comment> (ED25519)
```

With the gate on (step 8), the holder's log names the first accepted manifest with its `seq`, and the notifier gets the
event `sealed-manifest-accepted` with the reason `after-fresh`:

```text
{"seq":1,"after_fresh":true,"at":"2026-11-15T10:00:00.000Z","level":"info","event":"holder-integrity-accepted"}
```

## Check

```sh
docker exec <container> groundnote doctor
sudo jq '.values.stores, .values.overlays_unguarded' /var/lib/groundnote-integrity/report.json
```

On the holder's machine, with the gate on:

```sh
jq '.seq, .at, .since' <state_dir>/manifest.json
ls <state_dir>/stop.d
```

`manifest.json` names the `seq` and `at` of the manifest you signed last and in `since` the time of the last accepted
check, at most 60 minutes old, and `stop.d/` holds no stop. The holder makes `manifest.json` at its first start with the
gate on; without the gate there is none. A
`manifest.json` with `seq` null means no manifest was accepted yet: look in the holder's log for
`holder-integrity-wait` (pin skew) or `holder-integrity-deviation` with its code and reason.

`doctor` shows `sealed-integrity-report` green. `overlays_unguarded` is `[]`: every overlay path of the host has a level
above it that belongs to root, gives others no `x`, gives its group no `x` unless the group is `root` or a root-equal one
(`sudo`, `wheel`, `admin`, `disk`, `lxd`, `incus`, `kmem`, `shadow`, `docker`), and carries no extended ACL. A manifest
with an entry there is refused when it is signed. In `stores`, the directory that holds the overlays (Docker's
`overlay2`, containerd's `io.containerd.snapshotter.v1.overlayfs`) belongs to root and gives others no `x`; one that
breaks the rule above itself (a group with `x` that is not root-equal, or an ACL) stands in `overlays_unguarded` as
well.

For step 7, check the expectation file against a draft. On the host, `groundnote sealed manifest draft` writes the
draft. Copy it to your machine and run:

```sh
ls -l ~/groundnote-expect/expect.json
groundnote sealed manifest verify --file manifest-<seq>.json --instance <instance> --expect ~/groundnote-expect/expect.json
```

`ls` shows `-rw-------` and your own user. `verify` ends with exit 0 and prints the line `--expect: the image digest is
the release's, no AuthorizedKeysCommand or AuthorizedPrincipalsCommand, every key and TrustedUserCAKeys fingerprint is
expected and every expected one is there`. Exit 3 with `ALARM sealed-manifest-mismatch (expect)` names each difference:
an image of another release, an `AuthorizedKeysCommand` or `AuthorizedPrincipalsCommand` (global, or of one account
by a `Match User` or `Match Group` block), a key in the draft that is not expected, an expected key that is not in the
draft, or a CA file of one account whose keys differ from your `ca_keys`. Sign
nothing then. Find out on the host which image runs and which keys sshd accepts. Correct the file only if your own
record was wrong, never from the draft. Exit 1 with `sealed-expect-permissions` means a symlink, another owner or a file
open to group or others (`chmod 600`). `sealed-expect-invalid` means a file that is missing or cannot be read, is not
JSON, or has another form or another instance.

The report counts as stale when its `at` is older than 45 minutes or more than 5 minutes ahead of the container's
clock; the report directory counts as writable when it is no read-only mount, when a read-write mount lies below it, or
when `report.json` does not belong to root.

When a run fails it writes nothing; the old report goes stale after 45 minutes and `doctor` says so. The journal names
the cause; the exit code tells its kind:

| Exit | Cause |
|---|---|
| 2 | A wrong argument, or a run not as root |
| 3 | Configuration, key or report directory refused (owner, mode, missing key, unknown key) |
| 4 | More than 64 overlay paths without a guarding level: fix the modes of the store directories, then run again |
| 5 | No sshd in `/usr/sbin`, `/usr/bin` or `/sbin` and no sshd unit (install `openssh-server`), a host value could not be read, a file changed between the walk and its check, `busctl` could not read a property of the sshd unit that systemd 239 (RHEL 8) shows as `[unprintable]` (the message names it; `systemctl status dbus` must show the system bus running), or a reported special file has a control or invisible character in its name (the message quotes it; rename the file) |
| 6 | The walk of special files failed, passed its 300 s, passed its memory budget of 192 MiB (the line before names the path where it stood), or was killed from outside, most likely at `MemoryMax=256M` of the unit |
| 7 | A list is longer than the report holds (the message names it), or `report.json` would exceed 64 KiB |
| 8 | `fs.protected_hardlinks` is not 1: `sudo sysctl -w fs.protected_hardlinks=1`, and keep it in `/etc/sysctl.d/` if it was turned off there |
| 9 | The sshd configuration sets `AuthorizedKeysFile`, `AuthorizedKeysCommand`, `AuthorizedKeysCommandUser`, `TrustedUserCAKeys`, `AuthorizedPrincipalsFile`, `AuthorizedPrincipalsCommand`, `AuthorizedPrincipalsCommandUser`, `HostbasedAuthentication`, `IgnoreRhosts`, `IgnoreUserKnownHosts`, `GSSAPIAuthentication` or `PubkeyAuthentication`, or has an `Include`, inside a `Match` block on another criterion than `User`, `Group` or `All` (the message names file and line); or an `Include` names files outside `/etc/ssh/sshd_config.d/` (also with `..` or into a subdirectory); or `/etc/ssh/sshd_config.d` is a symlink or holds something that is neither a file, a symlink nor a directory, such as a FIFO or a device (the message names it); or `sshd_config`, a file in `sshd_config.d/` or the file a symlink there leads to is not a regular file (a FIFO, device or directory), or root does not own it or group or others may write it; or `sshd_config.d`, `/etc/ssh`, `/etc`, `/` or a directory or symlink on the way to such a file is not root's alone, a directory group or others may write counting with the sticky bit too; or the way leads below `/proc`, `/sys` or `/dev` (the message names the file and what is wrong: `sudo chown root:root <path>`, `sudo chmod go-w <path>`, or put the file itself into `sshd_config.d/`); or the kernel has no `openat2` (Linux before 5.6) or a seccomp filter refuses it; or a line is written in a form where sshd could read it otherwise than the report: a NUL or CR byte (Windows line ends), a line that begins with `=`, a quote, backslash or `#` comment behind `Match` or `Include`, a keyword that is not a letter, then letters or digits, followed by blanks or one `=`; or `sshd -T` prints no line for one of these keywords (the message names it), which an sshd that is too old or patched may do. Such a value holds for some connections only, or the report cannot be sure what sshd reads: set it globally or in a `Match User` or `Match Group` block, write each `Match` and `Include` line plainly with any comment on a line of its own, keep the configuration in `sshd_config` and a real `sshd_config.d/` directory of plain files, and convert Windows line ends with `sudo sed -i 's/\r$//' <file>`. Exit 9 also when the sshd unit (`ssh.service`, `sshd.service`) starts sshd in a way the report cannot read; the message names the unit or file and what it found. Its command line: an `-o` that sets one of the seven values above, `Match` or `Include` (set it in `sshd_config` instead); `-f` with another file than `/etc/ssh/sshd_config`; `-o` or `-f` without a value; another argument than `-D`, `-e`, `-q`, `-4`, `-6`, `-f` and `-o Keyword=value` (write `-p 2222` as `-o Port=2222`); another variable than `$SSHD_OPTS`, `$OPTIONS` or RHEL 8's `$CRYPTO_POLICY`, or one in braces; any `Environment=` on the unit, or such a variable removed by `UnsetEnvironment=` or set by `systemctl set-environment` (put options into its environment file instead, and remove the `Environment=` line from the drop-in); an `EnvironmentFile=` path with `*`, `?`, `[`, a blank or `..` (name the file plainly); an `ExecStart=` that does not start sshd under its own path, or more than one. Its namespace, also while the unit is stopped, since its next start applies it: any of `RootDirectory=`, `RootImage=`, `BindPaths=`, `BindReadOnlyPaths=`, `TemporaryFileSystem=`, `InaccessiblePaths=`, `MountImages=`, `ExtensionImages=`, `ExtensionDirectories=`, `PassEnvironment=`, `PAMName=` or `WorkingDirectory=` set, or `ProtectHome=` other than `no` or `read-only`, each of which shows sshd other files, another root or more environment than the report reads (`systemctl cat ssh` shows the drop-in that sets it; remove the line, then `sudo systemctl daemon-reload` and `sudo systemctl restart ssh`). Its environment files: `/etc/default/ssh`, `/etc/sysconfig/sshd` or the crypto policy not root's alone, or along a directory or symlink not root's alone (`sudo chown root:root <path>`, `sudo chmod go-w <path>`); a name other than `SSHD_OPTS` in `/etc/default/ssh`, `OPTIONS` and `SSH_USE_STRONG_RNG` (digits only) in `/etc/sysconfig/sshd` or `CRYPTO_POLICY` in the crypto policy, or any name in another environment file of the unit, such as `LD_PRELOAD` (remove the line, or move what it does into `sshd_config`); a value with a quote that does not enclose all of it, `$`, a backtick or a backslash anywhere in the file, comments included (a value in plain or enclosing quotes is fine: `SSHD_OPTS="-o Port=2222"`); a line that is not `NAME=value`, empty or a `#` or `;` comment. The crypto policy (`/etc/crypto-policies/back-ends/opensshserver.config`, as `$CRYPTO_POLICY` or by `Include`) that sets anything but `Ciphers`, `MACs`, `KexAlgorithms`, `GSSAPIKexAlgorithms`, `HostKeyAlgorithms`, `PubkeyAcceptedKeyTypes`, `PubkeyAcceptedAlgorithms`, `CASignatureAlgorithms`, `HostbasedAcceptedAlgorithms` or `RequiredRSASize` (`sudo update-crypto-policies --set DEFAULT`), or an `Include` of another file there. Its state: a running sshd whose command line differs from what the unit gives now, or a unit active, activating or reloading without a main process (`sudo systemctl restart ssh`); a unit removed or masked that is not `inactive` or `failed` with no main process, also one in no state or in a state such as `maintenance`, since its sshd may still run (`sudo systemctl stop ssh`, or unmask it); `ssh.service` and `sshd.service` that start different programs (remove one); `ssh.socket` or `sshd.socket` with `Accept=yes` that is active or enabled (`sudo systemctl disable --now ssh.socket`, or `Accept=no` in a drop-in). A `Match User` block while `passwd` in `/etc/nsswitch.conf` names a source beyond `files`, `systemd` and a `compat` whose `passwd_compat` line names only these (`compat` without such a line reads nis), such as `sss`, `ldap` or `winbind`, which may let a login in under a second name (`name@domain`), or while `/etc/nsswitch.conf` has no `passwd` line or is not root's alone: replace `Match User` by `Match Group`, or set the value for every account |
| 10 | An account's FUSE mount could show sshd other files than the report: `/etc/fuse.conf` sets `user_allow_other` (remove the line), is no regular file or cannot be read, or is not root's alone (`sudo chown root:root /etc/fuse.conf`, `sudo chmod go-w /etc/fuse.conf`; `/etc` or `/` not root's alone stop earlier with exit 3); `/sys/module/fuse/parameters/allow_sys_admin_access` is `Y` (`echo N \| sudo tee /sys/module/fuse/parameters/allow_sys_admin_access`, and remove the option from `/etc/modprobe.d/`), or, while the module is not loaded, a file of `modprobe.d` or `/proc/cmdline` names it in any form, a comment or `N` included (the message names the file; remove the mention, or `fuse.allow_sys_admin_access=` from the kernel command line, or load the module with `sudo modprobe fuse`, but not on a kernel before 6.0, such as RHEL 8 and 9, Ubuntu 22.04 or Debian 11, which has no such value even with the module loaded and where only removing the mention helps), or a directory, file or symlink's target of `modprobe.d` is not root's alone or cannot be read (`sudo chown root:root`, `sudo chmod go-w`); or the message names a FUSE mount of an account with `allow_other`, left from a time `user_allow_other` was set (`sudo umount <target>`), also one in the mount namespace of the running sshd (`sudo systemctl restart <unit>`) |

What an account controls never stops a run, since any local account could otherwise stop every holder:

- A setuid or setgid file of a plain account, swapped, removed or oddly named during the run, is left out like every
  such file of a plain account; so are directories an account makes and removes while the walk passes, and
  capabilities an account set in its own user namespace, which have no effect on the host.
- A tree of any depth is walked, with no depth bound. One exception stops the run, fail closed: a directory moved to
  another parent while the walk is in it ends the run with exit 6 and no report, since the walk can no longer tell
  what it saw; the next run, 15 minutes later, walks again. An account that does this in a loop stops every run: the
  report goes stale, `doctor` says so, and the holders stop after 2 hours. Find the account by the path in the
  journal. A directory an account renames within the same directory while the walk passes may be missing from that
  one run; nothing in it would be reported, since an account owns no such file.
- A FUSE mount of an account (`fusermount`) without `allow_other`, the only kind an account can make while the
  reporter runs at all, is skipped like every other mount. One made only while a run is under way stops that run with
  exit 6, since root may not look into it; the next run skips it (decided by the orchestrator, 2026-11-15).
- A key file, principals file or crontab that is gone between its listing and its reading is left out.
- A key file the reporter does not read (not a regular file, below `/proc`, `/sys` or `/dev`, larger than 1 MiB or
  more than 64 keys, past 10 s, a symlink along a directory of another account or to a file of another account, or a
  line `ssh-keygen` takes for no single key, or one it cannot even `stat`, where owner and mode are null) stands in
  the report with owner, mode, no keys and `refused` with its
  reason (`not-regular`, `unsafe-path`, `too-large`, `timeout`, `unreadable`, `unparsed`), and the journal names
  it with `warning:`. sshd may still accept a key in such a file, so signing refuses a manifest with a `refused` entry:
  fix the file (`sudo jq '.values.accounts' report.json` shows which) and sign after the next run.
- An authorized principals file is read under the same rules as a key file, the levels of its resolved path included,
  and one the reporter does not read is listed with `sha256` null and `refused` in the same way.

## Roll back

```sh
sudo systemctl disable --now groundnote-integrity-report.timer
sudo rm /etc/systemd/system/groundnote-integrity-report.service /etc/systemd/system/groundnote-integrity-report.timer
sudo systemctl daemon-reload
sudo rm /usr/local/sbin/groundnote-integrity-report /etc/groundnote/integrity-reporter.conf
```

First turn the holder's gate off: set `"integrity_gate": false` in `groundnote-holder.json`, or remove the key, and
restart the holder. It then asks nothing, writes nothing and stops for nothing of the integrity check, as before step 8;
a stop the gate added stays until `groundnote keyholder resume`, and `manifest.json` stays as it is for a later
return, which after more than 2 hours off starts the 2 hours anew. `groundnote keyholder reset-state` empties it, and
the next accepted manifest binds again with the event `after-fresh`. Then
remove `sealed.integrity.report_dir` and the `-v` option of step 4, and start the container again. A holder with the gate
still on would stop, since the host then answers `503 absent`. Keep the key in the backup if you return to the manifest later; a new key needs
a new signature.

Step 7 changes nothing on the host. To take it back, remove the directory on your machine:

```sh
rm -r ~/groundnote-expect
```

`verify` and `sign` without `--expect` compare no value from outside the host. On a first manifest they say so.

## What the report does not show

- **The served report is the service's word.** The read-only mount keeps the container from changing the file, but the
  service reads and serves it, so a service taken over, or whoever reaches it through `docker exec`, can serve any
  values. The report catches drift and a careless intruder within what it covers, not a compromised service and not an
  active root.
- **It covers what opens a login, root or the container**, not everything: binaries, PAM modules, units outside the
  listed ones and `/etc/shadow` are not in it.
- **Docker's and containerd's roots, the containers' overlays and the snaps' mounts are not walked.** They stand in the
  report as the list of running containers, the store directories and the snaps with their revisions.
- **A change between two runs** shows up only at the next run, at most 15 minutes later, and a change made and taken
  back before the next run is never reported.
- **A setuid file of a plain account is left out.** It grants only that account.
- **The first manifest signs what the host reports at the draft.** A change made before it is signed unless you check
  the values; `--expect` covers only the image digest and the fingerprints. From the second manifest on, the signer
  tool shows the changes against your own last manifest, entry by entry.
- **After a fresh or reset holder state, the host's newest manifest is the holder's lower bound.** A host restored from
  a snapshot at the provider after that reset serves an older store, whose newest manifest then binds;
  `groundnote keyholder resume` shows its `seq` and `at`, so compare them with the manifest you signed last. A host
  taken over may pick any manifest it stored that is validly signed for the current epochs, and every manifest from
  that one on stays valid until the epochs change.
- **Every holder sees the topology.** Every holder sees the names and epochs of every scope in the manifest, and every
  holder a stored epoch names sees the host's ports, mounts, accounts and special files, a holder taken out of the
  sets but not revoked as well. Revoke a holder that may no longer see it (`groundnote keyholder disable <id>`).
- **Without Docker there is no report**, and the holder's gate stays closed.
- **The provider is not checked.** No check through the provider's API is part of the report yet; it comes as a step
  of its own later.
- **A lasting mismatch of pins needs you.** A scope the manifest never names, or names only `ahead`, keeps the gate
  closed, and after 2 hours without an accepted check the holder stops until a person resumes it on its machine.
- **A lost reporter key** changes every `options_sha256`, so every holder sees a deviation until you sign a new
  manifest; its backup belongs to the host's backup, never to the manifest or the report.
- **An epoch missing from the holder's own history** at or below its pin answers `fork` and stops the holder instead
  of waiting.
- **Look-alike characters pass.** The signer tool shows a path as it looks: a look-alike character (U+2215 for `/`, a
  Cyrillic letter in a Latin name) or a private-use code point is not marked.
