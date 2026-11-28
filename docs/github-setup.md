# GitHub setup

How the repository `groundnote/groundnote` is set up, what was compared, and what is still open.
State as of 2026-11-07. The organisation is on GitHub's **free plan** and the repository is
**private**; several protections are only available after it is public (marked _public_).

## How settings are applied

All settings live in the repository, so they can be reviewed and re-applied:

| File                                                                                      | What it does                                                                                                              | When                                 |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| [`.github/scripts/apply-settings.sh`](../.github/scripts/apply-settings.sh)               | merge options, Discussions, wiki off, About box, topics, Dependabot alerts and security updates, read-only workflow token | now                                  |
| [`.github/scripts/sync-labels.sh`](../.github/scripts/sync-labels.sh)                     | labels from [`.github/labels.yml`](../.github/labels.yml)                                                                 | now                                  |
| [`.github/scripts/apply-public-settings.sh`](../.github/scripts/apply-public-settings.sh) | rulesets, `release` environment, private vulnerability reporting, secret scanning with push protection                    | right after the repository is public |
| [`.github/rulesets/main.json`](../.github/rulesets/main.json)                             | `main`: pull request required, squash only, conversations resolved, linear history, no force push, no deletion            | _public_                             |
| [`.github/rulesets/release-tags.json`](../.github/rulesets/release-tags.json)             | `v*` tags cannot be deleted, moved or force-pushed                                                                        | _public_                             |
| [`.github/rulesets/release-tag-creation.json`](../.github/rulesets/release-tag-creation.json) | only the repository admin role (`RepositoryRole` 5, the only bypass) can create a `v*` tag                     | _public_                             |
| [`.github/environments/release.json`](../.github/environments/release.json)               | `release` environment: maintainer approves, only `v*` tags                                                                | _public_                             |
| [`.github/security-and-analysis.json`](../.github/security-and-analysis.json)             | secret scanning, push protection, generic patterns, validity checks                                                       | _public_                             |

