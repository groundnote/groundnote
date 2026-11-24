# Release on the always-on holder (test instance only)

> The sealed store is not for production data yet ([architecture.md §16.18](../architecture.md)). This guide is for a
> test instance with invented values, and for the operator proof of 4i-7. The `release` block stands in the holder's
> file only for that proof and is removed after it (c1 of 4i); no deploy file, service definition or example holder
> file sets it. This guide stays in the repository and is not published on the website.

With the `release` block in `groundnote-holder.json` the always-on holder asks the host for release requests
(`GET /keyholder/v1/requests`), decides each against the signed operation, its own pins and its stops, journals it,
opens the value with its own key and hands it to the sink the request names: an `endpoint:<id>` the block lists, or
`caller`, through the host to the requester once. With the same block it re-seals the `standard` values of its scopes
to each new standard epoch it pins ([Re-seal](#re-seal)). Without the block it asks for nothing and re-seals nothing,
as before, whatever `integrity_gate` says.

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
  warns `sealed-holder-release` while it lasts. `sealed-holder-release-unreported` stays `ok`: every release into an
  endpoint has its delivery report within the hour.
- The holder's log has no line with the value; its notifier gets `sealed-release` once per entry and requester, and
  `sealed-release-denied` with the denial's code as `reason` for each refusal.
- The release audit (`GET /v1/sealed/releases?scope=<scope>&from=<instant>&to=<instant>`, both ends required, in UTC
  with seconds, for example `from=2026-11-19T09:00:00Z&to=2026-11-19T10:00:00Z`) shows the outcome `released` and, for
  an endpoint, the report of the delivery. It needs the right `decide` and is served on the `approval` channel, to a
  person's grant (the approval page's session), not to the bearer of the `api` channel.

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

## Re-seal

A new standard epoch (another always-on holder, an added or removed interactive holder) applies to values sealed
after it. The values sealed before it stay readable only for the recipients of their own epoch until the always-on
holder re-seals them ([architecture.md §16.19](../architecture.md)). It has no switch of its own: it runs where release
runs, with the block and the own unwrap, and only while the state is not fresh, no stop stands and the integrity gate
answers `ok`; it reads all three again before every value and halts when one changes.

- **When.** `keyholder run` asks for a run of each scope it serves at its start and for a scope after each pin of a
  standard epoch, and starts the runs once that poll round ended. A run goes to the newest standard epoch the holder
  pinned, and only where that epoch names this holder as its always-on holder; the host refuses it
  (`sealed-reseal-not-pinned`, logged as `holder-reseal-refused`) while its own newest epoch is another one.
- **Per value.** The host hands one value at a time. The holder checks the blob's hash, the chain of maps the host
  serves, its hash pin and its date pin, opens the value with its own key, checks that it belongs to that entry and
  version, encrypts it to the recipients of its newest epoch, signs the map from the old blob's hash to the new one,
  moves its hash pin to the new hash and only then uploads the new blob. The value is in its memory between the
  two steps and zeroed after; nothing of it is written to disk or logged. A value that fails a check is skipped and
  stays as it was.
- **Stopped runs.** A stop, a fresh state, an integrity check other than `ok`, a failure or the end of the service
  halts a run before its next value. A halted run is not continued: the next pin of a standard epoch, or the next
  start of the service, starts a new run that takes what is left. What a halted run re-sealed stands. A run the
  integrity check did not let start (`integrity_gate`, for example after a new standard epoch until the manifest naming
  it is signed) is asked again at the end of each poll round, so it follows by itself once the host serves that
  manifest; no restart is needed. Without an `ok` the overdue stop after 2 hours ends the wait.
- **Events.** The notifier gets `sealed-reseal-started`, `sealed-reseal-skipped` once per code with the code as
  `reason` and the number of values as `count`, then `sealed-reseal-ended` with the number of re-sealed values as
  `count` or `sealed-reseal-halted` with its reason (`stopped`, `fresh`, `integrity`, `host`, `ended` and others). A
  skip for `sealed-release-hash-pin`, `sealed-dates-mismatch`, `sealed-blob-mismatch`, `sealed-blob-structure` or
  `sealed-dates-pin-behind` raises that alarm as well, once per scope and code until the service restarts. No event
  carries a value, a label or a subject. The events are made from the run's report once the run ended, so
  `sealed-reseal-started` carries the time of its end; a run the host keeps going (it decides how many values it
  hands) stays silent until then, and a crash leaves no event, only the run without an end on the host.
- **A version that stays denied.** The holder moves its hash pin before the upload, so the host can never serve the
  old blob after it served the new one. An upload the host answers `503 keyholder-busy` goes again, the same signed
  upload a minute later, until the run ends or a stop, a fresh state or the integrity gate halts it, read before each
  attempt. While it waits, the holder releases nothing and its poll rounds rest, so a host that answers busy for good
  holds it until then; the dead-man check raises its alarm once the heartbeat falls silent, a stop on the holder's
  machine ends it, and no value is exposed by it. Its hash pin moved before the first attempt, though, so a run halted
  during the wait (by a stop, a fresh state, the integrity gate, which may itself meet the busy host, or the end of the
  service) leaves that version denied as below. If the upload fails otherwise (the host refuses it because its epoch
  changed, the request takes longer than 10 s, or the holder's machine stops in between), the pin names a blob the host
  does not hold: that version is denied with the alarm `sealed-release-hash-pin`, and later runs skip it with the same
  code. Nothing is lost on the host, which still holds the old blob. Leaving that version denied is the first choice.
  `keyholder reset-state` keeps `hash-pins.json` and does not lift it. Only a new, empty `state_dir`, set up as for a
  new holder ([Open the key-holder channel](keyholder-channel.md#on-the-always-on-holders-machine)), does, and it drops
  every hash pin, highest version, confirmation time and date pin of every scope, with the limits of a fresh state
  ([below](#what-stays-risky-on-the-always-on-holders-machine)). Keep the old `state_dir` with the service stopped
  instead of deleting it.
- **Generation 1 stays.** The host keeps every earlier blob (append-only), so a re-seal takes nothing from whoever
  holds a key of the old epoch and that blob.

## Roll back

After the proof, and whenever release is not meant to run:

1. Stop the holder as in step 1.
2. Remove the `release` block from the holder's file. Keep `integrity_gate` as it was.
3. Start the holder again. `groundnote keyholder list` shows no `release on`, and doctor's `sealed-holder-release` is
   `ok` after its next hello.

Outcomes the host has not taken yet stay in the holder's `spool/outcomes.jsonl` and go out with the next run that has
the block; without it they wait there. The same holds for delivery reports in `spool/reports.jsonl`: without the block
nothing sends them, and on the host doctor's `sealed-holder-release-unreported` warns for each such release an hour after
it, for 30 days. To bring them in, start the holder once more with the block until that warning is gone, then remove
the block again. A report older than 7 days is dropped at the next run with the block, with the event
`sealed-release-unreported`. A `caller` value is never kept on disk: one that was not handed over before the
run ended lets its request expire. Without the block the holder re-seals nothing more; what it re-sealed stays on the
host with its maps, and its hash pins stay moved.

## What stays risky on the always-on holder's machine

These limits stay, by design ([architecture.md §16.8, §16.14 4d-2](../architecture.md)); the host's own are in
[Security for operators](security.md#sealed-store-what-stays-risky-on-the-host).

- **Host and always-on holder on one machine.** The holder's identity works without a person, so root on a machine
  that runs both decrypts every `standard` value there, without an operation, a cap or a journal line, and can withhold
  a revocation from the holder and sign its receipt. Run the always-on holder on a machine of its own; `groundnote
  doctor` warns `sealed-holder-same-machine` where it can tell that both share one.
- **Root on the always-on holder's own machine** reads every `standard` value there the same way, and caps and
  `max_releases` do not bind it. `strict` values stay with the interactive holder, which asks one Touch ID per value on
  its own machine; keep the kinds sealed in `standard` few.
- **A fresh holder state.** A holder that starts in a new, empty `state_dir` has no hash pins, no highest version, no
  confirmation times and no date pins. Until it sees them anew, an older blob with an older confirmation passes the
  rollback and hash pin checks for a new operation that names its ref, and any validly signed statement of a version's
  days passes until the holder pins one again.
