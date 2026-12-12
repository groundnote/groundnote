# Releasing

How a Groundnote version gets from `main` to the image, the npm package and the release page.

## Versions

Groundnote follows [Semantic Versioning](https://semver.org/). Before 1.0.0 the API, the config and
the data format may change: a minor version (0.2.0) can break things and says so in the changelog
under a `breaking-change` entry; a patch version (0.1.1) never does. Scope files are migrated
forward, and the changelog names any step a person has to take.

Tags have the form `vMAJOR.MINOR.PATCH`, with an optional pre-release suffix (`v0.2.0-rc.1`). A
tag with a suffix becomes a pre-release on GitHub and does not move the `major.minor` image tag.

## Who releases

A maintainer from [MAINTAINERS.md](../MAINTAINERS.md) creates the tag. The `release` environment
holds the image and the release page until a maintainer approves the run.

## Steps

1. Make sure GitHub Actions is enabled on the repository. It has been enabled since 2026-11-28
   (see [github-setup.md](github-setup.md#checklist)); while it is off no workflow runs, and a pushed tag
   publishes nothing. Then make sure `main` is green. The build provenance attestation of step 5
   is available on the free plan for public repositories only (private ones need GitHub
   Enterprise Cloud). A release from a private repository is published without it and is marked
   as not attested ([Releases with and without attestation](#releases-with-and-without-attestation)).
2. Before the first release, this step is required: turn on immutable releases. In the
   repository, open **Settings**, scroll to the section "Releases" and select **Enable release
   immutability**. It applies only to releases published afterwards, never to earlier ones. Check
   that it is on:

   ```sh
   gh api repos/groundnote/groundnote/immutable-releases --jq .enabled
   ```

   The call needs admin rights on the repository. Expected output: `true`. `false`, or a `404`
   (`gh: Not Found`), means immutable releases are off; select the setting again and repeat the
   check. Way back: clear the same checkbox; releases published while it was on stay immutable.

   Once a release is published, its assets (`image-digest.txt` and, on a release without
   attestation, `attestation.txt`) can neither be changed nor deleted, and its tag stays on its
   commit and cannot be deleted while the release exists; a deleted release's tag name cannot be
   used again. The title and the release notes stay editable, so the digest in the notes is not
   protected, the attached `image-digest.txt` is. `gh release create` in the workflow first
   creates a draft, uploads both files and then publishes, so they are in place before the release
   becomes immutable.
3. In a pull request:
   - set the version in `package.json`, and in `server.json` in the field `version` and in the tag
     of `packages[0].identifier`;
   - set the image tag and the release tag the quickstarts and install guides name: `README.md` (Quickstart),
     `site/src/templates.mjs` (`pull`), `docs/guide/quickstart.md` (`:X.Y.Z`, and `"version":"X.Y.Z"` in the
     `/health` answer of its check) and `docs/guide/install-docker.md` (`vX.Y.Z` in the URL of
     `image-digest.txt`), and `GN_VERSION=` in `examples/runner/README.md` and `docs/guide/server-first-hour.md`
     (`vX.Y.Z` in its URL of `image-digest.txt`);
     `rg -n 'groundnote:[0-9]|download/v[0-9]|"version":"[0-9]|GN_VERSION=[0-9]' README.md site/src docs/guide
     examples/runner` lists them;
   - in `CHANGELOG.md`, move the entries under `[Unreleased]` into a new section
     `## [X.Y.Z] - YYYY-MM-DD` and add its compare link at the bottom. The release notes are read
     from that section, so the heading has to match the tag. For 0.1.0 the date is the day the
     repository went public: the heading stayed `## [0.1.0] - YYYY-MM-DD` literally until that day,
     2026-11-28, when #507 set the date. Until then `release-notes.sh 0.1.0` failed, so the workflow
     refused a tag of an undated section;
   - for 0.1.0 only: remove the "unreleased" wording from the badge and the Quickstart and Status
     sections of `README.md`, from `README.de.md`, from the Quickstart and Status texts in
     `site/src/content/`, and "no published image" from `docs/guide/` and `llms.txt`. The quickstarts can then use
     the published image, and a production install starts it by its digest.
4. After the merge (for 0.1.0 the merge of the pull request that dates the changelog), wait until
   `ci` of the merge commit on `main` has succeeded; the release workflow refuses a commit whose
   `ci` on `main` is still running, failed or never ran. Check:

   ```sh
   git switch main && git pull --ff-only
   gh run list --repo groundnote/groundnote --workflow ci.yml --branch main --event push \
     --commit "$(git rev-parse HEAD)" --json databaseId,status,conclusion \
     --jq '.[0] // empty | "\(.status) \(.conclusion) \(.databaseId)"'
   ```

   Expected: `completed success <run id>`. A run that was `cancelled` (a later push to `main`
   while it waited, see the concurrency of `ci.yml`) or failed on a flaky test is started again
   with `gh run rerun <run id> --repo groundnote/groundnote` once no other `ci` run on `main` waits
   (the rerun joins the same concurrency group); wait for it and check again. Prints
   nothing: no `ci` ran for this commit on `main`; it cannot be released. Then tag that commit and
   push the tag.
   Once the repository is public, only someone with the admin role on the repository can push a
   `v*` tag (ruleset `release-tag-creation`); for anyone else the push is refused, and nothing is
   released:

   ```sh
   git tag -s vX.Y.Z -m "Groundnote X.Y.Z"
   git push origin vX.Y.Z
   ```

   If the release run stops at "Tagged commit is on main and passed ci" because `ci` was not done
   yet, was cancelled or failed, bring `ci` to `success` as above (wait, or `gh run rerun`), then
   run the release again for the tag: `gh workflow run release.yml --repo
   groundnote/groundnote --ref vX.Y.Z`. A tag on a commit that is not on `main` is never released;
   the tag stays, as everything under [If something goes wrong](#if-something-goes-wrong) says.

5. Approve the `release` environment in the Actions run. The workflow
   ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) first checks that the
   tagged commit is on `main` and that the newest `ci` run of its push to `main` succeeded (step 4),
   then that the tag
   matches `package.json`, `server.json` and the changelog. Then it pushes
   `ghcr.io/groundnote/groundnote` for `linux/amd64` and `linux/arm64` with SBOM and provenance
   attestations, asks the API for the repository's visibility and, unless the answer is
   `private`, attests the build provenance of the image index digest
   ([`actions/attest-build-provenance`](https://github.com/actions/attest-build-provenance)).
   Then it creates the GitHub Release with the notes from the changelog; last, the job `npm` publishes the npm
   package, but only when the repository variable `NPM_PUBLISH` is `true`; without it the job is skipped
   ([npm package](#npm-package)). The release names the
   image index digest of the push in its notes and attaches it as `image-digest.txt` (one line
   `sha256:<64 hex>`), the value `groundnote sealed manifest verify --expect` compares
   (architecture.md §16.16, b6). A release without attestation also gets `attestation.txt`.

   The image tags `X.Y.Z`, `X.Y` and `sha-…` are in GHCR as soon as the push is done, before the
   attestation. If the attestation fails, an image without attestation stays under these tags and
   there is no release. Only a digest from a release counts; never take one from a tag.

   With `NPM_PUBLISH` set to `true`, the run waits a second time for approval of the `release`
   environment after the release: the job `npm` reads the secret `NPM_TOKEN` of that environment.
   Approve it as well. Without the variable there is no second approval.
6. For the first release only, set the package to public in the organisation's Packages →
   Package settings. Until then `docker pull` needs a login and the MCP Registry cannot read the
   image label. If "Public" is disabled in the dialog, the organisation does not allow public
   packages yet ([github-setup.md](github-setup.md#checklist), before the first release, step 3).
7. Check the result:

   ```sh
   docker pull ghcr.io/groundnote/groundnote:X.Y.Z
   docker buildx imagetools inspect ghcr.io/groundnote/groundnote:X.Y.Z --format '{{json .Provenance}}'
   gh release verify vX.Y.Z --repo groundnote/groundnote
   ```

   `gh release verify` prints `Resolved tag vX.Y.Z to …`, then `✓ Release vX.Y.Z verified!` and
   a table `Assets` with `image-digest.txt` (and `attestation.txt` on a release without
   attestation). An error such as `no attestations found for release vX.Y.Z` means the release is
   not immutable: check step 2. Then check the digest as described in
   [Checking the image digest](#checking-the-image-digest), and, if the run published it, the npm
   package as described in [npm package](#npm-package).

8. Publish the new version to the MCP Registry:

   ```sh
   mcp-publisher login dns --domain groundnote.dev --private-key-file ~/.config/groundnote/mcp-publisher.key
   mcp-publisher publish
   ```

   The key file holds the hex key, mode `0600`; `--private-key-file` keeps it out of the process list, which
   `--private-key` would not. Check the entry:

   ```sh
   curl -fsS https://registry.modelcontextprotocol.io/v0.1/servers/dev.groundnote%2Fgroundnote/versions/X.Y.Z \
     | jq '{name: .server.name, version: .server.version, isLatest: ._meta["io.modelcontextprotocol.registry/official"].isLatest}'
   ```

   Expected: `"dev.groundnote/groundnote"`, `"X.Y.Z"` and `true`. An unpublished version ends curl with
   `The requested URL returned error: 404` and jq prints nothing.

   The name `dev.groundnote/groundnote` is proved through a DNS TXT record on `groundnote.dev`
   (`v=MCPv1; k=ed25519; p=…`). The private key stays with the maintainer. The image carries the
   same name in its `io.modelcontextprotocol.server.name` label, which the registry checks.

## npm package

The npm package `groundnote` carries the `groundnote` CLI and both runners, `groundnote-runner` and
`groundnote-judge-runner`, so a server installs them without a checkout and without a build
([examples/runner](../examples/runner/README.md)). It holds `dist/`, `package.json`, the READMEs, `LICENSE` and
`NOTICE`, nothing else.

The package carries no embedder. The hook `beforePacking` in [`.pnpmfile.mjs`](../.pnpmfile.mjs) drops
`@huggingface/transformers` from the `package.json` that `pnpm pack` writes into the tarball; the `package.json` of the
repository keeps it as an optional dependency, so the Docker image and a build from source run stages b and c. With
the embedder, `npm install --global groundnote` took about 520 MB, CUDA binaries of `onnxruntime-node` included, and
installed a `sharp` that the overrides of `pnpm-workspace.yaml` do not pin outside this repository; without it about
145 MB. `publishConfig` cannot do this: pnpm overrides only entry points, `engines`, `type`, `os`, `cpu` and `libc` from
it, never a dependency field (`PUBLISH_CONFIG_WHITELIST` in pnpm 11.10). pnpm records the checksum of `.pnpmfile.mjs`
in `pnpm-lock.yaml`, so the Docker build copies the file as well. A server whose search uses stage b runs the Docker
image; without the package, stage b reports `package @huggingface/transformers not installed` and search answers from
stage a.

**Not published for now.** Since 2026-12-08 releases go out without the npm package: the image on `ghcr.io` is the
way to install ([examples/runner](../examples/runner/README.md)), and nobody uses the package yet. The job `npm` of
`release.yml` runs only when the repository variable `NPM_PUBLISH` (**Settings → Secrets and variables → Actions →
Variables**) is `true`; unset, it is skipped before a runner gets it and asks for no approval. `npm-pack` and
`npm-check` still run in every release, so the package stays checked. No release has published the package yet: to
publish it, follow the steps below, then set the variable. To stop publishing again, delete the variable.

**Before the first release** (once):

1. An npm organisation `groundnote` that owns the package. It has one owner, the npm user `rubensyv`, with two-factor
   authentication for login and writes, and the organisation requires two-factor authentication of its members. One
   owner instead of two members, decided on 2026-12-04, because [MAINTAINERS.md](../MAINTAINERS.md) lists one
   maintainer. One account is therefore the only way to manage the package and the organisation, and trusted
   publishing after the first release removes the token but not this. It closes with the second maintainer who joins as
   [GOVERNANCE.md](../GOVERNANCE.md) describes: before the pull request that adds them to MAINTAINERS.md is merged, an
   owner of the organisation invites them on npmjs.com as an owner. On 2026-12-03 the name
   `groundnote` was free (`npm view groundnote` answered `E404`); npm reserves it with the first publish.
2. A granular access token of a member with read and write access. Before the first publish the package does not
   exist, so the token needs all packages it may write; its lifetime is limited.
3. In the repository, **Settings → Environments → release → Environment secrets**, add the token as `NPM_TOKEN`. An
   environment secret reaches only jobs of an approved run for a `v*` tag, never a pull request. Way back: delete the
   secret and revoke the token on npm.

**After the first release** (required, once): switch to trusted publishing and retire the token.

1. On npmjs.com, **Packages → groundnote → Settings → Trusted publishing**, add GitHub Actions with the organisation
   `groundnote`, the repository `groundnote`, the workflow `release.yml` and the environment `release`. The npm
   documentation places this setting in the settings of an existing package
   ([Trusted publishing](https://docs.npmjs.com/trusted-publishers), read 2026-12-03); that the first publish
   therefore needs a token is our reading, the page does not say so in a sentence. A new configuration must publish
   successfully within two days, or it expires.
2. In a pull request, remove `NODE_AUTH_TOKEN` from the job `npm` of `release.yml`; trusted publishing needs npm CLI
   11.5.1 or later and Node.js 22.14.0 or later, so the job must bring such an npm.
3. After the next release published through trusted publishing, delete the secret `NPM_TOKEN`, revoke the token on
   npm, and under **Settings → Publishing access** select "Require two-factor authentication and disallow tokens".

**In the release run** three jobs share the work, so that nothing outside the lockfile runs where the package is fixed
or published:

- `npm-pack` (after the tag check) installs only what `pnpm-lock.yaml` pins, without the pnpm cache, builds `dist/`,
  packs it with `pnpm pack`, takes its sha256 and uploads the tarball as the artifact `npm-package`. It never installs
  the tarball.
- `npm-check` downloads the artifact, compares its sha256 with the one `npm-pack` handed on, and then runs
  [`.github/scripts/check-package.sh`](../.github/scripts/check-package.sh): only `dist/` and the metadata, no
  embedder package named in its `package.json`, installs into an empty prefix without devDependencies, no
  `onnxruntime-*`, `sharp` or `@huggingface/transformers` in the install, the CLI and both runners answer `--help`
  with exit 0. That install
  resolves the dependencies afresh and runs their lifecycle scripts, so this job has no rights beyond reading the
  repository.
- `npm` (after `create GitHub Release` and `npm-check`, only with `NPM_PUBLISH` set to `true`, then with the second
  approval) is the only job with
  `id-token: write` and `NPM_TOKEN`. It downloads the artifact, compares its sha256 with the one from `npm-pack` and
  publishes exactly that tarball with `npm publish --provenance --access public --ignore-scripts`; it installs and
  runs nothing of the package. A pre-release (`vX.Y.Z-rc.1`) goes under the dist-tag `next`, every other version
  under `latest`.

The provenance statement is signed with a Sigstore certificate issued to `release.yml` at the tag, the same way as the
image's attestation. The jobs `npm package (pack)` and `npm package` of `ci.yml` do the same on every pull request,
with `npm publish --dry-run` instead of the publish.

A version on npm can never be published again, also not after `npm unpublish`. If the job `npm` fails after the
release exists, fix the cause (token, network) and rerun it with `gh run rerun <run id> --failed --repo
groundnote/groundnote` within seven days, while the artifact is kept; if the package itself is wrong, release the next
patch version.

**Check** after the release:

```sh
npm view groundnote@X.Y.Z bin dist.attestations.provenance.predicateType
npm install --global groundnote@X.Y.Z && groundnote-runner --help
```

Expected: the three commands under `bin` and `https://slsa.dev/provenance/v1`; then one line `usage: …
groundnote-runner <scope> [<scope> …]`. An empty `dist.attestations` means the version was published without
provenance: deprecate it (`npm deprecate groundnote@X.Y.Z "published without provenance"`) and release the next
patch version.

## Signing and provenance

- **Tags** are annotated and signed (`git tag -s`). The maintainer's signing key (GPG or SSH) is
  added to their GitHub account, so the tag shows as _Verified_. Commits are not required to be
  signed; the DCO sign-off (`git commit -s`) is.
- **Images** carry a BuildKit SBOM and a `mode=max` provenance attestation, both attached to the
  image index in GHCR. Anyone can read them with `docker buildx imagetools inspect`.
- **The image index digest** carries a GitHub build provenance attestation, signed with a
  temporary Sigstore certificate issued to the release workflow and stored in the repository's
  attestations API and beside the image in GHCR. It ties the digest to `groundnote/groundnote`,
  `release.yml` and the tag. Attestations are available on the free plan for public repositories
  only; private repositories need GitHub Enterprise Cloud. So the attestation applies from the
  first release after the repository is public; only a visibility of exactly `private` skips it,
  any other answer or a failed query keeps it required, and a failed attestation stops the run
  before any release is created.
- **Release tags are immutable.** The `release-tags` ruleset
  ([`.github/rulesets/release-tags.json`](../.github/rulesets/release-tags.json)) blocks deleting,
  moving or force-pushing a `v*` tag once the repository is public, without any bypass. The
  `release-tag-creation` ruleset
  ([`.github/rulesets/release-tag-creation.json`](../.github/rulesets/release-tag-creation.json))
  blocks creating a `v*` tag for everyone but the repository admin role, its only bypass actor.
  The release workflow creates no tag: `gh release create --verify-tag` aborts when the tag does
  not exist yet.
- **Release assets are immutable** once immutable releases are on (step 2): `image-digest.txt`
  and `attestation.txt` cannot be replaced after the release is published. GitHub also creates a
  release attestation, which `gh release verify vX.Y.Z` checks.

### Releases with and without attestation

The attached `image-digest.txt` is the authoritative digest of a release; the digest in the
release notes is only a reading aid, since the notes stay editable.

`attestation.txt` counts only while the repository is private. Anyone who may write to the
repository can create a release by hand, with an `image-digest.txt` and an `attestation.txt` of
their own, and immutable releases then protect that release too. So the repository's visibility
decides, not the files of a release. First check it:

```sh
gh repo view groundnote/groundnote --json visibility --jq .visibility
```

- **`PUBLIC`**: every release must be attested. Check the digest with `gh attestation verify`
  as below; this is required. If the release has an `attestation.txt`, stop: do not take the
  digest, and report the release to the maintainers ([SECURITY.md](../SECURITY.md)). The workflow
  never attaches that file while the repository is public. Releases from the time the repository
  was private keep their `attestation.txt` after it became public, so they no longer serve for
  `--expect`: take a release published after the switch.
- Any other answer, or a failed command: treat it as `PUBLIC`.
- **`PRIVATE`**: releases are not attested. Such a release has the asset
  `attestation.txt`, one line `not attested: <reason>`, and its notes have a section "Build
  provenance" with the same line. The file stays fixed after publication, so it counts even when
  the notes were changed. `gh attestation verify` finds nothing for such a digest; the digest rests
  on `image-digest.txt` alone, so take it only from a release you trust.

Read the file of a release:

```sh
gh release download vX.Y.Z --repo groundnote/groundnote --pattern attestation.txt --output -
```

A release without `attestation.txt` makes the command fail with `no assets match the file
pattern`. That alone proves nothing: only `gh attestation verify` below decides whether the digest
is attested. A release without attestation prints:

```text
not attested: the repository was private when this release was built, and GitHub attests only public repositories on the free plan
```

Nothing here changes the release; there is no way back to take.

### Checking the image digest

Before you copy a digest from `image-digest.txt`, for example into the expectation file of
`groundnote sealed manifest verify --expect` ([host integrity guide](guide/host-integrity.md),
step 7), check that this repository's release workflow built it from the release's tag. This is
required while the repository is public:

```sh
gh attestation verify oci://ghcr.io/groundnote/groundnote@sha256:<64 hex> -R groundnote/groundnote \
  --cert-identity https://github.com/groundnote/groundnote/.github/workflows/release.yml@refs/tags/vX.Y.Z \
  --source-ref refs/tags/vX.Y.Z --deny-self-hosted-runners
```

`--cert-identity` accepts only an attestation whose certificate names exactly `release.yml` at
the tag of this release, not another workflow of the repository; `gh` does not take it together
with `--signer-workflow`. `--source-ref` accepts only one built from that tag; and
`--deny-self-hosted-runners` only one made on a GitHub-hosted runner, as every job of
`release.yml` is. Use the digest exactly as `image-digest.txt` gives it. Until the package is
public, run `docker login ghcr.io` first. Expected output, shortened:

```text
Loaded digest sha256:<64 hex> for oci://ghcr.io/groundnote/groundnote@sha256:<64 hex>
…
The following policy criteria will be enforced:
…
✓ Verification succeeded!

The following 1 attestation matched the policy criteria
…
```

A line with `✗` (for example `✗ No attestations found for subject sha256:…`) and an exit code
other than 0 mean the digest is not one this workflow attested from this tag: do not use it, and
report the release to the maintainers. The command only reads; there is no way back to take.

The check proves where a digest comes from, not that it is current: an older release passes it
too. Compare the version with the newest release:

```sh
gh release view --repo groundnote/groundnote --json tagName --jq .tagName
```

It prints the tag of the newest release, for example `vX.Y.Z`. If your version differs, stop,
unless you choose an older release on purpose. Then the residual risk is yours: only the newest
release gets fixes ([SECURITY.md](../SECURITY.md)).

## Workflows and required checks

The workflows are in [`.github/workflows/`](../.github/workflows/):

| Workflow        | Runs on                              | Purpose                                                                                                    |
| --------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `ci.yml`        | pull request, push to `main`         | lint, typecheck, tests on the supported Node versions, Docker build, site build, npm package check with `npm publish --dry-run`; the job `ci` sums them up. A pull request that changes only documents (the job `changes`) runs only lint and site |
| `dco.yml`       | pull request                         | every commit has a `Signed-off-by` line for its author                                                     |
| `codeql.yml`    | pull request, push to `main`, weekly | CodeQL for JavaScript/TypeScript                                                                           |
| `scorecard.yml` | push to `main`, weekly               | OpenSSF Scorecard, results in code scanning                                                                |
| `mutation.yml`  | weekly, manual                       | mutation testing with Stryker                                                                              |
| `release.yml`   | `v*` tag                             | tagged commit on `main` with a green `ci`, version check, image with SBOM and provenance, attested digest unless private, GitHub Release with `image-digest.txt`, npm package with provenance only with `NPM_PUBLISH` |

A new push to a pull request cancels the older runs of `ci.yml`, `dco.yml` and `codeql.yml` for it. Which files count as
documents is listed at the job `changes` in `ci.yml`: Markdown under `docs/` without the ones a test reads, the
Markdown files in the root without `README.md` and `README.de.md` (both go into the npm package), and `llms.txt`. A
push to `main` always runs every job.

All actions are pinned to a commit SHA and updated by Dependabot. Code scanning (CodeQL and the
Scorecard upload) needs a public repository on the free plan, so these two only become useful
after the repository is public.

The `main` ruleset ([`.github/rulesets/main.json`](../.github/rulesets/main.json)) started without
required status checks, so that it did not block pull requests while the checks had never run.
Since the first green run on 2026-11-28 it requires these checks (rule type `required_status_checks`,
strict policy off):

- `ci` (from `ci.yml`; it fails when any CI job fails, or is skipped outside a pull request that changes only documents)
- `dco`
- `analyze` (CodeQL)

## If something goes wrong

A tag that has been pushed stays. Fix the problem on `main` and release the next patch version;
do not move a tag or overwrite an image. If a release has a security problem, mark it as such on
the release page and publish an advisory as described in [SECURITY.md](../SECURITY.md).
