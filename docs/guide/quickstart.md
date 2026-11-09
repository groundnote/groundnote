# Quickstart: a test instance on your machine

This guide starts a local Groundnote in Docker, files one rule, approves it and finds it again by search.
It runs in **dev-token mode** (fixed tokens from the environment), which is meant for your own machine only.
For a real installation use [Install with Docker](install-docker.md).

> [!WARNING]
> Never publish the port of a dev-token instance on a public interface. The commands below publish it on `127.0.0.1` only.

## Prerequisites

- Docker, running. An x86-64 or arm64 machine.
- `git`, `openssl`, `curl`. `jq` is optional (for readable search output).
- About 10 minutes. The first image build downloads the dependencies and takes several minutes.
- An MCP client such as Claude Code is optional. Step 6 works with the terminal alone.

## Steps

1. Build the image. There is no published image before the first release.

   ```sh
   git clone https://github.com/groundnote/groundnote.git && cd groundnote
   docker build -t groundnote .
   ```

2. Write the configuration. It holds no secrets. `workshop` is the name of your first scope, a separate
   SQLite file for one team or topic. The `deadman_url` is a placeholder here; a real instance pings a dead-man switch with it.
   `"at_rest": { "kind": "volume" }` states that the data lies on an encrypted disk (required).

   ```sh
   cat > groundnote.json <<'EOF'
   {
     "instance": "local",
     "zone": "Europe/Berlin",
     "public_url": "http://127.0.0.1:8794",
     "scopes": [{ "name": "workshop", "providers_allowed": [] }],
     "search": {
       "synonyms": [["matte black", "ral 9005"]],
       "semantic": { "enabled": false },
       "reranker": { "enabled": false }
     },
     "backup": { "kind": "copy", "directory": "/backups", "deadman_url": "https://example.org/ping", "retention_days": 30 },
     "at_rest": { "kind": "volume" }
   }
   EOF
   ```

3. Create the tokens and start the container. `GN_MCP_TOKEN` is the bearer token for MCP clients,
   `GN_APPROVAL_TOKEN` is the password of the approval page. The other two random values sign sessions
   and protect the ops socket. The three volumes hold data, backups and backup keys. `/backups` and `/keys`
   are mandatory: without them the image refuses to start or to back up.

   ```sh
   export GN_MCP_TOKEN="$(openssl rand -hex 32)" GN_APPROVAL_TOKEN="$(openssl rand -hex 32)"
   docker run -d --name groundnote -p 127.0.0.1:8794:8794 -v groundnote-data:/data \
     -v groundnote-backups:/backups -v groundnote-keys:/keys -e GROUNDNOTE_KEY_DIR=/keys \
     -v "$PWD/groundnote.json:/app/groundnote.json:ro" -e GROUNDNOTE_CONFIG=/app/groundnote.json \
     -e GROUNDNOTE_AUTH_MODE=dev-token -e GROUNDNOTE_HOST=0.0.0.0 -e GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK=true \
     -e GROUNDNOTE_DEV_MCP_TOKEN="$GN_MCP_TOKEN" -e GROUNDNOTE_DEV_APPROVAL_TOKEN="$GN_APPROVAL_TOKEN" \
     -e GROUNDNOTE_DEV_IDENTITY=you@example.org \
     -e GROUNDNOTE_SESSION_SECRET="$(openssl rand -hex 32)" -e GROUNDNOTE_OPS_TOKEN="$(openssl rand -hex 32)" \
     groundnote
   ```

   `GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK` is needed because the server listens on all interfaces inside the container.
   `you@example.org` is the one person who may approve; use your own address if you like.

4. Wait for the server, then create the scope, the backup keys and your grant.

   ```sh
   curl -sf --retry 30 --retry-all-errors --retry-delay 1 localhost:8794/health >/dev/null
   docker exec groundnote groundnote scope create workshop
   docker exec groundnote groundnote key create --instance
   docker exec groundnote groundnote key create --scope workshop
   docker exec groundnote groundnote grants add --kind person --email you@example.org \
     --scope workshop --rights read,propose,decide
   ```

   The `scope` must exist before its key. Without the grant every MCP call answers `unauthorized`.
   The config has no `approval` block, so the scope runs mode C: every proposal waits for you.

5. Check the setup.

   ```sh
   docker exec groundnote groundnote doctor
   ```

