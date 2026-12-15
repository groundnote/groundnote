# Groundnote CLI (`groundnote`)

**Status: built** (slice 15.3 of [architecture.md](architecture.md), branch `feat/cli`): every
command of section 2, `doctor` with the stage b/c checks, the stage-b commands `model
fetch|verify` and `vector-index rebuild|status` (docs/search/stages-b-c.md §10) and the timer
examples of section 8. This file stays the contract; change it here first, then the code.

The CLI is a **client**. It holds no rights of its own: every command goes either to the public
HTTP API with the caller's credential (the same channels, rights and scope checks as MCP and HTTP,
architecture section 5) or to the ops socket with the ops token (section 11). There is **no command
that confirms, rejects, revokes, reviews, archives, reverts or redacts**, and there never will be
(invariants 2 and 10); `approvals open` only prints the link to the approval page.

## 1. Conventions

| Topic | Rule |
|---|---|
| stdout | Only (a) the `--json` answer, exactly one line; (b) a new service or agent token, once (`grants add --kind service` or `--kind agent` without `--access-common-name` and without `--json`); (c) the bare value of `version`, `config path` and `approvals open`. Nothing else, ever. |
| stderr | Human output, warnings, and every error as `<code>: <message>`. |
| Foreign text | Human output of an answer that holds foreign text (quotes, excerpts, statements, titles, senders, entity names and aliases, link reasons) is rendered by `renderResultForModel` (`src/security/model-output.ts`): foreign values stay inside untrusted blocks with a random boundary, as on MCP (invariant 11). Agents that call the CLI should read this output, not `--json`. |
| `--json` | Every command accepts it. Success: the server's JSON answer verbatim (re-serialized on one line), or the CLI's own documented shape for local commands. Failure: the error body on stdout (`ErrorBody`, or `{error, message}` for a CLI-side error) and `<code>: <message>` on stderr. `--json` output is not framed: it is for programs. JSON itself escapes the C0 controls (`\n`, `\t`, `\uXXXX`); every other invisible code point (DEL, C1, bidi controls, zero-width characters, U+2028/U+2029) is written as `\uXXXX`, so the line parses to the same value and umlauts stay as they are. A UTF-8 terminal is presumed: in 8-bit mode the continuation bytes of any non-ASCII character can read as C1 controls (architecture.md §16.15, 5a). |
| Request bodies | `--body <file>` or `--body -` (stdin) reads a JSON object. Flags fill fields; a flag that sets a field already present in the body is a usage error (`flag-conflicts-with-body`, exit 2), never a silent override. The final body is checked client-side with the server's own Zod schema (section 7); a failure is exit 2 with the `issues` on stderr. |
| Tokens | Never in argv, never on stdout except a new service or agent token once, never in logs or error messages. Credentials come only from the environment or `cli.json` (section 3). |
| Redirects | Every HTTP call uses `redirect: "error"`, so a redirect cannot carry a credential to another origin. |
| Help | `groundnote help`, `--help` or `-h` lists every command with one line and a few examples (stderr, exit 0; no argument at all is the same list with exit 2). `groundnote help <command>` and `<command> --help` show usage, description and examples. `--version` and `-V` are `version`. |

### Exit codes

| Code | Meaning | Examples |
|---|---|---|
| 0 | ok | answer printed; `sources add` stored (201) or identical repeat (200) |
| 1 | error: the call failed | HTTP 4xx/5xx (`not-found`, `unauthorized` with its `remedy`, `scope-not-allowed`, `source-conflict`, `rate-limited`), `api-unreachable`, `unexpected-response`, `ops-unreachable`, `ops-socket-untrusted`, `ops-socket-path-too-long`, `credentials-*`, the ops environment (`secret-missing`, `secret-too-short` for `GROUNDNOTE_OPS_TOKEN`, `invalid-env` for the removed `GROUNDNOTE_OPS_PORT`), `backup-running`, `target-exists`, `deadman-failed` |
| 2 | usage: the invocation is wrong | `usage` (unknown command or flag, invalid flag value, missing choice such as `--speaker`/`--no-speaker`), `validation-failed` (client-side schema check), `flag-conflicts-with-body`, `body-invalid` (`--body` unreadable, not JSON or not an object), `body-too-large`, `url-invalid` (`config init --url`), `renamed` (`groundnote grant …`) |
| 3 | a check failed | `backup verify`, `backup probe`, the probe part of `backup nightly`, `restore` checks, `doctor` with any `fail`, `sealed chain pin` · `verify` · `sealed create` with an alarm · `sealed dates` with an alarm · `sealed manifest verify` · `sign` · `submit` with an alarm · `sealed setup-check` with a refusal |
| 4 | unbound: the days are stated by the host (architecture.md §16.14 4e-4; D434 widens D98) | `sealed dates` only: `sealed-dates-unbound` |
| 5 | halted: the approval rejudge stopped before the end of its page (approval-modes.md §2; D470 widens D98) | `approval rejudge` only: `halted` names `judge-pending`, `daily-limit`, `budget-half`, `budget` or `support-off`; a dry run exits 0 |

No further codes (decision in [abweichungen.md](abweichungen.md) D98; 4 of `sealed dates` proposed in D434, 5 of `approval rejudge` in D470): the stable `error` code on
stderr, and in `--json` on stdout, already tells `unauthorized` from `api-unreachable`; a timer
only needs "ok / failed / check failed", and `doctor` names the cause.

## 2. Command overview

