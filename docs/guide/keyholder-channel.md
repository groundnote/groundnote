# Open the key-holder channel

> The sealed store is not for production data yet: the `sealed` block stays out of a production `groundnote.json`
> until it is complete ([architecture.md §16.14](../architecture.md)). This guide is for a test instance with
> invented values.
>
> The first release ships the sealed store
> without the interactive holder: its window and local socket, `lock` and `delete`, intake and the DMS, `display`
> and `restore` follow in a later release. Every chain names an interactive holder, and until then no software
> answers for it, so `groundnote sealed revocations status` names it as without a receipt and exits 1 (step 3).

The key-holder channel is the HTTPS listener a key holder dials to fetch its chains. It listens on a private
interface only, and the holder trusts the host by the pin of the channel's key, never by a certificate authority.

## Prerequisites

- An instance with the `sealed` block and a key directory (`GROUNDNOTE_KEY_DIR`, see the
  [security checklist](security.md)).
- A private address of the host that the holder's machine reaches: loopback, RFC 1918 (`10.…`, `172.16–31.…`,
  `192.168.…`), `100.64.0.0/10` or `fc00::/7`. Any other address is refused by the config.

## Steps

1. Write the channel's TLS key and certificate. The service only reads the key directory, so the CLI writes them:

   ```sh
   docker exec groundnote groundnote keyholder channel init
   ```

   It writes `channel/tls.key` and `channel/tls.crt` under the key directory (0700, files 0600) and prints the pin.
   An existing pair stays: a second run answers `sealed-channel-tls-exists`. Replace it only with `--force`, since
   a new key means a new pin on every holder.

2. Give the container a fixed address. The listener binds an address inside the container, and Docker's default
   network hands out a new one at a restart, so create a network of your own once (invented private ranges; take
   one that is free on your host):

   ```sh
   docker network create --subnet 172.30.0.0/24 groundnote-net
   ```

3. Name that address in `groundnote.json`, under the `sealed` block. It is the container's address, not the host's:
   inside the container the host's address does not exist, binding to it fails and the service does not start.

   ```json
   "channel": { "listen": { "host": "172.30.0.10", "port": 8443 } }
   ```

   Without Docker, `host` is the private address of the host itself, for example `10.0.0.2`.

4. Start the container on that network with that address, and publish the port **on the host's private address
   only**. Add these options to the `docker run` of the [Docker install](install-docker.md):

   ```sh
   docker run … --network groundnote-net --ip 172.30.0.10 -p 10.0.0.2:8443:8443 …
   ```

   Never publish it as `-p 8443:8443`: that publishes on every interface of the host and passes the host's firewall
   rules. The address check of the config sees only the container's address, not where the port is published, so
   this step is yours; the published address is part of the start parameters the integrity manifest covers.

   The log names the channel:

   ```text
   {"listen":"172.30.0.10:8443","spki_sha256":"<64 hex characters>",…,"event":"keyholder-channel-listening"}
   ```

5. Give the pin to the holder. Copy the 64 hex characters of `spki_sha256` from step 1 into the holder's file on
   its own machine, and compare them there with `groundnote doctor` on the host (step "Check"), read aloud or from
   a second screen: a pin taken over the network from the host proves nothing.

The channel holds at most 4 sockets per peer address, 16 per IPv6 /64 and 256 in all, and cuts a socket that
sends no request within 10 s; a holder needs two. Give each holder an address of its own: holders behind one
address share its 4. The host checks a message from the address its holder last authenticated from in that holder's
own place and every other message in a small pool of its own (one per address and per IPv6 /64, two in all): a sender
behind a holder's address reaches the holder's place as the holder does, and a holder whose address changed, or every
holder after a restart of the service, waits in that pool until its first success.

## Expected output

`keyholder channel init` prints, in human form:

```text
wrote the channel's TLS key and certificate to /keys/channel
SPKI SHA-256 <64 hex characters> (the pin of every holder's file), valid to <date in UTC>; restart the service to open the channel
```

