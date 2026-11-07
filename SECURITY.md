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
