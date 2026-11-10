# Sealed entries: values and documents the server cannot read (proposal, not built)

Goal: a scope can hold a person's or a company's tax ID, pension insurance number, ID card number, date
of birth and the scan of the ID card such that the Groundnote host, its root user, its backups and its
exports show only **that** the entry exists. The plaintext appears only for one operation a person opened,
released by a key holder outside the host, and every release is on record on both sides.

Recommendation in one line: **sealed entries as age files per entry version, encrypted only to a recipient
set that a person signed and every key holder pins, sealed at intake before the first write, released only
inside an operation a person signed (refs, sinks, count, expiry), by an always-on key holder (tier
`standard`) or a Secure Enclave key with Touch ID (tier `strict`, the always-on holder is not a recipient),
preferably into a sink that keeps the value out of the model's context, with an offline recovery key and an
audit log on both sides.** Order: a crypto spike first (section 17), then small PRs.

The recommendation stands under open decisions O1 (version-level scrub of data from before the feature)
and O14 (meaning of the level `partial` once values are sealed at intake). O4 (root on a running host) is
decided: in scope, answered in section 3.1. Section 20 lists what changed after the security review of 2026-11-09.

**Name.** "Vault" is taken twice: `src/feeders/token-vault.ts` (feeder refresh tokens the service decrypts
itself) and the glossary entry "Tresor / vault: second copy of every identity" (`docs/glossary.md:223`).
This document therefore says **sealed entry** (German: *versiegelter Eintrag*), **sealed store** for the
whole, **key holder** (*Schlüsselhalter*), **signer** (*Unterzeichner*), **operation** (*Vorgang*) and
**release** (*Entsiegelung*). Code would live in `src/sealed/`; nothing is called vault. Relation to the
token vault: section 1, last row.

**"Seal" is taken too.** A redaction tombstone is *sealed*: the `redaction_seal` row closes it, "a tombstone
is unsealed only while its own `INSERT` statement runs" (`docs/redaction.md` §1; table and triggers
`redaction_seal`, `redaction_seal_no_update`, `redaction_seal_no_delete`; `src/db/migrations/scope/0008-feeders.ts:309`;
glossary "Grabstein … sealed by `redaction_seal`", `docs/glossary.md:209`). Deleting a sealed entry even
writes such a tombstone (section 10), so both meanings meet in one operation. This draft keeps the term
**sealed entry** and the reference `groundnote:sealed/<scope>/<sid>` (other planning already relies on it,
and a URI namespace cannot be confused with a table), and separates the two by identifier rule: every
identifier of the new feature begins with `sealed` (`sealed_*` tables, `sealed_*` MCP tools, rights
`sealed-write` and `sealed-release`, `sealed-verify`, doctor checks `sealed-*`); the bare words `seal`,
`unsealed` and `redaction_seal` stay reserved for the tombstone; in prose "tombstone seal" versus "sealed
entry". The glossary gains both lines. Decision O13.

## 1. Today

| What | State | Evidence |
|---|---|---|
| Credentials in a proposal | refused before anything is stored (`422 secret-detected`), one content-free `secret_finding` row | `src/decision/policy/secrets.ts:124` (`findSecrets`), `docs/approval-modes.md` §5.2 |
| Personal data | a sensitive **class**, not refused: `pd-email`, `pd-phone`, `pd-kw` (`geburtsdatum`, `date of birth`, …); no detector for tax IDs, insurance or ID card numbers, and `findSecrets` does not match them either | `docs/approval-modes.md` §5.3 (row `personal-data`), `src/decision/policy/ruleset.ts:253-255` |
| Source text | stored as received in `source_segment` and `source_attachment` | `src/db/migrations/scope/0001-init.ts:44`, `:52` |
| Copies and hashes of a source | `fulltext_sha256` over the unmasked text, stored in `source`, `source_version` and `source_lane`; `excerpt` is the whole text, `title` is raw; `source_lane.request_json` is the whole request; the Notion connector hashes raw segments (`content_sha`) | `src/domain/sources.ts:52-55`, `:81`, `:86-87`, `:116`, `:120-121`, `:148`, `src/db/migrations/scope/0008-feeders.ts:249-253`, `src/connectors/notion/connector.ts:313`, `src/connectors/runtime/ingest.ts:166` |
| Repeats | the connector skips a page whose `content_sha` is unchanged; a source write with unchanged text makes no new version | `src/connectors/runtime/ingest.ts:145`, `src/domain/sources.ts:201` |
| Entity data | `entity_version` holds type, name and aliases; there is no place for profile fields | `src/db/migrations/scope/0002-graph.ts:46-60` |
| External judge (JEV) | JEV is the external reranker and judge (TypeSafe AI, USA): search stage c and the quote support of the extraction send text there | `docs/search/stages-b-c.md` (top), `src/extraction/support.ts:10`, `docs/security/threat-model.md` B10 |
| Secrets and JEV | passages whose text holds a secret stay in stages a and b and are never sent to stage c (D406) | `src/search/search.ts:438-456`, commit `48376d6` |
| Search query | the query text (or its terms) goes unchecked to JEV, and the terms go into `search_log` | `src/search/rerank/stage-c.ts:223-235`, `:277-281`, `src/search/rerank/jev-client.ts:148`, `:340`, `src/search/search.ts:793` |
| Redaction | removes the content of a whole target (`rule/<id>`, `source/<id>`, `entity/<id>`, `link/<id>`), all versions; one trigger exemption on history; only a person with `redact` on the approval channel | `docs/redaction.md` §0 (decisions 1–3), §1, `docs/architecture.md` §1 invariant 1 |
| Backup and export keys | one age X25519 key per scope; **the service holds the identities** (`GROUNDNOTE_KEY_DIR`) and decrypts its own copies | `src/keys/directory.ts`, `src/keys/age.ts`, `docs/redaction.md` §9 |
| Data at rest | volume encryption mandatory, SQLCipher rejected; application-level field encryption named "only for erasure" because it breaks FTS | `docs/security/data-at-rest.md` (options table) |
| Export | allowlist `EXPORTED_TABLES`, deny list `NOT_EXPORTED_TABLES`; `history.jsonl` writes every row of every exported table as stored | `src/export/export.ts:14`, `:26`, `:144-156` |
| DMS text | Groundnote takes the OCR text of a Paperless-ngx document over as attachment text when a sender names `paperless:<id>` | `src/attachments/paperless.ts:6-11` |
| Rights | `read`, `propose`, `decide`, `redact`, `extract`, `handoff`; channel maxima (`CHANNEL_MAX_RIGHTS`): `mcp` read+propose, `api` read+propose+extract+handoff, `approval` read+decide+redact | `src/auth/scope-check.ts:14-38`, `:86-90`, `docs/architecture.md` §5.1 |
| Threat model | "A malicious operator with root on the host" is **out of scope** | `docs/security/threat-model.md` "Out of scope" |
| Token vault | feeder refresh tokens, age-encrypted to the **instance key the service holds**; service-readable by design | `src/feeders/token-vault.ts:6-11`, `:45-50` |

Consequences: (a) a tax ID or a date of birth in a mail is stored as received (text, title, excerpt, request copy, and a
brute-forceable hash over the text), indexed, embedded, sent to the extractor and, in a passage, quote window or search query, possibly to JEV and into `search_log`;
(b) everything Groundnote encrypts today the host can decrypt. The token vault and the scope keys protect
data **leaving** the host; sealed entries protect data **from** the host. The token vault stays as it is:
a feeder must renew its token unattended, which a sealed entry by definition cannot do.

## 2. Scope of the proposal

In: sealed entries per scope bound to a subject; values and documents; operations and releases; key
holders, signers and tiers; audit; reference contract; MCP and HTTP; maintenance; sealing at intake, the
detection chain and the retroactive pass; the generic DMS contract; the generic profile model; setup
guidance. Out: the operator's own profile database (planned elsewhere; this document fixes only the
contract it uses), the operator-specific DMS migration plan, and any change to the token vault or the
scope keys.

## 3. Threat model

Extends `docs/security/threat-model.md`. New assets, boundaries and attackers; existing rows keep their
meaning.

**Assets.** S-values and S-documents (plaintext of sealed entries); holder private keys; signer keys; the
recovery key; the pinned recipient sets; the release audit (who saw what for which operation).

**New boundaries.**

```
 caller (MCP / API, right sealed-release) ──▶ [B11 release request inside a signed operation]
 signer (person, Touch ID) ──▶ [B14 signatures over operations and recipient sets, verified by holders]
 always-on / interactive holder ──▶ [B12 key-holder channel, holder dials out] ◀── ciphertext + request
 holder ──▶ [B15 sink: endpoint pinned on the holder, or the holder's screen] (plaintext bypasses the host)
 document archive (DMS) ◀────────▶ [B13 DMS adapter: fetch original, write stub, scrub]
```

**What each position sees.**

