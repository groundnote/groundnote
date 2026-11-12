# Contributing to Groundnote

Thank you for your interest. Please read the [Code of Conduct](CODE_OF_CONDUCT.md) first.

## Developer Certificate of Origin

Every commit must be signed off to certify the
[Developer Certificate of Origin 1.1](https://developercertificate.org/). Use `git commit -s`,
which appends a `Signed-off-by: Your Name <you@example.org>` line using your Git identity. By
signing off you agree to the following:

```text
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.


Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

## Development setup

Requirements: Node.js 22 or newer and pnpm.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

Run all three before opening a pull request. Do not disable lint rules or use `any` to silence
the type checker.

`pnpm test` runs two Vitest projects: `unit` with all other test files on four workers, then
`timed` once `unit` has finished, on one worker, because its files time work against a fixed limit
and the other files would slow it down: `test/http/load-probes.test.ts` (a search behind quote
probes) and `test/identity/candidates-growth.test.ts` (merge clusters against many statements).
`pnpm test --project timed` runs only the timed files.

Other checks, for when you touch the matching area:

| Command | What it covers |
|---|---|
| `pnpm test:security` | Prompt injection: the red-team corpus, framing of untrusted text, injection signals |
| `pnpm eval:lexical` | Recall and ranking of search stage a on the invented test sets in `eval/` |
| `pnpm mutation` | Mutation testing with Stryker; slow, CI runs it weekly |

To run a server from the source tree, write a `groundnote.json` like the one in the
[quickstart](README.md#quickstart) (with a local `backup.directory`), set
`GROUNDNOTE_AUTH_MODE=dev-token`, `GROUNDNOTE_DEV_IDENTITY` and the secrets listed in
[docs/configuration.md](docs/configuration.md), then run `pnpm dev`. Keep `GROUNDNOTE_DATA_DIR`
short: the ops socket lives there, and Unix socket paths are limited to about 100 characters.

Test data must be invented. Never put real meetings, mails, names or customer data into tests,
fixtures, `eval/` or an issue.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/) with an English subject, for
example `feat(search): add inflection variants` or `docs: clarify backup restore`.

## Changing the contract

The data model, API and authentication rules are specified in
[docs/architecture.md](docs/architecture.md); German contract terms map to English identifiers in
[docs/glossary.md](docs/glossary.md). If a change alters the contract, update `docs/architecture.md`
and record the change in [docs/abweichungen.md](docs/abweichungen.md) **before** or together with
the code, and open an issue first for anything that touches approval, scope isolation or
authentication. Security problems go through [SECURITY.md](SECURITY.md), not public issues.