6. File a rule, approve it, search. Choose one way.

   **With an assistant.** Connect Claude Code, then ask it to file a rule from a text you paste
   (for example the sentence "matte black frames need two extra days in the oven"). Other clients: [Connect MCP clients](mcp-clients.md).

   ```sh
   claude mcp add --transport http groundnote http://127.0.0.1:8794/mcp \
     --header "Authorization: Bearer $GN_MCP_TOKEN"
   ```

   Then open <http://127.0.0.1:8794/approval>, sign in with the value of `$GN_APPROVAL_TOKEN`, and confirm the rule.

   **With the terminal only.** Create a service token, file a rule without a stored source (a `manual` proposal),
   then confirm it on the approval page. `Mara` is an invented speaker.

   ```sh
   GN_TOKEN="$(docker exec groundnote groundnote grants add --kind service --scope workshop --rights read,propose)"
   docker exec -e GROUNDNOTE_URL=http://127.0.0.1:8794 -e GROUNDNOTE_API_TOKEN="$GN_TOKEN" groundnote \
     groundnote propose --scope workshop --kind rule \
     --statement "Matte black frames need two extra days in the oven." \
     --source-kind manual --quote "matte black frames need two extra days in the oven" \
     --no-link --said-at 2026-03-12T10:00:00Z --speaker "Mara" --keyword oven --valid-from 2026-03-12
   ```

   Open the `approval_url` it prints (<http://127.0.0.1:8794/approval/rules/workshop-0001>), sign in with
   `$GN_APPROVAL_TOKEN` and press **Confirm rule**. Then search:

   ```sh
   curl -s localhost:8794/v1/search -H "authorization: Bearer $GN_TOKEN" \
     --json '{"scopes":["workshop"],"text":"Could you paint my frame in RAL 9005 by Friday?"}' \
     | jq '.bundles[0].head | {ref, status, title, speaker, source: .source.quote}'
   ```

   The search finds the rule although the question never says "matte black": the synonym list in the config links "RAL 9005" to it.

## Expected output

Step 4 prints (key ids and the `age1…` recipients differ on every run):

```text
created scope workshop
created kef22052b0069 for @instance: age1…
identity file: /keys/instance/kef22052b0069.key
keep a second copy of it in a vault: without it every backup under this key is unreadable
created kd00a412b1d31 for workshop: age1…
identity file: /keys/scopes/workshop/kd00a412b1d31.key
keep a second copy of it in a vault: without it every backup under this key is unreadable
created grant person:1
```

Step 5, on a laptop or in Docker Desktop, ends with one `FAIL` and exit code 3:

```text
FAIL  at-rest                 /data lies on block device 254:1 without dm-crypt in sight, and a container does not see the encryption of its host; no at_rest.attested_at in groundnote.json
FAIL  backup-age              ops.sqlite: never backed up; workshop: never backed up (limit 26 h)
FAIL  restore-probe           workshop: never probed (limit 26 h)
doctor: 3 fail, 0 warn
```

`at-rest` fails because a container cannot see whether its host disk is encrypted. For a test that is fine;
for real data encrypt the disk and follow [Install without Docker](install-bare-metal.md#encrypt-the-disk).
`backup-age` and `restore-probe` fail until the first backup run (see [Backup, restore, upgrade](backup-restore-upgrade.md)).

The terminal route in step 6 prints the proposal (the id in the first line differs):

```text
ref: rule/workshop-0001@1
status: proposed
quote_check.checked: false
approval_url: http://127.0.0.1:8794/approval/rules/workshop-0001
adoption: review
reasons[0]: unchecked-quote
reasons[1]: mode
```

`quote_check.checked: false` is expected for a `manual` proposal: there is no stored source to check the quote against.
`adoption: review` means it waits for you. After you confirm it, the search answer holds the rule as version 2:

```text
{ "ref": "rule/workshop-0001@2", "status": "confirmed",
  "title": "Matte black frames need two extra days in the oven.", "speaker": "Mara",
  "source": "matte black frames need two extra days in the oven" }
```

## Check

- `curl -s localhost:8794/health` answers `{"ok":true,"service":"groundnote","instance":"local","version":"0.1.0"}`.
- The search returns the rule with `"status": "confirmed"`, its quote, the speaker and the date. If `bundles` is empty,
  the rule is still waiting for approval, or the scope in the request is wrong.
- `stages` in the search answer says stage `a` ran; stages `b` and `c` are `off` because the config leaves them off. See [FAQ](faq.md).

## Roll back

Remove the test instance completely. This deletes the data, backups and keys of the test.

```sh
docker rm -f groundnote
docker volume rm groundnote-data groundnote-backups groundnote-keys
docker rmi groundnote
rm groundnote.json
```

Next: [Install with Docker](install-docker.md) for production, [Approval and autonomy](approval-and-autonomy.md) to let routine rules be adopted without a person, [Extraction](extraction.md) to have rules proposed from meetings and mail.
