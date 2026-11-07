# Data at rest, backups and erasure

Status: decision record, 2026-11-05, updated 2026-11-06. **Binding: [redaction.md](../redaction.md),
built. Its section 10 holds the measurement of 2026-11-06: the SQLCipher check does not hold, so
`at_rest.kind: volume` is required in `groundnote.json` and `sqlcipher` is refused by the schema.
Without `at_rest` the service does not start.** `groundnote doctor` checks the volume (`at-rest`);
where it cannot see it, the operator sets `at_rest.attested_at` and renews it within 365 days.

## Decision: volume encryption, not SQLCipher

**Groundnote requires the operator to store `data/` on an encrypted volume** (LUKS/dm-crypt on
Linux, FileVault on macOS, an encrypted block volume at a cloud provider). Groundnote itself does
not encrypt SQLite pages.

Options considered:

| Option | Protects against | Cost | Verdict |
|---|---|---|---|
| SQLCipher (page encryption) | Copy of the file without the key | A native fork of SQLite instead of stock SQLite; key must be on the same host to run the service, so a host compromise yields both; Litestream replicates pages and would need the same build; `sqlite3 .backup`, the restore probe and every operator tool need the SQLCipher build too; FTS5 and `sqlite-vec` must be compiled into the same fork | rejected for now |
| Volume encryption | Stolen disk, VM image, decommissioned hardware | Operator setup, no code | **required** |
| Application-level field encryption | Leaked file *and* leaked backup, if keys live elsewhere | Breaks FTS over encrypted fields | only for erasure (crypto-shredding option below) |

Reasoning: the realistic threats for a single-operator service are a lost or copied disk and a
leaked backup. Volume encryption covers the first at zero code cost. SQLCipher would add a
second SQLite build to every path that touches the file (service, backup, restore probe,
export) while the key would still sit on the running host. The backup threat is handled
separately below, because neither SQLCipher-with-key-on-host nor volume encryption protects a
bucket.

## File permissions (built, F2)

- Data directory `0700`, files `0600`, owned by the service user. The server sets
  `umask 077` before opening or creating any file.
- At start the server checks the data directory, `scopes/` and every SQLite file and refuses to run if one is
  group- or world-accessible (`data-dir-permissions`, no silent `chmod`; commit `25231ea`).
- The container image runs as a non-root user; the volume is mounted only into this container.

## Backups

| `backup.kind` | Encryption | Recommendation |
|---|---|---|
| `copy` | **By Groundnote:** `age` to a key per scope (`*.sqlite.age`), plaintext copies are refused. A backup tool on top may add its own layer. | **Recommended for scopes with personal data** |
| Export, nightly archive | **By Groundnote:** `age` to the scope key only (`*.tar.gz.age`) | Plaintext `.tar.gz` from before the encryption fail `doctor` (`backup-encrypted`) until deleted |
| `litestream` | **None client-side.** Litestream 0.5.x rejects the `age` encryption block at start (since 0.5.1; [configuration reference](https://litestream.io/reference/config/), retrieved 2026-11-05). The scope keys do not reach it. | Only with a bucket that enforces provider-side encryption (attested in `backup.bucket_encryption_attested_at`), a bucket-scoped key with no list permission on other buckets, object lock or versioning against deletion, and a lifecycle rule matching the erasure deadline |

The identities live under `GROUNDNOTE_KEY_DIR`, outside the data and backup folders, with a second copy
in a vault. Operating steps: [backup.md](../backup.md).

The restore probe (daily) and the manual probe (quarterly, on another machine) are part of the
contract; a backup without a passed restore does not count.

## Erasure despite append-only

A person named in a mail or meeting may demand erasure (GDPR Art. 17). The scope file forbids
`UPDATE` and `DELETE` on history by trigger. The design that replaces the earlier proposal (an ops
command `groundnote redact` with a free-text reason) is [../redaction.md](../redaction.md): a
tombstone with a category from an enum, one narrow trigger exemption, redaction only from the
approval channel by a person, secure delete, and per-scope age keys for backups and exports
(crypto-shredding). It is **built** ([architecture.md](../architecture.md) section 15.2), and
`groundnote doctor` checks it (`secure-delete`, `redaction-*`, `key-dir`, `scope-keys`,
`backup-encrypted`). Volume encryption stays mandatory, SQLCipher is not adopted (redaction.md section
10). What it does not reach: an older copy still holds erased content until its key is discarded or its
retention ends, and a Litestream replica until the reseed ([backup.md](../backup.md)).

## Secrets and logs

Secrets only from the environment; never in `groundnote.json`, never logged, never in error
messages. Service bearers stored as SHA-256. Logs carry no request bodies, quotes or excerpts
(see threat model, "Logging").