| Position | Sees | Does not see |
|---|---|---|
| Copy of the disk, a backup, an export | metadata (section 6.2), ciphertext (not in the default export, 10), release audit; **plus every value stored before the feature or before its scope's retroactive pass, until that data is scrubbed and the backups holding it have expired** (11.4) | values sealed at intake |
| Root on the **running** host, passive | the same; values **arriving at intake** while root is present (the incoming mail is on the host before it is sealed); plaintext released into the sink `caller` (process memory, at most `delivery_ttl_s`) | values released into the sinks `endpoint` or `display`; any holder or signer key |
| Root on the running host, active | can file release requests that claim an allowed requester **inside an operation a person signed**, bounded by its refs, sinks, count and expiry; can draft operations and recipient sets | cannot sign an operation, a recipient set or a manifest (no agent forwarding to the host, and a new epoch needs the interactive holder's on-screen confirmation, 3.1), cannot add a recipient, cannot trigger a re-seal, cannot change what the interactive holder shows before Touch ID (the signed operation in the holder's own window; the system prompt text is the plugin's, S2b) |
| Always-on holder machine taken over | every `standard` entry it is a recipient of, given the ciphertext | `strict` entries (not a recipient) |
| Interactive holder stolen, locked | nothing (Secure Enclave key, Touch ID / passcode) | — |
| Agent with `sealed-release` | per release inside an operation: in the sink `caller` the value, otherwise only `{delivered}` | standing access, lists of values, entries outside the operation's refs |

**Attackers and controls.**

| # | Attacker | Control | Remains |
|---|---|---|---|
| A8 | Reads disk, backup, bucket or export | The whole incoming request is masked before the first write and before any hash (11.1); ciphertext only; no hash or HMAC of any value is stored (low entropy: an 11-digit tax ID is brute-forced in hours from a hash); values padded to 256-byte buckets, documents to 64 KiB | count, kinds, subjects, times; data from before the retroactive pass until scrub and backup expiry |
| A9 | Root on the running host (in scope, O4 decided, 3.1) | No holder or signer key on the host. A release needs an operation signed by a pinned signer; holders verify signature, refs, count and expiry themselves, cap per entry and day, journal before decryption, refuse a known release id; preferred sinks bypass the host; `strict` entries are cryptographically out of the always-on holder's reach | values at intake while present; values released into `caller` within open operations; requests in the name of an allowed requester inside an open operation |
| A10 | Clone of the host (snapshot, rescue boot) that answers as the host | The holder authenticates the host by a pinned key, which a clone carries along; therefore also: releases only inside signed operations, an optional out-of-band **pre-release check** on the holder (for example a cloud provider API: no rescue boot, no new image, no new server since the last release), caps, stop until reset on any finding, events (5.7) | what open operations allow before the operator reacts |
| A11 | Host serves the wrong ciphertext ("release s0003", but sends the blob of s0009) | The plaintext is an envelope naming scope, id, version, kind and subject; the holder compares it with the request and the operation and refuses and alarms on a mismatch (4.5) | — |
| A12 | Prompt injection makes an agent request a release and pass the value on | Only inside a signed operation with explicit refs; sinks `endpoint` and `display` keep the value out of the model; `caller` only where the operation lists it; the answer marks the value `do-not-store`; a proposal containing a sealed kind is refused (12) | what the agent does with a value released into `caller` (B7 stays the client's boundary) |
| A13 | Detection misses a value (false negative) or seals a harmless number (false positive) | Detectors at intake with checksums; independent cross-check; a false positive is restorable by a person (11.3) | values without a detector (free-form IDs) stay plain until a person seals them |
| A14 | DMS keeps copies (OCR text, archive version, thumbnails, trash, its own backups) | The DMS adapter scrubs all known copies and reports each; scrub only after the sealed copy is fully verified | the DMS's own backups until their retention ends |
| A15 | Root registers its own key holder, or swaps a recipient, to receive future seals and re-seals | Recipient sets are signed by a pinned signer and pinned on every holder and in the CLI; whoever encrypts off the host uses only the pinned set; holders check every blob's stanzas against it; re-seal runs only on a newly signed epoch (4.6, 5.8) | blobs sealed **on** the host while root is present (root sees those values at intake anyway) |
| A16 | Host forges what a person approves (operation text, Touch ID prompt) | The signer renders the operation from the bytes it signs; the interactive holder shows the signed operation in its own window before the Touch ID prompt (with `age-plugin-se` the prompt text itself is the plugin's, S2b); only the requester is host-asserted and labelled so (5.6); the signer key is separate from the login key and never forwarded (3.1); the holder identity file is readable only by a dedicated holder user, and `age` and the plugin are called by absolute path, so another process of the laptop's user cannot trigger the same generic prompt (tested in S2b) | a person signing an operation without reading it; a person confirming a generic Touch ID prompt that a process of the holder user triggered |
| A18 | A forged document makes autonomous sealing hide a genuine one (a letter with a deadline carrying a valid-looking MRZ line or ID number is sealed and leaves the DMS) | Sealing **moves, never deletes**: the full original lives in the blob, the stub keeps the original's DMS id, correspondent, document type, date and page count and stays findable; autonomous document sealing needs, besides D and V, a **metadata plausibility check** (the DMS type is one the kind allows, the page count is within the kind's range, the correspondent is not of a class the operator marks as never sealed, such as courts and authorities), otherwise the candidate is held for a person; every autonomously sealed document appears in the **weekly document list**, built by the holder from the envelope's `dms` fields (4.5), recorded when it fully verifies each blob (10, so nothing is decrypted again weekly), not from host data, shown in the holder's window (only counts go to the notifier), with correspondent omitted for kinds whose correspondent reveals special-category data; `restore` of a document goes from the holder straight to the DMS (sink `endpoint`, 5.5, 13), never through the host (11.3) | a forged document that passes the plausibility check stays sealed until a person reads the list; its stub still shows date and page count; the `dms` fields are written into the envelope by the host at intake, so a root present then can falsify them (3.1 item 4). The list is shown by the interactive holder for both chains; for `standard` blobs the always-on holder records the fields at its full verification and passes them, signed, to the interactive holder |
| A19 | The extraction provider (subscription or API) sees what a document says | Documents are not held back (operator decision 2026-11-10); every detector hit in text (checksummed numbers, dates next to keywords, MRZ lines) is replaced at intake before any text model sees it (11.1) | everything else in the text (name, address, other content); and an **image** cannot be masked: where the operator's DMS classifier or extraction takes the scan as an image, the model sees MRZ and numbers too (carried with the decision) |
| A17 | Root uses intake as an equality oracle: it feeds guesses of a value as a repeated source and watches whether a new version appears (a date of birth is about 36,500 guesses) | Nothing compares a new value with a stored one: a hit in a masked-identical repeat only creates one candidate per source for a person, keeps no value, and looks the same to the host for an equal and a changed value; a new source version always seals new `pending` versions (11.1; the comparing alternative is O18) | — |

**Residual risks to accept explicitly**: A9 and A10 within open operations (the price of automatic
releases), A12 for the sink `caller`, A14 for DMS backups, A15 for values sealed on a host root controls,
plaintext from before the retroactive pass until scrub plus backup retention, **root reading values at
intake while it is present**, including a root gained without a PAM login that fires no push (3.1 items 1
and 4, carried by decision), **A18** for a forged document that passes the plausibility check, and
**A19**: sensitive documents go to extraction like every other source, with every detector hit in text
masked and images unmasked where an image path exists (an operator decision: no approval brake before
extraction). The security review
should test A9–A11 and A15–A17 against sections 4.6, 5.4 and 5.6.

### 3.1 Active root: the answer to O4 (operator decision 2026-11-10)

Root on a running host is **in scope** for sealed entries. Cryptography keeps stored values and every
holder and signer key away from root (3, 4.6, 5.6); against a root that acts while it is present the
answer is to make root rare, loud, checked and short of plaintext. Five measures, each with its check:

1. **Root and SSH only with a Secure Enclave key and Touch ID, and a push on every root session.** The
   host accepts SSH only by key (`PasswordAuthentication no`, `KbdInteractiveAuthentication no`,
   `PermitRootLogin prohibit-password`, root-owned `authorized_keys` with no other user able to write it),
   and the only keys enrolled for root and for the admin account are Secretive keys on the operator's
   laptop (Touch ID per use). A server cannot tell a Secure Enclave key from a software key, so this is an
   enrollment rule the operator keeps: the setup guide (15) lists the fingerprints, and the integrity check
   (2.) compares `authorized_keys` with that list. Key holders have **no account on the host**: they dial
   out over the HTTPS channel of O3, so no holder login is a root path. **No agent forwarding to the
   host.** Secretive serves every key through one agent socket, and its Touch ID prompt names only the key,
   never what is signed or whether the request came through a forwarded socket; a forwarded agent would
   let root have any bytes signed, an epoch with its own recipient included. Therefore: the operator's SSH
   client sets `ForwardAgent no` for the host (the setup guide writes it, doctor on the laptop checks
   `ssh -G <host>`), sshd has `DisableForwarding yes` and the manifest (2.) covers it (root can change sshd,
   not the laptop's client config). The signer key is a separate Secretive key named for its role, so an
   unexpected prompt "Groundnote signer" during a plain login stands out. And a **new epoch is pinned only
   after the interactive holder showed it in its own window** (old and new recipient fingerprints) and the
   person confirmed there; the always-on holder pins it only with that confirmation, signed by the
   interactive holder (4.6). A signature obtained by a trick alone does not move any recipient set.
   **Every PAM session that becomes root** (SSH as root, privilege escalation through `sudo` or `su`, a
   console login) fires a push from a PAM session hook (`pam_exec` in `sshd`, `sudo`, `su` and `login`,
   before the shell starts) to the operator's notifier: a check of its own at a dead-man service of the
   kind Groundnote already pings for backups (`backup.deadman_url`, `src/config/file.ts:67`,
   `docs/backup.md`; today Groundnote sends only the success ping, `src/ops/cli-backup-run.ts:134`), called
   on its **"fail"** endpoint, which alerts at once, and optionally a messenger gateway. The hook is
   `optional` with a five-second timeout, so an unreachable notifier cannot lock the operator out; a failed
   push is spooled and retried and counts as a finding. The payload is host, account, source address, key
   fingerprint and time in UTC, never a command. Root could remove the hook **after** the push has gone out.
   **Limit, stated plainly:** the push covers PAM logins only. Root gained through a service exploit, a
   container escape or membership in the `docker` group has no PAM session and fires no push, and the counts
   in any digest come from the host itself. The design shrinks those paths (Groundnote and the DMS run as
   non-root containers, no container gets the Docker socket, the admin account is not in the `docker` group,
   `sudo` has no `NOPASSWD` rule; the manifest of 2.
   covers each), and a silent exploit root stays a carried residual risk (item 4).
2. **Integrity check of image, configuration and holder pins, with an alarm on any deviation.** A
   **manifest signed by a signer** (4.3, namespace `groundnote-sealed-manifest`, schema `SealedManifest` in
   PR 4) names the expected values: the digest of the running Groundnote image (taken from the release build,
   not from the host) and its start parameters, the key fingerprints of root and admin `authorized_keys` in
   plain text, the epoch fingerprints (4.6), and hashes of `groundnote.json`, `sshd_config`, the PAM files,
   sudoers and polkit rules, the systemd units of Groundnote and its backup, the members of the `docker`
   group, the Docker socket's owner and mode, and the list of setuid files. The signer tool shows the plain
   values before Touch ID. The always-on holder checks it hourly and before each of its releases; the
   interactive holder before each of its releases (it may sleep in between). The host reports the current values through the holder channel, the holder compares
   them with the signed manifest **and** compares the epoch fingerprints with its own pins; the provider
   API check of 5.3 runs alongside (rescue system, console, rebuild, snapshot, new image). Any deviation, an
   unclear answer or a missing report means: no release, stop until a person resets it, event (5.7). Honest
   limit: an active root can make the host report the expected values, so this check catches drift, a
   careless intruder and every change made through the provider; the provider API and the holder pins are
   the parts root cannot answer for, the root-session push only for roots that log in through PAM (item 1). A changed manifest needs a new signature, so a
   legitimate update is one Touch ID on the laptop.
3. **Releases preferably into sinks outside the server.** `endpoint` and `display` are the default of every
   operation (5.5); `caller` is the exception the signing person sees. Its plaintext is in the host's memory
   for at most `delivery_ttl_s`, **30 seconds by default** (maximum 120): a caller that waits for its answer
   gets it in the same request, and one later fetch is only for a caller whose connection dropped; 30 s
   covers a reconnect, and every further second only lengthens the window in which a present root reads the
   value from memory.
4. **Carried residual risk, named as such: root sees values at intake while it is present.** A mail or
   document arrives on the host before intake seals its values (11.1), and root on the host can read it
   there; values released into `caller` within open operations are readable in memory for at most 30 s; and
   a root gained without a PAM login (service exploit, container escape) is silent, so it can read these as
   long as it stays undetected. Nothing in this design changes that, and it is accepted explicitly (A9). What
   root cannot get: values stored before it arrived, `endpoint` and `display` releases, `strict` entries
   (a `restore` included, 11.3: the holder shows the decrypted content before it releases anything back),
   any key.
5. **Later option: an encrypted VM (AMD SEV-SNP or Intel TDX).** Memory encryption with remote attestation
   would let the holders check, before a release, that the host runs the measured image, and would close
   most of 4. for a root of the hypervisor's operator, not for a root inside the VM. Not part of this design;
   a **check task**: whether the operator's provider offers SEV-SNP or TDX guests (a search of the provider's
   documentation on 2026-11-10 found no such offer for one large German provider's cloud servers; a
   dedicated server with a SEV-SNP-capable CPU running its own hypervisor is the alternative to examine), at
   what cost, and whether attestation reports can be checked by a holder. Recorded as O19.

## 4. Cryptography

### 4.1 Envelope: one age file per entry version

Every version of a sealed entry is **one age file** (`age-encryption.org/v1`, the format the repo already
uses through `age-encryption` 0.3.1, `src/keys/age.ts`). age is envelope encryption by construction:

- a random 16-byte **file key** per file is the per-entry-version DEK; the payload is ChaCha20-Poly1305 in
  64 KiB chunks under a key derived from it with HKDF-SHA256 and a nonce;
- the header holds one **stanza per recipient**, each wrapping the file key to one key holder; the header
  is authenticated with an HMAC under the file key.

So "wrapping per key holder" is the recipient list, and there is no own composition of primitives. Reasons
against alternatives: libsodium sealed boxes have no multi-recipient format (rejected in
`docs/redaction.md` §9 for the same reason); a DEK table plus own AES-GCM would duplicate what age does,
with nonce handling of our own; SQLCipher encrypts the whole file with a key on the host and protects
nothing against A9.

**Recovery with standard tools.** A recovery key holder decrypts any blob with `age -d -i <identity>` on
an offline machine, without Groundnote. That is the main reason for age.

### 4.2 Recipients per holder kind

| Holder | Key | Recipient type | Why |
|---|---|---|---|
| Always-on holder | a Secure Enclave P-256 key **without** user presence and with protection class "after first unlock" (non-exportable), made by a small key generator of our own and used through the stock `age-plugin-se` (spike S3, below); fallback: X25519 identity file `0600` under full-disk encryption | `age1tag1…` or `age1…` | must work unattended; a copied file is the weakness of the fallback |
| Interactive holder | a dedicated Secure Enclave P-256 **key-agreement** key with access control "biometry, current set", preferably made and used by the existing `age-plugin-se` (`--access-control=current-biometry --recipient-type=tag`, spike S2b); an own companion only if S2b fails | `age1tag1…` (stanza `p256tag`) | the Secure Enclave knows only NIST P-256; X25519 cannot live there |
| Recovery | X25519 identity generated offline, printed | `age1…` | printable (`AGE-SECRET-KEY-1…`), readable by every age implementation |

**Verified in this repo (2026-11-09):** the pinned `age-encryption` 0.3.1 encrypts to `age1tag1…`
recipients: `TagRecipient` takes a 33-byte compressed P-256 point, encapsulates with HPKE DHKEM(P-256,
HKDF-SHA256) and writes a `p256tag` stanza whose first argument is a 4-byte tag computed from the
encapsulated key and a hash of the recipient (`node_modules/.pnpm/age-encryption@0.3.1/node_modules/age-encryption/dist/recipients.js:225-249`;
`Encrypter.addRecipient` names the type, `dist/index.d.ts:112-116`). Encryption therefore needs no plugin
and no native code on the host, and anyone holding the public recipient can check which `p256tag` stanza
belongs to it (used in 4.6).

**Verified on 2026-11-10 (spike S2b interop, S3; `spikes/sealed-crypto/RESULTS.md`):** typage encrypts to an
`age-plugin-se` `tag` recipient and `age -d` with the plugin decrypts, also with a second X25519 recipient in
the file. `age-plugin-se` 0.2.1 creates every key with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, so on
the Mac mini with its screen locked `keygen --access-control=none` fails with `errSecInteractionNotAllowed`
(-25308), over SSH and in the login session alike. The same key made with
`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and no user presence works on the locked Mini, and the
stock plugin decrypts with it once the identity is written in the plugin's encoding (Bech32
`AGE-PLUGIN-SE-1…` over the key's `dataRepresentation`); a copy of that identity file on another Mac matches
nothing. The always-on holder therefore needs **no own decryption code**, only a key generator of about 60
lines (or an upstream option in the plugin). Open: the reboot test (the key needs the user's first unlock
after boot) and the Touch ID half of S2b and S5.

**Not verified, spike S1:** that the decapsulation of such a stanza can run with the shared secret from a
CryptoKit `SecureEnclave.P256.KeyAgreement.PrivateKey` (Apple documents this key type; the HPKE key
schedule after the raw ECDH secret then runs in software on the holder). Expected to work, to be proven
with a round trip typage → `age-plugin-se` identity (S2b) → plaintext; a CryptoKit round trip only if S2b fails.

**Secretive.** Secretive keys are Secure Enclave P-256 keys, non-exportable, reachable by other programs
only through the SSH agent protocol, which offers signing and no key agreement. ECDSA signatures from the
Secure Enclave are randomized, so no stable key can be derived from a signature either. **Expected result
of spike S2: Secretive cannot unwrap.** Secretive fits the **signer** role exactly (4.3); the interactive
holder needs a separate key-agreement key.

**An existing tool before an own app (spike S2b).** `age-plugin-se` (MIT, Swift, Homebrew
`age-plugin-se`, v0.2.1 of 2025-12-27; read from its README on 2026-11-10, not run yet) generates Secure
Enclave keys for age with the access controls `none`, `passcode`, `any-biometry`,
`any-biometry-and-passcode`, `any-biometry-or-passcode`, `current-biometry` and
`current-biometry-and-passcode`, and since v0.2.0 emits **`tag` recipients** (`age1tag1…`) that age ≥ 1.3
encrypts to natively, without the plugin; the same release adds post-quantum keys (`--pq`, always of the
tag type; input to O9). If typage's `TagRecipient` and this plugin agree on the stanza (S2b, which replaces
the separate interop question S4), the interactive holder needs **no own Secure Enclave code**: holder
logic (operation check, journal, caps, sinks) stays in the Groundnote holder process, which hands the
blob to `age -d -i <identity>` with the plugin, and the system shows the Touch ID prompt. The same plugin
decrypts for the always-on holder, with a key made "after first unlock" by our own generator (S3, above). What the plugin does
not give: a Touch ID prompt that shows the operation (its prompt is the plugin's own text), and possibly
one prompt per file instead of one per batch (S5). The binding of what a person approves to the operation
then rests on the **signer** step (Secretive signs the operation rendered from the signed bytes, 4.3, S8),
and the holder shows the operation in its own window before it calls the plugin; A16 is worded
accordingly. Only if S2b fails (stanza mismatch, no usable access control, unusable prompt flow) does PR 6
build a small own companion with CryptoKit.

**Post-quantum.** Tax and pension numbers live for decades, so "harvest now, decrypt later" matters more
here than for backups. typage offers hybrid ML-KEM recipients (`age1pq1…`, `age1tagpq1…`); the Secure
Enclave does no ML-KEM, and whether age allows mixing hybrid and classical recipients in one file is
unchecked. Start classical, decide in O9.

### 4.3 Signers

A **signer** is a person's signing key. It signs the epochs of both chains (4.6), operations (5.4), `confirm`, manual `seal`, `dismiss` (11.3)
and the integrity manifest (3.1, namespace `groundnote-sealed-manifest`); it is a Secretive key of its own,
never the SSH login key and never reachable through a forwarded agent (3.1); holders and the
CLI verify against pinned signer keys. Format: SSH signatures (`ssh-keygen -Y sign`, namespaces
`groundnote-sealed-set`, `groundnote-sealed-op` and `groundnote-sealed-manifest`), so a Secretive key with Touch ID serves (or, should S2b fail, the companion's
own Secure Enclave signing key), and verification needs only `ssh-keygen -Y verify` with an
`allowed_signers` file. Signers are named only in the **strict chain** of each scope (4.6), at least two:
the interactive one and an **offline recovery signer** (an ed25519 key printed with the recovery identity), so losing the laptop does
not lose the trust root. The signing tool renders what it signs from the bytes it signs, never from text
the host supplies (A16; spike S8).

### 4.4 Where encryption happens

- **On the host** (sealing at intake, DMS migration, API create): the plaintext is on the host anyway (it is
  in the incoming source or the request). The service encrypts to the current **signed** chain of the blob's
  tier (5.1) and drops its buffers. The file key exists only during that call. Node cannot `mlock` or reliably
  zero memory; the honest statement is "never written, never logged, not kept", not "never in RAM".
  A blob sealed on the host is as safe as the host was at that moment (A15).
- **Before the host** (preferred for new manual entries, for example an ID scan from the operator's
  machine): `groundnote sealed create --file …` encrypts locally to the chain **pinned in the CLI**
  (it accepts a newer set from the host only with a valid signature chain from its pinned epoch) and
  uploads the ciphertext.
- **On a holder** (re-seal, 5.8): to the chain pinned on that holder.

### 4.5 The plaintext envelope

```ts
// Inside the age payload; never outside it.
const SealedEnvelope = z.object({
  v: z.literal(1),
  scope: ScopeName,
  sid: Sid,                       // "s0007"
  version: z.number().int().min(1),
  kind: SealedKind,
  subject: Subject,               // section 6.2
  form: z.enum(["value", "document"]),
  value: z.string().max(512).optional(),          // form value
  media_type: z.string().max(100).optional(),     // form document
  content_b64: z.string().optional(),             // form document, ≤ sealed.max_document_bytes
  dms: z.object({                                 // form document from a DMS: what the weekly list shows (A18)
    correspondent: z.string().max(200).nullable(),// null for kinds whose correspondent reveals special-category data
    created: IsoDate.nullable(),
    page_count: z.number().int().positive(),
    channel: z.string().max(50).nullable(),       // scanner, mail import, upload
  }).strict().optional(),
}).strict();
```

age has no associated data; the envelope binds the blob to its metadata instead. A holder refuses a
decrypted envelope whose `scope`, `sid`, `version`, `kind` or `subject` differ from the request (A11).

### 4.6 Signed and pinned recipient sets

The recipient list of a scope is not a host fact. It is a statement signed by a signer and pinned on every
holder and in the CLI:

```ts
const Recipient = z.object({
  holder: HolderId,
  kind: z.enum(["always-on", "interactive", "recovery"]),
  recipient: z.string(),                            // age1… or age1tag1…
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/),  // SHA-256 of the recipient, shown to the person
}).strict();

const ChainHead = {
  v: z.literal(1),
  scope: ScopeName,
  epoch: z.number().int().min(1),                   // +1 per change within the chain; holders accept exactly previous + 1
  recipients: z.array(Recipient).min(2),
  created_at: IsoInstant,
};

// One chain per (scope, tier), section 5.1.
const RecipientSet = z.discriminatedUnion("tier", [
  z.object({                                        // every scope has it: the scope's trust root
    ...ChainHead,
    tier: z.literal("strict"),
    signers: z.array(SshPublicKey).min(2),          // sign epochs of both chains, operations, confirm, seal
    kind_floors: z.partialRecord(SealedKind, z.literal("strict")), // kinds never allowed on the standard chain
  }).strict(),
  z.object({                                        // only scopes of tier standard
    ...ChainHead,
    tier: z.literal("standard"),                    // .strict() refuses signers and kind_floors here
  }).strict(),
]);
// + detached SSH signature (namespace groundnote-sealed-set) by a signer of the strict chain's current epoch
//   (for the strict chain itself: of its previous epoch)
```

Rules: `standard` holds at least one always-on, one interactive and one recovery recipient; `strict` holds
no always-on recipient. Every scope has a `strict` chain; a scope whose tier is `standard` also has a
`standard` chain; the two count their epochs separately (5.1). **Epoch 1** is pinned on each holder by a local command at setup, the operator
comparing fingerprints on the holder's own screen (trust on first use, by a person, per holder). Every
later epoch (enroll, revoke, rotate, tier change, recovery) is drafted by the host, shown by the signing
tool with each **new** fingerprint highlighted, and signed with Touch ID; holders accept it only with a
valid signature by a signer of the previous epoch. A holder the host registers is inert until a signed
epoch names it.

**Confirmation on the holder before pinning (3.1).** A valid signature alone does not move a recipient
set, because a signature can be obtained by a trick (a forwarded agent, a generic Touch ID prompt). The
interactive holder shows the old and new fingerprints in its own window; only after the person confirms
there does it pin the epoch and sign a confirmation with its holder key, and the always-on holder pins only
with that confirmation. **One exception, recovery:** an epoch signed by the **offline recovery signer**
(4.3), in the recovery ceremony on an offline machine (5.8), is pinned without it, because the recovery
signer is never online and cannot be reached through any agent; in that ceremony the new interactive
holder, once enrolled, shows the epoch and confirms it for the record. An epoch signed only by the online
signer that removes the interactive holder is refused; removing it needs the recovery signer.

**One trust root per scope: the strict chain.** `signers` and `kind_floors` appear only in the `strict`
chain, which every scope has and which never involves the always-on holder. Every signature of the scope
(the next epoch of either chain, an operation, a `confirm`, a manual `seal`) verifies against the signers
of the strict chain's current epoch; a `standard` epoch carries no signers of its own. Two signer lists
would be two trust roots that can drift apart, and the strict chain is the one a taken-over always-on
holder cannot influence. Holders apply `kind_floors` themselves: a `standard` blob whose envelope names a
floored kind is refused and raises the alarm; the host's `min_tier` config is not trusted.

**Every blob is checked against the set** of the chain and epoch it names (`sealed_blob.tier`,
`sealed_blob.epoch`), structurally by any
holder: the number of stanzas equals the number of recipients; the count of `X25519` and `p256tag`
stanzas matches; each `p256tag` tag matches a pinned Secure Enclave recipient (computable from the public
key, 4.2); the checking holder's own stanza unwraps. X25519 stanzas of others are anonymous: the recovery
stanzas are **counted** at every `sealed-verify`, and proven by the recovery drill (5.8). An extra or
missing stanza is an alarm and the blob stays unverified. Because every party that encrypts off the host
uses its own pinned set, a recipient swapped by the host can only enter blobs the host sealed itself.

## 5. Key holders, tiers, operations and release

### 5.1 Tiers per scope

| Tier | Recipients of every blob | Release |
|---|---|---|
| `standard` | always-on holder(s) + interactive holder(s) + recovery | the always-on holder automatically **inside a signed operation**; an interactive holder with Touch ID |
| `strict` | interactive holder(s) + recovery | only an interactive holder, Touch ID per release, also inside an operation |

The tier is a property of the signed recipient set, so it is enforced by cryptography, not by policy.
**Two chains per scope (decision on review finding R1).** One set per scope could not honour a per-kind
floor: a `standard` scope that holds an ID scan would have to encrypt it to the always-on holder. Every
scope therefore keeps a `strict` chain, and a `standard` scope a `standard` chain beside it, each with its
own epochs; a blob is encrypted to the chain `max(scope tier, kind min_tier)` and records it
(`sealed_blob.tier`, `epoch`). Rejecting document kinds in `standard` scopes was the alternative; it would
force a person's ID scan into another scope than the person's entity, and entities and links never cross
a scope (`docs/agents.md` §1). Documents default to `strict` (O5). "Always-on only" later is a set without
interactive recipients; signers are still needed for operations (O16), and the measurements of 7.3 inform
that choice. `groundnote.json` names the tier and the detection level per scope and `min_tier` per kind; doctor
checks `sealed-recipients` **per chain** and fails when the config and the current signed chain disagree,
or when a `min_tier` differs from the strict chain's signed `kind_floors`, which holders enforce (4.6).

```jsonc
"sealed": {
  "max_document_bytes": 20971520,
  "kinds": {
    "tax-id":               { "form": "value",    "detector": "tax-id-de" },
    "pension-insurance-no": { "form": "value",    "detector": "pension-no-de" },
    "id-card-no":           { "form": "value",    "detector": "id-card-no-de", "valid_until": true },
    "date-of-birth":        { "form": "value",    "detector": "dob" },
    "id-card-scan":         { "form": "document", "detector": "mrz", "min_tier": "strict", "valid_until": true },
    "canary":               { "form": "value",    "detector": null }
  },
  "purposes": {
    "tax-filing":        { "basis": "art-6-1-c" },
    "payroll":           { "basis": "art-6-1-c" },
    "social-insurance":  { "basis": "art-6-1-c" },
    "identity-check":    { "basis": "art-6-1-f" },
    "authority-request": { "basis": "art-6-1-c" },
    "contract":          { "basis": "art-6-1-b" },
    "household":         { "basis": "art-2-2-c", "scopes": ["private"] },
    "restore":           { "basis": "art-6-1-f" }
  },
  "release": { "auto_wait_s": 20, "interactive_ttl_s": 900, "delivery_ttl_s": 30, "operation_max_days": 30 },
  "scrub_pending_max_days": 14,
  "dms": { "stub_marker": "sealed-stub", "hint_marker": "sealed-check" },
  "scopes": { "acme": { "tier": "standard", "detection": "partial" } }
}
```

Like the approval mode (`docs/approval-modes.md` §1 M2), tiers and detection levels are set only in
`groundnote.json`; no MCP tool, route or form changes them. Caps, sink endpoints, the pre-release check and
the notifier live **on the holder**, out of the host's reach.

### 5.2 Enrollment

`groundnote keyholder enroll --id kh-home --kind always-on` prints a challenge; the holder answers with its
recipient and an auth public key, signs the challenge and decrypts a test blob encrypted to the new
recipient (proof of possession). The service records it in `key_holder` (`ops.sqlite`, through the ops
socket like scope keys, `docs/redaction.md` §9) and drafts the next epoch; nothing is encrypted to it until
a signer signs that epoch (4.6).

### 5.3 Design input: an existing unlock agent

An operator deployment already runs an unlock agent: an always-on machine unlocks the encrypted data volume
of a Groundnote host after a reboot. What it teaches, generically:

1. **The key flows only on demand, on a channel the holder opens.** The host reports its state; the holder
   decides locally and sends nothing otherwise. The account it uses on the host can run one forced command
   and nothing else, and is restricted to the holder's network address.
2. **The holder keeps its own state**: counters per boot and per day, a stop that holds until a person
   resets it, an anchor time for checks.
3. **Out-of-band checks before every send.** It asks the cloud provider's API (read-only token) whether a
   rescue system, an ISO, a console, a rebuild, an image or a new server appeared since the last send; any
   unclear answer means "do not send, report", a finding means "stop".
4. **Its threat analysis found the decisive weakness:** a clone of the host that answers with the host's
   own pinned key receives the secret at the first poll; pinning and address restrictions do not help,
   notifications only detect. Hence `strict`, and hence releases only inside operations a person signed.
5. **A headless session cannot reach the login keychain**, so an unattended holder keeps its key in a file
   or in a Secure Enclave key without user presence (spike S3).
6. **Notification by state change** to a service the operator sees on the road, one "event" per send.

Sealed entries differ in one point: the unlock agent sends a key to the host; a key holder here **never**
sends a key. It decrypts locally and delivers only the plaintext of one entry version, preferably not to
the host at all (5.5).

### 5.4 Operations

No grant, agent or service holds standing access. A release happens only inside an **operation**: a
statement a person signed (4.3), naming exactly what may be released, to whom, where to, how often and
until when.

```ts
const SealedOperation = z.object({
  v: z.literal(1),
  op: z.string().regex(/^op-[a-z0-9]{12}$/),
  scope: ScopeName,
  purpose: z.object({ code: PurposeCode, note: z.string().max(200) }), // note scanned (findSecrets + sealed detectors)
  refs: z.array(SealedRef).min(1).max(50),                    // explicit, no wildcard, versions allowed
  requesters: z.array(GrantId).min(1).max(5),                 // grants that may ask
  sinks: z.array(z.union([z.literal("display"), z.literal("caller"), z.literal("restore"), z.string().regex(/^endpoint:[a-z][a-z0-9-]{1,39}$/)])).min(1),
  max_releases: z.number().int().min(1).max(50),
  not_after: IsoInstant,                                      // ≤ operation_max_days
  created_at: IsoInstant,
}).strict();
// + detached SSH signature (namespace groundnote-sealed-op) by a signer of the scope's strict chain (4.6)
```

A `restore` operation names the purpose `restore`, exactly one ref and no other sink (5.5, 11.3).

**Opening one.** An agent or a person drafts it (`sealed_operation_propose`, approval page, or `groundnote
sealed op new`); the draft has no effect. A person signs it with `groundnote sealed op sign <op>` on the
machine with the signer key: the tool fetches the draft, renders scope, purpose, every ref with kind and
subject, requesters, sinks, count and expiry **from the bytes it signs**, and asks for Touch ID. The
signature goes back to the host and to the holders with the next request. Closing an operation early is a
signed `revoke` of the op id.

This keeps the always-on holder automatic and usable on the road: one signature opens a payroll run with
twelve refs for a week, after which the always-on holder releases each of them without further action,
within the operation's limits and its own caps.

### 5.5 Sinks

| Sink | Where the plaintext goes | Passes the host | Passes the model |
|---|---|---|---|
| `endpoint:<id>` (preferred for automation) | the holder posts it to an HTTPS endpoint from **its own** pinned allowlist (for example a payroll or tax tool's import, a local form filler) | no | no |
| `display` (preferred for people) | the interactive holder shows it, or copies it to the clipboard and clears it after 60 s | no | no |
| `caller` (only where the operation lists it) | back through the host to the requesting grant, once | in memory, ≤ `delivery_ttl_s` | yes, marked `do-not-store` |
| `restore` (purpose `restore` only, values only) | after the holder showed the decrypted value in its own window and the person confirmed there (11.3), to the host, which writes a corrected source version; the host accepts it only for an entry whose candidate carries a **signed** `dismiss`, and the intake allowance of 11.1 covers exactly that sid. A document is restored through `endpoint:<dms>` from the holder, never through the host | yes (values only) | no |

The caller always learns the outcome (`{delivered: true, sink, release_id}`); only `caller` carries the
value. Operations drafted by an agent default to `endpoint`/`display`; adding `caller` is visible to the
signing person (O15).

### 5.6 Release protocol

```
caller ──POST release {operation, sink, version?}──▶ host: checks, request row, wait ≤ auto_wait_s
holder ──GET /keyholder/v1/requests (long poll, signed)──▶ host: request + signed operation + blob
holder: replay check → operation check → caps → pre-release check → blob check → journal → decrypt → envelope check
holder ──▶ sink (endpoint / display)   or   holder ──POST outcome {+ plaintext if caller} (signed)──▶ host
```

1. **Host checks** (first failure answers): grant has `sealed-release` on the scope; entry exists in the
   scope (`sealed-unknown` otherwise, also for other scopes); status `active` (`pending` only to `display`
   for confirmation, 10); not locked or deleted; operation signed by a signer of the strict chain (4.6), not
   expired, not revoked, not exhausted; ref in `refs`; grant in `requesters`; sink in `sinks`; host caps
   per grant. Then a `sealed_release` row.
2. **The holder** connects outbound (O3: HTTPS long poll on a separate listener bound to a private
   interface, messages signed with the holder's auth key, host pinned). It receives release id, ref with
   version, sink, the **signed operation verbatim**, the requester **as asserted by the host**, the blob and
   its epoch.
3. **Holder checks, all of them on its own state**: the release id is not yet in its journal (a replay is
   refused); the operation's signature against the pinned signers; ref, sink and expiry against the signed
   operation; its **own** count of releases for this operation below `max_releases`; caps per entry,
   scope and day; tier (`standard` only for the always-on holder); the optional `pre_release_check`; the
   blob's stanzas against the pinned chain of its tier (4.6). Then a hash-chained journal line (release id, op, ref,
   version, sink, requester, blob hash, time in UTC) **before** decrypting; then decrypt, envelope check
   (4.5) including the kind floor (4.6), delivery to the sink.
4. **Interactive holder**: before the Touch ID prompt the holder shows, in its own window, the operation
   rendered **from the signed bytes** (scope, purpose, the ref's kind and subject, sink) plus "requested by
   `<grant>` (stated by the host)"; denial and timeout are outcomes too. With `age-plugin-se` (S2b) the
   system prompt carries the plugin's own text; with an own companion it could carry the operation (S5).
5. **Answer**: signed by the holder over release id, op, ref with version, blob hash, outcome, sink and
   decision time. The host writes the outcome row; for `caller` it keeps the plaintext in memory for the
   waiting caller or one fetch within `delivery_ttl_s`, then drops it. Never on disk, never in a log, never
   in a cache; a second fetch is `410 release-consumed`.

### 5.7 Notifications and caps

The holder sends an **event** to the operator's notifier (a webhook such as a dead-man service, as the
backup uses `backup.deadman_url`) for: the **first release of each entry to each requester**, every release
of a `strict` entry, every denial by cap or check, every stop, every signed operation and recipient set it
accepts, every re-seal run, and every reconcile mismatch (7.2). Everything else goes into a daily digest.

Caps start conservative (per entry 3 a day, per scope 20 a day, per operation its `max_releases`). After
four weeks `groundnote sealed stats --suggest-caps` proposes caps from the observed weekly 95th percentile
times two; the operator sets them on the holder. The host cannot raise a holder cap.

### 5.8 Loss, rotation, recovery

| Event | Effect | Steps |
|---|---|---|
| Always-on holder lost or replaced | `standard` releases wait for an interactive holder | enroll the new one, sign the next `standard` epoch without the old one; the interactive holder re-seals every `standard` entry (one Touch ID per batch if spike S5 allows, otherwise per entry) |
| Interactive holder lost | `strict` entries only through recovery; the laptop's signer key is gone | the **recovery signer** signs the next epoch of both chains (old interactive recipient and signer out, new ones in); **recovery ceremony** on an offline machine: `groundnote sealed recover --in <ciphertext> --identity <paper key>` decrypts and re-seals to the newly pinned epoch of each chain |
| Recovery key lost or exposed | none at once | new recovery identity and signer, signed epoch, re-seal all, destroy the old paper |
| A holder compromised (not just lost) | its recipient opens every blob it is in | as "lost", then a person shreds the superseded blobs (10); backups keep them until `backup.retention_days`, or shorter by rotating and discarding the scope backup key (`docs/backup.md` "Rotate and discard") |
| All holders, signers and the recovery key lost | entries cannot be opened | by design; metadata remains, delete them |

**Re-seal** = a holder decrypts, checks the envelope, encrypts the same envelope with a **new file key** to
the set **it has pinned** and uploads; the host stores it as a new blob generation. **Re-seal runs only
when a holder pins a newly signed epoch** of a chain, and only for the blobs of that chain; a request from the host
alone starts nothing. Each run is journaled per blob on the holder, recorded as a `sealed_reseal_run` (with the chain's tier and
epoch) on the host and reported as one event with its counts. The plaintext never passes the host.

**Recovery key.** Generated with `age-keygen` on an offline machine together with the recovery signer
(`ssh-keygen -t ed25519`), both printed (text and QR), two copies in separate physical places; only the
public parts are registered. Optional: split them with an established Shamir tool (for example 2 of 3);
Groundnote does not implement Shamir. **Recovery drill**: a canary entry (kind `canary`) per scope,
decrypted offline with the paper key at least yearly, which also proves the recovery stanza that no holder
can check (4.6); the operator records `sealed.recovery_attested_at`, and doctor fails `sealed-recovery`
after 365 days, like `at_rest.attested_at` (`docs/security/data-at-rest.md`). The ceremony reads
ciphertext from the live host or from a restored backup (scope backup key, `docs/backup.md`), so no
standing recovery export is needed.

## 6. Data model

### 6.1 Where

Tables in the **scope file** (O2): scope separation, `meta.scope`, the open check, the scope lock, copy
backups, restore and the restore probe apply unchanged (`docs/architecture.md` §4.3, `docs/backup.md`).
The alternative, a separate `sealed/<scope>.sqlite`, would need its own path through backup run, probe,
restore and doctor. New tables are append-only by trigger (invariant 1) and are classified in
`REDACTION_COLUMNS` (`src/db/redaction-columns.ts:89`) and in the export lists (`src/export/export.ts:14`,
`:26`), so the existing table-counting tests force a decision for each.

No sealed table appears in any FTS, lexical, vector or passage index, and `DERIVED_PURGES`
(`src/redaction/derived.ts:126`) gets no entry because there is nothing derived.

### 6.2 Tables (scope file, migration `00NN-sealed.ts`)

| Table | Columns | Plaintext metadata | Ciphertext |
|---|---|---|---|
| `sealed_entry` | `id` (`<scope>-s<nnnn>`), `seq`, `kind`, `form`, `subject_type`, `subject_ref`, `origin` (`person`, `agent`, `service`, `client`, `intake:<candidate>`, `dms:<adapter>:<doc>`), `created_at`, `created_by` (grant) | all | — |
| `sealed_version` | `entry_id`, `n`, `valid_until` (date), `document_date` (date), `media_type`, `size_bucket`, `created_at`, `created_by` | all | — |
| `sealed_blob` | `entry_id`, `n`, `gen`, `tier`, `epoch`, `blob` (age file), `blob_sha256`, `structure_ok`, `verified_at`, `verified_by`, `verify_kind` (`structural`, `full`) | all but `blob` | `blob` |
| `sealed_event` | `entry_id`, `kind` (`confirm`, `seal`, `lock`, `unlock`, `dismiss`), `at`, `by`, `signature` (for `confirm`, `seal` and `dismiss`, verified by the holders), `reason_code` | all | — |
| `sealed_recipient_set` | `tier`, `epoch`, `statement` (JSON, 4.6), `signature`, `signer_fingerprint`, `received_at` (the host's copy; authoritative on the holders) | all | — |
| `sealed_operation` | `op`, `statement` (JSON, 5.4), `signature` (null while drafted), `drafted_by`, `signer_fingerprint`, `signed_at`, `revoked_at` | all (note scanned) | — |
| `sealed_release` | `id`, `op`, `entry_id`, `n`, `sink`, `requester_grant`, `requested_at`, `expires_at` | all | — |
| `sealed_release_outcome` | `release_id`, `outcome` (`released`, `denied`, `expired`), `reason_code`, `holder_id`, `holder_sig`, `decided_at`, `delivered_at` | all | — |
| `sealed_reseal_run` | `id`, `tier`, `epoch`, `holder_id`, `count`, `started_at`, `ended_at` | all | — |
| `sealed_candidate` | `id`, `location` (ref + segment; character offsets only for retroactive candidates, cleared by the scrub), `kind`, `detector`, `checksum_ok`, `subject_ref`, `verdict` (V), `outcome`, `entry_id`, `state` (`recheck`, `held`, `final`, `dismissed`, `masked`, `scrub-pending`, `scrubbed`), `state_since` | all, **no value** | — |

`sealed_candidate` is not exported (`NOT_EXPORTED_TABLES`), and its `location` is readable only on the
approval channel: with the detector id it narrows where a value stood, which matters as long as old data
still carries hashes over raw text (11.4).

`ops.sqlite`: `key_holder` (`id`, `kind`, `recipient`, `auth_key`, `enrolled_at`, `revoked_at`),
`sealed_revocation` (scope, entry id, at: the deny list holders mirror), `sealed_export_log` (ad hoc
ciphertext exports, 10), and the existing `redaction_log` journal for deletions (10).

`subject`:

```ts
const Subject = z.discriminatedUnion("type", [
  z.object({ type: z.literal("entity"), ref: z.string().regex(/^entity\/[a-z][a-z0-9-]{1,39}-e\d{4,}$/) }), // same scope, type in sealed.subject_types (default person, organisation)
  z.object({ type: z.literal("external"), system: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), key: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/) }), // opaque id in an operator database; scanned like a purpose note
  z.object({ type: z.literal("unresolved") }), // sealed at intake before the subject is known; entry stays pending
]);
```

No free-text label exists on purpose: a label is where someone would type the number.

### 6.3 Single writer per field

| Field | Writer |
|---|---|
| `sealed_entry`, `sealed_version`, `sealed_blob` gen 1 | service, `src/sealed/store.ts`, from create paths (intake, API, MCP, DMS, client upload) |
| `sealed_blob` gen > 1, `structure_ok`, `verified_*` | service, on a signed holder upload (re-seal, `sealed-verify`) |
| `sealed_event` `confirm` | service, on a signer's signature (10) |
| `sealed_event` `lock`, `unlock`, `dismiss` | service, from the approval channel (person) only; `dismiss` only with a signer's signature |
| `sealed_recipient_set`, `sealed_operation.signature` | service stores what a signer signed; it cannot write a valid signature |
| `sealed_release` | service, from a caller with `sealed-release` |
| `sealed_release_outcome`, `sealed_reseal_run` | service, on a signed holder answer or on expiry; the holder is its author |
| `sealed_candidate` | intake detector D (row), verifier V (`verdict`), policy (`outcome`, `state`) |
| content removal (blob, scrub) | the redaction tombstone (`src/redaction/redact.ts`) with new target kinds (10, 11.4) |
| `key_holder`, `sealed_revocation`, `sealed_export_log` | service via the ops socket |

## 7. Audit and measurement

### 7.1 Audit on the host

Every operation (draft, signature, signer, revoke), every request, its outcome, the holder, the sink and
the requester are rows (6.2); no value, no hash of a value. Readable by persons with `decide` on the scope
on the approval page "Releases", and as `GET /v1/sealed/releases?scope=&from=&to=` (approval channel).
Process logs carry release id, op, scope, kind, outcome, reason code (threat model "Logging"), never
purpose notes.

### 7.2 Audit on the holder and reconcile

The holder journal (JSONL, hash-chained, `0600`, outside any synced folder) is the authoritative copy
against A9. Weekly, `groundnote sealed reconcile` lets each holder send a signed digest (count and chain
head per day); every `released` row on the host must have a journal line and the reverse. A mismatch is an
event (5.7), not a log line.

### 7.3 Weekly counts

`groundnote sealed stats [--weeks 8] [--json]`, per ISO week and per scope, tier, holder and sink:
operations signed and by which signer, releases per operation, releases by the always-on holder inside
operations, per-release Touch IDs, median time to decision, expiries (interactive holder unreachable),
denials by reason, first releases per entry and requester. Also on the approval page and in doctor as
information. This is the basis for the later choice "always-on only" (5.1): if per-release Touch IDs are
rare beyond the operation's own signature, waits are long and no person ever denied one, moving a scope to
a set without interactive recipients costs little; any denial argues against it.

## 8. Reference contract `groundnote-sealed/1`

Fixed here for profiles in Groundnote and in other operator databases.

**Format.**

```
groundnote:sealed/<scope>/<sid>[@<n>]
scope = [a-z][a-z0-9-]{1,39}      (the scope name, as everywhere)
sid   = s[0-9]{4,}                 (sequence per scope)
n     = [1-9][0-9]*                (content version; absent = current)
```

The internal ref is the same string without `groundnote:` (`sealed/acme/s0007@2`), in line with
`rule/<id>@<n>` (`docs/architecture.md` §4.3). The instance is not part of the ref; a consumer configures
which Groundnote it resolves against.

```ts
export const SealedRef = z.string().regex(/^groundnote:sealed\/([a-z][a-z0-9-]{1,39})\/(s\d{4,})(?:@([1-9]\d*))?$/);
```

**Resolution.** `GET /v1/sealed/resolve?ref=<SealedRef>` (right `read` on the scope) answers the metadata;
a value only through a release inside an operation (section 5). An unversioned ref resolves to the current
version at the time of the call; a pinned version stays resolvable after a change (`current: false`) until
it is shredded.

**Visible without a release** (right `read`):

```ts
const SealedMeta = z.object({
  contract: z.literal("groundnote-sealed/1"),
  ref: SealedRef,                      // always with @n
  kind: SealedKind, form: z.enum(["value", "document"]),
  subject: Subject,
  status: z.enum(["pending", "active", "locked", "deleted"]),
  origin: z.enum(["person", "agent", "service", "client", "intake", "dms"]),
  confirmed: z.object({ at: IsoInstant, by: z.enum(["signer", "policy"]) }).nullable(),
  version: z.number().int(), current: z.boolean(), versions: z.number().int(),
  tier: z.enum(["standard", "strict"]),      // chain of this version's blob: max(scope tier, kind min_tier)
  verified: z.enum(["none", "structural", "full"]),
  valid_until: IsoDate.nullable(), document_date: IsoDate.nullable(),
  document: z.object({ media_type: z.string(), size_bucket: z.number().int() }).nullable(),
  created_at: IsoInstant, changed_at: IsoInstant,
}).strict();
```

Not visible: value, content, file name, exact size, release history (separate read, 7.1). A consumer must
treat `pending` as "not yet confirmed" and must not use it for an operation (10).

**Errors** (body `{error, message, remedy}` as in `docs/architecture.md` §6.6):

| `error` | HTTP | Meaning |
|---|---|---|
| `ref-invalid` | 400 | not a `SealedRef` |
| `scope-not-allowed` | 403 | grant lacks the scope (checked before existence) |
| `sealed-unknown` | 404 | no such entry in the scope |
| `version-unknown` | 404 | `@n` does not exist |
| `version-shredded` | 410 | that version's blobs were removed |
| `sealed-deleted` | 410 | deleted; metadata frame only |
| `sealed-locked` | 423 | locked by a person; no release |
| `sealed-pending` | 409 | not confirmed yet; only `display` for confirmation |
| `operation-required`, `operation-unsigned`, `operation-expired`, `operation-exhausted` | 403 | no signed, open operation covers the call |
| `ref-not-in-operation`, `requester-not-in-operation`, `sink-not-in-operation` | 403 | the operation does not name it |
| `purpose-sensitive` | 422 | an operation draft's note carries a secret or a sealed kind |
| `release-pending` | 202 | waiting for a holder; poll the release |
| `release-denied` | 403 | a holder refused; `reason`: `cap`, `stopped`, `pre-check`, `user-denied`, `envelope-mismatch`, `blob-mismatch`, `replay`, `operation` |
| `release-expired`, `release-consumed` | 410 | too late, or already delivered once |
| `holder-unavailable` | 503 | no holder of the needed tier connected within the wait |
| `rate-limited` | 429 | host-side cap per grant |

**Versioning.** Every answer names `contract`. Additive fields keep `/1`; a changed meaning or a removed
field is `/2`, announced in `CHANGELOG.md` with a migration note; `/1` is served for one minor release
alongside.

## 9. HTTP API and MCP

New rights: `sealed-write` (create, new version) on `mcp`, `api` and `approval`; `sealed-release` (draft
operations, request releases inside them) on `mcp` and `api`. Signing operations and recipient sets needs
a signer key, not a right. Lock, unlock, dismiss, shred and delete only on the **approval channel** by a
person (`decide` for lock/unlock/dismiss, `redact` for shred and delete). A service grant (a profile
database backend, for instance) may hold `sealed-release` and still needs a signed operation per use.

| Route | Channel, right | Does |
|---|---|---|
| `POST /v1/sealed` | api, `sealed-write` | create `{scope, kind, subject, value}` or multipart document, or `{…, blob, epoch}` sealed by the client; 201 with `SealedMeta` (`pending` unless the caller is a person) |
| `POST /v1/sealed/:scope/:sid/versions` | api, `sealed-write` | new content version (again `pending` unless a person) |
| `GET /v1/sealed?scope=&subject=&kind=` | api, `read` | list metadata, 50 per page |
| `GET /v1/sealed/resolve?ref=` | api, `read` | metadata of one ref |
| `POST /v1/sealed/operations` | api, `sealed-release` | draft an operation; 201 with `op` and the text the signer will see |
| `GET /v1/sealed/operations/:op` | api, `read` | draft or signed operation, remaining releases |
| `POST /v1/sealed/:scope/:sid/releases` | api, `sealed-release` | `{operation, sink, version?}` → 200 `{delivered, sink}` (with the value only for `caller`), or 202 `release-pending` |
| `GET /v1/sealed/releases/:rid?wait=30` | api, `sealed-release`, same grant | status, or the `caller` value once |
| `POST /approval/sealed/:scope/:sid/{lock,unlock,dismiss}` | approval, person; `dismiss` carries a signer signature | events |
| `POST /approval/sealed/candidates/:id/seal` | approval, person, signer signature | seal what no detector found: kind, subject, the whole document or a span (13) |
| `POST /v1/redactions` (existing) | approval, `redact` | delete and shred (10) |
| `GET /v1/sealed/dms/tasks`, `POST /v1/sealed/dms/reports`, `POST /v1/sealed/dms/hints`, `GET /v1/sealed/events` | api, `read` / `sealed-write` | executor variant, DMS hints and deletion events of section 13 |
| `/keyholder/v1/*` | key-holder channel, holder signature | requests, outcomes, re-seal uploads, `sealed-verify`, revocation list, operation and set signatures |

MCP tools (scope named in every call, `docs/agents.md` §1): `sealed_list`, `sealed_resolve`,
`sealed_create` (right `sealed-write`), `sealed_operation_propose`, `sealed_release` (right
`sealed-release`; needs `operation`; answers `{delivered, sink}`, the value only for `caller`, or
`release-pending`), `sealed_release_status`, `sealed_dms_report` (right `sealed-write`, executor variant of
section 13). A `caller` value comes in its own block `{kind:
"sealed-value", ref, handling: "do-not-store", value}`; a document as an embedded resource with its media
type, up to a size cap that spike S7 sets (MCP client support for blobs to check). The tool descriptions
say: prefer an `endpoint` or `display` sink, use a value only for its operation, never write it into a
proposal, a mail draft or another memory. No tool signs, locks, deletes or changes a tier.

## 10. Maintenance: create, change, confirm, lock, delete, versions

- **Create**: section 4.4. The always-on holder runs `sealed-verify` on every new `standard` blob within
  minutes: structural check (4.6) plus full decrypt and envelope check (`verify_kind: full`). `strict`
  blobs it can only check structurally; the interactive holder runs a **batch full verify** of all
  `strict` blobs with `verify_kind: structural` when it comes online, one Touch ID per batch if spike S5
  allows. A blob without full verification older than 24 hours is a doctor warning, older than 7 days a
  failure; nothing outside Groundnote (DMS original, 13) is scrubbed before a full verification.
- **Confirm**: an entry created by an agent or a service (`sealed-write` on `mcp`/`api` without a person)
  or sealed at intake without agreement (11.3) stays **`pending`**: it is shown as unconfirmed, it is not
  releasable for an operation, and a person confirms it by viewing it in the sink `display` and signing a
  `confirm` (the signature is stored in `sealed_event`). Entries created by a person are `active` at once;
  intake entries under the agreement rule are `active` with `confirmed.by: "policy"`, marked like
  auto-adopted rules.
- **Change**: a new content version (new file key), with the same confirmation rule; old versions stay
  releasable when an operation pins them.
- **Lock / unlock**: a person on the approval page; a locked entry answers `423` to every release; the lock
  list is mirrored to holders as defence in depth.
- **Shred a version or a blob generation**: a redaction tombstone with new target kinds
  `sealed/<scope>/<sid>@<n>` and `sealed-blob/<scope>/<sid>@<n>#<gen>`; `blob` gets its redacted value
  (NULL), frame columns stay (`docs/redaction.md` §3.6 extends the registry for this).
- **Delete** (final): a tombstone on `sealed/<scope>/<sid>` with the new category `sealed-delete`: every
  blob of every version is removed in the same statement, `secure_delete` and `VACUUM` as for every
  redaction (`docs/redaction.md` §0 decision 4). Then:
  1. the tombstone is journaled in `ops.sqlite` (`redaction_log`) and **replayed on every restore**
     (`docs/redaction.md` §7), so a restored file loses the entry again;
  2. the id goes on `sealed_revocation`; holders refuse it forever, also against a host restored from an
     older state;
  3. older backup copies still hold the blob until `backup.retention_days`
     (`docs/backup.md` "Rotate and discard"); the approval page names that date as for any erasure, and
     "rotate and discard" of the scope backup key cuts it short. Litestream replicas follow the existing
     reseed rule (`docs/backup.md` "Reseed after a redaction");
  4. the **paper recovery key bypasses holder deny lists**, so deletion is final against it only when no
     copy of the blob remains: live data at once, backups after their retention, and every ad hoc
     ciphertext export listed in `sealed_export_log`, which the deletion page names with the request to
     destroy it;
  5. a content-free deletion event (ref, time, reason code) goes to the DMS side, so a stub that points to
     the entry is updated (13).
- **Export**: the default export carries the sealed tables **without** the `blob` column (metadata only),
  and masked text (12). Ciphertext leaves the host only through `groundnote sealed recovery-export`, an ad
  hoc command for the recovery ceremony that writes one file encrypted to the scope backup key, records it
  in `sealed_export_log` with a destroy-by date of `backup.retention_days`, and is not part of
  `backup nightly`.

## 11. Detection and sealing

### 11.1 Sealed at intake, before the first write and before any hash

Every path that writes a source goes through `src/sealed/intake.ts` **with the whole `SourceRequest`**,
before `insertSource` and, for connectors, before their own hashing (an architecture test lists the
writers: feeders, the lane path, `/v1/sources`, the Notion connector, attachment text including OCR text
taken over from a DMS). Today the request reaches the store raw: `fulltext_sha256` is computed over the
unmasked text and stored in `source`, `source_version` and `source_lane`, `excerpt` is the whole text,
`title` is raw, `source_lane.request_json` is the whole request, and the Notion connector hashes raw
segments into `content_sha` (section 1). A hash over a text that holds a checksummed 11-digit number is
found by brute force in hours (about 9·10^9 candidates, one precomputed hash midstate for the text before
it), so masking the stored text alone is not enough.

In a scope with detection `autonomous` or `partial`, in this order:

1. **Detect** over every text field of the request: segments, title, attachment text and names, sender and
   participant fields, and everything `request_json` would hold.
2. **Canonical mask.** Each hit is replaced by `⟦<kind>⟧` (no sid, deterministic). Every hash
   (`fulltext_sha256`, the connector's `content_sha`, any dedup key) is computed over this form, so the masked text of a
   repeat hashes equally; no hash ever covers a value, not even a window around it. One exception: the
   hash in a holder-signed restore allowance (11.3) covers a document a person judged a false positive on
   the holder; PR 9's no-hash test excludes exactly these allowances.
3. **Repeat check** with that hash. The canonical mask hides a change of the value alone (a corrected tax
   ID in a Notion page reads as unchanged, `src/connectors/runtime/ingest.ts:145`, and makes no new version,
   `src/domain/sources.ts:201`), and comparing the new value with the stored one would turn intake into an
   equality oracle for an active root (A17). Therefore, **by default (option B)**: a masked-identical repeat
   writes nothing and compares nothing; if it has detector hits, it creates **one** `sealed_candidate` in
   state `recheck` per source (an open one is not duplicated; kind and position only, no value), and the
   incoming values are dropped. A person decides on the approval page: `ignore`, or `seal again` (signed by a signer like `seal`), after
   which the next read of that source seals its values as in step 4. Equal and changed values look the
   same to the host. The comparing alternative is O18.
4. **Seal** each value of a new source version (host-side sealing to the chain of 5.1, 4.4): where the same
   source and position already have an entry, as a new `pending` version of it whether or not the value
   changed (the person sees old and new side by side in the sink `display` on the holder and confirms or
   drops; operations keep releasing the last confirmed version meanwhile); otherwise as a new entry,
   subject `unresolved` until V or a person resolves it, and replace `⟦<kind>⟧` by `⟦sealed:groundnote:sealed/<scope>/<sid>⟧` in
   what is stored. `title`, `excerpt`, `request_json`, segments and attachment text are all derived from
   this masked request; the original exists only in the blob.
5. Write a `sealed_candidate` row (no value; for intake candidates the placeholder is the location, so no
   character offsets are stored).

Masking never loses a value: the detector's hit is sealed in the same step that masks it (step 4), so the
value exists in the sealed store before the masked text is written; if sealing fails (no pinned epoch,
holder set invalid), intake keeps the request out of storage and retries, it never writes the masked text
without the sealed value. This runs at every detection level except `off`, without a person and at no
cost, and it is the only step before extraction: nothing else holds a source or a document back.

So the scope file, its WAL, every backup copy, every export, every index, the extractor and JEV receive
neither the value of anything that arrives after the feature is on nor a hash over it. What remains on the
host is the incoming request in memory while intake runs (A9). **One exception:** the corrected source
version that a `restore` writes (11.3) passes intake with an allowance for exactly the dismissed sid's
span, so the value it restores is not sealed again while every other value in the text still is; the
allowance cannot be set from a request. A scope with detection `off` stores as today; the detectors on
search queries (12) still run.

### 11.2 Agents

| Step | Agent | Sees | Writes |
|---|---|---|---|
| D detect | deterministic detectors per kind at intake: checksum-validated numbers (tax ID, pension insurance number, ID card number; algorithms to be checked against the official specifications in PR 9), dates next to `pd-kw` keywords (existing, `docs/approval-modes.md` §5.3), MRZ lines in OCR text, the DMS's document type | the incoming text | sealed entry, replaced span, `sealed_candidate` |
| V cross-check | an independent judge: another method than D (a model or a rule set), with no access to D's reasoning | the stored text, which already carries the placeholder, and the entity candidates of `entity_resolve`; never the value, so a model may run at an external provider | `verdict`: kind plausible yes/no, subject entity or `unresolved` |
| Policy | code, no model (as `docs/approval-modes.md` M1) | D, V, the scope level | `outcome`, `state`, entry status |

Detection of documents uses DMS metadata, page count and MRZ text only; V never sees an image. The
document itself is **not held back** from extraction: its text (and its image, where the operator's
extraction or DMS classifier takes images) goes the way of every other source, with every detector hit in its
text already replaced; an image cannot be masked (A19).

### 11.3 Levels per scope (`sealed.scopes.<s>.detection`)

**Agreement rule**: D hit with a valid checksum, V agrees on the kind, the subject resolves exactly or by
alias, form `value`.

| Level | At intake | Agreement rule holds | Otherwise | Originals outside Groundnote (DMS, mailbox) |
|---|---|---|---|---|
| `autonomous` | replaced and sealed | a **new** entry `active` (`policy`), candidate `final`; a new version of an existing entry stays `pending` for a person (11.1 step 4) | entry `pending`, candidate `held` for a person | scrubbed by the adapter after full verification (for `strict` blobs in the interactive holder's next batch, no decision), documents included: the DMS keeps a findable stub (13) |
| `partial` (recommended default) | replaced and sealed | entry `active` (`policy`), candidate `held` until a person approves | entry `pending`, candidate `held` | scrubbed only after a person approves |
| `off` | stored as today | — | — | — |

A `held` or `final` candidate is **restorable** (an autonomously sealed document is `final` at once, so
`final` must be restorable for A18 to help). A restore never rests on what the host renders:

1. A person who judges it a false positive **dismisses** it; `dismiss` is signed by a signer like `confirm`
   and `seal` (6.2), so the host cannot set it.
2. A signer signs a `restore` operation for exactly that ref (5.4).
3. The **interactive holder**, in both chains (it is a recipient of `standard` and `strict`), decrypts and
   **shows the content in its own window**; the always-on holder refuses every `restore`, since no person
   sits at it:
   the value, or the document's pages with the envelope's kind and subject (4.5). Only after the person
   confirms there does it release anything. A genuine ID scan dressed up by the host as "court letter, 3
   pages" is recognised on the holder's screen, not on a host page.
4. A **value** goes to the sink `restore` through the host, which writes a new source version under the
   intake allowance for that sid (11.1); the value is not sensitive by the person's judgement on the
   holder. A **document** goes from the holder straight to the DMS (sink `endpoint:<dms>`, pinned on the
   holder, `restoreOriginal` in 13), never through the host. The allowance for it cannot be part of the
   signed operation, since nobody knows the original's hash or the new DMS id before step 3. Order: after
   the person's confirmation the interactive holder computes the hash of the decrypted original and
   sends a holder-signed allowance `{operation id, ref, sha256}` to the host **before** it uploads; only
   when the host acknowledged it does the holder upload, then it reports the new DMS id, signed as well.
   The host accepts the allowance only with a valid holder signature for exactly this `restore` operation
   and matches an incoming attachment by its hash, so intake does not seal it again when the attachment
   feeder reads it back, however early that happens.
5. The sealed entry is then deleted (10).

Approving makes a `held` candidate `final`. Always
a person, in every level (like mandatory exceptions, `docs/approval-modes.md` §5.4, not configurable): V
disagrees, subject unresolved or ambiguous, a document that fails the **metadata plausibility check**
(A18: DMS type not allowed for the kind, page count outside the kind's range, correspondent of a class
marked never-sealed), the first retroactive pass of a scope, any candidate in a rule a person confirmed.
**Documents** follow the level like values (operator decision 2026-11-10, no approval brake): with
`autonomous` a plausible document is sealed and its original scrubbed without a person; it is moved,
never deleted (the blob holds the complete original, the stub keeps it findable), listed in the weekly
document list of A18 (built by the holder from envelopes, shown in its window), and a person can `restore`
it as above, which writes the original back into the DMS. The plausibility check also uses the **intake
channel** the DMS records (scanner, mail import, upload): a kind can be limited to the channels it really
arrives by, since correspondent and type are assigned by the DMS from the document's own text.
Configuration: `sealed.kinds.<k>.dms` = `{ types, pages: [min, max], channels }` and
`sealed.dms.never_seal_correspondent_classes`; doctor `sealed-plausibility-config` fails when a document
kind in an `autonomous` scope lacks them. This reads the requirement "partial: scrub the original only after
approval" as: Groundnote's own copy is never stored plain, and the approval decides finality and the
originals outside (O14).

### 11.4 Retroactive pass, mask and scrub

Data stored **before** the feature (or before a scope leaves `off`) still holds values in plaintext:
`source_segment`, `source_attachment` (also OCR text from a DMS), source versions, rule versions,
passages, `search_log`, older backups and exports.

- `groundnote sealed sweep --scope <s> --dry-run` counts candidates per kind and location without writing (also in a scope
  with detection `off`, whose real run is refused with `detection-off`: counting yes, sealing no);
  the real run seals each value, writes candidates in state `masked`, and from then on every path that lets
  text leave renders the span as the placeholder: extraction packs, quote support, stage c, MCP and API
  answers, approval pages and **`history.jsonl` of the export** (its writer, `src/export/export.ts:144-156`,
  gets the mask; one function `src/sealed/mask.ts`, one registry of read paths with an architecture test,
  as `docs/redaction.md` §5.6 and §6).
- Old data also carries **copies and hashes over raw text**: `title`, `excerpt`, `source_lane.request_json`,
  `fulltext_sha256` in `source`, `source_version` and `source_lane`, Notion's `content_sha`. The scrub covers
  them: copies get the masked form, hashes are recomputed over the canonical mask (11.1) or set to their
  redacted value; PR 11 checks that `REDACTION_COLUMNS` classifies each as a content column.
- **Scrub** removes the value physically. The redaction model removes whole targets only, all versions
  (`docs/redaction.md` §1); scrubbing a span needs a **version-level** tombstone plus a new source or rule
  version with the placeholder (the quote re-check then sends rules that quoted the value back to review,
  `docs/architecture.md` invariant 3). The first pass always waits for a person (batch on the approval
  page); later passes in `autonomous` need a machine path to that tombstone, which redaction decision 3
  forbids today (O1).
- **Masking is a bridge, not a state to live in**: doctor fails `sealed-scrub-pending` when a candidate
  stays `masked` or `scrub-pending` longer than `sealed.scrub_pending_max_days` (default 14). After a scrub,
  older backups keep the value until `backup.retention_days`; the approval page names that date.

## 12. Interaction with existing paths

| Path | Rule | Where |
|---|---|---|
| Intake | the whole request is masked before the first write and before any hash; hashes over the canonical mask (11.1) | `src/sealed/intake.ts` (new) before `insertSource` (`src/domain/sources.ts:52-55`, `:81-87`, `:116-121`, `:148`) and before connector hashing (`src/connectors/notion/connector.ts:313`, `src/connectors/runtime/ingest.ts:166`) |
| DMS attachment feeder | a document carrying the stub marker yields no text and nothing in memory, miss `sealed-stub` (13) | `src/attachments/paperless.ts` |
| Secret scan | unchanged; additionally each sealed detector runs at proposal intake: a hit is `422 sealed-value-detected`, nothing stored, a content-free finding row (pattern of `secret_finding`) | `src/decision/policy/intake.ts`, `secrets.ts` |
| **Search query** | the sealed detectors and `findSecrets` run on the query text, its terms and variants **before** stages b and c and before `search_log`: a hit replaces the span by `⟦<kind>⟧` in everything that follows (JEV request body, `search_log.terms`, `variants`, the input hash over the masked form) and the answer carries `query_masked: true`; a value cannot be searched for (there is no hash to match) | `src/search/rerank/stage-c.ts:223-235`, `src/search/rerank/jev-client.ts:148`, `:340`, `src/search/search.ts:793`, `src/search/terms.ts` |
| Extraction | packs carry placeholders only; no job waits for V or a person (values are already sealed at intake); documents are not held back (A19) | `src/extraction/jobs.ts`, `pack.ts` |
| Search stages a, b | sealed tables are never indexed; stored text carries placeholders; masked retroactive spans are replaced before indexing | `src/search/lexical/`, `semantic/` |
| JEV (stage c, quote support) | placeholders only; retroactive candidates withheld like secrets (D406) | `src/search/search.ts:438-456`, `src/extraction/support.ts` |
| Prompts (MCP prompts, instructions) | never contain values; tool descriptions carry the sink and handling rule | `src/mcp/prompts.ts`, `instructions.ts` |
| Export | sealed tables without `blob`; masks in `history.jsonl`; release and operation audit; never a plaintext value; ciphertext only through the ad hoc recovery export (10); `manifest.format` becomes `groundnote-export/3` (breaking for export consumers) | `src/export/export.ts` |
| Backup, restore, probe | unchanged: blobs are bytes in the scope file; the scope backup key reveals only ciphertext; deletions replay from the journal | `docs/backup.md`, `docs/redaction.md` §7 |
| Logs | ids, kinds, outcomes, reason codes; never values, purpose notes, blobs, holder or signer keys; the logging test gains a sealed value, a purpose note and a query holding a value | threat model "Logging" |
| Doctor | `sealed-recipients`, `sealed-unverified`, `sealed-recovery`, `sealed-reconcile`, `sealed-scrub-pending`, `sealed-pending-entries` (information) | `src/ops/` |

## 13. DMS integration contract (generic)

The DMS keeps a **stub**, Groundnote keeps the sealed original.

```ts
const DmsStub = z.object({
  ref: SealedRef,
  kind: SealedKind,                      // e.g. id-card-scan
  subject: Subject,                      // or the DMS's own correspondent/person id, mapped by the adapter
  document_date: IsoDate.nullable(),
  valid_until: IsoDate.nullable(),       // drives renewal reminders in the DMS
  sealed_at: IsoInstant,
  original: z.object({                   // keeps a wrongly sealed document findable (A18)
    doc_id: z.string(),
    correspondent: z.string().nullable(),// omitted for kinds whose correspondent reveals special-category data
    document_type: z.string().nullable(),
    created: IsoDate.nullable(),
    page_count: z.number().int().positive(),
  }).strict(),
}).strict();

interface DmsAdapter {
  readonly id: string;                                         // "paperless-ngx" as the reference adapter
  candidates(since: IsoInstant): AsyncIterable<{ docId: string; documentType: string | null; created: IsoDate }>;
  fetchOriginal(docId: string): Promise<{ bytes: Uint8Array; mediaType: string; ocrText: string | null }>;
  writeStub(docId: string, stub: DmsStub): Promise<{ stubDocId: string }>;
  scrubOriginal(docId: string): Promise<{ removed: Array<"original" | "archive" | "thumbnail" | "ocr-text" | "notes" | "trash">; complete: boolean }>;
  restoreOriginal(stubDocId: string, original: { bytes: Uint8Array; mediaType: string }): Promise<{ docId: string }>; // restore after a false positive (11.3); runs in the holder's DMS endpoint, never on the host
  onSealedDeleted(event: { type: "sealed-deleted"; ref: SealedRef; at: IsoInstant; reason_code: string }): Promise<{ acknowledged: boolean }>; // G7
  hints(since: IsoInstant): AsyncIterable<{ docId: string; hint: SealedKind | "unknown" }>;                                                // G9
}
```

Order per document: fetch → detect (DMS type, MRZ) → seal (OCR text replaced at intake, 11.1) → full
verification (10) → write stub → scrub (with `autonomous` after the plausibility check without a person,
with `partial` after a person approves, 11.3) →
mark `scrubbed` only when `complete` is true. The stub holds no number and no image. What the adapter
cannot reach (the DMS's own backups, a consumption mailbox, a scanner's outbox) is listed by the adapter's
documentation and named on the approval page. OCR text that Groundnote already took over from the DMS
(`src/attachments/paperless.ts`) is covered by the retroactive pass (11.4).

**Stub marker and the attachment feeder (G8a).** Every stub carries a marker the DMS can hold (a tag or custom
field, configured as `sealed.dms.stub_marker`). The attachment path that takes DMS text over
(`src/attachments/paperless.ts`, today `GET /api/documents/<id>/` at intake) reads the marker first: a
document that carries it yields **no text and nothing in memory**: no OCR text, no title, no stub
fields; the attachment row records only the miss code `sealed-stub` (a new `PaperlessMiss`), so a mail
that names a stub never brings the content or the stub's data back in through the side door.

**Deletion events to the DMS side (G7).** When a sealed entry is deleted (10), the host writes a content-free
event `{type: "sealed-deleted", ref, at, reason_code}` (no kind, no subject, no value) to an outbox and
delivers it to the DMS side until acknowledged: through the adapter (`onSealedDeleted(event)`, which updates
or removes the stub and its check note) or, in the executor variant below, as an entry of
`GET /v1/sealed/events?since=` that the executor acknowledges. An undelivered event older than a day is a
doctor warning (`sealed-dms-events`).

**Two ways to write the stub and scrub the original (G8b, O17).**

| Variant | Who holds write and delete rights in the DMS | How Groundnote learns the result |
|---|---|---|
| Adapter (above) | Groundnote, through `writeStub` and `scrubOriginal` | the adapter's return value |
| External executor | the operator's own job or agent; Groundnote keeps a **read-only** token (required in this variant) | the executor reports per document through `POST /v1/sealed/dms/reports` or the MCP tool `sealed_dms_report` (right `sealed-write` on the scope): `{ref, adapter, doc_id, stub_doc_id, removed: [...], complete}`; open tasks (verified and, where needed, approved) come from `GET /v1/sealed/dms/tasks?scope=` |

In the executor variant Groundnote marks a candidate `scrubbed` only on `complete: true` **and** after its
own read-only check that the original id no longer answers and the stub carries the marker; it records the
reporting grant. A report whose check fails, or that arrives without a configured read-only token, stays
`pending` until a signer confirms it, so a hijacked agent cannot close a scrub by saying so. A
report for a document whose sealed copy is not fully verified, or not approved where approval is needed,
is refused (`409 dms-not-ready`). The order of section 13 holds unchanged; only the actor changes.

**DMS hints (G9).** Detection stays in Groundnote; the DMS side runs no detector of its own. A configurable
DMS marker (`sealed.dms.hint_marker`, a tag a person or a DMS rule sets) only **prompts** a check: the
adapter's `hints()` or `POST /v1/sealed/dms/hints {doc_id, hint}` (right `sealed-write`) names a document
and a hint kind, never a value. Groundnote then fetches the document and runs its own detectors and V; a
hint without a detector hit becomes a candidate for a person, never a seal on the hint's word. The person
decides on the approval page: dismiss, or **seal** (`POST /approval/sealed/candidates/:id/seal`): pick the
kind, the subject and the whole document or a span, and sign with the signing tool, which renders kind,
subject and target; the entry is `active` with `confirmed.by: "signer"` and the `seal` event holds the
signature. **Dry run:** `groundnote sealed dms hints --dry-run [--since <date>]` fetches the marked
documents, runs D and V in memory (V only on the masked text, as always) and prints counts per hint kind,
detected kind and V verdict; it runs whatever the scope's detection level, `off` included, and writes,
seals and keeps nothing.

## 14. Profile model (OSS)

A profile is a subject plus fields. Non-sensitive fields stay plain where the profile lives; sensitive
fields hold **only** a `SealedRef`.

| Field | Sensitive | Stored as |
|---|---|---|
| name, role, organisation, correspondence address, e-mail, phone, language | no (personal data, ordinary protection) | plain |
| date of birth | yes | `SealedRef` (`date-of-birth`) |
| tax ID | yes | `SealedRef` (`tax-id`) |
| pension / social insurance number | yes | `SealedRef` |
| ID card number | yes | `SealedRef`; its `valid_until` is visible metadata |
| ID card scan, passport scan | yes, document | `SealedRef`, default `strict` |
| bank account | operator's choice (payment changes are already a mandatory exception) | plain or `SealedRef` |

**Profile inside Groundnote**: the subject is a graph entity (`person` or `organisation`); its sealed entries
carry `subject: {type: "entity", ref}`, and `entity_knowledge` gains a section `sealed` listing
`SealedMeta` (never values). The non-sensitive fields have no place today (`entity_version` holds type,
name and aliases, `src/db/migrations/scope/0002-graph.ts:46-60`); they need an append-only table
`entity_field` (`entity_id`, `key`, `value`, `version`, `set_by`, `set_at`) with keys from
`graph.profile_fields` in `groundnote.json`, whose validator refuses any key that names a sealed kind, and
`value` classified as a content column for redaction (PR 13). **Profile in another operator database**: the record stores `SealedRef`s per
field and `subject: {type: "external", system, key}` on the Groundnote side; it resolves metadata with
`read`, drafts an operation for a use, and receives values into an `endpoint` sink it runs itself, or into
`caller` where the signed operation allows it. A field whose entry is `pending` is shown as unconfirmed.
Groundnote cannot check an external subject; the binding is the operator database's responsibility.

## 15. Setting it up with an AI assistant

The operator guide (`docs/sealed.md`, PR 14) is written so that an assistant can walk the operator through
it, with four rules the guide states first: the assistant never reads, prints or stores a holder identity,
a signer key or the recovery key; the recovery material is generated in a terminal the assistant does not
see; the assistant never signs anything and never asks the operator to sign what it did not show in full;
it tests releases with the canary entry only.

Steps: (1) choose per scope tier and detection level; (2) generate recovery identity and recovery signer
offline, print both; (3) set up the interactive signer (Secretive) and the interactive holder's
decryption key (`age-plugin-se keygen --access-control=current-biometry --recipient-type=tag`, or the
companion if S2b failed); (4) harden the host as in 3.1 (SSH and root only with the Secretive keys, their
fingerprints written down; `ForwardAgent no` for the host, and the same for tools that forward on their
own, such as `ssh -A` habits or an editor's remote-SSH setting for agent forwarding; the root-session push hook, tested with one root session; the first signed
integrity manifest), then enroll the always-on holder (spike S3 decides key form), set its caps, endpoints,
optional pre-release check and notifier **on the holder**; (5) pin epoch 1 on each holder, comparing
fingerprints on each screen, and sign it; (6) write `sealed` into `groundnote.json`; (7) `groundnote doctor`
until `sealed-*` pass; (8) sign a canary operation and release the canary per tier and sink; (9) recovery
drill with the paper key; (10) `sweep --dry-run`, then the first pass. Each step names its check, so the
assistant can prove it instead of claiming it.

**Loss path, also guided.** A second part of the guide is walked through when a holder or signer is lost:
(1) find the row of 5.8 that applies; (2) sign the next epoch of each affected chain with the remaining or
the recovery signer, comparing fingerprints on each holder; (3) for `strict` entries the offline recovery
ceremony (`groundnote sealed recover`) on a machine the assistant does not see; (4) re-seal and wait for
`sealed-verify`; (5) release the canary once per chain; (6) record a new recovery drill date. The same
four rules apply.

## 16. Personal data of third parties

Sealed entries mostly concern people other than the operator (employees, family members, customers).

- **Lawful basis per scope**, named in the purpose list of `groundnote.json` (each purpose code carries
  its basis). Sealing does not need the consent of the person concerned, and the design builds in no
  consent step; it needs the basis that already covers holding the data:
  - a **private scope** of a natural person (household papers, family members' documents): the household
    exemption, Art. 2(2)(c) GDPR; the GDPR does not apply to purely personal or household activity;
  - **company scopes**: performance of a contract or steps before one, Art. 6(1)(b) (customers,
    applicants, employees), a legal obligation, Art. 6(1)(c)
    (payroll, tax, anti-money-laundering identification), or legitimate interest, Art. 6(1)(f) (for
    example identifying a contract partner), weighed and recorded by the operator.
  Consent is one basis among others, not a precondition of the sealed store; whether a copy of a third
  party's document may be held at all is the question of the next point, not of sealing.
- **Data minimisation**: seal only what an operation needs; operations name explicit refs; a document kind
  may carry a note to black out fields the purposes do not need. National rules on copying identity
  documents may apply (for example in Germany the ID card act's rule on copies); the operator checks them,
  this document gives no legal advice.
- **Erasure**: delete is final as in section 10, with the backup retention and destroyed recovery exports
  as the outer deadline, the same contract as redaction (`docs/security/data-at-rest.md` "Erasure").
- **Records**: signed operations and the release audit are evidence of purpose limitation; whether a data
  protection impact assessment is needed is the operator's call (identity documents of employees at scale
  suggest it).

## 17. Order

Small PRs; each ends with tests and its docs. Spike first, nothing merged into `src/` before it is decided.
No sealed entry can be created before signed recipient chains exist, so PR 2 comes before the store.

| PR | Content | Acceptance |
|---|---|---|
| 0 | this proposal only | security review closed; O4 decided (2026-11-10, 3.1); O1, O13 and O14 decided by the operator (**open as of this draft**) |
| 1 | **crypto spike** (separate directory, not shipped): S1 typage `age1tag1` → CryptoKit Secure Enclave key-agreement round trip with Touch ID (only if S2b fails); S2 Secretive cannot unwrap (expected); **S2b `age-plugin-se` as the interactive holder's key** (`current-biometry`, `tag` recipient): typage encrypts, `age -d` with the plugin decrypts after Touch ID, prompt flow and per-file vs. batch prompts recorded, whether another process of the same macOS user, and a process of another macOS user, can trigger the plugin's prompt when the identity file belongs to a dedicated holder user and `age` and the plugin are called by absolute path, and the decision "existing tool or own companion" written down (replaces S4); S3 always-on holder: `age-plugin-se` key with `--access-control=none` from a user agent after reboot and login, else file key; S5 Touch ID prompt text and batch reuse; S6 plaintext lifetime in Node (heap snapshot after a `caller` delivery); S7 document round trip times and MCP blob support; S8 SSH signatures with Secretive and Touch ID over an operation rendered from the signed bytes | a written result per question (works / does not, with output); key form per holder kind and signer form decided |
| 2 | signed recipient chains (two per scope, the strict chain as trust root with `kind_floors`), enrollment, holder and CLI pinning, structural blob check; threat model rows A8–A19, B11–B15 and section 3.1 (root in scope) and glossary terms (sealed entry, key holder, signer, operation, release, "tombstone seal" set apart, O13) | a host-registered holder receives nothing without a signed epoch; an epoch signed by a non-signer or with a skipped number is refused by holder and CLI; a blob with an extra or missing stanza raises the alarm; re-seal starts only on a newly pinned epoch; a `strict` chain never lists an always-on recipient (property test); operations and `standard` epochs verify only against the strict chain's signers; a holder refuses a `standard` blob of a floored kind; re-seal and doctor `sealed-recipients` run per chain; a validly signed epoch is not pinned by any holder until the interactive holder showed old and new fingerprints and the person confirmed there (the always-on holder waits for that signed confirmation), except epochs of the recovery signer from the offline ceremony (4.6) |
| 3 | schema, store, create paths (API, CLI client-side), registries, export lists (metadata only), architecture test: `src/search/**`, `src/extraction/**`, `src/export/**` may not import `src/sealed/store.ts` | creating an entry without a pinned epoch of its chain is refused; a kind with `min_tier: strict` in a `standard` scope lands on the `strict` chain; table-count tests pass with every new column classified; a scope file (with WAL and free pages), a copy backup and an export contain no byte sequence of a test value created through the API; envelope round trip |
| 4 | operations (draft, sign tool, revoke), release protocol, key-holder channel, reference always-on holder (daemon) with caps, journal, replay refusal, sinks `endpoint` and `caller`, events, **full `sealed-verify` of `standard` blobs** and doctor `sealed-unverified`; host hardening of 3.1: signed integrity manifest (`groundnote sealed manifest draft|verify`), its check in the pre-release check and hourly, root-session push hook and its setup guide | a manifest value that differs (image digest, `sshd_config`, `authorized_keys`, a pinned epoch fingerprint) or a missing report stops releases and raises an event; an unsigned or wrongly signed manifest is refused; a test root session (SSH, privilege escalation, console) reaches the notifier's "fail" endpoint before the shell prompt, an unreachable notifier does not block the login and leaves a spooled finding; the manifest covers sudoers, polkit, `docker` group members, Docker socket mode and setuid files; the setup check refuses `ForwardAgent yes` for the host and a signer key that is also in `authorized_keys`; a `caller` release is gone from memory after `delivery_ttl_s` (30 s); against a fake host that approves everything: a release without a signed operation, with a ref, requester or sink outside it, beyond `max_releases`, after `not_after` or with a journaled release id is refused by the holder; journal line before decryption; plaintext of `endpoint` releases never reaches the host; never in logs or on disk; every new `standard` blob reaches `verify_kind: full`; doctor warns at 24 hours and fails at 7 days |
| 5 | reference contract, `resolve`, MCP tools, HTTP routes, errors, `pending` and `origin` | contract tests for every error code; `release-consumed` on second fetch; cross-scope ref → `scope-not-allowed` without existence leak; an agent-created entry is `pending` and refused for an operation |
| 6 | interactive holder (Groundnote holder process with `age-plugin-se` per S2b; a small own Swift companion only if S2b failed): decrypt with Touch ID, `display` sink, the signed operation shown before the prompt, batch full verify of `strict` blobs, `confirm` signature via the signer | release of a `strict` entry with Touch ID; denial and timeout recorded; the holder's window never shows text that is not in the signed operation except the labelled requester, and the Touch ID prompt is triggered only after that window was confirmed; `strict` blobs reach `verify_kind: full` after one batch |
| 7 | **recovery**: recovery signer, `groundnote sealed recover`, `canary` kind and one canary entry per scope and chain, drill with `sealed.recovery_attested_at` and doctor `sealed-recovery`, re-seal after loss of the interactive holder | with the interactive holder removed: the recovery signer signs the next epoch in the offline ceremony and every holder pins it without an interactive confirmation (4.6 exception), while an epoch removing the interactive holder signed only by the online signer is refused; a `strict` canary is read on an offline machine with `age -d` and the paper identity and re-sealed to the new interactive recipient; a release of it then works with the new Touch ID key; doctor fails `sealed-recovery` after 365 days |
| 8 | maintenance: lock, versions, shred, delete via redaction targets, revocation list, restore replay, recovery export with `sealed_export_log`, deletion events with outbox and event feed (13), doctor | delete → restore of an older copy → entry deleted again and holders refuse; a deletion produces exactly one content-free event, redelivered until acknowledged; deletion page names backup expiry and open recovery exports |
| 9 | detectors (checksums verified against official specifications), intake masking of the whole request, canonical mask for hashes and repeats, query masking, `search_log` masking, intake refusal `sealed-value-detected`, JEV withholding | byte test (scope file with WAL and free pages, copy backup, export, extraction pack, JEV request body of a fake client) for a mail through a feeder **and through the lane path**, with the value also in the **title**; `source_lane.request_json` holds no value; **no hash over the value**: a test value drawn from a small space (10^4 candidates around a fixed prefix) is ingested, the raw-text hash and every window hash is computed for each candidate, and none equals any stored hash column (`fulltext_sha256`, `content_sha`, dedup keys; holder-signed restore allowances of 11.3 are the only, explicitly excluded, exception); an identical repeat writes nothing; a masked-identical repeat with a hit creates one `recheck` candidate per source (a second read adds none) and keeps no value; the host's observable state is the same for an equal and a changed value (oracle test); a new source version yields new `pending` versions and operations keep releasing the last confirmed one; a search query holding the value leaves it neither in the JEV request body nor in `search_log` |
| 10 | agent chain V, levels, `held`/`final`, dismiss and `restore` with the intake allowance, metadata plausibility check for documents | V never receives the value (test on its payload); the agreement rule alone makes an entry `active`; with `autonomous` a plausible document is sealed and scrubbed without a person, a document of a never-sealed correspondent class, a disallowed DMS type or an out-of-range page count is held; no extraction job waits for V; `restore` is refused unless the candidate carries a **signed** `dismiss` and the operation names exactly that ref; nothing is released before the interactive holder showed the decrypted content and the person confirmed there; the always-on holder refuses every `restore`, also in a `standard` scope; a document allowance without a valid holder signature over operation id, ref and hash is refused, and the holder uploads only after the host acknowledged it; the new DMS id is reported separately, also holder-signed; a `final` autonomously sealed document is restorable, goes from the holder to the DMS without passing the host, and is not sealed again under its signed allowance; the restored value version is not sealed again, another value in the same text is; `recheck` candidates: `ignore` closes them, `seal again` (signed like `seal`) seals at the next read of the source; the weekly document list is built on the holder from envelopes and its notifier message carries counts only; doctor `sealed-plausibility-config` fails for an `autonomous` scope without plausibility settings |
| 11 | retroactive pass, masks on every read path including `history.jsonl`, version-level scrub including copies and hashes over raw text (after O1), doctor `sealed-scrub-pending` | dry run writes nothing; in a scope with detection `off` it counts and the real run is refused; after the pass no read path and no export shows the value; a candidate masked longer than the limit fails doctor; after scrub the byte test and the no-hash test of PR 9 pass for the old data too; `REDACTION_COLUMNS` classifies every hash and copy column |
| 12 | DMS: contract, Paperless-ngx reference adapter (`onSealedDeleted`, `hints`, `restoreOriginal`), stub with `original` metadata, stub marker in the attachment feeder, hints (G9) with their dry run and the approval action `seal`, executor variant with the required read-only check if O17 keeps it | stub written with the original's DMS id, correspondent, type, date and page count and findable in the DMS by them, original scrubbed with `complete: true`, nothing scrubbed before full verification; `restore` puts the original document back into the DMS byte-identical; a mail naming a stub document stores no text, title or stub field (byte test); the adapter's `onSealedDeleted` updates the stub; a hint without a detector hit makes a candidate for a person, never a seal, and the person's signed `seal` seals it; the hint dry run writes nothing; an executor report before full verification or approval is refused, one whose read-only check fails stays `pending`, one with `complete: false` leaves the candidate open |
| 13 | profile fields in Groundnote: `entity_field`, `graph.profile_fields` (refuses sealed kinds), section `sealed` in `entity_knowledge` | profile fields round trip with versions and redaction; a profile key named like a sealed kind fails config validation; `entity_knowledge` lists `SealedMeta` and never a value |
| 14 | stats, cap suggestions, reconcile, operator guide `docs/sealed.md` with the loss path of section 15 | weekly counts per tier, holder and sink; a forged host row without a journal line raises the event; the guide and its loss path walked through once on a clean install |

## 18. Open decisions

| # | Question | Recommendation |
|---|---|---|
| O1 | Scrubbing data from before the feature needs a version-level tombstone (redaction removes whole targets), and later autonomous passes a **machine** path to it; redaction decisions 2 and 3 allow one transition and persons only (`docs/redaction.md` §0) | version-level tombstone, by a person in batches; a machine path only for the agreement rule (documents additionally need the plausibility check, A18); if not accepted, every retroactive scrub waits for a person |
| O2 | Tables in the scope file or a separate sealed file per scope | scope file (6.1) |
| O3 | Key-holder channel: HTTPS long poll on a private listener with signed messages, or ssh with a forced command as in the unlock agent | HTTPS: no shell account on the host, one auth model for both holder kinds |
| O4 | Threat model: "root on the host" was out of scope; sealed entries promise protection against a **passive** root for stored data, and limits by signed operations, holder checks and events against an **active** one | **decided 2026-11-10**: in scope, answered by 3.1 (Touch ID-only root with a push per root session, signed integrity manifest checked by the holders, sinks outside the host and `caller` at 30 s, the intake residual risk carried); state it in `threat-model.md` (PR 2) |
| O5 | Default tier for documents | `strict` |
| O6 | Export of sealed tables | metadata only by default; ciphertext only through the ad hoc recovery export (10) |
| O7 | Purpose codes: fixed list in code or configurable | configurable map in `sealed.purposes`, each code carries its `basis` and optionally the `scopes` it may be used in (16); an operation in a scope a code does not allow is refused |
| O8 | Release count: one value per release inside an operation, or a reusable window | one per release, bounded by the operation's `max_releases` |
| O9 | Post-quantum hybrid recipients for long-lived numbers | classical now; revisit after S2b (`age-plugin-se --pq` makes post-quantum Secure Enclave tag keys) and age's rules on mixing recipient types |
| O10 | Notification of automatic releases | events as in 5.7, the rest as a daily digest |
| O11 | Recovery: paper material in two places, or Shamir 2 of 3 | paper in two places (identity and recovery signer); Shamir optional, documented, not built |
| O12 | Where national rules restrict copies of ID documents, may the scan be sealed at all, or only the number | operator's legal check before enabling `id-card-scan` |
| O13 | Name collision with the tombstone seal (`redaction_seal`, `docs/redaction.md` §1): (a) keep "sealed entry" and `groundnote:sealed/…`, identifier rule of the introduction; (b) rename the feature (for example "escrowed entry", `groundnote:escrow/…`), which breaks the reference other planning already uses; (c) rename the tombstone's "seal" in prose to "close" (the table name stays, so code keeps the word) | (a): the reference is a contract already relied on, the identifier rule keeps code unambiguous, and (c) would rewrite a built and reviewed document for prose alone |
| O14 | Meaning of `partial` once values are sealed at intake: the requirement says "scrub the original only after approval"; this draft replaces Groundnote's copy at intake in every level and lets the approval decide finality (restore or final) and the scrub of originals outside | accept: a plaintext copy waiting for approval is exactly the gap the review found |
| O15 | May operations name the sink `caller` (value into the model's context) at all | yes, only where the signed operation lists it; drafts by agents default to `endpoint`/`display` |
| O16 | Who signs operations in an "always-on only" setup | a signer stays mandatory (Secretive on the laptop, recovery signer offline); without a signer there are no releases; without an interactive holder there is also no `restore`, since the always-on holder refuses it (11.3) |
| O17 | Who writes the stub and scrubs the DMS original: Groundnote through an adapter with write and delete rights, or an external executor that reports `scrubbed` with `complete` (13) | open; the executor variant keeps write and delete rights in the DMS out of Groundnote at the price of trusting the executor's report (mitigated by the required read-only check; a failing check leaves the report pending). Independent of O17: restoring a document (11.3) needs an upload right in the DMS for the **interactive holder's** pinned endpoint, never for the host |
| O18 | Value changes in masked-identical repeats: (B, default) a candidate for a person per source, no comparison; (A) a holder compares the new value with the entry's current version in its own process, equal is dropped, different becomes a `pending` version | B. A gives an active root an equality oracle (A17): each guess is one repeat, readable from whether a version appears. Caps per entry and day on the holder, a journal line per comparison and an alarm above a threshold would bound it (a date of birth needs about 36,500 guesses; at 5 a day that is about 20 years), but on `standard` no person sees a single comparison, so the residual risk is a slow guessing attack the operator must notice from the alarms |
| O19 | Encrypted VM (AMD SEV-SNP or Intel TDX) with attestation checked by the holders | later option, not part of this design; check task first (provider offer with source and date, cost, holder-side attestation check), 3.1 item 5 |

## 19. Requirements and where they are met

| # | Requirement | Section |
|---|---|---|
| 1 | Sealed entries per scope, bound to a person or company, values and documents | 5.1, 6.2 (`subject`), 4.5, 14 |
| 2 | Root, backup, export show only existence; no key on the host | 3 (what each position sees), 4.4, 4.6, 5.5, 5.6, 6.2, 10 (export), 11.1 |
| 3 | Never plaintext in search, passages, prompts, logs, JEV, export | 11.1, 11.4, 12 |
| 4 | Release per operation with purpose, no standing access for agents | 5.4, 5.5, 5.6, 9 |
| 5 | Always-on holder plus Secure Enclave and Touch ID as stricter tier, per scope; measured per tier | 4.2, 4.3, 5.1–5.3, 7.3 |
| 6 | Complete audit log, weekly counts | 7 |
| 7 | Reference contract, MCP and HTTP | 8, 9 |
| 8 | Create, change, lock, delete, versions; delete final with backup retention | 10 |
| 9 | DMS holds a stub, the file is sealed; generic contract | 13 |
| 10 | Two-agent chain, three levels, retroactive pass, ties to approval modes and secret scan | 11, 12 |
| 11 | Threat model | 3 |
| 12 | OSS profile model; setup with an AI incl. holders, tiers, recovery | 14, 15, 5.8, 17 PR 7 and 13 |
| — | Third-party data: lawful basis per scope (household exemption, contract, legal obligation, legitimate interest), no consent step | 16 |
| — | Cryptography with rationale, verified vs. spike | 4, 17 PR 1 |
| — | Key flow, loss, rotation, recovery | 4.6, 5.6, 5.8 |
| — | PR order with acceptance, open decisions | 17, 18 |

## 20. Changes after the security review (2026-11-09) and operator decisions (2026-11-10)

| Finding | Change | Sections |
|---|---|---|
| B1 recipient list came from the host | recipient sets signed by a pinned signer, pinned on holders and in the CLI; encryption off the host only to the pinned set; structural blob check incl. recovery count; re-seal only on a newly pinned epoch, counted and reported | 4.3, 4.4, 4.6, 5.2, 5.8, A15 |
| B2 automatic release to any grant with invented purpose | releases only inside an operation a person signed (refs, requesters, sinks, count, expiry), checked by the holder itself; sinks `endpoint` and `display` keep values out of the model; measurement per path | 5.4, 5.5, 5.6, 7.3, 9, O15, O16 |
| B3 detected values stayed plain until scrub | sealed at intake before the first write; masks also in `history.jsonl`; doctor fails pending scrubs after 14 days; section 3 states what remains from before; byte tests on source texts | 3, 11.1, 11.3, 11.4, 12, 17 PR 9 and 11, O14 |
| B4 search query to JEV and `search_log` | detectors and `findSecrets` on query text and terms before stages b and c and before the log | 1, 12, 17 PR 9 |
| S7 `strict` blobs had no verification | batch full verify by the interactive holder; scrub of outside originals only after full verification | 10, 13 |
| S8 caps without basis, silent first use | caps suggested from measurements, set on the holder; event for the first release per entry and requester | 5.7 |
| S9 prompt text came from the host | prompt rendered from the signed operation; requester labelled as host-asserted; table 3 states it (superseded 2026-11-10: with `age-plugin-se` the system prompt is the plugin's text, the holder shows the signed operation in its own window before it, A16) | 3, 5.6 |
| S10 export with ciphertext versus final deletion | default export metadata only; ad hoc recovery export logged with a destroy-by date; deletion names it | 10, 12, O6 |
| S13 agents could plant values | agent and service writes stay `pending` until a signer confirms; `origin` and `confirmed` in `SealedMeta` | 8, 10 |
| DMS plan, G7 and G8 | content-free deletion event to the DMS side; the attachment feeder takes nothing from stub documents; external executor reports `scrubbed` with `complete` as an option next to the adapter | 10, 12, 13, 17 PR 8 and 12, O17 |
| Hints | holders refuse a journaled release id; holder signature covers release id, op, ref with version, blob hash, outcome, sink; recovery stanzas counted at `sealed-verify` | 4.6, 5.6 |
| S14 copies and hashes over raw text | the whole request is masked before `insertSource` and before connector hashing; title, excerpt, `request_json` and every hash come from the masked form; canonical `⟦<kind>⟧` mask for hashes and repeats; no offsets for intake candidates, `location` only on the approval channel; byte tests for the lane path and the title, a no-hash test | 1, 3, 6.2, 11.1, 11.4, 12, 17 PR 9 and 11 |
| S15 restore | sink `restore` in the operation schema; the host checks the dismissed candidate; intake allowance for that sid only | 5.4, 5.5, 11.1, 11.3, 17 PR 10 |
| S17 executor report | read-only check required; otherwise the report stays `pending` until a signer confirms | 13, O17, 17 PR 12 |
| R1 per-kind tier | two signed chains per scope, the tier recorded on the blob; rejecting documents in `standard` scopes rejected | 4.6, 5.1, 6.2, 8, 17 PR 2 and 3 |
| R2 recovery | its own PR with acceptance; guided loss path | 15, 17 PR 7 |
| R6 / G9 DMS hints | a DMS marker prompts Groundnote's own detection; no value, no external detector | 13, 17 PR 12 |
| R8 order | signed chains before the store; full verify by the always-on holder in PR 4 | 17 |
| R9 profile fields | `entity_field` and the `sealed` section of `entity_knowledge` in their own PR | 1, 14, 17 PR 13 |
| R10–R12 | `onSealedDeleted` and `hints` in the adapter interface, `sealed_dms_report` in section 9, PR 0 is the draft only with its decisions marked open, channel maxima evidence, `canary` kind | 1, 5.1, 9, 13, 17 |
| R13 value change hidden by the fixed mask | first answered by a holder comparison, replaced by R18 | 1, 11.1, 17 PR 9 |
| R14 two chains everywhere | encryption, re-seal, `sealed_reseal_run.tier` and doctor `sealed-recipients` per chain; the strict chain is the single trust root (signers, `kind_floors`); holders enforce the kind floor themselves | 4.4, 4.6, 5.1, 5.6, 5.8, 6.2, 17 PR 2 |
| R15 hint without a hit | approval action `seal`, signed by a signer | 6.2, 9, 13, 17 PR 12 |
| R16 dry runs | `sealed dms hints --dry-run`; `sweep` counts in scopes with detection `off` and refuses to seal | 11.4, 13, 17 PR 11 and 12 |
| R17, R12 | deletion events only in PR 8; rights and channel maxima with `extract` and `handoff`, `src/auth/scope-check.ts:86-90` | 1, 17 |
| R18 equality oracle | default option B: no comparison; a hit in a masked-identical repeat makes one `recheck` candidate per source for a person, no value kept; a new source version always makes `pending` versions; option A as O18 with its residual risk | 3 (A17), 6.2, 11.1, 17 PR 9, O18 |
| R14 (second part) | section 4.3 on the strict chain; `RecipientSet` as a discriminated union over `tier` with `z.partialRecord` | 4.3, 4.6 |
| R19, R20 | PR references of the DMS row, no duplicate `onSealedDeleted`; the hint dry run runs D and V and counts both at every detection level | 13, 17 PR 12, 20 |
| Operator decision 2026-11-10: Touch ID | Secretive stays the signer; the interactive holder's key comes from the existing `age-plugin-se` (`tag` recipients, Touch ID access control), an own companion only if spike S2b fails | 4.2, 4.3, 5.6, 15, 17 PR 1 and 6, O9, O16 |
| Operator decision 2026-11-10: third parties | lawful basis per scope (household exemption for private scopes; contract, legal obligation or legitimate interest for company scopes), no consent step; national copy rules stay an operator note | 16, 19 |
| Operator decision 2026-11-10: active root (O4) | in scope; root and SSH only with Secretive keys and Touch ID, a push per root session via a PAM hook to the notifier; a signed integrity manifest checked by the holders before every release and hourly; sinks outside the host preferred, `caller` at 30 s; root reading values at intake while present carried as residual risk; encrypted VM as later option O19 | 3, 3.1, 5.1, 15, 17 PR 4, O4, O19 |
| Review 2026-11-10 (security B1–B3, S4–S9; reviewer R21–R32) | no agent forwarding to the host and on-screen confirmation before a new epoch is pinned (B1); the root-session push covers PAM logins only, exploit root named as carried risk, paths reduced and covered by the manifest (B2); `dismiss` signed, the holder shows the decrypted content before any restore, documents restored holder → DMS, `final` restorable with a signed allowance (B3, S4); generic plugin prompt and dedicated holder user (S5); images unmaskable in A19 (S6); weekly document list built on the holder, counts only to the notifier (S7); dead-man "fail" endpoint, `optional` hook, CI image digest (S8); intake channel in the plausibility check (S9); O4 decided everywhere, threat rows in PR 2 (R21); manifest namespace and schema (R26); purposes with basis per scope (R27); plausibility configuration and doctor (R28); digest rhythm and tests (R29, R30); new versions stay `pending` (R32); "every detector hit" (R31); holders have no host account (R23) | 3, 3.1, 4.3, 4.6, 5.1, 5.5, 6.2, 9, 11.3, 13, 17 PR 2, 4, 10, O7 |
| Follow-up 2026-11-10 (security B3 rest; reviewer R26, R30, R31, R33–R35) | `restore` only through the interactive holder in both chains, the always-on holder refuses it; on-holder confirmation before pinning written into 4.6 with the recovery-signer exception for the offline ceremony; envelope carries the `dms` fields for the weekly list, recorded at full verification; third signature namespace; `seal again` signed; "every detector hit" in 11.2; S2b tests the prompt trigger from other processes and users; document allowance bound to the original's hash; holder upload right in the DMS noted in O17; forwarding by tools noted in the setup | 4.3, 4.5, 4.6, 11.1–11.3, 15, 17 PR 1, 6, 7, 10, O17 |
| Operator decision 2026-11-10: no approval brake | documents follow the detection level like values and go to extraction unheld (A19); every detector hit in text stays masked and sealed at intake, never lost; a forged document is bounded by the plausibility check, move-not-delete with a findable stub, the holder's weekly document list and `restore` into the DMS (A18); this replaces "documents always a person" from the review round (S12 in the DMS plan) | 3, 11.1–11.3, 12, 13, 17 PR 10 and 12, O1 |