## Check

```sh
docker exec groundnote groundnote doctor
docker port groundnote
```

- `sealed-channel` is `ok` and names the container's address (`172.30.0.10:8443`) and the same pin. `fail` names its fix: `sealed-channel-tls-missing`
  (run step 1), `sealed-channel-tls-unreadable` (mode 0700 and 0600 of the service user), `sealed-channel-tls-expired`
  (step 1 with `--force` and a new pin on every holder).
- `docker port groundnote` shows `8443/tcp -> 10.0.0.2:8443`, never `0.0.0.0:8443` or `[::]:8443`.
- `sealed-holder-same-machine`, `sealed-holder-duplicate` and `sealed-holder-busy` warn once a holder has connected
  (`groundnote keyholder list` shows what the channel saw of each holder).
- `sealed-integrity-report` fails while the channel is open and the host's integrity report is not set up; set it up
  with [host-integrity.md](host-integrity.md).

## Roll back

- Close the channel: remove `channel` from the `sealed` block and restart; nothing listens. Remove the `-p` of
  step 4; the network of step 2 can stay, or go with `docker network rm groundnote-net` once no container uses it.
- Replace the key: `groundnote keyholder channel init --force`, restart, and give every holder the new pin; a
  holder with the old pin refuses the host until then.

## On the always-on holder's machine

The holder dials the channel from its own machine, as its own user (the holder user), never as root. It releases
nothing yet: releases come with a later part of the sealed store, and until then the holder pins its chains, keeps
its state, watches its stop, sends events and a heartbeat, and verifies every `standard` blob the host serves.

