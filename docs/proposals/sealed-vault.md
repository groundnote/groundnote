# Sealed entries: values and documents the server cannot read (proposal, not built)

Goal: a scope can hold a person's or a company's tax ID, pension insurance number, ID card number, date
of birth and the scan of the ID card such that the Groundnote host, its root user, its backups and its
exports show only **that** the entry exists. The plaintext appears only for one stated operation, released
by a key holder outside the host, and every release is on record on both sides.

Recommendation in one line: **sealed entries as age files per entry version, encrypted on or before the
host to public keys only, released per operation by an always-on key holder (tier `standard`) or a Secure
Enclave key with Touch ID (tier `strict`, the automatic holder is not a recipient at all), with an offline
recovery key, an audit log on both sides, and detection as a two-agent chain that masks first and scrubs
by level.** Order: a crypto spike first (section 17), then small PRs.

The recommendation stands under open decision O1 (a machine path to scrubbing for the level `autonomous`
changes redaction decision 3) and O4 (root on a running host moves partly into the threat model).

**Name.** "Vault" is taken twice: `src/feeders/token-vault.ts` (feeder refresh tokens the service decrypts
itself) and the glossary entry "Tresor / vault: second copy of every identity" (`docs/glossary.md:223`).
This document therefore says **sealed entry** (German: *versiegelter Eintrag*), **sealed store** for the
whole, **key holder** (*Schlüsselhalter*) and **release** (*Entsiegelung*). Code would live in
`src/sealed/`; nothing is called vault. Relation to the token vault: section 1, last row.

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
| Personal data | a sensitive **class**, not refused: `pd-email`, `pd-phone`, `pd-kw` (`geburtsdatum`, `date of birth`, …); no detector for tax IDs, insurance or ID card numbers | `docs/approval-modes.md` §5.3 (row `personal-data`), `src/decision/policy/ruleset.ts:253-255` |
| External judge (JEV) | JEV is the external reranker and judge (TypeSafe AI, USA): search stage c and the quote support of the extraction send text there | `docs/search/stages-b-c.md` (top), `src/extraction/support.ts:10`, `docs/security/threat-model.md` B10 |
| Secrets and JEV | passages whose text holds a secret stay in stages a and b and are never sent to stage c, counted without content (D406) | `src/search/search.ts:438-456`, commit `48376d6` |
| Redaction | removes the content of a whole target (`rule/<id>`, `source/<id>`, `entity/<id>`, `link/<id>`), all versions; one trigger exemption on history; only a person with `redact` on the approval channel | `docs/redaction.md` §0 (decisions 1–3), §1, `docs/architecture.md` §1 invariant 1 |
| Backup and export keys | one age X25519 key per scope; **the service holds the identities** (`GROUNDNOTE_KEY_DIR`) and decrypts its own copies | `src/keys/directory.ts`, `src/keys/age.ts`, `docs/redaction.md` §9 |
| Data at rest | volume encryption mandatory, SQLCipher rejected; application-level field encryption named "only for erasure" because it breaks FTS | `docs/security/data-at-rest.md` (options table) |
| Export | allowlist `EXPORTED_TABLES`, deny list `NOT_EXPORTED_TABLES`; a test fails for a table in neither | `src/export/export.ts:14`, `:26`, `docs/architecture.md` §4.4 |
| DMS text | Groundnote takes the OCR text of a Paperless-ngx document over as attachment text when a sender names `paperless:<id>` | `src/attachments/paperless.ts:6-11` |
| Rights | `read`, `propose`, `decide`, `redact`; channel maxima: `mcp` read+propose, `api` read+propose, `approval` read+decide+redact | `src/auth/scope-check.ts:14-38`, `docs/architecture.md` §5.1 |
| Threat model | "A malicious operator with root on the host" is **out of scope** | `docs/security/threat-model.md` "Out of scope" |
| Token vault | feeder refresh tokens, age-encrypted to the **instance key the service holds**; service-readable by design | `src/feeders/token-vault.ts:6-11`, `:45-50` |

Consequences: (a) a tax ID or a date of birth in a mail is stored, indexed, embedded, sent to the extractor
and, in a passage or quote window, possibly to JEV; (b) everything Groundnote encrypts today the host can
decrypt. The token vault and the scope keys protect data **leaving** the host; sealed entries protect data
**from** the host. The token vault stays as it is: a feeder must renew its token unattended, which a
sealed entry by definition cannot do.

## 2. Scope of the proposal

In: sealed entries per scope bound to a subject; values and documents; release per operation; key holders
and tiers; audit; reference contract; MCP and HTTP; maintenance; detection chain and retroactive pass; the
generic DMS contract; the generic profile model; setup guidance. Out: the operator's own profile database
(planned elsewhere; this document fixes only the contract it uses), the operator-specific DMS migration
plan, and any change to the token vault or the scope keys.

## 3. Threat model

Extends `docs/security/threat-model.md`. New assets, boundaries and attackers; existing rows keep their
meaning.

**Assets.** S-values and S-documents (plaintext of sealed entries); holder private keys; the recovery key;
the release audit (who saw what for which operation).

**New boundaries.**

```
 caller (MCP / API, right sealed-release) ──▶ [B11 release request] ──▶ scope file: request row
 always-on / interactive holder ──▶ [B12 key-holder channel, holder dials out] ◀── ciphertext + request
 document archive (DMS) ◀────────▶ [B13 DMS adapter: fetch original, write stub, scrub]
```

**What each position sees.**

