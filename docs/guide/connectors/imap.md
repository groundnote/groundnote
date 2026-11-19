# Connect Proton Mail (IMAP through the Bridge)

## What it does

The `imap` feeder reads mail from a local IMAP server and stores each message as a source. It is meant for Proton Mail through the Proton Mail Bridge, which runs on your own machine and decrypts mail for local clients.

- It uses read-only IMAP commands: `EXAMINE` and `BODY.PEEK`. It never sets flags, moves or deletes mail.
- It reads each configured folder every `poll_minutes` (default 5). Each folder has its own scope.
- The first run reads the whole folder, not only recent mail. Later passes read only mail with a higher UID than the stored cursor.
- Once a day it compares the folder with the stored mail and marks mail that disappeared. Nothing is removed from Groundnote.
- The message ID is the source ID, so the same mail in `INBOX` and `Sent` is one source.
- Mail from this feeder is stored as external, not internal (see [approval and autonomy](../approval-and-autonomy.md)).

## Prerequisites

- The Proton Mail Bridge, installed, signed in, and running on the machine that runs Groundnote. Groundnote accepts only the hosts `127.0.0.1`, `::1` and `localhost`, because the Bridge password must never cross a network.
- The Bridge's IMAP username and password for the account. The Bridge creates these in its own settings. They are not your Proton account password.
- A scope for each folder. `<scope>` below is the `name` of an entry in `scopes` of `groundnote.json`.

> [!WARNING]
> In a Docker container, `127.0.0.1` is the container itself, not the host that runs the Bridge. Groundnote refuses any other host name. Run Groundnote on the same network namespace as the Bridge (for example Docker with `--network host` on Linux), or run it on bare metal ([install guide](../install-bare-metal.md)). This guide has not been tested with host networking.

## Steps

1. Pick a feeder ID, for example `proton-main`. The environment variable name is derived from it: upper-case, `-` becomes `_`.

2. Find the Bridge settings: IMAP port (default `1143`), username and password. In the Bridge, the connection mode must offer STARTTLS, which is the default.

3. Add the feeder to the `feeders` array of `groundnote.json`:

   ```json
   {
     "feeders": [
       {
         "id": "proton-main",
         "kind": "imap",
         "mailbox": "anna@example.org",
         "host": "127.0.0.1",
         "port": 1143,
         "tls": "starttls",
         "username": "anna@example.org",
         "folders": [
           { "path": "INBOX", "scope": "acme" },
           { "path": "Sent", "scope": "acme", "role": "sent" }
         ],
         "poll_minutes": 5
       }
     ]
   }
   ```

   `mailbox` is the account address in lower case. `username` is the Bridge's IMAP username. `path` is the folder name exactly as the Bridge lists it; check it in a mail client. `scope` is `<scope>` from above. `role: "sent"` marks the folder of the mail you sent (default `received`; never `INBOX`): Groundnote notes it for the trust ground `operator-self` ([architecture.md](../../architecture.md) §17.3), and only when `username` is `mailbox` and the server flags that folder `\Sent` itself (SPECIAL-USE or XLIST, RFC 6154; a name like "Sent" is not enough, architecture.md §17.9 S2). `tls: "none"` exists only for a loopback test server.

4. Put the Bridge password into the environment as `GROUNDNOTE_FEEDER_PROTON_MAIN_PASSWORD`. Docker: recreate the container with your quick-start options plus this one:

   ```sh
   docker stop groundnote && docker rm groundnote
   # re-run your docker run command from the quick start, adding:
   #   -e GROUNDNOTE_FEEDER_PROTON_MAIN_PASSWORD=<password from the Bridge settings>
   ```

5. Check:

   ```sh
   docker exec groundnote groundnote doctor
   ```

> [!NOTE]
> The configuration file is mounted as a single file. If your editor replaces the file instead of writing into it, `docker restart` keeps the old content. Recreate the container then.

## Expected output

After the first pass, `doctor` shows these lines (the real output pads the check names into one column):

```text
ok    feeders-secrets  every secret of every configured feeder is set
ok    memory-runners   1 runner(s) without failure
```

`feeders status --json` lists the runner under `runners` with `"kind": "imap"` and `"owner": "feeder:proton-main"`.

## Check

```sh
docker exec groundnote groundnote feeders status --json
```

The entry with `"owner": "feeder:proton-main"` has `"failing": null`, a `last_success_at` timestamp, and `items.present` above zero once mail is stored.

## Roll back

1. Remove the feeder object from `feeders` in `groundnote.json`.
2. Recreate the container without `GROUNDNOTE_FEEDER_PROTON_MAIN_PASSWORD`.
3. `docker stop groundnote && docker rm groundnote`, then run your `docker run` command again without the removed variables.

Stored mail stays in its scope; stopping the feeder deletes nothing. To erase mail, use redaction ([security](../security.md)). A new feeder with the same folders would read the whole folders again; unchanged mail makes no new version because the message ID is the source ID.

## Error patterns

| Symptom | Cause | Fix |
|---|---|---|
| Start refused: `feeder-secret-missing` | `GROUNDNOTE_FEEDER_<ID>_PASSWORD` unset or empty | Set it and recreate the container |
| Start refused: `config-invalid`, `host` | `host` is not `127.0.0.1`, `::1` or `localhost` | Run Groundnote next to the Bridge; remote IMAP is not supported |
| Start refused: `feeder-mailbox-duplicate` or `feeder-folder-duplicate` | Same address in two feeders, or a folder path twice | Keep one feeder per address and each path once |
| Start refused: `feeder-scope-unknown` | A folder's `scope` is not in `scopes` | Fix the name or create the scope |
| `failing: "imap-connect-failed"` | Nothing listens on host and port | Start the Bridge; check `port`; in Docker see the warning above |
| `failing: "imap-auth-failed"` | Wrong username or password | Copy both again from the Bridge settings (they change if the Bridge account is re-added) |
| `failing: "imap-tls-failed"` | STARTTLS failed | Check that the Bridge offers STARTTLS on that port; use `tls: "none"` only for a test server |
| `failing: "imap-timeout"` | The Bridge did not answer in time (connect 15 s, greeting 10 s, command 60 s) | Check that the Bridge finished its initial sync |
| `failing: "imap-folder-failed"` | The folder path does not exist | Fix `path`; other folders still run |
| `failing: "imap-command-failed"` | The server refused a command | Check the Bridge log |
| `failing: "scope-unavailable"` | The folder's scope cannot be opened (for example a locked scope file) | Run `groundnote doctor` and fix the scope |
| Counter `uidvalidity-changed` | The Bridge renumbered the folder | None; the folder is read again and the message ID keeps sources unique |
| Counter `sighting-unproven` | A folder with `role: "sent"` that the server does not flag `\Sent`, or a pass whose `LIST` was refused (see `sent-list-failed`): its mail is stored but not noted as sent | With `sent-list-failed` none, the next pass lists again; otherwise use the folder the Bridge flags `\Sent`, or leave the trust ground off |
| Counter `sent-list-failed:<code>` | `LIST` was refused, so no folder of this pass is noted as sent | None; the next pass lists again |

Background: [feeders and memory](../../memory.md) (sections 8 and 11), [operations](../operations.md).