1. Write the holder's file `groundnote-holder.json` (0600, owned by the holder user). Every path is absolute; both
   URLs are `https`, any other scheme is refused. All values here are invented:

   ```json
   {
     "instance": "inst-a",
     "holder": "h-abcd1234",
     "kind": "always-on",
     "host": { "url": "https://10.0.0.2:8443", "channel_spki_sha256": "<the 64 hex characters of step 5>" },
     "auth_key": "/Users/holder/.groundnote/auth",
     "signing_key": "/Users/holder/.groundnote/signing",
     "ssh_keygen": "/usr/bin/ssh-keygen",
     "identity": "/Users/holder/.groundnote/age-identity.txt",
     "age": { "bin": "/usr/local/libexec/groundnote/age", "plugin": "/usr/local/libexec/groundnote/age-plugin-se" },
     "state_dir": "/Users/holder/.groundnote/state",
     "heartbeat": { "deadman_url": "https://<your dead-man check>/<its id>" },
     "notifier_url": "https://<your notifier>/<its hook>"
   }
   ```

   `state_dir` holds the holder's durable state (0700, files 0600). Its parent must exist, and every directory above
   it up to `/` must belong to the holder user (or root) and must not be writable by others unless its sticky bit is
   set; a symlink on the path must belong to the holder user or root. The first start makes `state_dir`.
   `instance` is the instance name of `groundnote.json`. The dead-man check raises its alarm after 15 minutes without
   a ping; the holder pings every 5 minutes with a plain GET and nothing else, and only while its own loop keeps
   working: a holder that hangs falls silent.

   `identity` is the holder's `age-plugin-se` identity file (0600, owned by the holder user; readable by group or
   others it is refused), `age` the absolute paths of `age` and `age-plugin-se`.
   Make the identity once, before the enrollment, as the holder user on this machine, from a checkout of the release you
   install (the npm package does not carry it, and a file from `main` is not a release); `swift` comes with the Xcode
   command line tools:

   ```sh
   swift deploy/holder-keygen/groundnote-holder-keygen.swift /Users/holder/.groundnote/age-identity.txt > recipient.txt
   ```

   It writes a new file of mode 0600 and prints the holder's recipient `age1tag1…`, which its enrollment names. Exit 0
   means written; 1 means nothing usable was written (an existing file is never replaced, and a run cut off between
   creating and writing the file leaves it empty: delete that empty file and run again); 2 means a wrong call (the path
   must be absolute). Check that the plugin of `age.plugin` (installed as below) reads the same recipient from the file
   and that the mode is 0600:

   ```sh
   /usr/local/libexec/groundnote/age-plugin-se recipients --recipient-type tag -i /Users/holder/.groundnote/age-identity.txt; echo
   cat recipient.txt
   stat -f %Lp /Users/holder/.groundnote/age-identity.txt
   ```

   Both lines show the same `age1tag1…`, and `stat` prints `600`. The way back before the enrollment: delete the file
   and run again. After the enrollment never delete or replace it: the holder's recipient names this key.

   A holder enrolled with a key from `age-plugin-se keygen` stops decrypting whenever its machine locks the screen. To
   move to a generator key, enroll a new holder: a new holder id, a new `auth_key` and the new recipient, since a key
   is accepted only once over all holders, revoked ones included ([architecture.md §16.9](../architecture.md)). Name it
   in the next standard epoch of each scope as the always-on holder, then `groundnote keyholder disable <old h-id>`. The
   new holder re-seals only what it can open with its own key: values sealed in earlier epochs stay readable only for
   the recipients of their own epoch (its interactive holders, the recovery holder, and the old holder while its screen is unlocked)
   ([Release on the holder, re-seal](holder-release.md#re-seal)).

   The key lives in this Mac's Secure Enclave, usable after the first unlock without Touch ID, so the holder keeps
   decrypting while the screen is locked, and the file is useless on another machine. Do not use
   `age-plugin-se keygen` for this holder: its keys work only while the screen is unlocked (`OSStatus -25308`
   otherwise). Decryption stays with the stock `age-plugin-se`. What stays: after the first unlock every process of
   the holder user, and root acting as that user, can decrypt every `standard` blob with this key, without a person.
   So the holder user is its own account that runs nothing else, and the host runs on another machine
   ([architecture.md §16.8](../architecture.md), [Security for operators](security.md)).
   The holder checks all three like `ssh_keygen`: resolved through symlinks, the file and every directory above it
   owned by root or the holder user and writable by neither group nor others, and the plugin's resolved name must be
   `age-plugin-se` (`sealed-age-missing`, `sealed-age-untrusted`). Homebrew's copies belong to the admin user and
   are refused, so install both binaries into a directory every level of which belongs to root, for example
   `/usr/local/libexec/groundnote/` (an administrator does this once; the holder never writes there). The child `age`
   gets exactly one environment variable, `PATH`, set to the plugin's directory. A holder whose `identity` or `age`
   fails the check still starts (stop, pins and heartbeat go on) but verifies nothing, and says so until it is fixed
   and the service restarted: the alarm `sealed-holder-verify-off` with the code at the start and every 5 minutes,
   doctor `sealed-holder-verify-off` (fail) on the host, and the heartbeat goes to `heartbeat.fail_url`, the fail
   endpoint of your dead-man check, if you set one (`"heartbeat": {"deadman_url": "…", "fail_url": "…/fail"}`), or is
   withheld, so the dead-man check raises its alarm after its grace.

2. Bootstrap each scope once, on this machine, with an expectation file (`groundnote-sealed-expect/1`, 0600) of the
   values a person compared over a second channel, the same file `sealed chain pin --expect` takes:

   ```sh
   groundnote keyholder first-use --config ~/.groundnote/groundnote-holder.json --scope acme --expect acme.expect.json
   ```

   A difference is `ALARM sealed-first-use-mismatch` (exit 3) and pins nothing. A scope that is pinned already, or
   one the host serves no strict epoch 1 for, is `sealed-first-use-no-bootstrap` (exit 1). `first-use` takes the lock
   of `state_dir`: for a new scope later on, stop the service first, run `first-use`, then start the service again.
   After the first `first-use` the holder is still a fresh state with the scope pinned, and `resume` refuses with
   `sealed-holder-fresh-unlisted` until a signer has sent the revocation list of each served scope for this state
   (`groundnote sealed revocations resend`) over the direct path.

3. Run the holder as a service of the holder user (launchd on macOS). It holds the lock of `state_dir`; a second
   `run` on the same directory answers `sealed-holder-state-busy`. SIGTERM ends it at once, also during a poll the
   host holds open, and removes the lock. The lock names the process, the machine and the boot it runs in: after a
   restart or a power loss the next start on the same machine clears a lock of the earlier boot itself and reports it
   (`sealed-holder-lock-cleared`). "The same machine" is the machine id together with a random id the holder makes
   once in `~/.local/state/groundnote/holder-host-id` of the holder user (0600); a placeholder machine id such as
   `uninitialized` counts as unknown. A crash without a restart leaves the lock of the same boot, and the next start
   answers `sealed-holder-state-busy`: check that no `run` is left (`pgrep -fl "keyholder run"`), then remove
   `state_dir/lock`. A lock of another machine (a copied `state_dir`) is never cleared by itself. Clearing can leave
   `lock.clear` behind (below). A crash during the very first start stays a fresh state; the next start completes it.

   Remaining risk: a cloned machine or VM with a copied home directory (`$HOME`, so the same local id) on a shared
   `state_dir` would, after its reboot, clear the lock of the running original. Do not run a clone that way. Give a cloned machine a
   new local id (remove `holder-host-id` before its first start) and its own `state_dir`.

   ```sh
   groundnote keyholder run --config ~/.groundnote/groundnote-holder.json
   ```

   The decryption must never leave a core dump with plaintext in it. Node cannot set the limit for the child it
   starts, so the launchd job sets it: `HardResourceLimits` with `Core` 0 in the job's plist, which the child
   inherits. A start by hand inherits the shell's limit; set it first, in a subshell:

   ```sh
   (ulimit -c 0; exec groundnote keyholder run --config ~/.groundnote/groundnote-holder.json)
   ```

   In every poll the holder asks `GET /keyholder/v1/verify` for the oldest blob it has not attested, one at a time,
   also while a stop stands. Before it decrypts, it checks its date pin, the blob's set among its own pins, the blob's
   hash, its structure, the kind floor and a signer's `SealedDates`; then `age` decrypts the blob in memory (60 s at
   most, never more output than `size_bucket`), and the envelope is compared field by field. It signs a `full`
   attestation with `ok` true or false; a finding is an alarm with its code (`envelope-mismatch`,
   `sealed-blob-floor`, `sealed-blob-unwrap`, `sealed-blob-decrypt-bound`, `sealed-blob-fields-changed`,
   `sealed-blob-mismatch`, `sealed-blob-set-unpinned`, `sealed-dates-mismatch`, and the structure codes
   `sealed-blob-header`, `sealed-blob-stanza-type`, `sealed-blob-stanza-shape`, `sealed-blob-stanza-count`,
   `sealed-blob-recipient-types`, `sealed-blob-unknown-tag`, `sealed-blob-tag-twice`). A failure that says nothing
   about the blob (`age` or `ssh-keygen` not started, a missing plugin, the time limit) is not signed at first: the
   blob is asked for again next round, and the third such failure of one blob is signed `ok: false` with the alarm
   `sealed-verify-transient`. Any other failure of `age` counts as a finding about the blob. A
   statement that names a strict epoch the holder has not pinned yet only defers its blob (event
   `sealed-dates-pin-behind`, no alarm) until the pin moved; a blob whose set the holder has not pinned waits as well
   and raises `sealed-blob-set-pin-overdue` after 24 hours. A blob whose answer is longer than the holder reads (only
   a host sealing beyond the 20 MiB ceiling of `max_document_bytes`, such as a newer host than the holder; `reason`
   `bound`: update the holder to the host's version) or that arrives too slowly three rounds in a row (`reason`
   `slow`: a large document needs about 6.7 Mbit/s between holder and host) is passed over until the holder restarts,
   with the alarm `sealed-blob-too-large` once per blob. Once 16 such blobs fill the list the holder passes over, it
   verifies nothing further until a restart and raises `sealed-verify-stalled`. The days it has seen signed are pinned in `state_dir/date-pins.json`; a `state_dir` made before this file
   existed does not start (`sealed-holder-state-corrupt`) until `keyholder reset-state`.

   The first start in an empty `state_dir` is a **fresh state**: a new state id, every core file written, and the
   event `sealed-holder-fresh`, which `run` sends also when `first-use` or `reset-state` made the state. The holder
   reads only the scopes it serves; a new scope starts with `first-use`. A `state_dir` with a core file missing or unreadable does not start
   (`sealed-holder-state-corrupt`) and never starts fresh over it. Wider rights or another owner refuse the start
   (`sealed-holder-state-permissions`). A host that shows another channel key than the pin is
   `sealed-channel-key-mismatch`: the holder sends nothing to it.

### Files a cleared lock can leave

A start clears a lock of an earlier boot under the guard file `lock.clear`: it reads the lock again under the guard
and replaces it by its own in one step, so the lock's place is never empty. A crash can leave two files in
`state_dir`:

- **`lock.clear`** stays when a start crashed while clearing. While the lock of the earlier boot is still in place,
  every start then answers `sealed-holder-state-busy` with the message `another start clears it, or one crashed while
  clearing (then remove lock.clear)`, and it stays that way until the file is removed; nothing clears it by itself.
  If the crash came after the own lock was in place, the start answers busy for that lock of the same boot instead.
- **`.lock.<hex>.tmp`** is the own lock before it was put in place. It never blocks a start.

Remove them only with the service stopped and no holder process left. Stop the service of the holder user, then
check as that user:

```sh
pgrep -fl "keyholder (run|first-use|resume|reset-state)"   # no output: no holder process runs
ls -la /Users/holder/.groundnote/state/                    # your state_dir: lock, lock.clear, .lock.*.tmp
```

With no output from `pgrep`, remove `lock.clear` and every `.lock.*.tmp` (and a `lock` of the same boot, as above),
then start the service again. `keyholder run` starts and logs `holder-started`, and on the host
`groundnote keyholder list` shows the holder's next hello. `groundnote doctor` runs on the host and does not read
`state_dir`, so it has no check for these files; the holder's start is the check.

### The direct path for revocations

A revocation reaches the always-on holder two ways: the host relays it in every poll round, and the signer tool sends
it straight to the holder. The direct path needs neither the host nor a channel key (every message and answer is
signed, and the signer tool pins the holder by its `signing_key`), so a revocation arrives even while the host is
down or withholds. A holder with no `direct.listen` takes revocations from the relay only, and its fresh state can
never be lifted by `resume`, since the lists arrive on this path.

1. On the holder's machine, add the listener to `groundnote-holder.json`: one private interface address of that
   machine and a free port (invented here: a Tailscale address).

   ```json
   "direct": { "listen": "100.64.0.7:8444" }
   ```

   Only loopback, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7` and `::1` are
   accepted (`[<IPv6>]:<port>` for IPv6); a wildcard or a public address is `sealed-holder-config-invalid`. The
   traffic is plain HTTP, so let the firewall (or your Tailscale access rules) pass the port only from the signer's
   machine. Restart the service so it reads the file.

2. On the signer's machine, write `direct.json` in the signer directory of the instance, `inst-a` here:
   `~/.config/groundnote/sealed-signer/inst-a/direct.json` (`$XDG_CONFIG_HOME` instead of `~/.config` where set).
   Both directories are 0700, the file 0600. The holder id is the one of the holder file; the address is never
   taken from the host:

   ```json
   { "v": 1, "holders": [{ "holder": "h-abcd1234", "url": "http://100.64.0.7:8444" }] }
   ```

   ```sh
   chmod 700 ~/.config/groundnote/sealed-signer ~/.config/groundnote/sealed-signer/inst-a
   chmod 600 ~/.config/groundnote/sealed-signer/inst-a/direct.json
   ```

3. Check:

   ```sh
   groundnote sealed revocations status --scope acme --instance inst-a
   ```

   ```text
   2 own revocations of acme (instance inst-a), 1 holders with a signing_key in the pinned chains
     h-abcd1234: state <32 hex characters>: 2 of 2 receipted, list for this state receipted
   ```

   Exit 0 means every holder receipted every revocation. A holder that is down, unknown in `direct.json` or has
   a new state is named with `WARNING sealed-revoke-unreceipted` and exit 1: until it is receipted, set the holder stop
   on its machine if an operation must not release, then run `resend`. In the first release the interactive holder
   of every chain is named that way on every run (`no-address`, or `unreachable` or `mismatch` where `direct.json`
   gives it an address), so `status` exits 1 there; read the lines of the always-on holders.

4. After `sealed chain pin` adds a holder, and after `keyholder reset-state` or a restore, the holder lacks the
   revocations and the list for its new state. `pin` names the holder and the command; the list needs Touch ID,
   so nothing is sent by itself. Run on the signer's machine (`--key` is the public key file of the signer key):

   ```sh
   groundnote sealed revocations resend --holder h-abcd1234 --scope acme --instance inst-a --key ~/.ssh/groundnote-signer.pub
   ```

   It shows the list, asks for Touch ID and stops at the first answer that is no valid receipt, with the holder's
   code (`sealed-direct-busy`, `sealed-revocation-list-state`, `sealed-revocation-list-incomplete`). Then, on the
   holder's machine with the service stopped, `groundnote keyholder resume --config ~/.groundnote/groundnote-holder.json`
   lifts the fresh state; it refuses with `sealed-holder-fresh-unlisted` naming a scope that lacks its list. `resume`
   needs `ssh-keygen` (the `ssh_keygen` of the file) only for that check.

   Interactive holders have no direct path yet: `status` warns for them until a later part of the sealed store.

5. Roll back: remove `direct` from the holder file and restart the service, and delete the holder's entry from
   `direct.json` (or the file). The relay goes on; `status` then names the holder with `no-address`.

### Stop and resume

- **Stop** at once, whether or not the service runs, as the holder user:

  ```sh
  groundnote keyholder stop --config ~/.groundnote/groundnote-holder.json --reason "host looks changed"
  ```

  The running holder sees it within a second, without a restart, and sends `sealed-holder-stop`. Deleting the stop
  file lifts nothing while the service runs. A stop written with `sudo` stops too, but belongs to root: the holder
  then refuses to start (`sealed-holder-state-permissions`) until root removes the file. This fails closed.
- **Resume** only with the service stopped (`sealed-holder-state-busy` otherwise):

  ```sh
  groundnote keyholder resume --config ~/.groundnote/groundnote-holder.json
  ```

  It removes exactly the stop files it read; one added meanwhile stays. Out of a fresh state it refuses with
  `sealed-holder-fresh-unlisted`, naming the scopes, while a scope the holder serves has no revocation list for its
  state id that a signer of the scope's pinned strict chain signed and whose revocations the holder all holds. The
  lists arrive over the direct path (`direct.listen` in the holder's file) with `groundnote sealed revocations resend`.

### After a restore of `state_dir`

A `state_dir` restored from a backup lacks what was written since: revocations, journal lines, pins. After every
restore, with the service stopped, run:

```sh
groundnote keyholder reset-state --config ~/.groundnote/groundnote-holder.json
```

It keeps the files and writes a new state id and `fresh: true`, so the holder releases nothing until it holds the
signed lists for that state.

Two `state_dir`s with the same holder file run as two holders with their own counts; `sealed-holder-duplicate` on
the host warns where it sees both. Give each holder one `state_dir`.
