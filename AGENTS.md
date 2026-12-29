# Notes for AI agents

This file is for coding assistants and other agents that work with this repository. People read
[README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md); everything here is also true for them.

## If you are setting up a Groundnote instance

Start at [llms.txt](llms.txt). It lists the operator guides in the order you need them. Follow the
guides under [docs/guide/](docs/guide/README.md), not the design documents: the guides give the exact
commands, the expected output, a check and a way back for every step.

- Never publish the port of a `dev-token` instance on a public interface.
- Never print, log or commit a token, a key from the key directory or the content of an `.env` file.
- Ask the operator before anything that leaves the machine: a provider, a connector, a public URL.
- Never run `groundnote rule attest` and never call `/ops/rules/*/attest`: only the operator confirms a statement, in
  person at their own terminal.
- Never run `groundnote approval brake release` and never call `/ops/approval/*/brake/release`: only the operator
  releases the sample brake, in person at their own terminal.
- Never run `groundnote approval discard-policy attest` or `revoke`, never call `/ops/approval/*/discard-policies/*/attest`
  or `/revoke`, and never submit the attest or revoke form of `/approval/discard-policies`: only the person attests or
  revokes a discard policy, in person at their own terminal or on the approval page. The same holds for
  `groundnote approval standing-discard attest` and `revoke`, `/ops/approval/*/standing-discard/attest` and `/*/revoke`,
  and the standing policy's forms on that page.
- Never call `/mcp` yourself (curl, a script, a client of your own) and never answer an elicitation of `rule_attest`:
  only the person answers it, in the dialog of their own client. The server cannot tell your answer from theirs.
- Never call `POST /v1/asks/:id/answer` and never read, copy or use the private key a front end signs with
  (`access.delegate`): only the person answers an ask, in that front end. Whoever signs decides in their name.
- `groundnote doctor` is the check after every change; a red line names its own fix.

## If you are changing the code

Requirements: Node.js 22.13 or newer and pnpm (the version in `package.json` → `packageManager`).

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

All three must pass before a pull request. Do not disable lint rules, do not use `any` to silence the
type checker, and do not loosen a schema to make a test pass.

- Commits: [Conventional Commits](https://www.conventionalcommits.org/) with an English subject, signed
  off with `git commit -s` (Developer Certificate of Origin, see [CONTRIBUTING.md](CONTRIBUTING.md)).
- Test data is invented. Never put real meetings, mails, names or customer data into tests,
  fixtures, `eval/` or an issue.
- The contract for data model, API and authentication is [docs/architecture.md](docs/architecture.md).
  A change to it goes into that file and into [docs/abweichungen.md](docs/abweichungen.md) together with
  the code. German contract terms map to English identifiers in [docs/glossary.md](docs/glossary.md).
- Open an issue before a change that touches approval, scope isolation or authentication.
- Configuration is validated by the Zod schemas in `src/config/`. A change there must leave
  `groundnote.json` examples in the docs valid.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Where things are

| Path | What |
|---|---|
| `src/ops/cli*.ts`, `src/ops/doctor/` | The `groundnote` CLI and `doctor` |
| `src/config/` | Schema of `groundnote.json` and the environment variables |
| `src/feeders/`, `src/connectors/` | Mail, meeting, document and workspace sources |
| `src/extraction/` | Turning sources into proposals |
| `src/approval/`, `src/decision/` | Approval page and the code that decides |
| `src/search/` | Search stages a, b and c |
| `src/mcp/`, `src/http/` | MCP tools and the HTTP API |
| `src/auth/` | Authentication and scope checks |
| `src/db/migrations/` | Schema migrations of the instance and of every scope |
| `src/memory/` | Wiring of extraction, feeders and connectors at runtime |
| `test/` | Vitest suites; `test/security/` is the prompt-injection corpus |
| `src/backup/`, `src/redaction/` | Backups, restore and erasure |
| `docs/guide/` | Operator guides |
| `docs/*.md` | Design documents and contracts |
| `site/` | The website, rendered from `docs/` |