| Command | Target | Credential | Right |
|---|---|---|---|
| `search` | `POST /v1/search` | api | read |
| `get` | `GET /v1/rules/:id` | api | read |
| `bundle` | `GET /v1/rules/:id` (prints `bundle`) | api | read |
| `provenance` | `GET /v1/provenance/:id` | api | read |
| `proposals list` | `GET /v1/proposals?scope=` | api | read |
| `propose` | `POST /v1/proposals` | api | propose |
| `rule retract` | `POST /v1/rules/:id/retract` | api | propose, only auto-adopted versions |
| — (the route's host-sealed forms; `sealed create`, below, sends the client-sealed form `{…, blob, epoch}` to the same route; MCP `sealed_create` comes with PR 5, architecture.md §16.15 5d) | `POST /v1/sealed` `{scope, kind, subject, value, valid_until?}` → 201 `SealedMeta`, `pending` (architecture.md §16.10, §16.13 3b); `409 sealed-off` without the `sealed` block, `409 sealed-scope-off` outside `sealed.scopes`, `409 sealed-no-sealing-head` without a sealing head of the chain; no answer and no error holds the value. A document as `multipart/form-data` with the fields `scope`, `kind`, `subject` (JSON), `valid_until?`, `document_date?` and exactly one part `file`, whose own `content-type` is the media type (`400 sealed-media-type` outside `type/subtype` in lower case) and whose file name is dropped (§16.13 3d); the file may hold `sealed.max_document_bytes` (default and ceiling 20 MiB) and the multipart body 16 KiB more, a JSON value 256 KiB, picked by the `content-type` before the body is read (`413 payload-too-large`); the document limit only for a grant with `sealed-write` and a scope under `sealed.scopes`; before a byte is read `403 channel-not-allowed` without `sealed-write` and `503 sealed-busy` with `Retry-After` while other documents are read and sealed; a body has 90 s to arrive (`408 read-timeout`) | api | sealed-write |
| — (the host readers; the MCP tools `sealed_list` and `sealed_resolve` come with architecture.md §16.15 5c) | `GET /v1/sealed?scope=&subject=&kind=&after=` → `{contract, items, merged_from, next}`, at most 50 `SealedMeta` by sid, one per entry, of its last confirmed version or its newest where none is (`current: false`); `subject` is `entity/<id>`, `<system>:<key>` or `unresolved` and matches the version shown, and for an entity `merged_from` names the ids of the entities merged into it, whose entries the page lists under their own subject; `next` is the `after` of the next page or null. `GET /v1/sealed/resolve?ref=` → `SealedMeta` of the ref, without `@n` of the last confirmed version, `409 sealed-pending` without one. In the order `409 sealed-off`, `403 channel-not-allowed` without `read`, `400 ref-invalid` or `validation-failed`, `403 scope-not-allowed`, `503 scope-locked`, `409 sealed-scope-off`, then `404 sealed-unknown`, `404 version-unknown`, `409 sealed-pending`. No answer holds a value, label, name, blob hash or signer; the two days are the host's word, checked only by `sealed dates` (architecture.md §16.10, §16.15 5b) | api | read |
| `sealed op new --scope <s> --purpose <code> [--note <text>] --ref <ref>… --requester <grant>… --sink <sink>… --max-releases <n> --not-after <instant>` | `POST /v1/sealed/operations` `{scope, purpose: {code, note}, refs: [{ref}], requesters, sinks, max_releases, not_after}` → 201 `{op, scope, refs, not_after, created_at}`, refs with kind, subject and labels only for `read`; the host sets them from the store (architecture.md §16.14 4b) | api | sealed-release |
| `sealed op show <op> --scope <s>` (and the first step of `sign`) | `GET /v1/sealed/operations/:op?scope=` → `{op, scope, statement, remaining_releases, signed, revoked}`, `statement` the exact bytes `sealed op sign` signs; the CLI shows only its signed values, control and bidi characters as `[U+XXXX]` | api | read |
| `sealed op sign <op> --scope <s> --instance <name> --key <file> [--pin-dir <dir>] [--ssh-keygen <path>]` | `POST /v1/sealed/operations/:op/signature?scope=` `{signature}` over the stored bytes, checked against the strict sealing head; the CLI checks the draft against its own pin and revocations and the sealing head of every kind from `GET /v1/sealed/:scope/next` against its pin as `sealed create` does (`sealed-host-behind-pin`, `sealed-chain-fork`, `sealed-host-below-floor`: exit 3; the grant needs `sealed-write` too), asks `ja`, signs with `ssh-keygen -Y sign -n groundnote-sealed-op` outside any SSH session (read from `SSH_CONNECTION` and `SSH_CLIENT`: a guard against a slip, no boundary) and checks the signature against the pinned strict epoch before it sends it (architecture.md §16.14 4c); another instance is the alarm `sealed-instance-mismatch`, exit 3 | api | sealed-release |
| `sealed op revoke <op> --scope <s> --instance <name> --key <file> [--pin-dir <dir>] [--ssh-keygen <path>]` | first straight to every holder with a `signing_key` of the pinned chains over the direct path (`POST <url>/direct/v1/revoke`, addresses from `sealed-signer/<instance>/direct.json`, never from the host; verified receipts kept in `receipts.jsonl`), then `POST /v1/sealed/operations/:op/revoke?scope=` `{statement, signature}`, a signed `SealedRevoke` `revoke-op` for this operation, stored once; a failed host call is raised after the receipts are shown. The warning `sealed-revoke-unreceipted` names every holder without a valid receipt with its reason (`no-address`, `unreachable`, `busy`, `refused`, `mismatch`, or `signer-state` with its code when `direct.json` cannot be read or is too open, or a receipt cannot be kept; the host is asked anyway) and the holder stop; `--json` adds `receipts_missing` (architecture.md §16.14 4h) | api | sealed-release |
| — (the release routes; a command comes later, architecture.md §16.17 4g-2) | `POST /v1/sealed/:scope/:sid/releases` `{operation, sink, version?}` → `200 {release_id, sink, delivered}` once the key holder released, `202 {status: "release-pending", release_id, sink, expires_at}` after `sealed.release.auto_wait_s` (default 20 s), or the first refusal in the host order (`operation-*`, `ref-not-in-operation`, `requester-not-in-operation`, `sink-not-in-operation`, `release-denied` with `reason: "cap"` after 20 requests per grant and scope in 24 hours, the entry codes or `release-denied` without `read`, `503 holder-unavailable` for `display` and `restore`); for the sink `caller` the first answer after the key holder released carries the value itself once, as raw bytes with `Cache-Control: no-store` (a later one `410 release-consumed`, one after `sealed.release.delivery_ttl_s` `410 release-expired`); `GET /v1/sealed/releases/:rid?scope=&wait=` (`wait` 0 to 30 s) the status for the same grant, `404 release-unknown` for any other, `410 release-expired`; at most 4 waiting requests per grant and 64 per instance: a `POST` beyond them answers `202` at once, a `GET` with `wait` `429 rate-limited` | api | sealed-release |
| — (the release audit) | `GET /v1/sealed/releases?scope=&from=&to=` → `{scope, from, to, releases}` with op, ref as asked, version, sink, requester, times, outcome and report of each request in the scope | approval | decide |
| `sealed revocations status --scope <s> --instance <name> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]` | local on the operator's machine over the direct path only: probes every holder with a `signing_key` of the pinned chains (`POST <url>/direct/v1/probe` with a fresh nonce) for its current `state_id` and counts, per own revocation, only receipts naming that `state_id`; a failed probe counts the holder missing for every revocation (V6). Per holder: state, receipted count, whether a list for this state is receipted. Exit 0 every holder receipted, 1 with the warning `sealed-revoke-unreceipted` naming the holders and the holder stop. `--json`: `{instance, scope, revocations, holders: [{holder, state_id, probe, missing, list_receipted}], receipts_missing}` (architecture.md §16.14 4h) | — | — |
| `sealed revocations resend --holder <h-id> --scope <s> --instance <name> --key <file> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]` | local, direct path only: probes the holder, sends every own revocation, then shows, signs (`ssh-keygen -Y sign -n groundnote-sealed-revocation-list`, outside any SSH session) and sends the `SealedRevocationList` for the probed `state_id`, checked against the pinned strict epoch before it leaves; stops at the first answer that is no valid receipt (`sealed-receipt-mismatch`, a refusal code of the holder, or `sealed-revoke-unreceipted` without an address or answer). `--json`: `{holder, state_id, revocations, list_sha256}` | — | — |
| `entity resolve` | `GET /v1/entities/resolve` | api | read |
| `entity list` | `GET /v1/entities?scope=&page=` | api | read |
| `entity tree` | `GET /v1/entities/:id/tree` | api | read |
| `entity path` | `GET /v1/entities/:id/path` | api | read |
| `entity create` | `POST /v1/entities` | api | propose |
| `entity move` | `POST /v1/entities/:id/move` | api | propose |
| `link list` | `GET /v1/links` | api | read |
| `link propose` | `POST /v1/links` | api | propose |
| `sources add` | `POST /v1/sources` | api | propose |
| `sources get` | `GET /v1/sources/:id` (new) | api | propose, own sources only |
| `sources import` | `POST /v1/sources` per message, parsed locally (feeders.md §16.3) | api | propose |
| `sources refresh` | `POST /ops/sources/:scope/:id/refresh` | ops token | ops |
| `feeders status` | `GET /ops/feeders` | ops token | ops |
| `feeders login` | `POST /ops/feeders/:id/login`, `POST /ops/feeders/:id/login/:login` | ops token | ops |
| `extraction status` | `GET /ops/extraction/:scope` | ops token | ops |
| `extraction backfill` | `POST /ops/extraction/:scope/backfill` | ops token | ops |
| `scopes` | `GET /v1/status` (prints `scopes`) | api | read |
| `status` | `GET /v1/status` | api | read |
| `export` | `GET /v1/export/:scope` | approval (person Access JWT) | decide |
| `approvals open` | none (prints a link) | url only | — |
| `setup files` | local files only: writes `groundnote.json` and the ops environment file once | — | — |
| `setup service` | `POST /ops/scopes` per configured scope, `POST /ops/keys` for the instance and per scope, `POST /ops/grants` for the person and per runner | ops token | ops |
| `scope create` | `POST /ops/scopes` | ops token | ops |
| `grants list` | `GET /ops/grants` (new) | ops token | ops |
| `grants add` | `POST /ops/grants` | ops token | ops |
| `grants disable` | `POST /ops/grants/:id/disable` | ops token | ops |
| `rule attest` | `GET /v1/rules/:id`, then `POST /ops/rules/:scope/:id/attest` | api, then ops token | read; the named person grant needs `decide` |
| `trust weekly` | `GET /ops/trust/weekly?scope=` | ops token | ops |
| `trust rerun` | `POST /ops/trust/:scope/rerun` | ops token | ops |
| `approval rerun` | `POST /ops/approval/:scope/rerun` | ops token | ops |
| `approval rejudge` | `POST /ops/approval/:scope/rejudge` | ops token | ops |
| `approval brake release` | `POST /ops/approval/:scope/brake/release` | ops token | ops |
| `approval discard-policy draft\|withdraw\|list\|attest\|revoke\|apply` | `/ops/approval/:scope/discard-policies…` (D465) | ops token | ops |
| `approval standing-discard list\|attest\|revoke\|sample` | `/ops/approval/:scope/standing-discard…` (D480) | ops token | ops |
| `approval sample judge-status` | `GET /ops/approval/:scope/sample/judge` (D491) | ops token | ops |
| `backup run` | `POST /ops/backup/run` (new) | ops token | ops |
| `backup probe` | `POST /ops/backup/probe` (new) | ops token | ops |
| `backup nightly` | run, then probe, then dead-man ping | ops token | ops |
| `backup reseeded` | `POST /ops/backup/reseeded` | ops token | ops |
| `backup verify` | `POST /ops/backup/verify` | ops token | ops |
| `key create` · `key rotate` | writes the identity under `GROUNDNOTE_KEY_DIR`, then `POST /ops/keys` | ops token | ops |
| `key list` | `GET /ops/keys` | ops token | ops |
| `key discard` | `POST /ops/keys/discard`, then deletes the identity | ops token | ops |
| `sealed chain draft` · `submit` · `show` · `export` | `POST /ops/sealed/:scope/chain/draft` (writes the drafted file), `POST /ops/sealed/:scope/chain`, `GET /ops/sealed/:scope/chain` (export writes the file); `409 sealed-off` without the `sealed` block (architecture.md §16.5, D421); `draft --rebase <base>` drafts a rebase, `show` names voided epochs and confirming holders, `export` adds the confirmations (D423); the answer of `GET /ops/sealed/:scope/chain` carries `sealing_head: {strict, standard}`, per chain the newest epoch with pin evidence or null, which `show` prints and `doctor` reads (D426); `export --stdout` writes the export to stdout instead of a file (for `pin --remote`, D424), its invisible code points escaped like a `--json` line | ops token | ops |
| `sealed chain pin` · `verify` | local on the operator's machine, no service and no ops socket: `--scope <s>`, `--instance <name>` (required; an export naming another instance, or a `--remote` first pinned for another instance, is an alarm; `pin` binds a `--remote` to the instance as soon as its export named it, before any epoch, so a run that pins and then ends in an alarm or a stop leaves it bound; no command undoes a binding: when `sealed-remote-instance-mismatch` names a wrong one, check the instance from outside the host (own records or the deployed `groundnote.json`), never by asking the host, whose answer root controls, then remove its entry from `remotes.json` in the pin root by hand) and exactly one of `--remote <[user@]host>` (runs `/usr/bin/ssh -a -x -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o BatchMode=yes -- <host> groundnote sealed chain export <s> --stdout` without a shell; a target with a leading `-` is a usage error) or `--file <export>`; `--ssh-keygen <path>` (default `/usr/bin/ssh-keygen`, realpath, file and every parent owned by root or the own user and not writable by group or others, else `sealed-ssh-keygen-untrusted`); `--pin-dir <dir>` (default `$XDG_CONFIG_HOME/groundnote/sealed-pins`, else `~/.config/groundnote/sealed-pins`). `--expect <file>` (`groundnote-sealed-expect/1`, 0600). Checks every epoch after the own pin and pins: a bootstrap only when its signers, recipients, holders' signing keys and kind floors equal, as sets, the expectation file or the typed values (per signer and signing key at least the first 16 characters after `SHA256:` (typed or pasted with or without `SHA256:`, up to the whole value), per recipient at least the first 20 hex characters, floors by kind; online signer from the own key, holder recipients from `age-plugin-se` and signing keys from the holder's key on the device, recovery from paper); an online signer's epoch only with a holder's `SealedPinConfirm` in the export and a typed `ja`; a recovery signer's epoch at once. Every holder's signing key is shown and every change against the pinned epoch is listed under `CHANGES`; an online signer's epoch with a new recipient or a new or changed signing key needs their starts, in the same forms and least lengths, typed from the holder's device instead of `ja` (`sealed-pin-value-mismatch`). A strict epoch that waits stops only strict and the standard epochs naming a later strict epoch; a standard epoch that waits holds strict as well. `verify` only shows, without `--expect` reports a bootstrap as `sealed-first-use-unchecked` and walks on as if it were pinned, exactly like `pin` (a waiting strict epoch stops only strict), and with `--draft --file <draft>` shows an unsigned draft from `draft` against the own pin before it is signed, with `supersedes` and the voided epochs; a draft that forks the pin, builds on an older base or names another strict epoch than the pinned one is an alarm. Exit 0, 1 (no `ja`, `sealed-first-use-unchecked`, or `sealed-pin-store-permissions`, `-corrupt`, `-busy`: the epochs listed as pinned before it stay pinned, nothing after them), 3 (alarm, e.g. `sealed-chain-fork`, `sealed-instance-mismatch`, `sealed-remote-instance-mismatch`, `sealed-first-use-mismatch`: the pin stays) (architecture.md §16.5, D424). Without `--json` the report goes to stderr; with it, every run whose export was read prints exactly one line on stdout, also after a stop or an alarm (an unreadable export stays `code: message` with `{error, message}`): `{mode, pinned: [{tier, epoch, ground}], skipped: [{tier, epoch, reason}], unchecked: {tier, epoch, code} \| null, stopped: {code, message, tier?, epoch?} \| null, alarm: {code, tier?, epoch?} \| null, holders_added: [h-id]}`; `holders_added` names, for `pin`, every holder with a `signing_key` the epochs pinned in this run added (also before a stop or an alarm), each also named on stderr with the `sealed revocations resend --holder <h-id> …` it needs (the list needs Touch ID, so `pin` sends nothing; architecture.md §16.14 4h); `unchecked` is the bootstrap `verify` could not compare, `stopped` the end with exit 1 (`sealed-pin-declined`, a pin store code, `sealed-pin-needs-terminal`, or `internal` for any other error, with at most its errno code and never a path or stack; its message and stack go to stderr, without control characters) at the epoch it names, without one before the walk | — | — |
| `sealed create` | api channel, a grant with `sealed-write`: `--scope <s> --kind <k> --subject <entity/<id>\|<system>:<key>> --instance <name>`, `[--valid-until <day>]`, `[--file <path> --media-type <type/subtype> [--document-date <day>]]`, `[--key <file.pub> [--ssh-keygen <path>]]`, `[--pin-dir <dir>]`. The value comes on stdin only (at a terminal typed without echo), never as an argument; it reaches no log, no answer and no file. Asks `GET /v1/sealed/:scope/next` for sid and sealing head, compares them with the own pin store and encrypts only to the pinned set: a host ahead of the pin is `sealed-pin-behind` (exit 1, run `sealed chain pin`), a host behind it the alarm `sealed-host-behind-pin`, another hash under a pinned epoch the alarm `sealed-chain-fork` and a host offering `standard` for a kind the pinned strict epoch floors the alarm `sealed-host-below-floor` (exit 3, nothing sealed or sent, the pin unchanged, `{error, message}` as the one line on stdout under `--json`). A day is signed (architecture.md §16.14 4e-1b): `--key` goes exactly with `--valid-until` or `--document-date` (a usage error otherwise) and names a signer of the pinned strict epoch (`sealed-operation-signer`, `sealed-pin-behind`, nothing asked); outside any SSH session (`sealed-op-forwarded-agent`) it prints `signing the days of <scope>/<sid>@<n> (instance <i>): valid_until …, document_date …, strict epoch <e>` from the signed bytes, signs a `SealedDates` over the encrypted blob with `ssh-keygen -Y sign -n groundnote-sealed-dates` (no `ja`: the days are the command's own arguments, Touch ID is the act; `sealed-op-sign-failed`), checks it against the pinned strict epoch and sends `dates_statement` and `dates_signature` beside the blob. Sends the blob to `POST /v1/sealed` (a value as JSON, a document as multipart) and prints `SealedMeta` (architecture.md §16.13 3e). After the `201` it pins its own version in `dates.jsonl` of the pin store from its own signed data (the statement's hash and days, or none for an undated create; architecture.md §16.14 4e-4), then compares `ref` and the days of the answer with them; another value is the alarm `sealed-dates-mismatch` with `reason` `answer`, exit 3, the blob stored; a line of its own version pinned before with other values is the same alarm with `reason` `pin`. Under `--json` every end other than exit 0 prints one line `{error, message, stored}`: `stored: false` for a usage error (exit 2), a refusal of the host and every failure before the `POST` (exit 1) and for the alarms before it (exit 3), `stored: true` with `ref` in full form (`groundnote:sealed/<scope>/<sid>@1`) for a pin store failure after the `201` (exit 1) and with `reason` and `ref` for the alarms `answer` and `pin` (exit 3) | — | — |
| `sealed manifest draft [--out <file>]` · `show` · `submit <file> --signatures <file>` | `POST /ops/sealed/manifest/draft` → `{namespace, seq, statement, heads}` (draft writes the statement to `--out`, default `manifest-<seq>.json`, never over a file, and shows the heads per scope), `GET /ops/sealed/manifest` (show lists the newest stored manifest entry by entry, every string and the head's `submitted_at` and scopes as a JSON string through `visible()`), `POST /ops/sealed/manifest` `{statement, signatures}` from the draft and a signatures file `{format: "groundnote-sealed-manifest-signatures/1", statement_sha256, signatures: [{scope, signature}]}` bound to the draft by the SHA-256 of its bytes (another draft, a file that is not UTF-8 or not JSON: usage error, nothing sent), each signature made by `sealed manifest sign`; an answer naming another `seq` or `statement_sha256` than the draft sent is the alarm `sealed-manifest-mismatch` with `reason` `answer`, exit 3. A draft too large or not parsing is the alarm of `verify`, exit 3, nothing sent. The draft is read up to 32 KiB, the signatures file up to 512 × 4352 bytes, never whole. On `409 sealed-head-moved` nothing is stored: draft anew and run `sign` on the new draft, which checks it against the pins here first (exit 1); on `409 sealed-chain-fork` the alarm, exit 3, nothing signed again (architecture.md §16.16 4f-1d) | ops token | ops |
| `sealed manifest verify --file <draft> --instance <name> [--expect <file>] [--pin-dir <dir>] [--json]` | local on the operator's machine, no service and no ops socket: the draft parsed strict (else exit 3), `instance` (`sealed-instance-mismatch`), `seq` exactly one above the own last signed manifest `<pin-dir>/<instance>/manifest.json` or the same bytes again, or the same `seq` with other bytes as a re-sign after a moved head (every epoch of the own last kept, at least one higher or newly named and pinned here) (`sealed-manifest-seq`; without an own last manifest the `seq` is only the host's word, every entry is shown and the full content must be checked entry by entry), per scope and tier the epoch against the own pins, every scope pinned here included (`sealed-pin-behind` exit 1; `sealed-host-behind-pin`, `sealed-chain-fork` exit 3), then `sealed-manifest-mismatch` exit 3 with `reason` `refused` for a key or principals file the reporter refused (sshd may read a key the report does not show; on RHEL-like systems `operator` shows root's `authorized_keys` so) and `reason` `store` for an overlay directory not root's or with `x` for others and every entry of `overlays_unguarded`, then, with `--expect <file>`, `sealed-manifest-mismatch` exit 3 with `reason` `expect` when the draft is not what the expectation file says: a regular file of the own user closed to group and others, opened without following a symlink (else `sealed-expect-permissions`, exit 1; a file missing or not readable `sealed-expect-invalid`, exit 1), `{format: "groundnote-sealed-manifest-expect/1", instance, image_digest, keys: [{account, fingerprint}], ca_keys: [fingerprint]}` (another form or instance `sealed-expect-invalid`, exit 1); `image_digest` is the line of the release asset `image-digest.txt`, the fingerprints come from the person's own keys (`ssh-keygen -lf`), never from the host. The digest after `@` of the draft's `image.repo_digest` must equal `image_digest`; an `AuthorizedKeysCommand` or `AuthorizedPrincipalsCommand` other than `none`, globally or for any login account, is the alarm too, since sshd accepts keys or certificates through it that no file shows; the fingerprints of every login account's key files are compared as a set with `keys`, and those of the global `TrustedUserCAKeys` and of every login account's own `TrustedUserCAKeys` file each as a set with `ca_keys`, so a key nobody expected and an expected key the draft lacks are both named. A refused key file is named first, since its keys are unknown. Then only the changes against the own last signed manifest, per group the entries added, removed and changed, every string leaf and every key as a JSON string through `visible()`, so a `"` cannot close it; look-alike letters and private use characters are shown as they look. `--json`: `{instance, seq, statement_sha256, first, repeat, resign, expected, diff}`, `expected` true when `--expect` was compared, `diff` a list of `{group, added: [{key, value, outside_store}], removed: [{key, value, outside_store}], changed: [{key, before, after, outside_store}]}`, an alarm `{error, message, reason?}` | – | – |
| `sealed manifest sign --file <draft> --instance <name> --key <file.pub> [--signatures <file>] [--expect <file>] [--pin-dir <dir>] [--ssh-keygen <path>] [--json]` | local on the operator's machine, no service and no ops socket: an SSH session refused before anything is read (`sealed-op-forwarded-agent`), then every check of `verify` with the same exit codes and the same display, the `at` line included as a JSON string. `signingStart` per scope with a `strict` entry in the draft: a scope whose pinned strict epoch does not name `--key` is left out, a key no scope takes is `sealed-operation-signer`. Asks `ja` for the first `seq` on its own (no own last signed manifest), then `ja` per changed group, one `ja` for a draft without a changed group; any other answer is `sealed-op-declined`, nothing signed. Signs once with `ssh-keygen -Y sign -n groundnote-sealed-manifest` (the trusted `--ssh-keygen`, default `/usr/bin/ssh-keygen`), checks the signature with `verifyManifestScope` against the pinned strict epoch of every scope that took the key, no holder's `signing_key` of any scope pinned here counting (its code, exit 1, nothing written), then under `<pin-dir>/<instance>/manifest.lock` (`sealed-pin-store-busy`) checks the `seq` rule again (an alarm there exit 3), keeps the draft as `manifest.json` (0600; unchanged for the same bytes) and then writes `{scope, signature}` per scope to the signatures file (`--signatures`, default `<draft>.signatures.json` beside the draft without its `.json`). One entry per scope, as the host takes it: the same key replaces its entry, a scope signed by another key, a file of another draft or more than 512 entries are usage errors (exit 2), checked before anything is asked; signers of other scopes run `sign` one after another on the same file. An `at` in the future of this clock is `sealed-statement-future`, exit 1, before anything is asked. A draft after `409 sealed-head-moved` passes the same checks against the own pins and is signed as a re-sign of the same `seq` ("re-sign of seq N after head moved", every epoch of the own last kept, at least one higher or newly named and pinned here); a fork is the alarm, nothing signed. `--expect <file>` as in `verify`, before anything is asked, so a mismatch signs nothing. `--json`: `{instance, seq, statement_sha256, scopes, signatures, count, not_checked_here, expected}`, `count` the signatures checked here, `not_checked_here` the scopes of other signers' entries in the file, which `sign` names but does not check | – | – |
| `sealed setup-check --host <[user@]host> --instance <name> [--pin-dir <dir>] [--json]` | local on the operator's machine, no service, no ops socket and no connection to the host: `/usr/bin/ssh -G -- <host>` resolves `~/.ssh/config` without connecting, and a `forwardagent` other than `no` (`yes`, a socket path, a variable) or no single such line is `sealed-forward-agent`; every signer key of every pinned strict epoch of every scope pinned under `<pin-dir>/<instance>/`, by its SHA-256 fingerprint, that stands in a key file of a login account of the own last signed manifest `<pin-dir>/<instance>/manifest.json` is `sealed-signer-in-authorized-keys`, naming key, scopes, epochs and roles, account and file (account and path as JSON strings through `visible()`). The host's keys come only from that signed manifest, never from the host over ssh; without it or without a pinned strict chain the key check does not run and is named in `unchecked`, exit 1. A refusal is exit 3, both checks always run. `--json`: `{instance, host, forward_agent, manifest_seq, refused: [{code, message}], unchecked: [text]}` (architecture.md §16.16 "As built, 4f-2"; guide `root-session-push.md`) | – | – |
| `sealed dates <ref> --instance <name> [--pin-dir <dir>] [--ssh-keygen <path>] [--json]` | `GET /v1/sealed/dates?ref=` (api, `read`; `@n` required) → the two days, `origin`, hash and set of the blob of generation 1 and the stored `SealedDates` or null; on the operator's machine the CLI checks the statement against its own pin of the strict chain and pins (sid, `n`) at its first look in `dates.jsonl` of the pin store, read again under its lock. Exit 0 bound, or no day ("no day, as stated by the host (an absent day is never signed)"); 1 a failed call, `sealed-pin-behind` or a pin store code; 3 the alarm `sealed-dates-mismatch` (`reason` `ref`, `pin`, `statement`, `fields`, `epoch`, `signature`; also a `404` for a pinned version) or `sealed-instance-mismatch`, the pin unchanged; 4 `sealed-dates-unbound` (`reason` `client` or `host`, the origin as the host states it); 2 usage, `<ref>` in the form `groundnote:sealed/<scope>/<sid>@<n>`. A signer the newest pinned strict epoch no longer names is marked. Under `--json` every end past the arguments prints one line `{ref, binding, valid_until, document_date, origin, signer, pinned, alarm, unbound, stopped}` (architecture.md §16.14 4e-4), an exit 1 with `stopped: {code}`, fields without an answer null; a usage error prints `{error, message}`. After a host restore that hands out a sid again, remove that line of `dates.jsonl` by hand once checked from outside the host (architecture.md §16.14 4e-4) | api | read |
| `keyholder enroll start` · `answer` · `finish` · `disable` · `list` | `POST /ops/keyholders/enroll` (`--holder <h-id> --kind always-on\|interactive --recipient <age1…> --auth-key <file.pub> [--out <dir>]`; writes the challenge `<h-id>-enroll.json` and the blob `<h-id>-enroll.age`, never overwriting), `answer <challenge.json> [--out <file>]` local on the holder's machine without the service (the decrypted blob on stdin from a fresh identity; writes `<h-id>-enroll.nonce` 0600 only for exactly 64 lower-case hex characters whose SHA-256 is the challenge's `nonce_sha256`, else `sealed-enroll-blob-mismatch` and nothing written), `POST /ops/keyholders/enroll/finish` (`<challenge.json> --nonce <file> [--signature <file.sig>]`, default signature `<challenge.json>.sig` from `ssh-keygen -Y sign -n groundnote-sealed-enroll -f <auth key>`; within fifteen minutes of start, once), `POST /ops/keyholders/:id/disable` (sets `revoked_at` once; named like `grants disable`, AT6), `GET /ops/keyholders` (kind, status, fingerprints of recipient and auth key; the key-holder channel `off`, `closed` with its code or `open` with address, SPKI pin and end of validity; per holder `channel`: last contact, peer address, `machine`, `process`, `state_id`, `verify` (`on`/`off`, 16.14 4e-2), `integrity` (`on`/`off`, its `integrity_gate`, 16.16 4f-1e-2b-2) and `release` (`on`/`off`, whether it made its wiring of release, shown as `release on`, 16.18 4i-6c) of its hello, each null before its first hello, `same_machine` and `duplicate`, or null before its first contact since the service started, architecture.md §16.14 4d-1). Codes `sealed-off`, `sealed-holder-recovery`, `sealed-holder-recipient-kind`, `sealed-holder-exists`, `sealed-holder-recipient-taken`, `sealed-holder-auth-key-taken` (one holder per key, revoked ones included), `sealed-holder-auth-key-in-chain` (an `auth_key` that a stored chain shows as a signer's key or a `signing_key`), `sealed-enroll-unknown`, `-used`, `-expired`, `-nonce`, `-blob-mismatch`, the signature codes of §16.5, `sealed-holder-unknown`, `sealed-holder-revoked` (architecture.md §16.9, D425) | ops token | ops |
| `keyholder channel init` | none, local on the host (`--force` replaces an existing pair); writes the key-holder channel's TLS key (ECDSA P-256) and its self-signed certificate to `<GROUNDNOTE_KEY_DIR>/channel/tls.key` and `tls.crt` (0700, 0600), which the service only reads, and prints the SHA-256 of the certificate's SubjectPublicKeyInfo, the pin of every holder's file; a restart opens the channel. Codes `sealed-channel-tls-exists` without `--force`, `sealed-channel-tls-busy` while another `init` holds `init.lock` (architecture.md §16.14 4d-1, D439) | key directory | local |
| `keyholder run` · `first-use` · `stop` · `resume` · `reset-state` | none, local on the always-on holder's machine as the holder user, each with `--config <groundnote-holder.json>` (the holder's file: instance, holder id, kind `always-on`, `host.url` and `host.channel_spki_sha256`, the absolute paths `auth_key`, `signing_key`, `ssh_keygen`, `identity`, `age.bin`, `age.plugin`, `state_dir`, `heartbeat.deadman_url` and `notifier_url`, both `https` only, and optionally `direct.listen`, a private `<ip>:<port>` for the direct path of revocations; any other key refused, `sealed-holder-config-invalid`). `run` holds the lock of `state_dir` (`sealed-holder-state-busy`), refuses wider rights or another owner (`sealed-holder-state-permissions`) and a corrupt layout (`sealed-holder-state-corrupt`), starts fresh in an empty `state_dir`, pins the host by the SPKI SHA-256 of its certificate (alarm `sealed-channel-key-mismatch`, nothing sent), says hello with its `state_id`, pins its chains, watches `stop.d/` every second, sends events and a GET to the dead-man URL every 5 minutes, verifies the `standard` blobs of `GET /keyholder/v1/verify` one at a time with `age -d -i <identity>` and signs a `full` attestation for each (`identity` and `age` checked like `ssh_keygen`, `sealed-age-missing`, `sealed-age-untrusted`: then it runs without verification, raises `sealed-holder-verify-off` every 5 minutes, says `verify: off` in hello and pings `heartbeat.fail_url` instead, or none; a blob whose signed days name a strict epoch above its pin is deferred and sent as `skip`); says `integrity: on` or `off` in hello after `integrity_gate`, and with `integrity_gate` reads the public key of `auth_key` (the path itself where it ends in `.pub`, else `<auth_key>.pub`, never the private key; only a regular file, opened without following a symlink; missing, a symlink, no regular file such as a FIFO, or no single OpenSSH key: `sealed-holder-config-invalid` naming the path, before the lock); ends on SIGTERM. `first-use --scope <s> --expect <file>` bootstraps a strict chain after the comparison (`sealed-first-use-mismatch`, exit 3; no bootstrap pinned, as for a scope pinned already, `sealed-first-use-no-bootstrap`, exit 1). `stop --reason <text>` adds a stop file whether or not `run` holds the lock. `resume` (service stopped) removes exactly the stop files it read and lifts the fresh state, refused while a served scope has no revocation list for the `state_id` (`sealed-holder-fresh-unlisted`); it shows the integrity gate at its moment: `--json` `{removed, fresh_lifted, manifest: {seq, at} | null, integrity_gate}` from `manifest.json` and the holder's file, and a second line `integrity gate off`, `integrity gate on; no manifest accepted` or `integrity gate on; manifest seq <n> at <at>` (which manifest binds after it the event `sealed-manifest-accepted` names). `reset-state` (service stopped, after every restore of `state_dir`) writes a new `state_id` and `fresh: true`, then empties a `manifest.json` that is there and says so: `--json` `{state_id, manifest_emptied}`, the line `manifest.json emptied, the next accepted manifest has no lower bound` (architecture.md §16.14 4d-2, §16.16 4f-1e-2b-2) | holder's file | local |
| `restore` | local files, no service | file access | — |
| `doctor` | local files, `GET /ops/status` (new), `GET /ops/sealed/:scope/chain` per scope of `sealed.scopes` (D426), `GET /ops/sealed/:scope/verification` per scope of `sealed.scopes` (16.14 4e-1, 4e-1b), `GET /health` (no credential), `GET /v1/status` | all available | — |
| `config show` · `config path` · `config init` | local file | — | — |
| `serve` · `version` | local | — | — |

"api" means the service bearer `GROUNDNOTE_API_TOKEN` (`gn_…`) or a person's Access JWT for the
api application (`GROUNDNOTE_API_ACCESS_JWT`); exactly one per invocation (section 3). Rights are
those of the grant behind the credential; a service grant never has `decide`.

## 3. Configuration and credentials

Precedence: if `GROUNDNOTE_URL` and at least one credential variable are set, the environment is
the only source; otherwise `cli.json`. The two are never merged.

| Env | `cli.json` key | Used by |
|---|---|---|
| `GROUNDNOTE_URL` | `url` | every api and approval command; `https`, `http` only for loopback |
| `GROUNDNOTE_API_TOKEN` | `token` | api commands as a service |
| `GROUNDNOTE_API_ACCESS_JWT` | `api_access_jwt` | api commands as a person (Access application with `aud_api`) |
| `GROUNDNOTE_ACCESS_JWT` | `access_jwt` | `export` only (Access application with `aud_approval`) |
| `GROUNDNOTE_DATA_DIR`, `GROUNDNOTE_OPS_TOKEN`, `GROUNDNOTE_CONFIG` | — | ops commands, `restore`, `doctor` |
| `GROUNDNOTE_KEY_DIR` | — | `key …`, `restore`, `doctor` |

`token` and `api_access_jwt` set in the same source → `credentials-ambiguous` (exit 1): the
service refuses a request with both (section 5.1), and the CLI does not pick one silently. The
auds are distinct (section 3), so one Access JWT can never serve both api and approval; get each
with `cloudflared access token -app <url>` for its application.

**File.** `$XDG_CONFIG_HOME/groundnote/cli.json` (absolute `XDG_CONFIG_HOME`, else
`~/.config/groundnote/cli.json`). Schema, strict:

```ts
const CliFile = z.object({
  url: z.url(),
  token: z.string().regex(/^gn_[A-Za-z0-9_-]{43}$/).optional(),
  api_access_jwt: Jwt.optional(),          // Jwt = three base64url parts
  access_jwt: Jwt.optional(),
}).strict().refine(c => c.token !== undefined || c.api_access_jwt !== undefined || c.access_jwt !== undefined);
```

The file must be a regular file of the calling user with mode `0600`, else every command that
needs it refuses with `credentials-file-permissions` (and `doctor` reports `fail`). Owner: the
user; Groundnote writes it only through `config init`.

### `config path`

`groundnote config path [--json]` — prints the path the CLI reads (stdout, bare). `--json`:
`{"path": "…", "exists": true}`.

### `config show`

`groundnote config show [--json]` — tells where credentials come from without showing them.
`--json`: `{"source": "environment" | "file" | "none", "path": "…", "url": "https://…" | null,
"token": "set" | "not set", "api_access_jwt": "set" | "not set", "access_jwt": "set" | "not set",
"file_mode_ok": true | false | null}`. Never a token, a prefix of one, or its length.

### `config init`

```
groundnote config init --url <url> (--token-stdin | --api-access-jwt-stdin | --access-jwt-stdin) [--json]
```

Creates `cli.json` with exactly one credential. The secret is read **only from stdin**: piped →
up to EOF, one line, trailing newline removed; a terminal → a prompt on stderr with echo off.
There is no flag that takes a secret as a value (the process list is readable by other users).
Checks the url (https, http only for loopback) and the secret's shape, creates the directory
with mode `0700` if missing, writes the file with `wx` and mode `0600`; an existing file is
**never overwritten** (`target-exists`, exit 1: delete it first). `--json`: `{"path": "…",
"credential": "token" | "api_access_jwt" | "access_jwt"}`, never the secret. Access JWTs expire within hours,
so for `export` prefer the variable: `GROUNDNOTE_ACCESS_JWT=$(cloudflared access token -app
https://groundnote.example.org) groundnote export acme`.

```sh
printf '%s\n' "$NEW_TOKEN" | groundnote config init --url https://groundnote.example.org --token-stdin
```

## 4. Read and write commands (api channel)

Errors and codes are those of the HTTP API (architecture 6.6, graph.md for graph codes). Every
id is checked client-side with the server's id schema (`RuleId`, `EntityId`, `Endpoint`) before
a request is sent.

### `search`

```
groundnote search [<text>] --scope <s>... [--cross-scope] [--term <t>]... [--relation <kind>:<name>]
                  [--as-of <YYYY-MM-DD>] [--include-proposals | --confirmed-only] [--limit <1-50>]
                  [--entity <id>] [--body <file|->] [--json]
```

Searches rules in one or more scopes and prints the bundles (head with date, source and quote,
groups, line). `<text>` is `text`; `--term` adds to `terms`. Proposals come back by default, marked
`trust: unconfirmed, hint only` (or `trust: conflict with <refs>, hint only` where the record disagrees), except those
held for a person (architecture.md §17.2); `--include-proposals` shows
those too, `--confirmed-only` sets `include_proposals: false`. Body: `SearchRequest`
(`src/search/schemas.ts`). Empty result: the CLI prints `abstained.reason` and which stages ran.

```sh
groundnote search "Haken in RAL 9005, tiefschwarz" --scope acme
groundnote search --scope acme --term lieferzeit --relation customer:"Müller GmbH" --json
```

### `get`, `bundle`, `provenance`

```
groundnote get <rule-id> [--version <n>] [--json]          → {bundle, versions, decisions}
groundnote bundle <rule-id> [--version <n>] [--json]       → Bundle (the `bundle` field only)
groundnote provenance <rule-id> [--version <n>] [--json]   → Provenance
```

`get` shows a rule with all versions and decisions (`DecisionOut` names the grant, never the
e-mail); `bundle` shows only what a search would show for it; `provenance` shows source, quote,
excerpt or meeting window, thread and attachments. A rejected rule is `not-found` (invariant 8).

```sh
groundnote get acme-0012
groundnote provenance acme-0012 --version 2 --json
```

### `proposals list`, `propose`

```
groundnote proposals list --scope <s> [--json]
groundnote propose [--body <file|->] [--scope <s>] [--kind rule|note] [--statement <text>]
                   [--source-kind jamie|mail|manual] [--source-id <id>] [--quote <text>]
                   [--timestamp-s <n>] [--link <url> | --no-link] [--said-at <instant>] (--speaker <name> | --no-speaker)
                   [--relation <kind>:<name>]... [--keyword <k>]... [--valid-from <day>]
                   [--supersedes <rule-id>] [--json]
```

`propose` stores a `proposed` rule; it counts only after a person confirms it on the approval
page, whose link the answer carries (`approval_url`). Body: `ProposalRequest`. There are no
defaults: `said_at`, `valid_from`, `relations` (`[]` when no `--relation`), `keywords` (`[]`) and
`supersedes` (`null` unless given) are filled exactly as stated. `speaker` is never filled: give
`--speaker <name>` or `--no-speaker` (`null`) unless the body has it; with `--source-*` flags the
link of a `manual` source is stated the same way (`--link <url>` or `--no-link`); `jamie` and `mail` take the
stored source's link and date when `--link` and `--said-at` are left out (architecture §15.4a).
Otherwise exit 2 (`usage`). `--relation` sets `ref: null`; relations with a `ref` go through `--body`.

```sh
groundnote propose --scope acme --kind rule --statement "Schwarze Haken: immer erst die Lieferzeit abfragen" \
  --source-kind jamie --source-id jamie:m-2026-11-04 --timestamp-s 754 --link https://jamie.example/m/1 \
  --quote "bei den schwarzen Haken müssen wir immer erst die Lieferzeit abfragen" \
  --said-at 2026-11-04T09:12:34Z --speaker "J. Doe" --keyword haken --keyword lieferzeit --valid-from 2026-11-04
groundnote propose --scope acme --kind rule --statement "Lieferzeit vor Zusage prüfen" --source-kind manual \
  --quote "Lieferzeit vor Zusage prüfen" --no-link --said-at 2026-11-04T09:12:34Z --no-speaker --valid-from 2026-11-04
groundnote propose --body proposal.json --json
```

### `rule retract`

```
groundnote rule retract <rule/id@n> --reason <text> [--json]
```

Thin client of `POST /v1/rules/:id/retract` (docs/approval-modes.md §8). It ends a version the
policy adopted automatically with a new `superseded` version; for anything else the service answers
`not-auto-adopted` (exit 1), and a person revokes the rule on the approval page. Body:
`{version, reason}` from the ref and `--reason`.

### `rule attest`

```
groundnote rule attest <scope> <id>@<n> --as <email>
```

The operator confirms one statement on use (architecture.md §17.6, V3b). The command reads version `n` with the api
credential and shows its reference, kind, date, source, statement and quote (foreign text, every control, bidi or
invisible code point as `[U+XXXX]`) and the hint limit, for a manual source also that the quote was not checked and who
filed it through which channel, then asks to type the rule id. Only the typed id sends
`{version, quote, as}` to `POST /ops/rules/:scope/:id/attest`; `--as` names an active person grant with `decide` and
the scope, never an e-mail of `access.agent_emails`. Without a terminal on stdin, stdout and stderr it exits 64 with
`attest-needs-terminal` and reads and writes nothing; a typed id that does not match is `not-attested` (exit 1). There
is no `--yes` and no `--json`. The terminal is a hurdle against runs without one, not a boundary: a pseudo-terminal or a
direct call of the ops socket passes it, and the ops token makes its holder the operator. Only the operator runs this
command; an agent never does. A statement
with a mandatory exception (payment data among them) or an open conflict is refused with its `approval_url`: decide it
on the approval page. At most 20 attests per grant and zone day (`attest-limit`, MCP and CLI together).

### `trust weekly`

```
groundnote trust weekly <scope> [--json]
```

The weekly list of one scope (architecture.md §17.7, V4) through `GET /ops/trust/weekly?scope=`: at most ten statements
of level `unconfirmed` or `conflict` that agents or people used in the last seven zone days, most used first (grant-days,
then accesses, then the oldest statement, then the ref), each with trust, statement, quote, source, date, uses, whether
an ask is open and its `approval_url`. A statement the default view holds for a person, a redacted one and one nobody
used are not listed. Without `--json` the list is printed framed like an MCP answer, statement, quote and source as
foreign text. The list confirms nothing: confirm on the approval page or with `rule attest`.

### `trust rerun`

```
groundnote trust rerun <scope> [--after <seq>] [--json]
```

The trust follow-up of one scope (architecture.md §17.5, V7c) through `POST /ops/trust/:scope/rerun`: every open
proposal that was never decided, has not expired, does not wait for the quote judge and replaces no rule is classified again, and a
proposal a trust ground carries now is adopted (`operator-self`: a later sighting in your Sent folder, and the quote
judge's `supported` for the current version of the source). Nothing else changes: a proposal mode or class would
adopt stays for a person. The answer names the adopted refs and, per reason, how many stay; at most 200 proposals a
run, and when more remain `next_after` is the `--after` of the next run. A scope without a ground reads nothing. The
service runs the same follow-up on its own for mails newly sighted in your Sent folder (V7c-2); run it by hand after a
restart gap, a clock change or when you want an answer now. A proposal whose ask you dismissed stays for you until its
source changes.

### `approval rerun`

```
groundnote approval rerun <scope> [--dry-run] [--after <seq>] [--json]
```

The approval rerun of one scope (approval-modes.md §2, third exception, D455) through `POST /ops/approval/:scope/rerun`,
for the backlog after you switched a scope from `manual` to `autonomous` or `classified`: every open proposal that was
never decided (the selection of `trust rerun`) is classified again under the scope's current settings. A trust ground is
asked first, then the mode; a proposal whose outcome is now `auto` is adopted and reads as `policy` when the mode adopted
it, as `operator_self` or `two_sources` when a ground did, never as yours.
Mandatory exceptions (payment data among them, and `quote-support` and `quality-gate` as raised when the proposal came
in; `quote-support` falls away once `approval rejudge` found the quote supported for the current versions, D470), an open conflict, a commitment with a due date, a class set to `review`, an ask you dismissed (for good, also after
its source changed) and the daily limit hold a proposal; the answer counts per basis why (`held`) and per basis what was
adopted (`adopted_by`). Adoptions count against `max_auto_per_day` like those at intake. At most 200 proposals a run;
when more remain, `next_after` is the `--after` of the next run. A run that held proposals for the daily limit
(`held.daily-limit`) is run again from the start the next day, without `--after`, since the held proposals lie before
`next_after`. `--dry-run` reads the same page, stores nothing and
logs nothing, and names what the real run would adopt: run it first. In mode `manual` only a trust ground adopts, and
the answer says so.
Held proposals keep their stored classification; the approval page and the stored reasons show the old reasons until
the proposal is stored again; the current reasons are counted by `--dry-run` (D464). For the held proposals of the page
the answer counts their reasons under the current ruleset: `held_exceptions` per mandatory exception (each exception of
a proposal counts, so one proposal may count under several), `held_without_exception`, and `held_patterns` per pattern
id; ids and counts only. `held_doubt_sites` counts where their text doubts stand (D466, approval-modes.md §2): the
doubts of script, marks and digit forms per code point, Unicode script, source kind and place (`P` the proposal, `N` the
window around the quote, `S` the source beyond it), e.g. `foreign-letter|U+0142|Latin|mail|N` (since r17 a letter of
`LATIN_FOLDS` such as `ł` counts only in N) or `foreign-letter|U+0416|Cyrillic|mail|S`, at most 200 code points a
page and the rest as `<doubt>|other|<source kind>|<place>`; a character of a script other than Latin, Common, Inherited
and the look-alike scripts by its script alone, e.g. `foreign-letter|Han|mail|S`; `digit-run` per source kind, place and
window, e.g. `digit-run|mail|S|no-window`; sites that cannot be read as `<doubt>|<source kind>|unread`. Code points,
script names and counts only, never text. Three counters measure `digit-run` before a ruleset `r18` (D474):
`held_exception_sets` counts each held proposal once under the sorted set of its exceptions joined by `+`, e.g.
`uncertain` or `external-sensitive+uncertain`, so `uncertain` alone says how many only a doubt holds;
`held_digit_runs` counts the proposals with `digit-run` per rule (`by_trigger`: `run10` ten digits in a row, `window16`
sixteen digits in 120 characters, `country` a country code with twelve digits in its window, `words` six digit words)
and per field (`by_field`: `<P|N|S>|<field>`, e.g. `P|quote`, `N|near`, `N|title`, `S|attachment`); `digit_run_shadow`
counts what a candidate for `r18` would change (`would_free`: no text would raise `digit-run` once dates
`TT.MM.(19|20)JJ`, `JJJJ-MM-TT` with day 1–31 and month 1–12 and times `hh:mm` are masked and a lower-case country code counts only as a whole word of
two letters; `would_leave_no_exception`: of these, those left without any exception). The candidate is measured, never
applied: the classification stays `r17`. Field names and counts only. `held_duplicates` measures duplicates and `volume`
for a standing discard policy and applies nothing (D481, approval-modes.md §2): `same` and `similar` per original
(`confirmed`, `open`), `excluded` per reason (`same|person-ask`, `none|no-original` …; `same|unchecked` and `similar|unchecked` where a bound left a
head unchecked), `truncated`, `volume` (`first`, `any`, `excluded`) and `union`, each proposal once. Where a person
attested a standing discard policy for the scope (approval-modes.md §17.8, D480), the run rejects its matches in that
person's name: `discarded` per hit (`duplicate`, `volume`), which count in no `held` counter; a dry run names them as
`would_discard`. Without a policy the run, dry or real, names apart per hit what it would reject if that hit alone
were attested (`would_discard_unattested`, without the daily limit) and rejects nothing. `discard_held` counts the matches left held: `daily-limit`,
`attester-inactive` (the attester's grant no longer decides in the scope) and `refused` (the database refused the
reject); the service log then has one `standing-discard-held` line. Without `--json` these are the lines
`discarded <n>: <hit>`, `would discard <n>: <hit>`, `would discard once attested <n>: <hit>` and
`discard halted <n>: <reason>`, then the lines `now held
<n>: exception <id>`, `now held <n>: no exception`, `now held <n>: pattern <id>`, `now held <n>: doubt site <key>`,
`now held <n>: exceptions <set>`, `now held <n>: digit-run rule <rule>`, `now held <n>: digit-run field <field>`,
`measured <n>: duplicate|volume|union <key>` (only counts above 0) and
`r18 candidate (measured, not applied): <n> would lose digit-run, <m> of them no exception left`.
The real run prints the same counts. Set `approval.proposal_ttl_days` to `null` before you switch the mode, so the backlog does not
expire before the rerun reads it.

### `approval rejudge`

```
groundnote approval rejudge <scope> [--dry-run] [--after <seq>] [--json]
```

Asks the quote-support judge again for the open proposals of the extraction in one scope that it held for
`quote-support` (approval-modes.md §2, D470), through `POST /ops/approval/:scope/rejudge`, with the window the judge gets
today (D467). An agent's proposals are never asked again, only counted (`skipped_not_extraction`): you decide them. The
judge is asked once per version of the rule and its source; only an answer `failed` is asked again, so a second run does
not draw again for a proposal it already answered. Each proposal is read again right before its call, so one you decided
or erased while the run was going is not sent (`left_selection`). A `supported` for the current versions of the rule
and its source lifts the kept exception; the rejudge adopts nothing and gives no trust ground, so run `approval rerun`
afterwards (`--dry-run` first) to let the mode or a class adopt them. A quote from an attachment is never judged and
stays with you. At most 200 proposals a run; when more remain, `next_after` is the `--after` of the next run. The live judge goes first, so a run halts while a proposal of the scope waits for it, after
500 judge calls of the scope in the UTC day, and once the grant `service:quote-support` has spent half its
`search.reranker.monthly_cap_usd_per_grant`. A halted run names its reason (`halted`: `judge-pending`, `daily-limit`,
`budget-half`, `budget`, `support-off`) and where to go on, exits 5 (exit codes, D470), and doctor's `approval-rejudge` shows it until a run
ends without a halt. `--dry-run` calls no judge and stores nothing: it counts the windows (with context, quote alone,
attachment) and what the asks the day still allows would cost (input tokens × 42 nUSD), and names `daily-limit` where the page holds more. The answer also counts the day's calls, the share of
the grant's monthly cap spent, the supported refs and per reason the proposals still held.

### `approval brake release`

```
groundnote approval brake release <scope> --as <email> --reason <text> [--json]
```

Releases the sample brake of one scope (approval-modes.md §2 row 4b, D458) through
`POST /ops/approval/:scope/brake/release`. The brake engages when more than 20 % of at least 5 judged items of the
weekly samples of the last 28 days were wrong, and then holds every adoption by mode or class (`sample-brake`); trust
grounds and every other hold stay as they are. `--as` names your own person grant with `decide` on the scope; an agent
application's e-mail is refused. The reason is secret-scanned and stored with the release, never logged. Only the
operator runs it, in person at their own terminal: stdin, stdout and stderr must be a terminal and the scope is typed
back, also with `--json` (exit 64 `release-needs-terminal`); like `rule attest` this is a hurdle against an agent in your
shell, not a boundary. The brake holds until a release, also after the wrong statements are older than 28 days; after a
release it engages again at the next verdict that trips it. While no brake is engaged the release is refused with
`brake-not-engaged`. Judge the
sample on `/approval/asks?scope=<scope>` ("Right" or "Wrong"); `doctor` warns on `approval-sample` while an item is open
longer than 14 days and fails on `approval-brake` while a brake is engaged.

### `approval sample judge-status`

```
groundnote approval sample judge-status <scope> [--json]
```

What the external sample judge (approval-modes.md §2, D491) has left in one scope, through
`GET /ops/approval/:scope/sample/judge`: the switch and the model, the open items a runner would get now, the items that
cannot be sent and why (`erased`, `withdrawn`, `secret`, `attachment`, `no-window`), open items of a sample drawn more
than 8 days ago (no runner came), items that used up their attempts (`exhausted`), the judgements of the UTC day against
the limit of 100, and the run with the newest delivery with its stored judgements per class, counted from the stored
rows. The windows are built as for a fetch in a transaction that is rolled back, so nothing is stored. Counts, times and
classes only, never a statement, a window or an answer. `doctor` `approval-sample-judge` reads the same facts from the
status of every scope whose switch is on and warns, never fails.

### `approval discard-policy`

```
groundnote approval discard-policy draft <scope> [--source <id>]... [--source-kind <kind>] [--kind <kind>] [--extracted-before <YYYY-MM-DD>] [--json]
groundnote approval discard-policy withdraw <scope> <id> [--json]
groundnote approval discard-policy list <scope> [--json]
groundnote approval discard-policy attest <scope> <id> --as <email> [--json]
groundnote approval discard-policy revoke <scope> <id> --as <email> [--json]
groundnote approval discard-policy apply <scope> [--dry-run] [--policy <id> [--after <seq>]] [--json]
```

The discard policy a person attests once (approval-modes.md §17, D465) through `/ops/approval/:scope/discard-policies`.
It rejects held proposals whose first mandatory exception is `volume` under the current ruleset, never adopts. `draft`
stores a filter (`--source` repeatable, up to 200 source ids; `--source-kind`; `--kind`; `--extracted-before` a zone day);
it rejects nothing; at most 20 open drafts per scope. `withdraw` takes back a draft nobody attested. `attest` shows the
policy, what it leaves alone, its dry-run count now and the hash of that set, asks you to type the scope, and sends back
the hashes and the count you saw: a count that moved since is refused with `dry-run-mismatch`, another set of the same
count with `match-changed`. The policy then rejects only that set, never another proposal. Only the
operator runs `attest` and `revoke`, in person at their own terminal: stdin, stdout and stderr must be a terminal, also
with `--json` (exit 64 `attest-needs-terminal`, `revoke-needs-terminal`); `--as` names your own person grant with
`decide`, an agent application's e-mail is refused. The approval page `/approval/discard-policies?scope=<scope>` offers
the same attestation, revocation and withdrawal; it computes a draft's dry run when you open that draft.
`apply` reads one page of 200 per active policy (`--policy <id> --after <seq>` continues one policy at the `next_after`
of the previous run; `--after` alone is refused, since `next_after` is a place of one policy) and rejects each match
as a decision in the attesting person's name with the reason `discard-policy:<id>`; at most 1000 per scope and zone day.
The hourly tick runs it too. `--dry-run` stores and logs nothing. `revoke` stops a policy; what it rejected stays.
`trust weekly` and `doctor` (`approval-discard`) show what each policy rejected; `doctor` warns while a policy halts
because the person who attested it no longer holds a person grant with `decide` in its scope.
For a standing discard policy (approval-modes.md §17.8, D480) `doctor` (`approval-discard`) names per policy its
rejections per hit and per day of the last seven in the instance zone, e.g. `acme standing policy 1 (active) rejected
duplicate 12, volume 0; per day since 2026-12-04: 0/0/3/5/0/0/4`; it warns while a policy halts (`attester-inactive`,
or `daily-limit`: the scope reached its 1000 rejections of the zone day) and while proposals stand rejected behind an
original a person took since (`<scope>: <n> rejected behind an original that no longer stands`; the page
`/approval/discard-policies` lists them). `<scope>: <n> held, their pair key shared beyond the bound` is a measure
(P-10702), no warning. `groundnote status --json` carries the same as `scopes[].standing_discards`: per policy `id`,
`state`, `hits`, `discarded`, `by_day` (seven entries `{ day, discarded }`, today last), `attester_active`, `halted`;
per scope `behind_fallen` and `held_by_bound`.

### `approval standing-discard`

```
groundnote approval standing-discard list <scope> [--json]
groundnote approval standing-discard attest <scope> --as <email> --hit duplicate|volume|volume-any [--hit …] [--json]
groundnote approval standing-discard revoke <scope> <id> --as <email> [--json]
groundnote approval standing-discard sample <scope> --hit duplicate|volume|volume-any [--limit <n>] [--seed <n>] [--json]
```

The standing discard policy (approval-modes.md §17.8, D480) through `/ops/approval/:scope/standing-discard`. Once
attested it rejects every held proposal, now and later, that matches a hit: `duplicate` (the same statement as a
confirmed rule or an older open proposal, which stays), `volume` (held first by `volume`, on a source whose extraction
filled it beyond the bound up to the proposal) or `volume-any` (the same with `volume` at any place among the
exceptions, behind `payment` too; E-083); `volume` and `volume-any` exclude each other (`hits-conflict`); it never
adopts. `sample` draws up to `--limit` (1 to 100, 30 by default) of the proposals a hit would reject now, evenly over
what it read with the seed it names (`--seed` repeats a draw), and prints id, source, exceptions with the place of
`volume`, and the statement; it reads at most 5000 open proposals and says so („the first 5000 read, more unread“),
reads only, needs no terminal, and is refused while a policy is active. It asks the host one page of 200 per call
(A-9955) and keeps the smallest keys of the seed over all pages, so the draw does not depend on the page bounds;
proposals filed or decided between two calls are read as their page finds them. For an agent's check before the attestation of
`volume-any` you run it yourself and hand the agent only the JSON file, e.g. `groundnote approval standing-discard sample sylvester-ug
--hit volume-any --limit 30 --json`. `list` names each policy, its hits, attester, times and rejections per hit.
`attest` first runs the dry run of `approval rerun` over every page and shows per hit how many it would reject now,
then asks you to type the scope; at most one policy is active per scope (`already-active`), a hit is required
(`no-hits`). `revoke <id>` stops the next rejection; what it rejected stays. Only the operator runs `attest` and
`revoke`, in person at their own terminal: stdin, stdout and stderr must be a terminal, also with `--json` (exit 64
`attest-needs-terminal`, `revoke-needs-terminal`); `--as` names your own person grant with `decide` in the scope, an
agent's e-mail is refused (`not-a-person`), a grant that does not decide there too (`not-a-decider`). The approval page
`/approval/discard-policies?scope=<scope>` offers the same attestation and revocation. Example:

```
$ groundnote approval standing-discard attest acme --as anna@example.org --hit duplicate
dry run over 640 open proposals, nothing stored
it would reject 5 now as duplicate, and every later one that matches, each in your name
type the scope acme to attest a standing discard policy for duplicate as anna@example.org: acme
attested standing policy 1 (active): duplicate, attested by anna@example.org at 2026-12-10T09:00:00.000Z; rejected duplicate 0
```

### `entity …`

```
groundnote entity resolve --scope <s> <name> [--type <t>] [--json]
groundnote entity list --scope <s> [--page <n>] [--json]
groundnote entity tree <entity-id> [--depth <1-3>] [--page <n>] [--json]
groundnote entity path <entity-id> [--json]
groundnote entity create [--body <file|->] [--scope <s>] [--type <t>] [--name <n>] [--alias <a>]...
                         (--parent <entity-id> | --top) [--evidence <text>] [--force --reason <text>] [--json]
groundnote entity move <entity-id> (--parent <entity-id> | --top) --reason <text> [--json]
```

Same functions and answers as the MCP tools (graph.md §9, §10): every answer carries `path` and
`next`, every error a `remedy`. `create` and `move` take effect at once as new versions; the
approval mode adopts them or a person confirms ([structure-adoption.md](structure-adoption.md)), and a
large move waits as a request (HTTP 202). `--parent` or `--top` is required, so a top-level entity
is never created by omission. Body: `CreateInput` / `MoveInput` (`src/graph/schemas.ts`).
Resolve before create (docs/agents.md §1).

```sh
groundnote entity resolve --scope acme "Sales North"
groundnote entity create --scope acme --type department --name "Sales North" --parent acme-e0002
groundnote entity move acme-e0007 --parent acme-e0020 --reason "reorganisation 2026-11"
```

### `link …`

```
groundnote link list --scope <s> --ref <endpoint> [--type <t>] [--grouped] [--page <n>] [--json]
groundnote link propose [--body <file|->] [--scope <s>] [--from <endpoint>] [--to <endpoint>]
                        [--type concerns|belongs_to|mentions|contradicts|same_as]
                        [--confidence <0-1>] [--reason <text>] [--evidence <text>] [--json]
```

`propose` stores a `proposed` link (201, or 200 when it exists). Body: `ProposeLinkInput`.

```sh
groundnote link propose --scope acme --from "source/mail:<2026-11-04.abc@example.org>" \
  --to entity/acme-e0011 --type belongs_to --confidence 0.9 --reason "subject and signature name the machine"
```

### `sources add`, `sources get`

```
groundnote sources add --body <file|-> [--scope <s>] [--json]
groundnote sources get <source-id> --scope <s> [--include text,attachments] [--version <n>] [--json]
```

`add` stores a mail, meeting transcript or chat day (`SourceRequest`, body limit 10 MiB, checked before
sending on the request as sent: `JSON.stringify` of the body after `--scope` is filled, so a
pretty-printed file may be larger; over the limit is `body-too-large`, exit 2). `--scope` fills `scope` when the body has none. 201 and an identical repeat (200) both
exit 0; the answer tells `created`. A changed repeat from the same grant is a new source version (201,
`version` in the answer), `thread` or `auth` differing is `source-conflict` (exit 1) with one generic
message (D66, D123). `get` reads back a source **this grant stored** (architecture 6.2a): metadata,
`fulltext_sha256` and the attachment list; `--include text` adds the mail text or the segments,
`--include attachments` the attachment texts, `--version <n>` an older version. An id another grant stored answers like
an unknown one: your own copy if you sent one, else `not-found` (D124).

```sh
groundnote sources add --scope acme --body mail.json
groundnote sources get "mail:<2026-11-04.abc@example.org>" --scope acme --json
```

### `sources import`

```
groundnote sources import <file> --scope <s> [--json]
```

Reads `.eml`, `.mbox` or `.json` (exactly the body of Jamie's `meetings.get`) by extension, anything else is exit 2. Parses locally with
`feeders/mail-parse.ts` and `feeders/jamie-transcript.ts`, then sends one `POST /v1/sources` per message with your credential, waits on
`Retry-After` and goes on after a failed message. **Nothing from a file counts as authenticated:** no `auth` is ever sent, there is no
`--trust-auth`, so an import stays external. A message without `Message-ID` is `import-no-message-id`, never an invented id. **An import never makes a new version:** an identical
repeat is `unchanged`, a differing message under a stored id is `source-conflict` for that message. Answer: `{created,
unchanged, failed: [{index, code}], replaced: [{index, count}]}`, codes only; exit 1 if any failed. Codes from the importer:
`import-no-message-id`, `import-unparsable`; a file that cannot be read is `import-unreadable` (exit 1).

### `scopes`, `status`

```
groundnote scopes [--json]   → the `scopes` array of GET /v1/status
groundnote status [--json]   → GET /v1/status
```

The grant's scopes with counts and lock state; `status` adds instance, version, stages and the
path-free check summary (`checks`, architecture section 6).

### `export`

`groundnote export <scope> [--out <file>] [--json]` (architecture 4.4, D71, D118): the complete scope
for a **person with `decide`**, as `.tar.gz.age` encrypted to the **scope's current key only**, written
`wx`, mode `0600`. A person who holds no identity cannot read it; the key holder decrypts: `age -d -i
<key> f.tar.gz.age | tar xz`. No key → `409 key-missing`, too large → `409 backup-too-large`. While
another export of the instance is being built, the service answers `503 export-running`; while the
archive is larger than what is left of the budget of unsent large answers and another one is open, `503
answers-busy` (D432). On both the command waits the time of `Retry-After` (at most 300 s) and tries
again, at most five times together, then fails with the last code. It waits on no other 503. `--json`:
`{scope, file, bytes, sha256}`, the hash of the ciphertext.

### `approvals open`

`groundnote approvals open [--rule <rule-id>] [--json]` — prints `<url>/approval` or
`<url>/approval/rules/<id>` (stdout, bare; `--json`: `{"url": "…"}`). No request is made and no
browser is started; the person decides in the browser. This is the only CLI path towards
approval, by design.

## 5. Ops commands (ops socket)

They read `GROUNDNOTE_DATA_DIR` and `GROUNDNOTE_OPS_TOKEN` and send the token only after
`checkOpsSocket` has accepted the socket (architecture section 11). They run as the user that owns
the data directory, on the host or with `docker exec`. A missing or short `GROUNDNOTE_OPS_TOKEN`,
the removed `GROUNDNOTE_OPS_PORT`, and an `ops.sock` path longer than the platform's `sun_path`
(104 bytes on macOS, 108 on Linux, null byte included; `ops-socket-path-too-long`, the same
refusal as at service start) are exit 1 with that code; the token is not sent.

### `setup files`, `setup service`

```
groundnote setup files --config <file> --ops-env <file> --instance <name> --zone <iana> --public-url <https-url>
                       --team-domain <https-url> --aud-mcp <tag> --aud-approval <tag> --aud-api <tag> --scope <s>...
                       (--at-rest luks | --at-rest attested --attested-at <YYYY-MM-DD>) --data-dir <abs> --key-dir <abs>
                       --backup-directory <abs> --deadman-url <https-url> --retention-days <n> [--json]
groundnote setup service --person-email <email> [--runner extraction|judge]... [--token-dir <dir>]
                         [--runner-access-common-name extraction|judge=<client id>]... [--json]
```

The hand steps of a new instance in `cloudflare-access` mode, in two runs: `setup files` before the service starts,
`setup service` after. Neither sets an `approval` block (every scope runs `manual`), creates a Cloudflare object, sets up
a channel, runs a backup or writes the Claude subscription token: the Access applications and their audience tags come
from the Cloudflare console, the token from `claude setup-token` is put in place by the person.

**`setup files`** needs no service and no credential; it runs as the user that may write the two targets (root for
`/etc/groundnote`). Inputs: every flag above; at a terminal it asks for a missing one (`--scope` then as a
comma-separated list), without a terminal a missing flag is exit 2. `--attested-at` is the day you checked the
encrypted volume yourself; it goes with `--at-rest attested` only and is never filled in. Before anything is written it
refuses with exit 2: an `http:` URL for `--public-url`, `--team-domain` or `--deadman-url`; an empty or repeated
audience; an `--at-rest` other than `luks` or `attested`, `attested` without `--attested-at` or `--attested-at` with
`luks`; a `--config`, `--data-dir` or `--key-dir` that is not absolute or holds a blank, quote, `$`, backslash or `#`
(`--ops-env` may be relative to the working directory); and everything the schema of `groundnote.json` refuses
(instance name, zone, scope names, the day of `--attested-at`, `--retention-days` from 1 to 3650). Both targets must be
new (`target-exists`), their directory must exist (`target-dir-missing`) and be writable for this user
(`target-dir-unwritable`), and the directory of `--ops-env` must not be writable by its group or others
(`target-dir-unsafe`); each is exit 1 and nothing is written. Outputs:

| File | Content | Mode |
|---|---|---|
| `--config` | `groundnote.json`: `instance`, `zone`, `public_url`, `scopes` (each with `providers_allowed: ["anthropic"]`), `access` (`team_domain`, `aud_mcp`, `aud_approval`, `aud_api`), `search: {}`, `backup` of kind `copy` (`directory`, `deadman_url`, `retention_days`), `at_rest: {"kind": "volume"}`, with `attested_at` for `attested` | 644 |
| `--ops-env` | `GROUNDNOTE_AUTH_MODE=cloudflare-access`, `GROUNDNOTE_CONFIG`, `GROUNDNOTE_DATA_DIR`, `GROUNDNOTE_KEY_DIR`, and two new random secrets of 43 characters, `GROUNDNOTE_OPS_TOKEN` and `GROUNDNOTE_SESSION_SECRET`; read as `EnvironmentFile=` by systemd (as root) or `--env-file` by Docker | 600, owner the user who ran it |

The secrets are never printed: stderr names the two paths and the next step, `--json` prints `{config, ops_env}`.

**`setup service`** runs against the started service as the user that owns the data directory (`groundnote` in
[Install without Docker](guide/install-bare-metal.md)), with `GROUNDNOTE_CONFIG`, `GROUNDNOTE_DATA_DIR`,
`GROUNDNOTE_OPS_TOKEN` and `GROUNDNOTE_KEY_DIR` in its environment, for example from `cli.env` as below. In this order it
runs `scope create` for every scope of `groundnote.json`, `key create --instance`, `key create --scope` for every scope,
`grants add --kind person --email <email> --rights read,propose,decide` on every scope, and per `--runner` a service
grant on every scope: `extraction` with the right `extract` (label `extraction runner`) into `<token-dir>/runner.token`,
`judge` with the right `judge` (label `sample judge`) into `<token-dir>/judge.token`. Each token file is new, mode 600,
owned by the user who ran it, and holds the bearer token and a newline; the token goes nowhere else. So `--token-dir`
is a directory this user may write and nobody else may: an invalid `--person-email`, an unknown `--runner` or
`--runner` without `--token-dir` is exit 2; an existing token file (`target-exists`), a token directory that is missing,
not writable for this user or writable by its group or others (`target-dir-missing`, `target-dir-unwritable`,
`target-dir-unsafe`) and a missing `GROUNDNOTE_KEY_DIR` (`key-missing`) are exit 1, all before the first ops call.
stderr names each scope, key id with its identity file, grant id and token file; `--json` prints `{scopes, keys:
[{owner, key_id, file}], grants, token_files}`.

Behind Cloudflare Access a runner cannot use a bearer grant: Access stops a request with only a bearer token, and the
service refuses a bearer beside the Access JWT. There each runner logs in with a Cloudflare service token of its own, and
its grant names the token's client id ([Behind Cloudflare
Access](../examples/runner/README.md#behind-cloudflare-access)). `--runner-access-common-name <runner>=<client id>`
creates that grant in place of `--runner <runner>`, in the same order and with the same right and label, as `grants add
--kind service --rights extract|judge --access-common-name <client id>` (`auth` `access-service`): there is no token, so
no token file is written and `--token-dir` is needed only for the runners given with `--runner`. The client id is no
secret and stderr names it beside the grant id; the client id and the client secret stay files you write by hand on the
encrypted volume, as that section describes. Exit 2 before the first ops call: a value without `=`, a runner other than
`extraction` or `judge`, a client id that is empty, longer than 200 characters or holds a character outside visible
ASCII (`!` to `~`, so no blank and no line break), two client ids for one runner, one client id for both runners (the
service keeps one active grant per client id), and one runner given both with
`--runner` and with a client id. The two ways mix: `--runner extraction --runner-access-common-name judge=<client id>`
writes only `runner.token`.

Then `groundnote backup run` and `groundnote backup probe`, as the same user: before the first copy and the first
restore probe `doctor` fails `backup-age` and `restore-probe`. After them `groundnote doctor` shows no `fail` from the
setup; the Claude token of the runners and the Cloudflare side stay hand steps. The runners read their tokens from
`/etc/groundnote/runner.token` and `judge.token`, `root:root` mode 600, which systemd hands to their units with
`LoadCredential=` ([examples/runner/README.md](../examples/runner/README.md)); moving them there is a hand step, as below.
A runner set up with `--runner-access-common-name` has no token file: it reads the client id and the client secret of its
Access service token from the files `GROUNDNOTE_ACCESS_CLIENT_ID_FILE` and `GROUNDNOTE_ACCESS_CLIENT_SECRET_FILE` name,
written by hand as in [Behind Cloudflare Access](../examples/runner/README.md#behind-cloudflare-access).

On a server installed as in [Install without Docker](guide/install-bare-metal.md) (its steps 1 and 2 done, its steps 3
and 4 replaced by `setup files`), with your values:

```sh
sudo groundnote setup files --config /etc/groundnote/groundnote.json --ops-env /etc/groundnote/ops.env \
  --instance werkstatt --zone Europe/Berlin --public-url https://groundnote.example.org \
  --team-domain https://werkstatt.cloudflareaccess.com --aud-mcp <tag> --aud-approval <tag> --aud-api <tag> \
  --scope acme --at-rest luks --data-dir /var/lib/groundnote/data --key-dir /var/lib/groundnote/keys \
  --backup-directory /var/lib/groundnote/backups --deadman-url https://hc.example.org/ping/abc --retention-days 30
sudo chown root:groundnote /etc/groundnote/groundnote.json && sudo chmod 0640 /etc/groundnote/groundnote.json
sudo grep -E '^GROUNDNOTE_(DATA_DIR|CONFIG|KEY_DIR|OPS_TOKEN)=' /etc/groundnote/ops.env \
  | sudo install -m 0600 -o groundnote -g groundnote /dev/stdin /etc/groundnote/cli.env
```

`ops.env` stays `root:root` 600 for systemd, `cli.env` is the service user's copy without the session secret, as in
that guide. Start the service (its step 5), then:

```sh
sudo -u groundnote install -d -m 0700 /var/lib/groundnote/setup-tokens
sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
  groundnote setup service --person-email anna@example.org --runner extraction --runner judge \
    --token-dir /var/lib/groundnote/setup-tokens'
for t in runner judge; do
  sudo install -m 0600 -o root -g root "/var/lib/groundnote/setup-tokens/$t.token" "/etc/groundnote/$t.token"
done
sudo rm -r /var/lib/groundnote/setup-tokens
sudo -u groundnote sh -c 'set -a; . /etc/groundnote/cli.env; set +a
  groundnote backup run && groundnote backup probe && groundnote doctor'
```

Way back. `setup files`: it wrote only the two files; delete them (and `cli.env`) and run it again. `setup service` stops
at the first refusal and names it; what it created before stays, and a second run stops at the first `scope-exists`.
A grant: `groundnote grants list --scope <s>` shows the person's grant by its e-mail and the runner grants by their
labels `extraction runner` and `sample judge`; `groundnote grants disable <id>` ends each, then delete its token file.
No command removes a scope or a current key (`key discard` only ends a key replaced by `key rotate`). On a fresh
instance that holds no data yet, start over instead: stop the service, delete the contents of the data directory and the
key directory, the two files and `cli.env`, and run `setup files` again. On an instance in use, run the remaining steps
by hand with `scope create`, `key create` and `grants add`.

### `scope create`

`groundnote scope create <name> [--json]` → `POST /ops/scopes`. Unchanged.

### `grants list`, `grants add`, `grants disable`

```
groundnote grants list [--scope <s>] [--all] [--json]
groundnote grants add --kind person --email <email> --scope <s>... --rights read,propose,decide,redact [--label <l>] [--json]
groundnote grants add --kind service [--access-common-name <cn>] --scope <s>... --rights read,propose,extract,handoff,judge [--label <l>] [--json]
groundnote grants add --kind agent --scope <s>... --expires-in <days> [--access-common-name <cn>] [--label <l>] [--json]
groundnote grants disable <grant-id> [--json]
```

`grant add|disable` are **renamed** to `grants …` (no alias, D97); `groundnote grant …` exits 2
with the message `renamed: use groundnote grants …`. `list` shows active grants (`--all` includes
disabled ones) with id, kind, auth, identity (e-mail or Access common name; a bearer grant shows a
fingerprint, never a token), scopes, rights, label and dates. Pass only the rights the grant needs: a person may hold `read`, `propose`, `decide` and `redact`, and for the sealed store `sealed-write`, `sealed-release` and `sealed-release-mcp`; a service `read`, `propose`, `extract` (an external extraction runner), `handoff`, `sealed-write`, `sealed-release` and `judge` (an external sample judge, D490: it reads statements and source windows of its scopes). `sealed-release-mcp` lets the person's MCP client release sealed values through `sealed_release` (architecture.md §16.15 5e): no grant holds it unless named here, a service or agent grant never, and `doctor` names each grant that does. `add --kind service` without
`--access-common-name` prints the new bearer token on stdout once (`--json`: inside `{id, token}`). The CLI prints a
token only in the bearer format of architecture.md §5.1 (`gn_` or `gna_` and 43 characters of `[A-Za-z0-9_-]`); a token
of another form in the service's answer is `unexpected-response` (exit 1), also under `--json`, and none of it is
printed: the grant exists then, the message names its id, disable it with `grants disable`.

`add --kind agent` (architecture.md §5.4, D433) creates a grant that reads on `mcp` in its own name: it always
holds exactly `read`, so `--rights` is a usage error (exit 2), and it always expires after `--expires-in` days, a
whole number from 1 to 90 (anything else, or no `--expires-in`, is exit 2 before the request; `expires_at` is the
creation instant plus n × 24 h, UTC). With `--access-common-name` it is the grant of a Cloudflare service token
(auth `access-agent`); without, the new `gna_` bearer token goes to stdout once (`--json`: `{id, token,
expires_at}`), which only `dev-token` mode accepts: in `cloudflare-access` mode the service answers
`400 agent-bearer-needs-dev-token`. stderr names the new id and its `expires_at`. A second active agent grant for
the same common name is `409 grant-exists`. Renewal is a new grant: with a new service token (new common name) or a
new bearer, `grants add`, switch the client, then `grants disable` the old one; to keep the same common name, `grants
disable` the old grant first, then `grants add` (the client is refused in between). `list`
shows an agent grant with `expires <instant>`, or `expired <instant>` from that instant on by the service's clock
(`--json`: `expires_at` and `expired` on every grant, `null` and `false` for persons and services); an
`agent-bearer` grant shows its fingerprint as a service bearer does.

```sh
(umask 077; groundnote grants add --kind service --scope acme --rights propose --label "mail feeder" > feeder.token)
groundnote grants add --kind agent --scope acme --expires-in 30 --access-common-name abc123.access
groundnote grants list --scope acme
groundnote grants disable service:3
groundnote grants disable agent:4
```

### `key create`, `key rotate`, `key list`, `key discard`

```
groundnote key create (--scope <s> | --instance) [--json]
groundnote key rotate (--scope <s> | --instance) [--json]
groundnote key list [--scope <s>] [--instance] [--json]
groundnote key discard (--scope <s> | --instance) --key <id> --confirm <id> [--json]
```

They need `GROUNDNOTE_KEY_DIR` ([redaction.md](redaction.md) section 9, [backup.md](backup.md) "Rotate
and discard"); a missing variable is `key-missing`, exit 1. The CLI writes the identity (`O_EXCL`, `0600`)
and registers its public recipient over the ops socket; a clear refusal (`4xx` with an error body) removes the
file again, any other failure keeps it and says to check `key list`, because the registration may have committed. No
command prints an identity: stdout under `--json` holds ids, recipients and times.

- `create`: `201`. A current key exists → `409 key-exists`; the service cannot read the identity or it
  does not match → `409 key-unreadable`; unknown scope → `400 scope-unknown`, so run `scope create`
  first.
- `rotate`: the new key is current, the previous gets `rotated_at`. No current key → `409 key-missing`.
- `list`: ids, recipients, times, identity file present.
- `discard`: needs `--confirm` with the same id; without it, it says what becomes unreadable and changes
  nothing. `409 key-is-current`, `409 discard-needs-verified-backup` (the new key must have passed a
  verify or probe after the rotation). The operator destroys the vault copy.

```sh
groundnote key create --instance
groundnote key create --scope acme
groundnote key rotate --scope acme
groundnote key discard --scope acme --key k0123456789ab --confirm k0123456789ab
```

### `backup run`, `backup probe`, `backup nightly`, `backup verify`, `backup reseeded`

```
groundnote backup run [--json]
groundnote backup probe [--scope <s>] [--json]
groundnote backup nightly [--json]
groundnote backup verify [--scope <s>] [--json]
groundnote backup reseeded --scope <s> [--json]
```

- `run` → `POST /ops/backup/run`. `copy`: the service writes a consistent copy of `ops.sqlite` and
  then of every created scope into `backup.directory`, encrypted to the instance key and the scope's
  current key (`*.sqlite.age`, architecture 11.1). No current key: that item fails with `key-missing`,
  nothing is written. `litestream`: nothing to
  copy (Litestream replicates continuously); exit 0 with that message. A failed copy is exit 1.
- `probe` → `POST /ops/backup/probe`: the daily restore drill (architecture 11.2): restore the
  newest backup into a throw-away directory through the real restore path, compare it with live,
  write the nightly Markdown export if `backup.export_directory` is set. A failed check is exit 3.
- `nightly` = `run`, then `probe`, then a GET to `backup.deadman_url`, **only if both succeeded**.
  A failed run skips the probe and exits 1; a failed probe exits 3; a failed ping exits 1
  (`deadman-failed`). In every failure case no ping is sent, so the dead-man switch alerts.
  `--json`: `{ok, run: RunAnswer, probe: ProbeAnswer | null, deadman: "sent" | "failed" | "not-sent"}`.
- `verify` → `POST /ops/backup/verify`, unchanged.
- `reseeded` → `POST /ops/backup/reseeded {scope}`: step 3 of the Litestream reseed
  ([backup.md](backup.md) "Reseed after a redaction"). The service compacts the file and moves the
  scope's tombstones from `litestream` to `purged`; `409 litestream-running` while Litestream still
  reads, `400 scope-unknown`. `--json`: `{scope, purged}`. It records the operator's statement about the
  bucket, which Groundnote cannot verify.

The nightly export archive is `<scope>-export-<stamp>.tar.gz.age`, encrypted to the scope key like
`export`. A redaction deletes the scope's archives at once; the next `backup nightly` writes a new one.

### `sources refresh`, `feeders status`

```
groundnote sources refresh <source-id> --scope <s> [--json]
groundnote feeders status [--json]
```

`refresh` asks the provider now and follows up as the watch does ([feeders.md](feeders.md) §13). The answer names the changes and the rules concerned:
`{source, version_before, version_after, upstream: ok|deleted|unreachable, changes[], rules: [{ref, action}]}`. A source no feeder stored is
`not-refreshable` (exit 1). `upstream: deleted` is exit 0, since nothing is removed; `unreachable` is exit 1 with `upstream-unreachable`. Human output is framed as foreign
text (D98), since it can hold speaker names. `feeders status` prints jobs, subscriptions, watches, counters of rejected events, `unrouted` and
`route_changed` entries and `silent` feeders; per feeder `job_codes` counts jobs by `state` and `code` (codes only, no content).

### `feeders login`

```
groundnote feeders login <feeder-id> [--json]
```

Signs one person in for a `graph-delegated` feeder ([m365.md](m365.md), way 2). The service asks Microsoft for a device code and
keeps it; the CLI prints the page and the user code, then asks the service once per interval (`POST …/login/:login`, at most one
poll upstream per interval). `done` is exit 0; `wrong-account` (another account or tenant, or a mailbox that is not the signer's own),
`declined`, `expired` and `unknown-login` are exit 1 with `login-<state>`, `failed` is `login-failed` with Microsoft's code. The
refresh token never reaches the CLI.

### `extraction status`, `extraction backfill`

```
groundnote extraction status <scope> [--json]
groundnote extraction backfill <scope> [--expired | --cut] [--dry-run] [--json]
```

`status` prints the extraction jobs of the scope by state, overdue and over-volume jobs, the failed jobs of the
current profile, and of a superseded prompt version whose version has no newer job (D476), by error code, the re-extraction after a profile change (open, done), the Message Batches (open,
not deleted, lost, and under `batches.failing` each open batch whose last steps failed, with the count in a row and
the last error's class or code; D415) and the month's spending; exit 1 while a job is overdue. `backfill` queues a job for
every stored version without one under the current profile, and again the profile's jobs that ended as
`profile-replaced` or by a fault of the service (`deliver-failed:*`), and the jobs a secret scan of another or an
unknown ruleset rejected (`rejected_code` `secret-detected`, D411; the first claim after a start does this too). A version whose newest job of a superseded prompt version failed, or was rejected as `secret-detected` under another ruleset, gets a new job of the current profile (D476; only here, never at a start; `lease-expired` with `--expired`, token limit and estimate with `--cut`). `--expired` also queues the jobs whose lease ran
out after the last retry (`lease-expired`), e.g. after a subscription runner was at its limit; attempts, invalid
attempts and remedy start over; `doctor` warns on `extraction-failed` while such jobs stand. `--cut` queues only, under the current profile, the
versions a job read in part (D438), and none of the plain backfill above, so it goes without `--expired`: jobs ended as `failed(token-limit:<n>)`, of the current profile and of a
prompt version it supersedes, and results of a superseded prompt version that name `attachments_not_read` (the current
one never writes it). A `token-limit` job stays failed while `max_tokens_per_job` of its kind is no higher than `<n>`,
as `doctor` judges it. A job ended as `failed(token-estimate-exhausted:<mark>)`, whose grant, its estimated need, ran
out below the limit (D451), runs again in place the same way once the estimate in force gives another mark (status
`estimate_mark`); at that very mark it stays failed and counts as `estimate_exhausted_held`, as `doctor`
(`extraction-estimate-exhausted`) judges it. The old job of a superseded version stays as its history and the version gets a new job; a
`token-limit` job of the current profile runs again in place, its entries go, its usage stays and no longer counts
against its grant (a new pass, scope migration 0047). A version that has a job of the current profile already gets none, so a second
call queues nothing. `--dry-run` runs the same call in a transaction it rolls back and keeps nothing: the answer shows
what would be queued, with `dry_run: {versions_without_job, queued_again, over_limit, need_tokens, max_usd, estimate_usd}`, the jobs a
version without a job would get, the ended jobs that would run again, the jobs that would wait as `job-limit`, the tokens
the claims of the others would grant by the estimate from the text, `max_usd`, those tokens at the dearest rate of the
price as the claim reserves them, an upper bound of the cost, and `estimate_usd`, what they are expected to cost: per call
of a job, the retry included, 4 000 output tokens at the output rate and its system prompt as a cache write, the rest of
its grant at the input rate (D446). Both at the batch price on the batch lane, both null without a price. The body is `{expired?: boolean, cut?: boolean, dry_run?: boolean}`,
`cut` with `expired` is refused (`400 validation-failed`); the answer is `{scope, created}`, where `created` counts new
and requeued jobs (with `--dry-run`: would queue), and with `--cut` also `cut: {token_limit, attachments_not_read,
token_limit_held}`: the jobs the switch queued per reason, and the token-limit jobs it held back
([memory/extraction.md](memory/extraction.md), "Known limits").

### `restore`

`groundnote restore --to <path> --scope <s> [--from litestream|copy] [--journal <path>] [--accept-lost-tombstones] [--json]` (architecture section 11, needs no service). It decrypts with the identities of
`GROUNDNOTE_KEY_DIR` and applies the tombstones of the newest journal: `--journal <path>`, else `<data dir>/ops.sqlite`. Without one that holds everything, it refuses with `journal-not-newer` (exit 3, check
`journal-newer`), unless `--accept-lost-tombstones` turns that into a warning ([redaction.md](redaction.md)
§7.2). The report gains `journal: {path, entries, applied}` and `ops_copy_unread`, the code why the newest `ops.sqlite.age` was not compared (`null` when it was). Order with `ops.sqlite`: [backup.md](backup.md) "Restore".

`groundnote restore --ops --to <path> [--from litestream|copy] [--journal <path>] [--accept-lost-tombstones] [--json]` brings `ops.sqlite` back: the same authenticated decryption (a `.mac` that does not prove the copy gives `copy-unauthenticated`), the schema compared with the ops migrations (`schema-expected`), a comparison with the live `ops.sqlite` and `--journal` (`journal-not-newer`, [redaction.md](redaction.md) §7.2), never an overwrite. The report is `{ok, file: "ops.sqlite", from, to, checks, warnings, key_id}`; a failed check exits 3 and writes nothing. For both forms, a missing or unreadable `--journal` and an unreadable live `ops.sqlite` end the command with `journal-unreadable`.

## 6. `groundnote doctor`

```
groundnote doctor [--json]
```

Checks the installation and prints one finding per check. It reads files read-only, asks the
running service over the ops socket (`GET /ops/status`, `GET /ops/grants` and the other status routes) and the API (`GET /health`, `GET
/v1/status`). It never writes, never prints a token, and never sends the ops token to an
untrusted socket. **Exit 0** without `fail`, **3** with any `fail`, **1** only if no report can be
produced at all (an unexpected internal error), **2** wrong usage. A broken `groundnote.json` is a
`fail` finding, not exit 1: diagnosing it is doctor's job.

A **host** is where `GROUNDNOTE_CONFIG` or `GROUNDNOTE_DATA_DIR` exists. Without either, the host
checks are `skip` ("no Groundnote host here") and only the client checks run.

```ts
const Finding = z.object({
  id: CheckId,                                       // the ids below, stable API
  status: z.enum(["ok", "warn", "fail", "skip"]),
  message: z.string(),                               // may name local paths; never a token
  remedy: z.string().nullable(),                     // required for warn and fail
});
const DoctorReport = z.object({ ok: z.boolean(),     // no fail
  at: Instant, cli_version: z.string(), checks: z.array(Finding) });
```

Each check is a **pure function** with typed input in `src/ops/doctor/checks.ts` (no I/O); the
gatherers (stat, statfs, spawn, HTTP) are separate, injectable modules. System programs (`df`,
`diskutil`, `fdesetup`, `zfs`) run from fixed absolute paths with only `PATH=/usr/bin:/bin:/usr/sbin:/sbin`
and `LANG=C` in their environment, never with a token; a missing program makes the check
undetectable, not a crash. Text from the service enters a message only as an error code matching
`^[a-z0-9-]{1,64}$` or a version matching `^[0-9A-Za-z.+-]{1,64}$`, else as `unexpected value`. The service reuses the
same functions for the path-free `checks` of `/v1/status`.

| Id | ok if | warn if | fail if | skip if |
|---|---|---|---|---|
| `config-file` | `groundnote.json` parses (strict schema) and is a regular file owned by the user or root, not writable by group or others; `cli.json`, if present, parses, is a regular file of the user with mode `0600` and has no `credentials-ambiguous` | — | anything else (a writable config lets others redirect `backup.directory`; a `cli.json` not `0600` is refused by the CLI itself, so it is `fail`, not `warn`) | no host and no `cli.json` |
| `data-dir` | no symlink, owner = euid, mode exactly `0700`, and `ops.sock` under the data dir's real path fits the Unix socket path limit (104 bytes on macOS and BSD, 108 on Linux, NUL included) | — | anything else (a too long path is also a named start refusal, `ops-socket-path-too-long`) | no host |
| `data-files` | every entry: directories exactly `0700`, files exactly `0600`, `ops.sock` a socket `0600`, owner = euid | — | any other mode (a group or other bit, a special bit, a missing owner bit) or foreign owner | no host |
| `stale-temp` | no `.verify-*`, `.probe-*`, `.backup-*`, `.standing-*` (a copy of the standing dry run, D499), `.<file>.restore-*` in the data dir (and `scopes/`) and no `.<file>.tmp-<uuid>` (the temporary name of every copy and export write) in `backup.directory` (and `scopes/`) or `backup.export_directory` (and its `<scope>/` folders) older than 1 h | — | one exists | no host |
| `disk-space` | free space on the data dir's file system (`statfs`) ≥ 10 % and ≥ 1 GiB | free < 10 % or < 1 GiB | free < 2 %, < 256 MiB, or < twice the largest SQLite file in the data dir (verify and probe need room for a snapshot and a fetched copy) | no host |
| `at-rest` | Linux: the data dir's block device or a parent in `slaves/` has `dm/uuid` starting `CRYPT-`, or ZFS `encryption` ≠ `off`; macOS: the data dir's volume (mount point from `df -P`) is the boot or data volume and `fdesetup isactive` exits 0, or another volume whose `diskutil info -plist` says `FileVault` or `Encrypted` | undetectable (a container, where no dm-crypt in sight says nothing about the host: `/.dockerenv`, `/run/.containerenv`, `KUBERNETES_SERVICE_HOST` or a container cgroup; another fs) and `at_rest.attested_at` ≤ 365 days old | detected and unencrypted outside a container; undetectable without `at_rest.attested_at` or with an older attestation | no host |
| `ops-socket` | `checkOpsSocket` accepts `ops.sock` and `GET /ops/status` answers (200, or 401 for a rejected token, reported by `ops-token`) | — | `ops-socket-untrusted`; `ops-unreachable` (service not running); an answer of unknown shape | no host; no valid `GROUNDNOTE_OPS_TOKEN` (not asked, see `ops-token`) |
| `ops-token` | `GROUNDNOTE_OPS_TOKEN` set, ≥ 32 characters, and `GET /ops/status` is not 401 | — | missing, short, or rejected | no host; socket untrusted (the token is not sent) |
| `backup-age` | `copy`: for `ops.sqlite` and every created scope, the older of the recorded time (`ops_backup_at`, `backup_state.last_backup_at`) and the mtime of the copy (`ops.sqlite.age`, `scopes/<scope>.sqlite.age`) is younger than `doctor.max_backup_age_hours` (26) | `litestream` (replication lag is not visible) | older, never run, copy missing, or a recorded time that does not parse | no host |
| `restore-probe` | every created scope: newest probe passed, on a key that is not discarded (`proven_key_id`), and `probed_at` younger than `doctor.max_probe_age_hours` (26) | — | failed, too old, never run, or the proof rests on a discarded key | no host; service unreachable |
| `api-credentials` | a credential source exists, url https (http only loopback), `GET /health` answers `service: "groundnote"`, `GET /v1/status` with the api credential is 200; an `access_jwt` has an `exp` in the future (decoded, not verified) | `access_jwt` expired or expires within 1 h | url not https; `/health` unreachable; `credentials-ambiguous`; api credential rejected (401/403) | no credentials configured |
| `version` | CLI version equals the service version (`/ops/status` or `/health`) | they differ (a service version outside `^[0-9A-Za-z.+-]{1,64}$` is shown as `unexpected value`) | — | neither reachable |
| `stage-b-model` | every file of the configured model under `<model_dir>/<repo>/` has its shipped SHA-256 | — | no files of the model in `model_dir`; a file missing or with another checksum (remedy: `groundnote model fetch --model <id>`) | stage b disabled; no host; `groundnote.json` unreadable |
| `stage-c-budget` | spent below 80 % of `monthly_cap_usd`, every grant below 80 % of `monthly_cap_usd_per_grant`, and the agent grants together below `monthly_cap_usd_agents` (at 0 stage c is off for agents on purpose: a note, no warning) | no scope with `reranker: true`; spent ≥ 80 % of either cap; the agent grants together at `monthly_cap_usd_agents` above 0 (D435, sum and cap only, no grant; remedy: raise the cap or reduce the searches of agent grants); several of these in one message | a scope with `reranker: true` without `typesafe` in `providers_allowed` | stage c disabled; service unreachable; `groundnote.json` unreadable |
| `secure-delete` | every handle the service reports has `secure_delete = 1` and `temp_store = 2`; every FTS5 table of every created scope has the option `secure-delete = 1` | — | anything else, or a locked scope | no host; service unreachable |
| `redaction-journal` | every created scope: after opening, each journal entry has its tombstone in the file and the other way round | — | an entry on one side only, or a locked scope (`redaction-replay-failed` among others) | no host; service unreachable |
| `redaction-purge` | no tombstone in state `journaled`, `pending` or `litestream`, and no search-log id of another scope's redaction waiting for over 1 h | `litestream` (remedy: reseed, [redaction.md](redaction.md) 4.5); `journaled` or `pending` younger than 1 h; a search-log id in `redaction_foreign_scrub` older than 1 h ([redaction.md](redaction.md) 4.4); a file in the export folder of a scope with tombstones that is named like an archive (remedy: check it by hand and delete it, [redaction.md](redaction.md) 4.4) | `journaled` or `pending` older than 1 h | no host; service unreachable |
| `redaction-complete` | every row covered by a tombstone holds its redacted values, and no index row names a redacted target | — | a residue, named by target and table, never by content | no host; service unreachable |
| `redaction-backup` | `copy`, every created scope: `last_backup_at` ≥ the newest `redaction_log.redacted_at`, or no redaction ([redaction.md](redaction.md) 7.1) | not yet, and the redaction is younger than 15 minutes | not yet, and it is older | no host; `litestream` (reported by `redaction-purge`); service unreachable |
| `key-dir` | `GROUNDNOTE_KEY_DIR` set, absolute, no symlink, owner = euid, directories `0700` or `0500`, files `0600` or `0400`, and neither inside nor around the data dir, `backup.directory`, `backup.export_directory`; with `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1` not on the device of `/` | — | anything else | no host |
| `scope-keys` | every created scope and the instance have a current key, whose identity file exists, parses and yields the registered recipient, and which is younger than `keys.rotation_days` | a rotated key may be discarded (`rotated_at` + `backup.retention_days` passed); a rotation request is open; the identity file of a discarded key still exists | a current key or the identity file of a key not discarded missing, unparsable or mismatched; `GROUNDNOTE_KEY_DIR` not set; a rotation overdue | no host; service unreachable |
| `backup-encrypted` | `copy`: every `*.sqlite.age` and every `*.tar.gz.age` in `backup.directory` and `backup.export_directory` starts with `age-encryption.org/v1`; `backup.directory` and its folders `0700`, files `0600`; no file starts with `SQLite format 3\0` or the gzip magic or holds `AGE-SECRET-KEY-1` in its first 256 bytes | `litestream` with `backup.bucket_encryption_attested_at` (not verifiable) and a clean `backup.export_directory` | a plaintext copy or archive (also an old `.tar.gz` from before the encryption: the remedy says to delete it once a `.tar.gz.age` exists) or an identity in those directories, also with `litestream`; wrong modes; `litestream` without the attestation; with `GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1` one of the folders on the device of `/` | no host; `groundnote.json` unreadable |
| `age-cli` | `copy`: `age` or `rage` on `PATH` (looked up, never run) | `copy` with neither: the service uses typage and works without them, decrypting a copy by hand and restoring `ops.sqlite` do not | — | no host; `litestream`; `groundnote.json` unreadable and the service silent |

**Redaction and key checks** ([redaction.md](redaction.md), section 11). Rights and age of the backup and
the last probe stay in `backup-encrypted`, `backup-age` and `restore-probe`; there is no second report.
Doctor never opens a SQLite file, so `secure-delete`, `redaction-*` and the registered keys come from
`GET /ops/status` (optional fields `storage`, `keys`, `scopes[].redaction`, `scopes[].proven_key_id`; an
older service gives `skip`); identity files and copy headers are read on the host
(`DoctorSystem.readHead`). A key id, owner or residue target of another shape reads no file and enters
a message as `unexpected value`. `/v1/status` keeps its subset (D99): a `redaction-*` status there
would tell a `read` grant that something was erased. An identity never enters a message.
| `feeders-secrets` | every secret of every configured feeder is set | — | one is missing (presence only, never a value) | no feeders |
| `feeders-auth` | no job in `auth-failed` | — | a provider refused the key or the token | no feeders, service unreachable |
| `feeders-subscriptions` | every subscription `active` and valid for 24 h | `failing`, or `expires_at` in less than 24 h | — | no graph feeder, service unreachable |
| `feeders-unrouted` | none | entries in `unrouted` or `route_changed`, named | — | no feeders, service unreachable |
| `feeders-failed` | none | jobs in `failed`, `parse-failed`, `ambiguous`, `conflict` or `foreign-copy`, counted | — | no feeders, service unreachable |
| `feeders-silent` | an event within 48 h | a feeder is `silent` | — | no feeders, service unreachable |
| `feeders-proxy` | `limits.trusted_proxy` is on | feeders configured and it is off: behind a tunnel all senders share one address budget; with the service reachable directly the warning does not apply | — | no feeders |
| `feeders-delegated` | every `graph-delegated` sign-in usable | — | a runner fails with `login-required`, `token-expired`, `token-revoked`, `consent-missing`, `interaction-required`, `token-undecryptable` or `wrong-account`; the remedy names `feeders login <id>` | no graph-delegated feeder, service unreachable |
| `approval-participants` | every scope with `internal_participants` keeps `personal-data`, `legal` and `pricing` on `review` | such a scope runs `autonomous` or sets one of them to `auto`: a prepared invitation and a guest under an absent colleague's name are enough for an adopted rule of that class (threat model FE6), scope and classes named | — | no host, no readable config, no scope lists participants |
| `operator-mailboxes` | shows the addresses of `approval.operator_mailboxes`, each declared `senders: "person-only"`, and the scopes that use the ground `operator-self` (architecture.md §17.9 S2) | — | — | no host, no readable config, no operator mailbox |
| `approval-expiry` | the next expiry run lets no proposal expire (`approval.proposal_ttl_days`) | it would let some expire, per scope counted; remedy: set `approval.proposal_ttl_days: null` or decide them first | — | no `approval` block, `proposal_ttl_days` null, no open scope, or the service did not answer |
| `memory-runners` | every Gmail, IMAP or Notion runner has no failure code | — | a runner reports a failure code, named per owner | no such runner configured, or the service did not answer |
| `extraction-overdue` | no overdue extraction job in any scope with `memory.extraction` on | — | a scope has overdue jobs | `memory.extraction` off, or the service did not answer |
| `extraction-failed` | no job ended by a fault of the service (`deliver-failed:*`) or a lost lease (`lease-expired`) | such jobs exist; remedy: `groundnote extraction backfill <scope> --expired` | — | the service did not answer |
| `extraction-job-limit` | no job waits as `job-limit` | jobs measured before their first call as larger than `max_tokens_per_job` of their kind or over 200 windows wait in `budget` (D436); remedy: raise the limit, they run on their own | — | the service did not answer |
| `extraction-token-limit` | no job ended at the current `memory.extraction.max_tokens_per_job` | a job ended at that limit; remedy: raise the limit, then `groundnote extraction backfill <scope> --cut` | — | the service did not answer |
| `extraction-estimate-exhausted` | no job ran out of the estimate in force below its limit | a job granted its whole estimated need ran out of it below `max_tokens_per_job`; remedy: recalibrate the estimate (`EXTRACTION_CHARS_PER_TOKEN`, `EXTERNAL_INPUT_FACTOR`, log line `extraction-estimate`); once the estimate in force gives another mark (status `estimate_mark`), `extraction backfill <scope> --cut` queues the jobs again; a higher limit would not carry them (D451) | — | the service did not answer |
| `extraction-batch` | no Message Batch of any scope is open, undeleted or lost, or the open ones are younger than 25 h | a batch is open longer than 25 h, its DELETE failed or the provider lost it; remedy: see the service log (`extraction-batch-*`) | an open batch failed 10 steps or more in a row (scope, batch, count, last error); remedy: fix the cause from `extraction-batch-call-failed` | the service did not answer |
| `quality` | the newest quality run of every scope is younger than 26 h and no metric is red | the run is older than 26 h or measured too little | a metric is red | no quality run yet, or the service did not answer |
| `notion-verification` | no Notion verification token waits | a token waits for a connector; remedy: enter it in Notion, then set the connector's webhook secret | — | the service did not answer |
| `sealed-recipients` | every scope of `sealed.scopes` matches its signed chains | a chain has no epoch with pin evidence (`sealing_head` null): nothing can be sealed to it; remedy: the interactive holder confirms the epoch in its window. A holder registered and not revoked (`GET /ops/keyholders`) that the epoch at the sealing head (`sealing_head`) of no chain of any scope names (a chain without one does not count here), checked once every scope gave a consistent chain, the first 20 by id and the rest counted; remedy: add it to the next epoch of its scope or `keyholder disable <h-id>`; also when the service gave no holder list (its code shown; `keyholder-answer-unknown`: the CLI of the service's version) | per scope: no strict chain that counts; `tier` strict with a standard epoch that counts; `tier` standard with no standard chain, or with one of which no epoch counts (fix: `sealed chain draft <scope> --tier standard --rebase 0`); the service runs the scope with another tier than the config (fix: restart); the kinds with `min_tier: strict` differ from `kind_floors` of the newest strict epoch that counts; an epoch that counts fails the check again from epoch 1 (`effectiveChain`, `verifyNextEpoch` bound to `instance` of groundnote.json; an epoch that does not count, voided or standard with a voided `strict_epoch`, is skipped); the service answers for another instance; the service gives no chain, with the fix by its code (`sealed-off`, `sealed-scope-off`: restart with this config; `scope-unknown`: `scope create`; `internal`: service log, then `restore`; `chain-answer-unknown`, an answer this CLI cannot read: the CLI of the service's version; `unexpected-response`, an error answer without an error body: the service log); `/usr/bin/ssh-keygen` missing or not executable. Each line names its fix (draft and submit an epoch; a rebase, or a restore from backup for an epoch a holder took, `sealed-void-pinned`; set the tier; restart). Guards against a wrong config or a damaged store only: a root host can forge it (D426) | no host, no readable config, no `sealed` block, or the service did not answer |
| `sealed-channel` | the key-holder channel listens (address, SPKI pin, end of validity of its certificate) | — | `sealed.channel` is set and the channel is closed: `sealed-channel-tls-missing` (fix: `keyholder channel init`, restart), `sealed-channel-tls-unreadable` (fix: mode 0700 and 0600 of the service user, or `init --force` and a new pin on every holder), `sealed-channel-tls-expired` (fix: `init --force`, new pin, restart), or the service runs without it (fix: restart) (D439) | no host, no readable config, no `sealed` block or no `sealed.channel`, or the service did not answer |
| `sealed-holder-same-machine` | no holder the channel saw looks like the host's machine | a holder's peer address is loopback or one of the host's addresses, or its `machine` equals the host's machine id; the signal is named; a warning only, blind behind a VM, a bridge or Docker's gateway (F3) | — | as `sealed-channel` |
| `sealed-holder-duplicate` | no holder id used by two processes | the `process` values of one holder alternate within 15 minutes, so two processes with a `state_dir` each run as one holder; a restart does not warn (R17) | — | as `sealed-channel` |
| `sealed-holder-busy` | within 24 hours no key holder had 3 second long polls refused busy, and none 100 busy refusals of the long poll's window outside the hours of its re-seal (about 2 a day are normal at rest, a re-seal meets the window at nearly every poll start and never warns) | a second long poll: probably a second process or machine with the same holder file (see `sealed-holder-duplicate`); 100 window refusals at rest: two processes, a sender behind the holder's own address naming it (one elsewhere is not counted, #424), or a slow channel; `keyholder list` shows `busy` per holder as `window`, `reseal`, `second_poll` (architecture.md §16.18 "The holder's one place", D462) | — | as `sealed-channel` |
| `sealed-holder-verify-off` | no key holder runs without verification | – | a holder's last hello said `verify: off`: its `identity` or `age` failed the check, it attests nothing (architecture.md §16.14 4e-2); remedy: fix the holder's file, restart `keyholder run` | as `sealed-holder-duplicate` |
| `sealed-holder-integrity` | every key holder's `integrity` in hello matches `sealed.integrity` of groundnote.json; without `sealed.integrity` also before a hello | with `sealed.integrity`: a holder says `integrity: off` (the report no holder checks), a holder seen has not said `integrity` in a hello yet, or no holder was seen since the service started; remedy: `integrity_gate: true` in the holder's file, restart `keyholder run` | a holder says `integrity: on` while groundnote.json has no `sealed.integrity`, so it stops at its first check (`503 absent`); remedy: set up the reporter and `sealed.integrity` (guide host-integrity.md) or turn the holder's gate off (architecture.md §16.16 4f-1e-2b-2; the holder's word, no proof) | as `sealed-holder-duplicate` |
| `sealed-holder-release-unreported` | no release into an `endpoint` sink, `released` and requested (host time) between 30 days and an hour ago, lacks the holder's delivery report on the host, and every sealed scope is readable | a sealed scope the host cannot open (its reports unknown), or the count per holder and the oldest ten as `<scope>/<release id>`: a report still in the holder's spool (host answers 5xx or 401, holder not running), one it dropped (refused, older than 7 days, beyond 256, a broken line) or an endpoint that failed; remedy: read the holder's events (architecture.md §16.18 "Report spool", issue #411) | — | as `sealed-holder-duplicate` |
| `sealed-holder-release` | no key holder's last hello said `release: on` | a holder says `release: on`: it asks for release requests and hands values to its sinks; the `release` block stands on the always-on holder only for the operator proof (c1 of 4i); remedy: remove the block, restart `keyholder run` (architecture.md §16.18 4i-6c; the holder's word, no proof) | — | as `sealed-holder-duplicate` |
| `sealed-unverified` | no current `standard` blob has waited 24 hours for a `full` attestation with `ok` (`GET /ops/sealed/:scope/verification`, counted from `sealed_version.created_at`; `strict` blobs count from PR 6) | a blob waits 24 hours or more; also when the service gave no report for a scope (its code shown) | a blob waits 7 days or more; the first five refs named, the rest counted; remedy: the always-on holder runs and reaches the channel (`keyholder run`, `keyholder list`) | no host, no readable config, no `sealed` block, or the service did not answer |
| `sealed-verify-failed` | no attestation without `ok` for the current generation of a blob (`GET /ops/sealed/:scope/verification`) | the service gave no report for a scope (its code shown) | a holder attested a failed verification (16.6): its ref, kind, holder and time; remedy: treat as an alarm, read the holder's events, scrub no original, seal again from the source | as `sealed-unverified` |
| `sealed-blob-partly-readable` | no current blob with a `full` `ok` of one holder and a `full` not `ok` of another (P7; `GET /ops/sealed/:scope/verification`) | the service gave no report for a scope (its code shown) | such a blob, with the holders on each side; cannot fire in PR 4, where only the always-on holder verifies (R6) | as `sealed-unverified` |
| `sealed-dates-unbound` | no current version of origin `client` carries a day without a row in `sealed_version_dates` (`GET /ops/sealed/:scope/verification`, 16.14 4e-1b); versions the host sealed with a day are counted, as stated by the host until PR 6, no finding | such a version (sealed before 4e-1b, or a row the host lost), the first five refs named; also when the service gave no report for a scope (its code shown); remedy: seal the value again with `sealed create --key` | — | as `sealed-unverified` |
| `sealed-integrity-report` | `report.json` in `sealed.integrity.report_dir` is what the service would serve (architecture.md §16.16, 4f-1b): read by the service's reader with doctor's own `/proc/self/mountinfo`, so run inside the container (`docker exec`) | — | `sealed.channel` is set and `sealed.integrity.report_dir` is not; or the reader refuses with `sealed-manifest-report-missing` and its `reason`: `writable` (the directory is no mount point whose topmost entry has `ro`, a mount inside it lacks `ro`, or `report.json` does not belong to uid 0 or is writable by group or others; fix: `-v <dir>:<dir>:ro` and the reporter as root), `absent` (no `report.json`; fix: the reporter's timer and its last run), `stale` (`at` more than 45 minutes old or more than 5 minutes ahead; fix: the reporter's run every 15 minutes, the clocks), `unreadable` (no regular file, more than 64 KiB, invalid UTF-8 or JSON, not the schema `IntegrityReport`; fix: the reporter of the service's version). The report's content is never shown, only its `at`. Guards against a mistake in the setup, not against a service taken over (S3) | no host, no readable config, or no `sealed.channel` |
| `sealed-manifest` | the newest integrity manifest (`GET /ops/sealed/manifest`) matches the report doctor reads and the stored heads (architecture.md §16.16, 4f-1c-2) | `sealed.channel` is set and no manifest is stored, so the gate of every holder stays closed (fix: draft, sign per scope, submit); no report to compare with (see `sealed-integrity-report`; without Docker on the host there is none, 4f-1 is not available, b7); a signer of a stored strict head whose key is also a holder's `auth_key` (revoked holders included) or the `signing_key` of a recipient of a stored head, each named, since no manifest counts its signature (fix: a new strict epoch with a key of its own); a holder not revoked that only superseded epochs name (voided, or below the sealing head of its chain) while the channel still serves it the report (fix: `groundnote keyholder disable <id>`) | the service gave no manifest (its code, `manifest-answer-unknown` for another shape); the manifest does not parse; its `epochs` differ from the stored heads (scopes named); the report differs from it (`compareIntegrity`, only the names of the fields shown, never a value). The epochs and the holder lines only when every chain is consistent (else `sealed-recipients`). Guards against a mistake in the setup, not against a host taken over | no host, no readable config, no `sealed.channel`, or the service did not answer |
| `agent-grants` | no active agent grant, or none of them expires within 7 days and none is an `agent-bearer` grant unless the service reports `auth_mode` `dev-token` (architecture.md §5.4, D433; active grants from `GET /ops/grants`, the mode from `auth_mode` of `GET /ops/status`, never from doctor's own environment, which on bare metal has no `GROUNDNOTE_AUTH_MODE`) | an active agent grant expires within 7 days (remedy: `grants add --kind agent …`, switch the client, then `grants disable <id>`); one has expired and is still active, by the service's `expired` (remedy: `grants disable <id>`, a new grant for a client that still needs access); an active `agent-bearer` grant while the service reports `auth_mode` `cloudflare-access`, which reads no `gna_` bearer (left from a `dev-token` run or brought back by a restore; remedy: `grants disable <id>`, behind Access a service token with `--access-common-name`); an active `agent-bearer` grant while an older service reports no `auth_mode` (remedy: update the service to the CLI's version, see `version`; in `cloudflare-access` mode `grants disable <id>`). The unknown mode is a warning, not a `skip`, so that the expiry findings stay, and not a silent `ok`, because doctor cannot tell whether such a grant is read. A grant is named by id and, for a bearer, by fingerprint, never by identity hash, label or common name; an id or fingerprint of another shape is `unexpected value`. In `dev-token` mode there is no bearer finding. A grant list doctor cannot read is a warning with its own code, `grant-answer-unknown` (remedy: the CLI of the service's version), not a `skip`, because the service did answer | — | no host, or the service did not answer |
| `sealed-release-mcp` | no active grant holds the right `sealed-release-mcp` (architecture.md §16.7, §16.15 5e; active grants from `GET /ops/grants`) | an active grant holds it: through that grant an MCP client can take a value released to `caller` into its model's context (remedy: keep the right only where that client may hold the value, otherwise `grants disable <id>` and add the grant again without it). A grant is named by id only, never by e-mail or label; an id of another shape is `unexpected value`. A grant list doctor cannot read is a warning, `grant-answer-unknown` | — | no host, or the service did not answer |

**Stage checks** (keys of [search/stages-b-c.md](search/stages-b-c.md) §8, snake_case in
`groundnote.json`): `search.semantic = {enabled, model: "granite-embedding-311m-multilingual-r2" |
"granite-embedding-97m-multilingual-r2", model_dir}` (`model_dir` relative to the data dir, default `models`), `search.reranker = {enabled,
provider: "typesafe", model: "jev-1.14.0", monthly_cap_usd: 5, monthly_cap_usd_per_grant: 1, monthly_cap_usd_agents: 1, timeout_ms: 1000, threshold: 0.3, threshold_proactive: 0.5}`,
per scope `scopes[].reranker` (default `false`). Spending comes from `ai_usage` in `ops.sqlite`
through `spentThisMonthUsd(ops, now, zone)` (`src/search/rerank/budget.ts`), which the service
reports as `usage.reranker_month_usd` in `GET /ops/status`, per grant as `usage.reranker_month_usd_by_grant` (`spentPerGrantThisMonthUsd`, the most first, without usage from before ops migration 0007), for all agent grants together as `usage.reranker_month_usd_agents` (`spentByAgentsThisMonthUsd`, D435; absent from an older service); doctor never opens `ops.sqlite`
itself. The model files are hashed on the host (`DoctorSystem.sha256`, read in chunks) against the
pinned table of `src/search/semantic/models.ts`.

- `checkStageBModel({semantic, files, expected})`: disabled → `skip`; no files of the model in
  `model_dir` or a file's SHA-256 differs from the pinned checksum → `fail`; else `ok`.
- `checkStageCBudget({reranker, scopes, spentUsd, grantsUsd, agentsUsd})`: disabled → `skip`; a scope with
  `reranker: true` whose `providers_allowed` lacks the provider → `fail`; enabled but no scope with
  `reranker: true` → `warn`; spent ≥ 80 % of `monthly_cap_usd` → `warn` ("stage c answers
  `budget` when the cap is reached; stage a still answers"); the agent grants together at ≥ `monthly_cap_usd_agents` > 0 → `warn` with sum and cap, no grant id ("agent searches answer budget until the month ends, persons and services still rerank"); `monthly_cap_usd_agents` 0 switches stage c off for agents on purpose → a note in the message ("stage c is off for agent grants"), no warning; a grant at ≥ 80 % of `monthly_cap_usd_per_grant` → `warn`, naming it; both warnings and the note appear together, the remedies joined; else `ok`. `spentUsd`, `grantsUsd` and `agentsUsd` come from
  `GET /ops/status` (the service owns `ops.sqlite`); service unreachable → `skip`; `agentsUsd` absent (a service from before D435) → no agents' line.

```sh
groundnote doctor
groundnote doctor --json | jq '.checks[] | select(.status == "fail")'
```

## 7. Client-side validation and imports

The CLI validates with the **server's** schemas, imported from schema-only modules, so the CLI and
the service cannot drift: `src/domain/schemas.ts`, `src/domain/source-schemas.ts` (new: moved
`SourceRequest`, `AttachmentIn`, `Segment` out of `domain/sources.ts`),
`src/domain/proposal-schemas.ts` (new: `ProposalRequest`, `ProposalSource` out of
`domain/proposals.ts`), `src/search/schemas.ts`, `src/graph/schemas.ts` (with `LINK_TYPES` and
`PROPOSABLE_TYPES` moved from `graph/links.ts` to the new `graph/link-types.ts`). Entity types are
checked only for shape client-side; the configured list is checked by the server. Architecture
test AT6 (architecture section 2) keeps writers and the decision path out of the CLI. Of `src/feeders/**` the CLI reaches only the
pure parsers `jamie-transcript.ts` and `mail-parse.ts` (feeders.md §19).

## 8. Nightly run and timers

One timer runs `groundnote backup nightly --json` once a day as the data directory's owner, with
`GROUNDNOTE_DATA_DIR`, `GROUNDNOTE_CONFIG` and `GROUNDNOTE_OPS_TOKEN` set. 03:30 Europe/Berlin
exists exactly once on both DST change days (02:00–03:00 is skipped in March and repeated in
October). With the 26 h limits a run may slip by up to two hours without a `doctor` failure.

| File (to be added) | What |
|---|---|
| `examples/systemd/groundnote-nightly.service` | `Type=oneshot`, `User=groundnote`, `UMask=0077`, `EnvironmentFile=/etc/groundnote/ops.env` (`root:root`, mode `0600`: systemd reads it as root before switching to `User=`; holds the three variables), `ExecStart=/usr/local/bin/groundnote backup nightly --json`, `After=groundnote.service` (no `Requires=`: a stopped service must fail the run, not start it) |
| `examples/systemd/groundnote-nightly.timer` | `OnCalendar=*-*-* 03:30:00 Europe/Berlin` (check with `systemd-analyze calendar`; without zone support the host zone applies), `RandomizedDelaySec=15min`, `Persistent=true`, `WantedBy=timers.target` |
| `examples/launchd/local.groundnote.nightly.plist` | `StartCalendarInterval` Hour 3 Minute 30 (host zone), `ProgramArguments` `/bin/sh -c 'GROUNDNOTE_OPS_TOKEN="$(security find-generic-password -s groundnote-ops -w)" exec /usr/local/bin/groundnote backup nightly --json'` (the token stays in the Keychain, not in the plist), `EnvironmentVariables` for data dir and config, `StandardOutPath`/`StandardErrorPath` under `~/Library/Logs/` |

A container is recognised only by those signs. Under cgroup v2 its cgroup often reads `0::/`, so a runtime without a marker file and outside Kubernetes looks like a host to `at-rest`, and a block device without dm-crypt in sight is reported as unencrypted. There the check fails although the host may encrypt below the volume.

In a container, run the timer on the host: `docker exec groundnote groundnote backup nightly
--json`. The JSON report on stdout holds paths, counts and hashes, never content or tokens, so the
journal or log file may keep it.

As root, `doctor` takes the owner of the data directory as the service's user for `data-dir`, `data-files` and the model directory, so it does not report the service's own files as foreign. It cannot tell whether that owner is the right user; run it as the service user to check that too.
