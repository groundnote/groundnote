# Security Policy

## Reporting a vulnerability

Please report vulnerabilities **privately**, and do not open a public issue for a security problem.
You have two ways to do that:

- Send a mail to `security@groundnote.dev`.
- On the repository page open **Security**, then **Report a vulnerability** (GitHub Security
  Advisories).

Include the affected version, steps to reproduce and the impact you expect. Groundnote has one
maintainer, so a reply can take a few days. Once a fix is out, the advisory is published and you
are credited if you want to be.

## Supported versions

Groundnote is in early development. Only the latest release (and the `main` branch) receives
security fixes.

## Threat model

- **Prompt injection from mails and meeting transcripts.** All ingested content is untrusted. It
  can only lead to *proposals*. A person approves in a separate channel, and **no MCP tool can
  confirm, reject, revoke or review** a rule. Quotes of meeting (`jamie`) and mail sources are
  verified against the stored source before a proposal is accepted. Manual proposals carry no
  verified quote; the approval page labels them as unchecked and names the channel that filed them.
  Exception: in the approval modes `autonomous` and `classified` the operator lets a proposal without
  a mandatory exception or hold be adopted without a person. Where quote support is on, a model
  judge decides whether the quote carries the statement, and it reads a mail's quoted text as
  context; a statement it wrongly finds supported (its own error or text that pushes it) is then
  adopted without a person (residual R7, [architecture.md](docs/architecture.md) §17.3). In mode
  `manual` only a trust ground the operator switched on adopts without a person.
- **Token theft and channel separation.** `/mcp`, `/approval` and the rest of `/v1/*` each require
  their own audience in `cloudflare-access` mode. An MCP token is useless on the approval routes,
  and service tokens are rejected there. Per-service API tokens are stored as SHA-256 hashes only.
- **Scope isolation.** One SQLite file per scope, no cross-file joins. A scope outside the grant
  gets the same answer whether it exists or not. Searching several scopes requires an explicit flag.
- **CSRF on approval.** Decisions require a same-origin request and a CSRF token derived from the
  caller's identity and a server secret.
- **Secrets** are read only from environment variables, never from the config file, and never
  logged. There are no default passwords.
- **Network exposure.** The default bind is loopback (`127.0.0.1:8794`). The ops listener is
  a Unix socket (`0600`) in the data directory with its own bearer; it has no TCP port.
- **Data at rest.** The data directory is `0700` and its SQLite files `0600`; the server refuses
  to start if any of them is group- or world-accessible.
- **Dev-token mode is not for production.** It refuses to start on a non-loopback host unless
  explicitly allowed (for use inside a container with a loopback-only published port).
- **Dev-token sessions cannot be revoked before they expire.** The approval session cookie is
  stateless (signed identity and expiry, 8 hours); logout clears the cookie in the browser but a
  copied cookie stays valid until expiry, and only changing `GROUNDNOTE_SESSION_SECRET` ends all
  sessions. Dev-token mode is for local development only.
- **Thread entries are feeder-reported.** The entries of a bundle's thread come from what the
  feeder sent with the source; Groundnote does not verify them against the mailbox. Excerpts are
  cut to 300 characters.
- **Links** on sources are limited to `http` and `https`.
- **Data at rest is not encrypted by Groundnote.** Use disk encryption and an encrypted backup
  target.

## Sealed store

The sealed store keeps single values and documents (a tax id, a contract) encrypted to key holders the host does not
control, and releases a value only under an operation a person signed
([architecture.md §16](docs/architecture.md)). What it protects:

- **No private key on the host (S1).** Holder identities, signer keys and the recovery key never reach the host; it
  holds public recipients, signed statements and ciphertext.
- **No value at rest, no hash of a value (S2).** Outside a holder a value exists only inside an age file; no table,
  log, index, export or search log holds it or a hash of it.
- **No standing access (S3).** Plaintext leaves a holder only in a release inside an operation a signer signed, which
  the holder checks on its own state, and outside `display` only for a version a signer confirmed.

For `standard` values S1 and S3 hold only while the host and the always-on holder run on separate machines;
`strict` values stay with the interactive holder. A value or document the host seals itself passes through its
memory in plain text.

These residual risks on the host are accepted by design; each is explained in the operator guide
([Security for operators](docs/guide/security.md#sealed-store-what-stays-risky-on-the-host)):

- A `revoke-op` the host withholds and the direct path does not deliver binds at the latest when its operation
  expires (7 days); a `lock` or `delete` a holder never got does not bind operations signed before it; against an
  active root on the host only the holder stop and switching the host off work.
- A rename of a sealed value's subject binds only through two acts of a person, and a person who accepts a misleading
  name twice is not caught.
- The integrity manifest sees only what it covers, and its report is the host's word
  ([Report the host's integrity](docs/guide/host-integrity.md#what-the-report-does-not-show)).
- In the first release `doctor` does not show whether the root-session journal service runs, and the manifest does not
  bind its files.
- Groundnote adds no hardening against root on the host beyond this contract.

These residual risks on the always-on holder's machine are accepted by design too; each is explained in the holder's
guide ([What stays risky on the always-on holder's
machine](docs/guide/holder-release.md#what-stays-risky-on-the-always-on-holders-machine)):

- Where host and always-on holder share a machine, root there decrypts every `standard` value and can withhold a
  revocation from the holder and sign its receipt; they must run on separate machines, and `doctor` warns where it can
  tell they do not.
- Root on the always-on holder's own machine reads every `standard` value there; caps and `max_releases` do not bind
  it, and `strict` values stay with the interactive holder.
- A holder that starts in a new, empty state has no hash pins, no date pins and no record of the confirmations it saw,
  so until it sees them anew an older blob with an older confirmation passes its rollback and hash pin checks for a new
  operation, and any validly signed statement of a version's days passes.

Report a vulnerability of the sealed store the same private way as any other (above).