All scripts are idempotent. Since 2026-11-28 the `main` ruleset requires the checks `ci`, `dco` and `analyze` from GitHub Actions; see
[releasing.md](releasing.md#workflows-and-required-checks). Signed commits are not required: the maintainer does not sign commits, and the DCO
sign-off is checked by `dco.yml` instead. Release tags are signed.

## Before and after

"Before" was read with `gh api` (GET) on 2026-11-07. "After (private)" is the state once
`apply-settings.sh` and `sync-labels.sh` have run; "After (public)" adds `apply-public-settings.sh`.

| Setting                                  | Before                                                                       | After (private)                                                 | After (public)                      |
| ---------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------- |
| Visibility                               | private                                                                      | private                                                         | public (maintainer decision)           |
| Description, homepage                    | set, `https://groundnote.dev`                                                | unchanged                                                       | unchanged                           |
| Topics                                   | 12                                                                           | 12                                                              | 12                                  |
| Merge methods                            | merge, squash, rebase                                                        | squash only, title/body from the PR                             | same                                |
| Delete head branch after merge           | off                                                                          | on                                                              | on                                  |
| "Update branch" button                   | off                                                                          | on                                                              | on                                  |
| Discussions / wiki                       | off / off                                                                    | on / off                                                        | on / off                            |
| Labels                                   | 10 GitHub defaults                                                           | 24: the 22 from `labels.yml` plus `invalid` and `accessibility` | same                                |
| Dependabot alerts                        | off                                                                          | on                                                              | on                                  |
| Dependabot security updates              | off                                                                          | on                                                              | on                                  |
| Dependabot version updates               | `dependabot.yml` only on `integrate/phase1`                                  | active once on `main`                                           | same                                |
| Workflow token                           | read-only, cannot approve PRs                                                | same                                                            | same                                |
| GitHub Actions                           | enabled, no runs yet                                                         | disabled until the first release                                | disabled until the first release    |
| Ruleset / branch protection on `main`    | none; API answers 403 "Upgrade to GitHub Pro or make this repository public" | not possible                                                    | `main`, `release-tags` and `release-tag-creation` |
| Private vulnerability reporting          | off (404)                                                                    | not possible                                                    | on                                  |
| Secret scanning, push protection         | off (`security_and_analysis: null`)                                          | not possible (needs Secret Protection)                          | on                                  |
| `release` environment                    | missing                                                                      | missing                                                         | reviewer `rubensyv`, `v*` tags only |
| Code scanning (CodeQL, Scorecard upload) | none                                                                         | not possible                                                    | on via workflows                    |
| Community profile                        | 28 % (README only on `main`)                                                 | rises once `integrate/phase1` is on `main`                      | 100 % expected                      |
| Social preview                           | organisation avatar                                                          | same                                                            | set by hand, see open points        |

Org `groundnote`: free plan, 2FA requirement **off**, base permission `read`, members may create
public repositories, one member (`rubensyv`), not verified.

## Community files

Present on `integrate/phase1` (from `chore/oss-setup`) and checked, not duplicated: `README.md`,
`README.de.md`, `LICENSE`, `NOTICE`, `SECURITY.md`, `CONTRIBUTING.md` (DCO), `CODE_OF_CONDUCT.md`,
`GOVERNANCE.md`, `MAINTAINERS.md`, `ROADMAP.md`, `CHANGELOG.md`, `.github/CODEOWNERS`, issue forms
(bug, feature, config with private security link), PR template, `.github/dependabot.yml`,
`.github/labels.yml`, `docs/releasing.md`, workflows for CI, DCO, CodeQL, Scorecard, mutation and
release (all actions pinned to SHAs).

Added on `chore/github-setup`: `SUPPORT.md`, a Discussions link in the issue chooser, labels and
conventional commit prefixes for Dependabot pull requests, the settings scripts and JSON files
above, and the sections _Signing and provenance_ and _Workflows and required checks_ in
`docs/releasing.md`.

Not added on purpose: `FUNDING.yml` (no sponsorship account yet), `.github/release.yml` (release
notes come from `CHANGELOG.md`, not from labels).

## Comparison

Public data only (repository API, community profile, `rules/branches/<default>`, latest release),
read on 2026-11-07. Files kept in an organisation's `.github` repository count for all its repos.

|                         | MCP servers                            | Sentry                                 | Outline                    | Immich                                                 | n8n                     | OpenSSF Scorecard                                      | Groundnote (public)                                                          |
| ----------------------- | -------------------------------------- | -------------------------------------- | -------------------------- | ------------------------------------------------------ | ----------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Community profile       | 87 %                                   | 87 %                                   | 75 %                       | 87 %                                                   | 100 %                   | 100 %                                                  | 100 % expected                                                               |
| SECURITY.md             | repo                                   | org                                    | –                          | org                                                    | repo                    | repo                                                   | repo                                                                         |
| CODEOWNERS              | –                                      | yes                                    | –                          | yes                                                    | –                       | yes                                                    | yes                                                                          |
| Dependency bot          | –                                      | Dependabot                             | Dependabot                 | Renovate                                               | –                       | Dependabot                                             | Dependabot                                                                   |
| FUNDING                 | –                                      | org                                    | yes                        | org                                                    | –                       | –                                                      | –                                                                            |
| Discussions             | off                                    | on                                     | on                         | on                                                     | off                     | on                                                     | on                                                                           |
| Rules on default branch | PR, checks, no force push, no deletion | PR, checks, no force push, no deletion | no force push, no deletion | PR, checks, linear history, no force push, no deletion | PR, checks, merge queue | PR, checks, linear history, no force push, no deletion | PR, linear history, no force push, no deletion; checks after first green run |
| Labels                  | 32                                     | 100+                                   | 53                         | 39                                                     | 100+                    | 65                                                     | 24                                                                           |
| Latest release tag      | lightweight                            | lightweight                            | annotated                  | lightweight                                            | lightweight             | annotated                                              | annotated, signed                                                            |
| Release assets          | none                                   | none                                   | none                       | 10                                                     | none                    | checksums, in-toto provenance                          | image with SBOM and provenance in GHCR                                       |

### OpenSSF Scorecard checklist

| Check                  | State after public setup                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Binary-Artifacts       | none in the repository                                                                                                           |
| Branch-Protection      | `main` ruleset; reaches the top tier only with required checks and a second reviewer, which a one-maintainer project cannot give |
| CI-Tests               | `ci.yml` on every pull request                                                                                                   |
| CII-Best-Practices     | open: register at bestpractices.dev                                                                                              |
| Code-Review            | PRs required; approvals need a second maintainer                                                                                 |
| Contributors           | one organisation, cannot be fixed by settings                                                                                    |
| Dangerous-Workflow     | no `pull_request_target`, no untrusted input in `run:`                                                                           |
| Dependency-Update-Tool | Dependabot                                                                                                                       |
| Fuzzing                | open: no fuzzing yet                                                                                                             |
| License                | Apache-2.0 detected after merge to `main`                                                                                        |
| Maintained             | depends on activity                                                                                                              |
| Packaging              | `release.yml` publishes to GHCR                                                                                                  |
| Pinned-Dependencies    | actions pinned by SHA, Docker base images pinned by digest                                                                       |
| SAST                   | CodeQL                                                                                                                           |
| Security-Policy        | `SECURITY.md`                                                                                                                    |
| Signed-Releases        | provenance attestation on the image; release page carries no signature files                                                     |
| Token-Permissions      | read-only default token, per-job permissions                                                                                     |
| Vulnerabilities        | Dependabot alerts                                                                                                                |

## Checklist

Going public (maintainer decision, once [release-checklist.md](release-checklist.md) sections 1–4 hold):

1. Make the repository public.
2. Run `.github/scripts/apply-public-settings.sh` and check the result with
   `gh api repos/groundnote/groundnote/rulesets` and
   `gh api repos/groundnote/groundnote --jq .security_and_analysis`. The rulesets are `main`,
   `release-tags` and `release-tag-creation`. In Settings → Rules → Rulesets, `release-tag-creation`
   shows one bypass, "Repository admin" (`RepositoryRole` 5, the role IDs as the Terraform GitHub
   provider documents them: maintain 2, write 4, admin 5), and `release-tags` shows none.
3. Upload `assets/brand/social-preview.png` as social preview.

Before the first release:

1. Enable GitHub Actions:
   `gh api -X PUT repos/groundnote/groundnote/actions/permissions -F enabled=true -f allowed_actions=all`.
   Every action in the workflows is pinned to a commit SHA, so `all` does not run moving tags.
2. After the first green run of `ci`, `dco` and `analyze` on a pull request (#507, 2026-11-28) they were
   added as required checks to `.github/rulesets/main.json`; `apply-public-settings.sh` runs again after its merge.
3. Allow public packages in the organisation: Organization settings → Packages → Package creation, visibility
   "Public". Without it, "Public" is disabled in the "Change package visibility" dialog of the package
   (needed for [releasing.md](releasing.md#steps) step 6).
4. Follow [releasing.md](releasing.md).

## Open points

| #   | Severity | Point                                                                                                                   | Proposal                                                                                                                                        |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | done     | `main` had only the initial README; everything above lived on `integrate/phase1`                                        | done: merged into `main`, the branch is deleted                                                                                                 |
| 2   | high     | The workflows already exist on `integrate/phase1`. CodeQL and the Scorecard upload fail while the repository is private | decided: GitHub Actions is disabled on the repository (2026-11-07) and is enabled again right before the first release, see the checklist below |
| 3   | high     | No ruleset, private vulnerability reporting or secret scanning while private                                            | run `apply-public-settings.sh` right after going public; or upgrade to GitHub Team                                                              |
| 4   | medium   | Org 2FA requirement off                                                                                                 | enable in the org settings after checking that every member uses 2FA (members without it are removed); not readable via the API                 |
| 5   | medium   | Required status checks                                                                                                  | add `ci`, `dco`, `analyze` to the `main` ruleset after the first green run                                                                      |
| 6   | medium   | Signed tags need a signing key on the lead maintainer's GitHub account                                                                | add a GPG or SSH signing key before the first tag                                                                                               |
| 7   | low      | Social preview is the org avatar                                                                                        | upload `assets/brand/social-preview.png` in Settings → General (no API)                                                                         |
| 8   | low      | GHCR package visibility                                                                                                 | set public after the first release, see `releasing.md`                                                                                          |
| 9   | low      | OpenSSF Best Practices badge                                                                                            | register after going public                                                                                                                     |
| 10  | low      | Members may create public repositories                                                                                  | turn off in the org settings if only the lead maintainer should publish                                                                                       |
