# Push every root session to your notifier

> The sealed store is not for production data yet: the `sealed` block stays out of a production `groundnote.json`
> until it is complete ([architecture.md §16.14](../architecture.md)). This guide is for a test host or a disposable
> VM with invented values. Nothing in the repository installs the hook: every step below is yours, run by hand.

Every root session that opens through a PAM service you add the hook to (SSH as root, `sudo`, `su`, a console login,
`pkexec`, `run0`) runs a small hook before the shell starts. It sends one finding to the "fail" endpoint of a dead-man check of your own, which alerts you at once:
host, account, the account that asked, the PAM service, source address, key fingerprint and time in UTC, never a
command. A push that does not get through is spooled on the host and sent later
([architecture.md §16.14 4f-2, §16.16 "As built, 4f-2"](../architecture.md)).

**The limit, stated plainly: the push covers PAM logins only, and only through the services you add it to.** `doas`
and every other way to root without PAM fire no push, nor does a PAM service you leave out (`runuser`, `cron`).
Root gained through a service exploit, a container escape or membership in the `docker` group opens no PAM session
and fires no push, and a root who is in removes the hook after the push has gone out. Resource limits, nice value,
scheduling class and IO class the caller hands down (`sudo` gives the session the caller's limits back where `pam_limits` runs
without `set_all`, as upstream and on RHEL) the hook resets first. **The hook is the fast way, not a reliable one:**
under limits of a cgroup the caller set up (`CPUQuota=`, `TasksMax=`, `MemoryMax=` of a scope the caller started) and
under a starved CPU or disk (a nice value of 19, SCHED_IDLE or the idle IO class, together with load) it can be killed by its timeout before it
writes anything, so no finding is spooled and nothing is pushed; and a finding it did write, the new root can remove
before the retry timer sends it. The reliable way beside it is the journal service of step 6: it reads the line
`pam_unix` writes before the shell from the journal, with a share of CPU, disk and memory of its own, and pushes the
same session within seconds, with the caller's uid as `from_uid`. It makes the hook's limit harder to use, it does not
close it: a root who kills the hook and acts within milliseconds, before the service's push, can still suppress the
report without a trace ([architecture.md §16.14 4f-2b, §16.16 "As built, 4f-2b-1"](../architecture.md)). The integrity manifest
([Report the host's integrity](host-integrity.md)) binds the
PAM files and keeps those paths small; a silent exploit root stays a carried risk.

The hook can never lock you out: its PAM line is `optional`, `timeout` ends it after 5 seconds, every run ends with
exit 0, and without a configuration, `curl`, network or room in the spool the session simply goes on.

## Prerequisites

- A Linux host with systemd, `pam_exec` (part of Linux-PAM on Debian, Ubuntu and RHEL), `curl`, `ssh-keygen` and
  `timeout` (coreutils). On Debian and Ubuntu: `sudo apt-get install curl`.
- A dead-man service of the kind `backup.deadman_url` uses ([backup.md](../backup.md)) with a **check of its own** for
  this hook, whose "fail" endpoint alerts at once and accepts a POST body (many such services take the URL of the
  check with `/fail` appended). Not the backup's check and not the holder's.
- For the journal service (step 6): systemd 236 or later, bash 5, `jq` and a **second check of its own** at a dead-man
  service, for the service's heartbeat: a check that alerts when its plain ping URL has not been called within a grace
  period. A hosted service with a free plan or one you run yourself; any service with a ping URL and a grace period
  will do. Not the check of the fail URL, not the backup's and not the holder's.
- `pam_unix` in the session stack of every PAM service you add the hook to (`common-session` on Debian and Ubuntu,
  `system-auth` and `password-auth` on RHEL, as they ship): the journal service sees a session only by the line
  `pam_unix` writes. A stack without it gives the hook alone (S11).
- A second root shell open on the host for the whole of steps 3 and 4, so a mistake in a PAM file never shuts you
  out. Test first in a disposable VM (F5 of architecture.md §16.14).
- On your own machine: Groundnote's CLI with your pinned chains and your own last signed manifest
  ([Report the host's integrity](host-integrity.md)), for step 7.

## 1. Install the hook and its configuration

```sh
sudo install -o root -g root -m 0755 deploy/pam/groundnote-root-push /usr/local/sbin/groundnote-root-push
sudo install -d -o root -g root -m 0755 /etc/groundnote
sudo install -o root -g root -m 0600 deploy/pam/root-push.conf.example /etc/groundnote/root-push.conf
sudoedit /etc/groundnote/root-push.conf
```

Put the fail URL of your check after `FAIL_URL=`. The file holds the check's token, so it stays root's with mode 0600:
a file of another owner, open to group or others, or a symlink is refused ("no file of its owner alone" in the log),
and every finding then stays in the spool.

**Expected:** `sudo ls -l /etc/groundnote/root-push.conf` shows `-rw------- 1 root root`.

**Check:** the hook sends a finding when run by hand as for a root session, and leaves nothing in the spool:

```sh
sudo env PAM_TYPE=open_session PAM_USER=root PAM_SERVICE=manual /usr/local/sbin/groundnote-root-push
sudo ls -A /var/spool/groundnote-root-push
```

Your notifier alerts with a body like
`{"v":1,"kind":"root-session","host":"<host>","account":"root","from_account":null,"service":"manual","source":null,"key":null,"at":"<UTC>"}`,
and the spool is empty. A finding left in the spool means the push failed: `sudo journalctl -t groundnote-root-push`
names why (no readable configuration, no https URL, push failed). It never prints the URL.

**Way back:** `sudo rm /usr/local/sbin/groundnote-root-push /etc/groundnote/root-push.conf`, then the spool:
`sudo find /var/spool/groundnote-root-push -maxdepth 1 -type f -delete` and
`sudo rmdir /var/spool/groundnote-root-push`.

## 2. Turn on the retry timer

```sh
sudo install -o root -g root -m 0644 deploy/pam/groundnote-root-push-retry.service deploy/pam/groundnote-root-push-retry.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now groundnote-root-push-retry.timer
```

**Expected:** `systemctl list-timers groundnote-root-push-retry.timer` shows the next run within 5 minutes.

**Check:** with the notifier unreachable (a wrong URL for a moment), run the command of step 1 again: one file
`f-…` stays in `/var/spool/groundnote-root-push`. Put the right URL back and run
`sudo systemctl start groundnote-root-push-retry.service`: the file is gone and the notifier alerted. Ten findings per
run are sent, oldest first; the spool holds at most 100, and a finding past that is pushed once and named in the system
log, not kept.

**Way back:** `sudo systemctl disable --now groundnote-root-push-retry.timer`, then remove both files from
`/etc/systemd/system/` and run `sudo systemctl daemon-reload`.

## 3. Add the hook to `sudo` first

Keep your second root shell open. Add the line of `deploy/pam/groundnote-root-push.pam` at the end of
`/etc/pam.d/sudo`:

```text
session optional pam_exec.so quiet seteuid /usr/bin/timeout -s KILL 5 /usr/local/sbin/groundnote-root-push
```

`seteuid` runs the hook as root for `sudo` and `su`, which start as the calling account; `quiet` keeps its exit status
off the terminal. `sudo` opens a PAM session unless `Defaults !pam_session` stands in sudoers: remove such a line.

**Expected:** in a new terminal, `sudo -k; sudo true` asks for your password and returns at once.

On RHEL, `sudo` gives the PAM session the caller's open-file limit back; whether a small `ulimit -S -n` before `sudo`
can keep the `pam_unix` line out of the journal is open (S9 of the security review of 4f-2b, a proof in the disposable
VM); the hook lifts that limit for itself.

**Check:** your notifier alerts with `"service":"sudo"`, `"account":"root"` and your account as `from_account` before
the prompt returns. Then make the notifier unreachable as in step 2: `sudo true` still works within 5 seconds and a
finding stays in the spool.

**Way back:** remove the line from `/etc/pam.d/sudo` in the second root shell.

## 4. Add it to `sshd`, `su` and `login`

Add the same line at the end of `/etc/pam.d/sshd`, `/etc/pam.d/su` and `/etc/pam.d/login`. On RHEL-like systems
also `/etc/pam.d/su-l` and `/etc/pam.d/sudo-i`, and where they exist `/etc/pam.d/polkit-1` (`pkexec`) and `/etc/pam.d/systemd-run0` (`run0`,
systemd 256 and later). `sshd` needs `UsePAM yes` (the default on Debian, Ubuntu and RHEL).

**Expected:** an SSH login as root (where you allow it), `su -` and a console login each open a shell as before.

**Check:** each one alerts with its service before its prompt. An SSH login by key carries the key's fingerprint
(`"key":"SHA256:…"`), which `sshd` hands to PAM as `SSH_AUTH_INFO_0` without any option (`ExposeAuthInfo` is not
needed, so `sshd_config` stays as it is); compare it with `ssh-keygen -lf` of your key. Where it stays `null` for a key
login, note it: the push still names host, account and source. A login with the notifier
unreachable still works and leaves a finding in the spool.

**Way back:** remove the line from each file in the second root shell.

## 6. Turn on the journal service

The hook runs in the caller's process; the journal service does not. It follows the journal from a cursor of its own,
takes a root session only from fields journald sets itself (never from what a program claims about itself), and
pushes to the same fail URL. Both ways push every session, so where both get through you receive it twice, once with
`"via":"hook"` and once with `"via":"journal"`: expected, and at common dead-man services a second alert on a check
that is already failing changes nothing. There is no dedup on purpose: anything the hook could leave for the service,
the new root could write as well. A gap in what it read (a journal rotated past its cursor, another journal
after a reboot without a persistent journal, a missing or broken cursor), a message journald dropped, a line that
claims to be a session without coming from one of the programs that open sessions, and journald settings that could
lose a line, are each a finding at the fail URL (`"kind":"root-watch-gap"` with a `reason`). Every 5 minutes it writes
a test line to the journal; only when that line came back and no finding has waited longer than 5 minutes does it
ping your heartbeat check, so a stopped, frozen or dead service alerts you from outside the host.

First journald: a drop-in that switches its rate limit off and keeps one journal for every account. Without it a flood
from the caller's session could drop the session line without a trace, and a vacuum of one account's journal file
could open a gap the service does not see.

```sh
sudo install -d -m 0755 /etc/systemd/journald.conf.d
sudo install -o root -g root -m 0644 deploy/pam/journald-groundnote-root-watch.conf /etc/systemd/journald.conf.d/groundnote-root-watch.conf
sudo mkdir -p /var/log/journal
sudo systemd-tmpfiles --create --prefix /var/log/journal
sudo systemctl restart systemd-journald
systemd-analyze cat-config systemd/journald.conf | grep -E '^(RateLimitIntervalSec|RateLimitBurst|SplitMode)='
```

The last lines of the drop-in's output must be `RateLimitIntervalSec=0` and `SplitMode=none`, with no later line that
sets them back. `/var/log/journal` makes the journal persistent where it is not (`Storage=auto` keeps it in `/run`
without it): otherwise every reboot is also a finding `journal-reset`. Every reboot, and every start of the service but
the first, gives a finding `"reason":"restart"` in any case: expected, so a cursor moved while the service was down
never goes unseen. A flood then reaches the disk; journald's
`SystemMaxUse=` (10 % of the file system by default) still bounds it.

Then the account, its directories, the script, the heartbeat configuration and the unit:

```sh
sudo install -d -m 0755 /etc/sysusers.d
sudo install -o root -g root -m 0644 deploy/pam/groundnote-root-watch.sysusers.conf /etc/sysusers.d/groundnote-root-watch.conf
sudo systemd-sysusers
sudo install -o root -g root -m 0644 deploy/pam/groundnote-root-watch.tmpfiles.conf /etc/tmpfiles.d/groundnote-root-watch.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/groundnote-root-watch.conf
sudo install -o root -g root -m 0755 deploy/pam/groundnote-root-watch /usr/local/sbin/groundnote-root-watch
sudo install -o root -g root -m 0600 deploy/pam/root-watch.conf.example /etc/groundnote/root-watch.conf
sudoedit /etc/groundnote/root-watch.conf
sudo install -o root -g root -m 0644 deploy/pam/groundnote-root-watch.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now groundnote-root-watch.service
```

Put the ping URL of your heartbeat check after `HEARTBEAT_URL=`. The service runs as its own account
`groundnote-root-watch`, which reads the journal through the group `systemd-journal` and cannot read root's files: it
gets both URLs as credentials, and a step before it, run as root, checks owner and mode of `/etc/groundnote/root-push.conf`
and `/etc/groundnote/root-watch.conf` as the hook does. Where your `REPORT_DIR` of the integrity reporter is not
`/var/lib/groundnote-integrity`, change `--status-dir` and `ReadWritePaths=` in the unit and the last line of the
tmpfiles file alike: `status.json` goes to `<REPORT_DIR>/root-watch/`, where a later release lets doctor read it.

**Expected:** `systemctl status groundnote-root-watch` shows `active (running)`, and your fail check alerts once with
`"reason":"first-start"`, followed by every root session since the boot began (the first start reads the whole boot,
so the sessions of this guide come again, each with `"via":"journal"`). Your heartbeat check receives its first ping
within a minute. Right after the restart of journald above, the service may miss its first test line: then your fail
check also gets `"reason":"canary-missing"`, and the first ping comes with the next test line, after about 5 minutes.
That is a false alarm of this release, not a lost session. `sudo cat
/var/lib/groundnote-integrity/root-watch/status.json` shows `"state":"ok"` and `"storage":"persistent"`; after a missed
first test line it shows `"state":"canary-missing"` until the next one comes back.

**Check:** `sudo -k; sudo true` gives a finding with `"via":"hook"` before the prompt and one with `"via":"journal"`
within seconds. `sudo systemctl stop groundnote-root-watch` is refused. `sudo systemctl kill -s KILL
groundnote-root-watch` is followed by a restart 2 seconds later, at its cursor, and one finding `"reason":"restart"`: every start but the first reports itself, so a cursor moved while the service was down never goes unseen. `sudo journalctl
-t groundnote-root-watch` names a refused configuration or a journald setting it does not accept, never a URL.

**Not shown yet:** in the first release `groundnote doctor` does not read `status.json`, and the integrity manifest
does not bind the service's files (both come after the first release, [release checklist §1](../release-checklist.md)).
A root who stops or swaps the service is noticed at best by the missing ping at your heartbeat check, and not at all
if it keeps pinging with the service's credentials, so give that check a short period and an alert of its own
([Security for operators](security.md#sealed-store-what-stays-risky-on-the-host)).

**Way back:** the service cannot be stopped by hand. `sudo systemctl disable groundnote-root-watch`, reboot, then remove
`/etc/systemd/system/groundnote-root-watch.service`, `/usr/local/sbin/groundnote-root-watch`,
`/etc/groundnote/root-watch.conf`, `/etc/tmpfiles.d/groundnote-root-watch.conf`, `/etc/sysusers.d/groundnote-root-watch.conf`
and the journald drop-in, run `sudo systemctl daemon-reload` and `sudo systemctl restart systemd-journald`, and pause
your heartbeat check.

## 5. Sign a new manifest

The PAM files are part of the integrity manifest, so the always-on holder stops at its next check after steps 3 and 4
until a manifest with the new hashes is stored. Draft, check and sign one as in
[Report the host's integrity](host-integrity.md): the changed group is `files.pam` and nothing else.

**Expected:** `groundnote sealed manifest verify` shows only the PAM files you changed.

**Check:** after `submit` the holder's next check passes (`keyholder resume` on the holder, if it stopped).

**Way back:** take the lines out again (steps 3 and 4) and sign a manifest with the old hashes.

## 7. Check your own machine

```sh
groundnote sealed setup-check --host <you>@<host> --instance <name>
```

It reads your `~/.ssh/config` through `ssh -G` without connecting, and the key files of your own last signed manifest
from the pin store, never from the host.

**Expected:**

```text
ok: ssh does not forward your agent to <you>@<host>
ok: no signer key of the pinned strict chains in the key files of manifest seq <n>
```

and exit 0. `REFUSED sealed-forward-agent` (exit 3): set `ForwardAgent no` in the `Host` block that matches the host
(any other value forwards, a socket path too). `REFUSED sealed-signer-in-authorized-keys` (exit 3): a signer key opens a
login on the host; remove it from the named file, log in with a key of its own, sign a new manifest (step 5) and run
the check again. `NOT CHECKED` (exit 1): pin a chain or sign a manifest first.

**Check:** `ssh -G <you>@<host> | grep -i '^forwardagent'` prints `forwardagent no`.

**Way back:** nothing to undo; the check writes nothing.

## Remove the push

Remove the PAM line from every file of steps 3 and 4 (second root shell open), disable the timer as in step 2, take
the journal service away as in step 6, remove the hook, its configuration and the spool as in step 1 (read a finding left there with `sudo cat` first), and sign a
manifest with the old PAM hashes.

**Check:** `sudo grep -rl groundnote-root-push /etc/pam.d /etc/systemd/system` prints nothing,
`ls /usr/local/sbin/groundnote-root-push /etc/groundnote/root-push.conf /var/spool/groundnote-root-push` names each as
missing, `sudo true` alerts nothing, and `groundnote sealed manifest verify` of the next draft shows only the PAM
files changed back.
