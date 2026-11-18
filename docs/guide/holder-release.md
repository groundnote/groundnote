# Release on the always-on holder (test instance only)

> The sealed store is not for production data yet ([architecture.md §16.18](../architecture.md)). This guide is for a
> test instance with invented values, and for the operator proof of 4i-7. The `release` block stands in the holder's
> file only for that proof and is removed after it (c1 of 4i); no deploy file, service definition or example holder
> file sets it. This guide stays in the repository and is not published on the website.

With the `release` block in `groundnote-holder.json` the always-on holder asks the host for release requests
(`GET /keyholder/v1/requests`), decides each against the signed operation, its own pins and its stops, journals it,
opens the value with its own key and hands it to the sink the request names: an `endpoint:<id>` the block lists, or
`caller`, through the host to the requester once. Without the block it asks for nothing, as before.

## Prerequisites

- The always-on holder runs with `keyholder run` and reaches the channel ([Key-holder channel](keyholder-channel.md)):
  `groundnote keyholder list` on the host shows its last contact.
- Its integrity gate is on (`integrity_gate: true`) and the host reports ([Host integrity](host-integrity.md)): a
  `release` block without the gate makes the holder file invalid (`sealed-holder-config-invalid`), and every release
  asks the gate anew.
- `age` and `identity` of the holder's file pass their check: `keyholder list` shows no `verification off`. Without
  the own unwrap the holder makes nothing of release and logs `holder-release-off` with the code.
- The holder's state is not fresh and holds the signed list of the scope, and no stop stands. Lifting either takes
  `groundnote keyholder resume --config ~/.groundnote/groundnote-holder.json` while the holder's service is stopped
  (`sealed-holder-state-busy` otherwise).
- For an `endpoint` sink: a test endpoint over HTTPS that you run yourself, its URL and the SHA-256 of its TLS public
  key (SPKI DER, as `keyholder channel init` prints a pin). It gets the body `groundnote-sealed-endpoint/1`: a JSON
  head, a newline and the value's raw bytes.
- An invented value sealed in a scope of the test instance, a signer's confirmation of it, and a signed operation that
  names the requester grant and the sink (`groundnote sealed op new`, `sealed op sign`).

## Steps

1. Stop the holder's service (its launchd job on macOS). SIGTERM ends `keyholder run` and frees the lock of
   `state_dir`; a release in flight ends its decision first, and an attempt at an endpoint may take up to its time
   limit of 10 s.

2. Add the block to the holder's file (`~/.groundnote/groundnote-holder.json` in the channel guide). `caps` may be
   left out (3 per entry and 20 per scope in 24 hours); a higher value than 10 and 100 is refused. Invented values:

   ```json
   "release": {
     "caps": { "entry": 3, "scope": 20 },
     "endpoints": [
       { "id": "test-inbox", "url": "https://10.0.0.20:8444/inbox", "spki_sha256": "<64 hex characters of the endpoint's key>" }
     ]
   }
   ```

3. Start the holder's service again. It reads the block at its start; a file that fails its check ends the start
   with `sealed-holder-config-invalid` and the paths of the wrong keys.

4. Ask for a release as the requester, through the api of the test instance (invented address and token):

   ```sh
   curl -s -X POST localhost:8794/v1/sealed/<scope>/<sid>/releases -H "authorization: Bearer $GN_TOKEN" \
     -H "content-type: application/json" -d '{"operation":"<op>","sink":"endpoint:test-inbox"}'
   ```

   For `caller` the sink is `"caller"`, and the answer carries the value once, or `202` with a `release_id` that
   `GET /v1/sealed/releases/<release_id>?scope=<scope>&wait=30` answers.

## Expected output

- On the host, `groundnote keyholder list` shows `release on` in the holder's channel line, and `groundnote doctor`
  warns `sealed-holder-release` while it lasts.
- The holder's log has no line with the value; its notifier gets `sealed-release` once per entry and requester, and
  `sealed-release-denied` with the denial's code as `reason` for each refusal.
- The release audit (`GET /v1/sealed/releases?scope=<scope>`) shows the outcome `released` and, for an endpoint, the
  report of the delivery.

## Check

- A stop refuses at once, without a restart: on the holder's machine, while the service runs,

  ```sh
  groundnote keyholder stop --config ~/.groundnote/groundnote-holder.json --reason "release proof"
  ```

  then a new request; it ends `release-denied`, and the outcome's reason is `stopped`. To lift it, stop the service
  first, then `groundnote keyholder resume --config ~/.groundnote/groundnote-holder.json`, then start the service
  again.
- After a denial, and after an empty answer the host gave before its wait, the holder waits a minute before it asks
  again, so a host that sends invalid requests gets at most one check a minute.

## Roll back

After the proof, and whenever release is not meant to run:

1. Stop the holder as in step 1.
2. Remove the `release` block from the holder's file. Keep `integrity_gate` as it was.
3. Start the holder again. `groundnote keyholder list` shows no `release on`, and doctor's `sealed-holder-release` is
   `ok` after its next hello.

Outcomes the host has not taken yet stay in the holder's `spool/outcomes.jsonl` and go out with the next run that has
the block; without it they wait there. A `caller` value is never kept on disk: one that was not handed over before the
run ended lets its request expire.