| Position | Sees | Does not see |
|---|---|---|
| Copy of the disk, a backup, an export (with the scope backup key) | metadata (section 6.2), ciphertext, release audit | any value or document |
| Root on the **running** host | the same, plus plaintext of releases **in flight** (process memory, at most `delivery_ttl_s`) | plaintext of entries nobody releases; any holder key |
| Root on the running host, active | can file release requests in the name of a grant | can obtain `strict` entries only through a Touch ID prompt that shows scope, kind, subject and purpose |
| Holder machine taken over (always-on) | every `standard` entry it is a recipient of, given the ciphertext | `strict` entries (not a recipient) |
| Interactive holder stolen, locked | nothing (Secure Enclave key, Touch ID / passcode) | — |
| Agent with `sealed-release` | one value per granted release | standing access, lists of values |

**Attackers and controls.**

| # | Attacker | Control | Remains |
|---|---|---|---|
| A8 | Reads disk, backup, bucket or export | Ciphertext only; no hash or HMAC of any value is stored (low entropy: an 11-digit tax ID is brute-forced in hours from a hash); values padded to 256-byte buckets, documents to 64 KiB | count, kinds, subjects, times |
| A9 | Root on the running host (moves partly **into** scope, O4) | No holder key on the host, ever. Releases need a purpose and an operation, are capped per entry, operation and day **on the holder**, journaled **on the holder** before decryption, reconciled weekly against the host's log; `strict` entries are cryptographically out of the automatic holder's reach | plaintext of what root makes the automatic holder release within its caps, and of releases in flight |
| A10 | Clone of the host (snapshot, rescue boot) that answers as the host | The holder authenticates the host by a pinned key, which a clone carries along; therefore also: an optional out-of-band **pre-release check** command on the holder (for example a cloud provider API: no rescue boot, no new image, no new server since the last release), caps, stop until reset on any finding, an event notification per release (section 5.5) | a clone within the caps before the operator reacts; detection, not prevention, for `standard` |
| A11 | Host serves the wrong ciphertext ("release s0003 for payroll", but sends the blob of s0009) | The plaintext is an envelope that names scope, id, version, kind and subject; the holder compares it with the request after decryption and refuses and alarms on a mismatch (section 4.4) | — |
| A12 | Prompt injection makes an agent request a release and pass the value on | Purpose code from a fixed list, operation id, single-use delivery, per-grant caps on the host, holder caps; the answer marks the value `do-not-store`; a proposal that contains a sealed kind is refused (section 12) | what the agent does with a released value in its own context (B7 stays the client's boundary) |
| A13 | Detection misses a value (false negative) or scrubs the wrong span (false positive) | Two independent agents; checksums for numeric kinds; mask on first detection; scrub only at level `autonomous` with agreement and an exact subject, otherwise by a person; a sealed copy exists before any scrub | values without a detector (free-form IDs) stay plain until the retroactive pass or a person seals them |
| A14 | DMS keeps copies (OCR text, archive version, thumbnails, trash, its own backups) | The DMS adapter scrubs all known copies and reports each; scrub only after the sealed copy is verified decryptable | the DMS's own backups until their retention ends |

**Residual risks to accept explicitly**: A9 and A10 for `standard` entries (the price of automatic
releases), A12 after delivery, A14 for DMS backups. The security review should test A9–A11 against the
release protocol in section 5.4.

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
| Always-on holder | preferred: a Secure Enclave P-256 key **without** user presence (non-exportable; spike S3); fallback: X25519 identity file `0600` under full-disk encryption | `age1tag1…` or `age1…` | must work unattended; a copied file is the weakness of the fallback |
| Interactive holder | a dedicated Secure Enclave P-256 **key-agreement** key with access control "biometry, current set" | `age1tag1…` (stanza `p256tag`) | the Secure Enclave knows only NIST P-256; X25519 cannot live there |
| Recovery | X25519 identity generated offline, printed | `age1…` | printable (`AGE-SECRET-KEY-1…`), readable by every age implementation |

**Verified in this repo (2026-11-09):** the pinned `age-encryption` 0.3.1 encrypts to `age1tag1…`
recipients: `TagRecipient` takes a 33-byte compressed P-256 point, encapsulates with HPKE DHKEM(P-256,
HKDF-SHA256) and writes a `p256tag` stanza (`node_modules/.pnpm/age-encryption@0.3.1/node_modules/age-encryption/dist/recipients.js:225-249`;
`Encrypter.addRecipient` names the type, `dist/index.d.ts:112-116`). Encryption therefore needs no plugin
and no native code on the host.

**Not verified, spike S1:** that the decapsulation of such a stanza can run with the shared secret from a
CryptoKit `SecureEnclave.P256.KeyAgreement.PrivateKey` (Apple documents this key type; the HPKE key
schedule after the raw ECDH secret then runs in software on the holder). Expected to work, to be proven
with a round trip typage → Swift companion → plaintext.

**Secretive.** Secretive keys are Secure Enclave P-256 keys, non-exportable, reachable by other programs
only through the SSH agent protocol, which offers signing and no key agreement. ECDSA signatures from the
Secure Enclave are randomized, so no stable key can be derived from a signature either. **Expected result
of spike S2: Secretive cannot unwrap.** The interactive holder needs its own key-agreement key in a small
companion (CryptoKit, same Touch ID mechanism Secretive uses). A Secretive key may still authenticate the
holder on the key-holder channel, where a signature is exactly what is needed.

**Post-quantum.** Tax and pension numbers live for decades, so "harvest now, decrypt later" matters more
here than for backups. typage offers hybrid ML-KEM recipients (`age1pq1…`, `age1tagpq1…`); the Secure
Enclave does no ML-KEM, and whether age allows mixing hybrid and classical recipients in one file is
unchecked. Start classical, decide in O9.

### 4.3 Where encryption happens

- **On the host** (detection chain, DMS migration, API create): the plaintext is on the host anyway (it is
  in the source or the request). The service encrypts to the public recipients of the scope's holder set
  and drops its buffers. The file key exists only during that call. Node cannot `mlock` or reliably zero
  memory; the honest statement is "never written, never logged, not kept", not "never in RAM".
- **Before the host** (preferred for new manual entries, for example an ID scan from the operator's
  machine): `groundnote sealed create --file …` fetches the recipient set, encrypts locally and uploads the
  ciphertext. The host cannot check X25519 stanzas against recipients (age stanzas are anonymous; only
  `p256tag` carries a 4-byte recipient tag), so the always-on holder test-unwraps every new blob's header
  and compares the envelope (`sealed-verify`, section 5.4); a blob that fails is reported and not counted as
  sealed. The recovery stanza is proven only by the recovery drill (section 5.6).

### 4.4 The plaintext envelope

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
}).strict();
```

age has no associated data; the envelope binds the blob to its metadata instead. A holder refuses a
decrypted envelope whose `scope`, `sid`, `version`, `kind` or `subject` differ from the request (A11).

## 5. Key holders, tiers and the release protocol

### 5.1 Tiers per scope

| Tier | Recipients of every blob | Who can release |
|---|---|---|
| `standard` | always-on holder(s) + interactive holder(s) + recovery | the always-on holder automatically under its policy; an interactive holder when asked |
| `strict` | interactive holder(s) + recovery | only an interactive holder, Touch ID per release |

The tier is a property of the recipient set, so it is enforced by cryptography, not by policy. Per scope
in `groundnote.json`, with a per-kind floor (documents default `strict`, O5). "Always-on only" later is a
holder set without interactive holders, chosen from the measurements of section 7.3. Changing a tier
means re-sealing (5.6).

```jsonc
"sealed": {
  "max_document_bytes": 20971520,
  "kinds": {
    "tax-id":            { "form": "value",    "detector": "tax-id-de" },
    "pension-insurance-no": { "form": "value", "detector": "pension-no-de" },
    "id-card-no":        { "form": "value",    "detector": "id-card-no-de", "valid_until": true },
    "date-of-birth":     { "form": "value",    "detector": "dob" },
    "id-card-scan":      { "form": "document", "detector": "mrz", "min_tier": "strict", "valid_until": true }
  },
  "purposes": ["tax-filing", "payroll", "social-insurance", "identity-check", "authority-request", "contract"],
  "release": { "auto_wait_s": 20, "interactive_ttl_s": 900, "delivery_ttl_s": 300 },
  "scopes": {
    "acme": { "tier": "standard", "holders": ["kh-home", "kh-laptop"], "recovery": ["kh-paper-1"], "detection": "partial" }
  }
}
```

Like the approval mode (`docs/approval-modes.md` §1 M2), tiers, holder sets and detection levels are set
only in `groundnote.json`; no MCP tool, route or form changes them.

### 5.2 Holders are registered, not configured with keys

Holder ids in the config name rows of `key_holder` in `ops.sqlite`, registered through the ops socket like
scope keys (`docs/redaction.md` §9: CLI writes, service registers): `groundnote keyholder enroll --id
kh-home --kind always-on` prints a challenge; the holder answers with its recipient and an auth public key,
signs the challenge and decrypts a test blob encrypted to the new recipient (proof of possession). Only
public material reaches the host.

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
   notifications only detect. Hence `strict` here: the automatic holder must be unable to decrypt what
   matters most.
5. **A headless session cannot reach the login keychain**, so an unattended holder keeps its key in a file
   or in a Secure Enclave key without user presence (spike S3).
6. **Notification by state change** to a service the operator sees on the road, one "event" per send.

Sealed entries differ in one point: the unlock agent sends a key to the host; a key holder here **never**
sends a key. It decrypts locally and returns only the plaintext of one entry version.

### 5.4 Release protocol

```
caller ──POST release {purpose, operation}──▶ host: checks, request row, wait ≤ auto_wait_s
holder ──GET /keyholder/v1/requests (long poll, signed)──▶ host: request + blob
holder: policy → pre-release check → journal append → decrypt → envelope check
holder ──POST /keyholder/v1/requests/<rid> {outcome, plaintext?} (signed)──▶ host: outcome row
host ──value once──▶ caller (or caller fetches once within delivery_ttl_s)
```

1. **Host checks** (in this order, first failure answers): grant has `sealed-release` on the scope; entry exists in
   the scope (`sealed-unknown` otherwise, also for other scopes); not locked or deleted; `purpose.code` in
   `sealed.purposes`; `purpose.note` (≤ 200 chars) and `operation.id` pass `findSecrets` and every sealed
   detector (`purpose-sensitive`); host-side caps per grant (default 20 releases a day, 5 per operation).
   Then a `sealed_release` row and, for `standard`, a wait of up to `auto_wait_s`.
2. **The holder** connects outbound (O3: HTTPS long poll on a separate listener bound to a private
   interface, requests and answers signed with the holder's auth key, host pinned). It receives release id,
   scope, ref, kind, subject, version, purpose, operation, requester (grant id; person e-mail or service
   name), tier and the blob.
3. **Always-on policy**: the tier is `standard`; no stop is set; the operator's optional
   `pre_release_check` command exits 0 (5.3 item 3); caps per entry (3 a day), per operation (10), per
   scope (50) and per day overall; then a hash-chained **journal line on the holder** (release id, ref,
   version, purpose, operation, requester, time in UTC) **before** decrypting; then decrypt, envelope
   check (4.4), answer. Any refusal names a reason code, never more.
4. **Interactive holder**: the companion shows a notification; the Touch ID prompt text names scope, kind,
   subject label, purpose and requester (spike S5: the text is part of the system prompt). Denial and
   timeout are outcomes too.
5. **Host**: writes the outcome row (holder id, signature, decided_at, reason), keeps the plaintext in
   memory for the waiting caller or until one fetch or `delivery_ttl_s`, whichever is first, then drops it.
   Never on disk, never in a log, never in a cache. A second fetch is `410 release-consumed`.

A release is **single-use and per operation**: no grant holds standing access, no session caches a value,
and "the same operation again" is a new, counted release (O8).

### 5.5 Notifications

The holder sends an event per release of a `strict` entry, per denial by cap or check, per stop, and per
reconcile mismatch (7.2) to the operator's notifier (a webhook such as a dead-man service, as the backup
uses `backup.deadman_url`); automatic releases go into a daily digest unless the operator wants each one
(O10).

### 5.6 Loss, rotation, recovery

| Event | Effect | Steps |
|---|---|---|
| Always-on holder lost or replaced | `standard` releases wait for an interactive holder | `keyholder revoke kh-home`; enroll the new one; **re-seal** every `standard` entry through the interactive holder (one Touch ID per batch if spike S5 allows, otherwise per entry) |
| Interactive holder lost | `strict` entries only through recovery | revoke; **recovery ceremony**: on an offline machine `groundnote sealed recover --in <ciphertext export> --identity <paper key>` decrypts and re-seals to the new interactive recipient; upload |
| Recovery key lost or exposed | none at once | new recovery key, re-seal all through the holders, destroy the old paper |
| A holder compromised (not just lost) | its recipient opens every blob it is in | as "lost", then a person shreds the superseded blobs (section 10); backups keep them until `backup.retention_days`, or shorter by rotating and discarding the scope backup key (`docs/backup.md` "Rotate and discard") |
| All holders and the recovery key lost | entries cannot be opened | by design; metadata remains, delete them |

**Re-seal** = the holder decrypts, checks the envelope, encrypts the same envelope with a **new file key** to
the new recipient set and uploads; the host stores it as a new blob generation of the same version. The
plaintext never passes the host during re-seal. Routine rotation of a holder key is enroll, re-seal,
revoke, shred.

**Recovery key.** Generated with `age-keygen` on an offline machine, printed (text and QR), two copies in
separate physical places; only the recipient is registered. Optional: split the identity string with an
established Shamir tool (for example 2 of 3); Groundnote does not implement Shamir. **Recovery drill**: a
canary entry (kind `canary`) per scope, decrypted offline with the paper key at least yearly; the operator
records `sealed.recovery_attested_at`, and `doctor` fails `sealed-recovery` after 365 days, like
`at_rest.attested_at` (`docs/security/data-at-rest.md`).

## 6. Data model

### 6.1 Where

Tables in the **scope file** (O2): scope separation, `meta.scope`, the open check, the scope lock, copy
backups, restore and the restore probe apply unchanged (`docs/architecture.md` §4.3,
`docs/backup.md`). The alternative, a separate `sealed/<scope>.sqlite`, would need its own path through
backup run, probe, restore and doctor. New tables are append-only by trigger (invariant 1) and are
classified in `REDACTION_COLUMNS` (`src/db/redaction-columns.ts:89`) and in the export lists
(`src/export/export.ts:14`, `:26`), so the existing table-counting tests force a decision for each.

No sealed table appears in any FTS, lexical, vector or passage index, and `DERIVED_PURGES`
(`src/redaction/derived.ts:126`) gets no entry because there is nothing derived.

### 6.2 Tables (scope file, migration `00NN-sealed.ts`)

| Table | Columns | Plaintext metadata | Ciphertext |
|---|---|---|---|
| `sealed_entry` | `id` (`<scope>-s<nnnn>`), `seq`, `kind`, `form`, `subject_type`, `subject_ref`, `created_at`, `created_by` (grant), `origin` (`manual`, `client`, `chain:<candidate>`, `dms:<adapter>:<doc>`) | all | — |
| `sealed_version` | `entry_id`, `n`, `valid_until` (date, kinds with `valid_until`), `document_date` (date), `media_type`, `size_bucket`, `created_at`, `created_by` | all | — |
| `sealed_blob` | `entry_id`, `n`, `gen`, `recipients` (JSON list of holder ids), `tier`, `blob` (age file), `blob_sha256`, `verified_at`, `verified_by` | all but `blob` | `blob` |
| `sealed_event` | `entry_id`, `kind` (`lock`, `unlock`, `tier-change`), `at`, `by`, `reason_code` | all | — |
| `sealed_release` | `id`, `entry_id`, `n`, `purpose_code`, `purpose_note`, `operation_id`, `requester_grant`, `requester_label`, `tier`, `requested_at`, `expires_at` | all (note scanned, 5.4) | — |
| `sealed_release_outcome` | `release_id`, `outcome` (`released`, `denied`, `expired`), `reason_code`, `holder_id`, `holder_sig`, `decided_at`, `delivered_at` | all | — |
| `sealed_candidate` | `id`, `location` (ref + segment + offsets), `kind`, `detector`, `checksum_ok`, `subject_ref`, `verdict` (V), `outcome`, `entry_id`, `state` (`masked`, `sealed`, `scrub-pending`, `scrubbed`, `dismissed`) | all, **no value** | — |

`ops.sqlite`: `key_holder` (`id`, `kind`, `recipient`, `auth_key`, `enrolled_at`, `revoked_at`),
`sealed_revocation` (scope, entry id, at: the deny list holders mirror), and the existing `redaction_log`
journal for deletions (section 10).

`subject`:

```ts
const Subject = z.discriminatedUnion("type", [
  z.object({ type: z.literal("entity"), ref: z.string().regex(/^entity\/[a-z][a-z0-9-]{1,39}-e\d{4,}$/) }), // same scope, entity type in sealed.subject_types (default person, organisation)
  z.object({ type: z.literal("external"), system: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), key: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/) }), // opaque id in an operator database; scanned like a purpose note
]);
```

No free-text label exists on purpose: a label is where someone would type the number.

### 6.3 Single writer per field

| Field | Writer |
|---|---|
| `sealed_entry`, `sealed_version`, `sealed_blob` gen 1 | service, `src/sealed/store.ts`, from create paths (API, MCP, chain, DMS, client upload) |
| `sealed_blob` gen > 1, `verified_*` | service, on a signed holder upload (re-seal, `sealed-verify`) |
| `sealed_event` | service, from the approval channel (person) only |
| `sealed_release` | service, from a caller with `sealed-release` |
| `sealed_release_outcome` | service, on a signed holder answer or on expiry; the holder is its author |
| `sealed_candidate` | detector D (row), verifier V (`verdict`), policy (`outcome`, `state`) |
| content removal (blob, scrub) | the redaction tombstone (`src/redaction/redact.ts`) with new target kinds (section 10) |
| `key_holder`, `sealed_revocation` | service via the ops socket |

## 7. Audit and measurement

### 7.1 Audit on the host

Every request, its outcome, the holder, the purpose, the operation and the requester are rows (6.2); no
value, no hash of a value. Readable by persons with `decide` on the scope on the approval page
"Releases", and as `GET /v1/sealed/releases?scope=&from=&to=` (approval channel). Process logs carry
release id, scope, kind, outcome, reason code (threat model "Logging"), never purpose notes.

### 7.2 Audit on the holder and reconcile

The holder journal (JSONL, hash-chained, `0600`, outside any synced folder) is the authoritative copy
against A9. Weekly, `groundnote sealed reconcile` lets each holder send a signed digest (count and chain
head per day); every `released` row on the host must have a journal line and the reverse. A mismatch is an
alarm (5.5), not a log line.

### 7.3 Weekly counts

`groundnote sealed stats [--weeks 8] [--json]`: per scope, tier, holder and outcome, counts per ISO week,
median time to decision, expiries (interactive holder unreachable), denials by reason, releases per
purpose. Also on the approval page and in `doctor` as information. This is the basis for the later choice
"always-on only" (5.1): few `strict` releases, long waits and no denials over months argue for it; any
denial argues against.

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
the value only through a release (section 9). An unversioned ref resolves to the current version at the
time of the call; a pinned version stays resolvable after a change (`current: false`) until it is
shredded.

**Visible without a release** (right `read`):

```ts
const SealedMeta = z.object({
  contract: z.literal("groundnote-sealed/1"),
  ref: SealedRef,                      // always with @n
  kind: SealedKind, form: z.enum(["value", "document"]),
  subject: Subject,
  status: z.enum(["active", "locked", "deleted"]),
  version: z.number().int(), current: z.boolean(), versions: z.number().int(),
  tier: z.enum(["standard", "strict"]),
  valid_until: IsoDate.nullable(), document_date: IsoDate.nullable(),
  document: z.object({ media_type: z.string(), size_bucket: z.number().int() }).nullable(),
  created_at: IsoInstant, changed_at: IsoInstant,
}).strict();
```

Not visible: value, content, file name, exact size, release history (separate read, 7.1).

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
| `purpose-missing`, `purpose-unknown`, `purpose-sensitive`, `operation-missing` | 422 | release request incomplete or carrying a sensitive value |
| `release-pending` | 202 | waiting for a holder; poll the release |
| `release-denied` | 403 | a holder refused; `reason`: `cap`, `stopped`, `pre-check`, `user-denied`, `envelope-mismatch` |
| `release-expired`, `release-consumed` | 410 | too late, or already delivered once |
| `holder-unavailable` | 503 | no holder of the needed tier connected within the wait |
| `rate-limited` | 429 | host-side cap per grant |

**Versioning.** Every answer names `contract`. Additive fields keep `/1`; a changed meaning or a removed
field is `/2`, announced in `CHANGELOG.md` with a migration note; `/1` is served for one minor release
alongside.

## 9. HTTP API and MCP

New rights: `sealed-write` (create, new version) on `mcp`, `api` and `approval`; `sealed-release` (request a release) on
`mcp` and `api`. Lock, unlock, tier change, shred and delete only on the **approval channel** by a person
(`decide` for lock/unlock, `redact` for shred and delete). A service grant may hold `sealed-release` (a profile
database backend, for instance), but every release still needs purpose, operation and a holder.

| Route | Channel, right | Does |
|---|---|---|
| `POST /v1/sealed` | api, `sealed-write` | create `{scope, kind, subject, value}` or multipart document, or `{…, blob}` sealed by the client; 201 with `SealedMeta` |
| `POST /v1/sealed/:scope/:sid/versions` | api, `sealed-write` | new content version |
| `GET /v1/sealed?scope=&subject=&kind=` | api, `read` | list metadata, 50 per page |
| `GET /v1/sealed/resolve?ref=` | api, `read` | metadata of one ref |
| `POST /v1/sealed/:scope/:sid/releases` | api, `sealed-release` | `{purpose: {code, note?}, operation: {id, kind?}, version?}` → 200 with the value, or 202 `release-pending` with `release_id` |
| `GET /v1/sealed/releases/:rid?wait=30` | api, `sealed-release`, same grant | status, or the value once |
| `POST /approval/sealed/:scope/:sid/{lock,unlock,tier}` | approval, person | events |
| `POST /v1/redactions` (existing) | approval, `redact` | delete and shred (section 10) |
| `/keyholder/v1/*` | key-holder channel, holder signature | requests, outcomes, re-seal uploads, `sealed-verify`, revocation list |

MCP tools (scope named in every call, `docs/agents.md` §1): `sealed_list`, `sealed_resolve`, `sealed_create`
(right `sealed-write`), `sealed_release` (right `sealed-release`; returns the value or `release-pending` with `release_id`),
`sealed_release_status`. A released value comes in its own block `{kind: "sealed-value", ref, handling:
"do-not-store", value}`; a document as an embedded resource with its media type, up to a size cap that
spike S7 sets (MCP client support for blobs to check). The tool descriptions say: name the operation, use
the value for that operation only, never write it into a proposal, a mail draft or another memory. There is
no tool to lock, delete or change a tier.

## 10. Maintenance: create, change, lock, delete, versions

- **Create**: section 4.3; the always-on holder runs `sealed-verify` on the new blob within minutes
  (`verified_at`); an unverified blob older than an hour is a `doctor` warning.
- **Change**: a new content version (new file key); old versions stay releasable when pinned.
- **Lock / unlock**: a person on the approval page; a locked entry answers `423` to every release; the
  lock list is mirrored to holders as defence in depth.
- **Shred a version or a blob generation**: a redaction tombstone with new target kinds
  `sealed/<scope>/<sid>@<n>` and `sealed-blob/<scope>/<sid>@<n>#<gen>`; `blob` gets its redacted value (NULL),
  frame columns stay (`docs/redaction.md` §3.6 extends the registry for this).
- **Delete** (final): a tombstone on `sealed/<scope>/<sid>` with the new category `sealed-delete`: every
  blob of every version is removed in the same statement, `secure_delete` and `VACUUM` as for every
  redaction (`docs/redaction.md` §0 decision 4). Then:
  1. the tombstone is journaled in `ops.sqlite` (`redaction_log`) and **replayed on every restore**
     (`docs/redaction.md` §7), so a restored file loses the entry again;
  2. the id goes on `sealed_revocation`; holders refuse it forever, also against a host restored from an
     older state;
  3. older backup copies still hold the blob until `backup.retention_days`
     (`docs/backup.md` §"Rotate and discard"); the approval page names that date as for any erasure, and
     "rotate and discard" of the scope backup key cuts it short. Litestream replicas follow the existing
     reseed rule (`docs/backup.md` "Reseed after a redaction").
  "Final" therefore means: unreleasable at once, physically gone from live data at once, gone from backups
  after their retention.

## 11. Detection and sealing chain

### 11.1 Agents

| Step | Agent | Sees | Writes |
|---|---|---|---|
| D detect | deterministic detectors per kind: checksum-validated numbers (tax ID, pension insurance number, ID card number; algorithms to be checked against the official specifications in PR 8), dates next to `pd-kw` keywords (existing, `docs/approval-modes.md` §5.3), MRZ lines in OCR text, the DMS's document type | the text at intake, before extraction | `sealed_candidate` with location, kind, detector, `checksum_ok`; the span is **masked at once** |
| V cross-check | an independent judge: another method than D (a model or a rule set), with no access to D's reasoning | the window around the candidate **with the value replaced by a placeholder** (`⟦tax-id candidate⟧`) and the entity candidates of `entity_resolve`; never the value, so a model may run at an external provider | `verdict`: kind plausible yes/no, subject entity or `unresolved` |
| Policy | code, no model (as `docs/approval-modes.md` M1) | D, V, the scope level | `outcome` |

Document images never go to a model: documents are detected by DMS metadata and MRZ text only.

### 11.2 Levels per scope (`sealed.scopes.<s>.detection`)

| Level | D hit | D and V agree, checksum ok, subject exact or alias | anything else |
|---|---|---|---|
| `autonomous` | masked | sealed and **scrubbed** without a person | sealed, scrub waits for a person |
| `partial` (recommended default) | masked | sealed; scrub waits for a person | sealed, scrub waits for a person |
| `off` | nothing | nothing | nothing |

Always a person, in every level (like mandatory exceptions, `docs/approval-modes.md` §5.4, not
configurable): V disagrees, subject unresolved or ambiguous, form `document`, the first retroactive pass of
a scope, and any candidate in a rule a person confirmed. Seal before scrub, always: no scrub without a
`verified_at` blob.

**Mask** means: every path that lets text leave renders the span as `⟦sealed: groundnote:sealed/<scope>/<sid>⟧`
or `⟦sealed candidate: <kind>⟧`: extraction context packs, quote support, stage c, MCP and API answers,
the approval pages, the Markdown export. One function (`src/sealed/mask.ts`) and one registry of read paths
with an architecture test, analogous to `docs/redaction.md` §5.6 and §6.

**Scrub** means: the stored source text and rule versions lose the value physically. The redaction model
removes whole targets only, all versions (`docs/redaction.md` §1). Scrubbing a span needs either a
**version-level** tombstone plus a new source version with the placeholder (the quote re-check then sends
rules that quoted the value back to review, `docs/architecture.md` invariant 3), or a span-level exemption.
For `autonomous` it also needs a **machine** path to that tombstone, which redaction decision 3 forbids
today. Both are O1.

### 11.3 Retroactive pass

`groundnote sealed sweep --scope <s> --dry-run` counts candidates per kind and location (sources,
attachments with OCR text, segments, rule versions, passages) without writing; the real run writes
candidates and masks; the first pass of a scope always ends at "scrub waits for a person" (batch on the
approval page). The DMS sweep runs through the adapter (section 13) in the same way.

## 12. Interaction with existing paths

| Path | Rule | Where |
|---|---|---|
| Secret scan | unchanged; additionally each sealed detector runs at proposal intake: a hit is `422 sealed-value-detected`, nothing stored, a content-free finding row (pattern of `secret_finding`) | `src/decision/policy/intake.ts`, `secrets.ts` |
| Extraction | detectors run at source intake before a job is queued; packs carry masks only; a job for a source with unresolved candidates waits for D/V | `src/extraction/jobs.ts`, `pack.ts` |
| Search stages a, b | sealed tables are never indexed; masked spans are replaced before indexing, so a value is not findable by its digits | `src/search/lexical/`, `semantic/` |
| JEV (stage c, quote support) | masked text only; candidates withheld like secrets (D406) | `src/search/search.ts:438-456`, `src/extraction/support.ts` |
| Prompts (MCP prompts, instructions) | never contain values; tool descriptions carry the handling rule | `src/mcp/prompts.ts`, `instructions.ts` |
| Export | metadata and ciphertext of sealed tables, masks in text, release audit; never a plaintext value; `manifest.format` becomes `groundnote-export/3` (breaking for export consumers, O6) | `src/export/export.ts` |
| Backup, restore, probe | unchanged: blobs are bytes in the scope file; the scope backup key reveals only ciphertext; deletions replay from the journal | `docs/backup.md`, `docs/redaction.md` §7 |
| Logs | ids, kinds, outcomes, reason codes; never values, purpose notes, blobs or holder keys; the logging test gains a sealed value and a purpose note | threat model "Logging" |
| Doctor | `sealed-holders` (each scope has a holder set of its tier, none revoked), `sealed-unverified`, `sealed-recovery`, `sealed-reconcile`, `sealed-candidates-stale` | `src/ops/` |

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
}).strict();

interface DmsAdapter {
  readonly id: string;                                         // "paperless-ngx" as the reference adapter
  candidates(since: IsoInstant): AsyncIterable<{ docId: string; documentType: string | null; created: IsoDate }>;
  fetchOriginal(docId: string): Promise<{ bytes: Uint8Array; mediaType: string; ocrText: string | null }>;
  writeStub(docId: string, stub: DmsStub): Promise<{ stubDocId: string }>;
  scrubOriginal(docId: string): Promise<{ removed: Array<"original" | "archive" | "thumbnail" | "ocr-text" | "notes" | "trash">; complete: boolean }>;
}
```

Order per document: fetch → detect (DMS type, MRZ) → seal → `sealed-verify` → write stub → scrub (level
`autonomous` never applies to documents, 11.2, so a person approves) → mark `scrubbed` only when
`complete` is true. The stub holds no number and no image. What the adapter cannot reach (the DMS's own
backups, a consumption mailbox, a scanner's outbox) is listed by the adapter's documentation and named on
the approval page. OCR text that Groundnote already took over from the DMS (`src/attachments/paperless.ts`)
is covered by the retroactive pass of section 11.3.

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
`SealedMeta` (never values). **Profile in another operator database**: the record stores `SealedRef`s per
field and `subject: {type: "external", system, key}` on the Groundnote side; it resolves metadata with
`read` and asks for a value with `sealed-release`, purpose and operation like any caller. Groundnote cannot check an
external subject; the binding is the operator database's responsibility.

## 15. Setting it up with an AI assistant

The operator guide (`docs/sealed.md`, PR 12) is written so that an assistant can walk the operator through
it, with three rules the guide states first: the assistant never reads, prints or stores a holder identity
or the recovery key; the recovery key is generated in a terminal the assistant does not see; the assistant
never releases a value to "test" the setup, it uses the canary entry.

Steps: (1) choose per scope tier and detection level; (2) generate and print the recovery key offline,
register its recipient; (3) enroll the always-on holder (spike S3 decides key form), set its caps, its
optional pre-release check and its notifier; (4) install the companion on the interactive holder, enroll
it; (5) write `sealed` into `groundnote.json`; (6) `groundnote doctor` until `sealed-*` pass; (7) seal and
release the canary per tier; (8) recovery drill with the paper key; (9) `sweep --dry-run`, then the first
pass. Each step names its check, so the assistant can prove it instead of claiming it.

## 16. Personal data of third parties

Sealed entries mostly concern people other than the operator (employees, family members, customers).

- **Lawful basis** per kind and purpose: the operator names it (often a legal obligation, Art. 6(1)(c)
  GDPR, for payroll and tax; a contract, Art. 6(1)(b); consent where nothing else applies). The purpose
  list in `groundnote.json` is the place to tie each code to its basis.
- **Data minimisation**: seal only what an operation needs; a document kind may carry a note to black out
  fields the purposes do not need. National rules on copying identity documents may apply (for example in
  Germany the ID card act's rule on copies); the operator checks them, this document gives no legal advice.
- **Erasure**: delete is final as in section 10, with the backup retention as the outer deadline, the same
  contract as redaction (`docs/security/data-at-rest.md` "Erasure").
- **Records**: the release audit doubles as evidence of purpose limitation; whether a data protection
  impact assessment is needed is the operator's call (identity documents of employees at scale suggest it).

## 17. Order

Small PRs; each ends with tests and its docs. Spike first, nothing merged into `src/` before it is decided.

| PR | Content | Acceptance |
|---|---|---|
| 0 | this proposal, threat model rows A8–A14, B11–B13, glossary terms (sealed entry, key holder, release, and "tombstone seal" set apart, O13) | security review done; O1–O4 and O13 decided |
| 1 | **crypto spike** (separate directory, not shipped): S1 typage `age1tag1` → CryptoKit Secure Enclave key-agreement round trip with Touch ID; S2 Secretive (expected: not usable); S3 always-on holder: Secure Enclave key without presence from a user agent after reboot and login, else file key; S4 interop with an existing Secure Enclave age plugin on `p256tag`; S5 Touch ID prompt text and batch reuse; S6 plaintext lifetime in Node (heap snapshot after delivery); S7 document round trip times and MCP blob support | a written result per question (works / does not, with output); key form per holder kind decided |
| 2 | schema, store, create paths (API, CLI client-side), registries, export lists, architecture test: `src/search/**`, `src/extraction/**`, `src/export/**` may not import `src/sealed/store.ts` | table-count tests pass with every new column classified; a scope file, a copy backup and an export contain no plaintext of a test value (byte search); envelope round trip |
| 3 | `key_holder` registry, `keyholder enroll|revoke|list`, proof of possession, tiers in config | enroll refuses a holder that cannot decrypt the test blob; `strict` blobs never list an always-on recipient (property test) |
| 4 | release protocol, key-holder channel, host audit, reference always-on holder (CLI daemon) with caps, journal, pre-release check, notifier | end-to-end release with a fake holder; envelope mismatch refused and alarmed; caps hold; journal line written before decryption; plaintext never in logs (log test) or on disk |
| 5 | reference contract, `resolve`, MCP tools, HTTP routes, errors | contract tests for every error code; `release-consumed` on second fetch; cross-scope ref → `scope-not-allowed`, no existence leak |
| 6 | interactive holder companion (Swift, Secure Enclave, Touch ID), its own package | release of a `strict` entry with Touch ID; denial and timeout recorded |
| 7 | maintenance: lock, versions, shred, delete via redaction targets, revocation list, restore replay, doctor checks | delete → restore of an older copy → entry deleted again and holder refuses; `secure_delete` evidence as in `test/db/redaction-triggers.test.ts` |
| 8 | detectors (checksums verified against official specifications), intake refusal `sealed-value-detected`, masking at all read paths, JEV withholding | a value in a mail never reaches a pack, stage c, quote support, an MCP answer or the export (one test per path) |
| 9 | agent chain D/V, levels, scrub (after O1) | V never receives the value (test on the payload); `autonomous` scrubs only under the agreement rule; partial waits |
| 10 | retroactive pass | dry run writes nothing; first pass ends at person review |
| 11 | DMS contract and the Paperless-ngx reference adapter | stub written, original scrubbed with `complete: true`, nothing scrubbed before `verified_at` |
| 12 | stats, reconcile, operator guide `docs/sealed.md` | weekly counts per tier; a forged host row without a journal line raises the alarm; the guide walked through once on a clean install |

## 18. Open decisions

| # | Question | Recommendation |
|---|---|---|
| O1 | Scrubbing a span needs a version-level (or span-level) tombstone, and `autonomous` needs a **machine** path to it; redaction decisions 2 and 3 allow one transition and persons only (`docs/redaction.md` §0) | version-level tombstone plus a new source version; machine path only for the agreement rule of 11.2, never for documents; if not accepted, `autonomous` behaves like `partial` |
| O2 | Tables in the scope file or a separate sealed file per scope | scope file (6.1) |
| O3 | Key-holder channel: HTTPS long poll on a private listener with signed messages, or ssh with a forced command as in the unlock agent | HTTPS: no shell account on the host, one auth model for both holder kinds |
| O4 | Threat model: "root on the host" was out of scope; sealed entries promise protection against a **passive** root and only limits, logs and notification against an **active** one for `standard` | accept and state it in `threat-model.md` |
| O5 | Default tier for documents | `strict` |
| O6 | Export: metadata + ciphertext (complete, format `/3`) or metadata only | metadata + ciphertext |
| O7 | Purpose codes: fixed list in code or configurable | configurable list, each code tied to a lawful basis in the guide |
| O8 | Single-use releases or a short window per operation | single-use; measure first |
| O9 | Post-quantum hybrid recipients for long-lived numbers | classical now; revisit after S4 and age's rules on mixing recipient types |
| O10 | Notify each automatic release or a daily digest | digest, events for `strict`, denials, stops, reconcile mismatches |
| O11 | Recovery: one paper key in two places, or Shamir 2 of 3 | paper key in two places; Shamir optional, documented, not built |
| O12 | Where national rules restrict copies of ID documents, may the scan be sealed at all, or only the number | operator's legal check before enabling `id-card-scan` |
| O13 | Name collision with the tombstone seal (`redaction_seal`, `docs/redaction.md` §1): (a) keep "sealed entry" and `groundnote:sealed/…`, identifier rule of the introduction; (b) rename the feature (for example "escrowed entry", `groundnote:escrow/…`), which breaks the reference other planning already uses; (c) rename the tombstone's "seal" in prose to "close" (the table name stays, so code keeps the word) | (a): the reference is a contract already relied on, the identifier rule keeps code unambiguous, and (c) would rewrite a built and reviewed document for prose alone |

## 19. Requirements and where they are met

| # | Requirement | Section |
|---|---|---|
| 1 | Sealed entries per scope, bound to a person or company, values and documents | 5.1, 6.2 (`subject`), 4.4, 14 |
| 2 | Root, backup, export show only existence; no key on the host | 3 (what each position sees), 4.3, 5.4 item 5, 6.2 |
| 3 | Never plaintext in search, passages, prompts, logs, JEV, export | 11.2 (mask), 12 |
| 4 | Release per operation with purpose, no standing access | 5.4, 9 |
| 5 | Always-on holder plus Secure Enclave and Touch ID as stricter tier, per scope; measured per tier | 4.2, 5.1–5.3, 7.3 |
| 6 | Complete audit log, weekly counts | 7 |
| 7 | Reference contract, MCP and HTTP | 8, 9 |
| 8 | Create, change, lock, delete, versions; delete final with backup retention | 10 |
| 9 | DMS holds a stub, the file is sealed; generic contract | 13 |
| 10 | Two-agent chain, three levels, retroactive pass, ties to approval modes and secret scan | 11, 12 |
| 11 | Threat model | 3 |
| 12 | OSS profile model; setup with an AI incl. holders, tiers, recovery | 14, 15, 5.6 |
| — | Third-party data: consent, GDPR | 16 |
| — | Cryptography with rationale, verified vs. spike | 4, 17 PR 1 |
| — | Key flow, loss, rotation, recovery | 5.4, 5.6 |
| — | PR order with acceptance, open decisions | 17, 18 |
