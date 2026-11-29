# Checklist for the first public release

What has to hold before `v0.1.0` is tagged and the repository is public. [releasing.md](releasing.md) is
the procedure of every release and [github-setup.md](github-setup.md#checklist) the settings; this
file is the gate in front of both for the first one. Every item names its check. An item is done when
its check passed and the result (date in UTC, commit, outcome) is written next to it in the pull
request that ticks it; "built" alone is not done.

State of this list: 2026-11-17, `main` at `7eaf5d7d`; section 1's release wording ticked 2026-11-18, issue #82 narrowed 2026-11-19, section 1's merge row, section 4's dependency and security reads and the changelog's notes checked 2026-11-26 on `70690d08`, section 5 steps 1 and 4 and section 6 checked and section 7 written 2026-11-27 on `1a55f46f`; sections 2, 4 and 5 ticked 2026-11-28 on `82f6ba1c`, after the release of `v0.1.0`. CI runs on this repository
since #507 (2026-11-28; GitHub Actions had been disabled until then, decided by the operator on 2026-11-12: "nein
machen wir erst wenn wir alles fertig und abgeschlossen sind"). Section 5 step 8 ticked 2026-11-29 on `82f6ba1c` after
the MCP Registry publication; nothing in this list is open.

## 1. Scope: the sealed store

The first release ships the sealed store of PR 2 to PR 5 (architecture.md §16.14, §16.15). Built and
merged: 4a–4f-1, 4h, 4e-4, 5a, 5d, and since 2026-11-18 every row of the table below (built in this order, two lines
in parallel):

| Sub-PR | Needs | Check |
|---|---|---|
| 4f-2 root-session push (#239 closed; 4f-2 on `main` as `c60be266`) | 4c | merged; its manual proof in the disposable VM recorded in §16.14 4f-2 |
| 4f-2b-1 journal service: service and dedup | 4f-2, 4f-1b | merged; proof in the disposable VM; with the proposal below, 4f-2 counts as done for the release from here |
| 4g release on the host | 4b, 4d-1, 4e-1b | merged |
| 4i release on the holder | 4e-2, 4f-1, 4g, 4h | merged; manual proof on the always-on holder's machine |
| 4j re-seal of `standard` | 4i | merged; manual proof on the always-on holder's machine |
| 5b host readers | 4g | merged |
| 5c MCP `sealed_list`, `sealed_resolve` | 5b | merged |
| 5e MCP `sealed_release`, `sealed_release_status` | 4g, 5d; proof after 4i | merged; proof on the test instance with the always-on holder |
| 5f contract test per error code | 5b–5e | merged |
| 5g documents through MCP | spike S7, 5d (the refusal of part (1) is in 5e) | merged |

- [x] Every row above is merged, and §16.14 and §16.15 say "built" for it. Check:
  `gh pr list -R groundnote/groundnote --state open` names none of them, and
  `rg -n "^(- )?\*\*(4[fgij]|5[bcefg])" docs/architecture.md` lists each, and the status sentence
  under each heading says "built" with its date.
  Done 2026-11-26 on `70690d08`: the only open pull request is #403 (JEV reranker docs); #239 is closed, its 4f-2 is
  on `main` as `c60be266`. On `main`: 4f-2 `c60be266`, 4f-2b-1 `10cb0e30`, 4g-1 to 4g-4 up to `b3e4d8fa`, 4i-1 to
  4i-6c up to `af0c5524`, 4j-1 to 4j-4 up to `1645e3f7`, 5b `f21cf3c6`, 5c `5d55c8e7`, 5e `39068e51`, 5f `cd070816`,
  5g `903f37c4`. The heading of every row the `rg` lists says "built" with its date (4f-2, 4f-2b-1, 4g and 5b 2026-11-17; 4i,
  4j, 5c, 5e, 5f and 5g 2026-11-18); the lines under 4g, 4i, 4j, 5b, 5c and 5f, and the status of §16.14 and §16.15,
  which still said "proposed, not built", were brought up to date in the same pull request from the status of their
  cuts (§16.17–§16.19) and their "As built" paragraphs. The proofs the table names are recorded (§2: 4f-2, 4i-7,
  4j-5, 5e).
- [x] **Decided by the operator, 2026-11-17 (E-009):** PR 6–12 of §16 (the interactive holder's window and socket,
  `lock`/`delete`, intake and DMS, `display`, `restore`) wait for a later release.
- [x] So the release says so: the README's status, the guide and the changelog name the
  sealed store as without the interactive holder, and, until PR 6 brings its local socket,
  `sealed revocations status` names every interactive holder as without a receipt (§16.14 4h).
  Done 2026-11-18: README "Status" (and the site's status lists), the box at the top of
  [Open the key-holder channel](guide/keyholder-channel.md) with its step 3, and an entry under `[Unreleased]` of the
  changelog. `status` names the interactive holder of every chain as without a receipt and exits 1, because no
  software answers for it before PR 6 (`no-address` while `direct.json` has no address for it, otherwise
  `unreachable` or `mismatch`), as [Security for operators](guide/security.md) says. Check (each file prints 1, on `0f79475c` 0):
  `rg -c "without the interactive holder" README.md CHANGELOG.md docs/guide/keyholder-channel.md`.
  The site's line "release on the holder in progress" went with 4i and 4j merged (2026-11-26, both site lists).
- [x] Residual without the interactive holder (§16.14 P4, found by the coordinator, 2026-11-18, no change to the
  code): the always-on holder pins a new epoch only with an interactive holder's `SealedPinConfirm`, which no software
  gives before PR 6, so an epoch signed by an online signer stays unpinned and the holder keeps the one before. A new
  epoch of the first release is signed with the recovery signer, which the holder pins at once. The release notes name
  this beside "without the interactive holder". Done 2026-11-19: the entry of the changelog that names the sealed store
  without the interactive holder names it, and so does [Security for operators](guide/security.md#sealed-store-what-stays-risky-on-the-host).

After the release (proposed by the coordinator, 2026-11-17; decided by the operator the same day, E-009):

| Sub-PR | Needs | Check |
|---|---|---|
| 4f-2b-2 journal service: status and doctor | 4f-2b-1 | merged; `groundnote doctor` shows `sealed-root-watch` in the VM |
| 4f-2b-3 journal service: manifest binding | 4f-2b-2, 4f-1d | merged; 4f-2 is complete as the decision on #239 says ("done only after 4f-2b-3") |

- [x] **Decided by the operator, 2026-11-17 (E-009):** 4f-2b-2 and 4f-2b-3 come after the release, as proposed
  above. The decision on #239 says 4f-2 is done only after 4f-2b-3; E-009 changes that for the first
  release, so the release names the residual of section 3 (a root session's push not shown by
  `doctor`, not bound by the manifest).
- [x] Issue #82 (sealed entries) is closed by the last row or narrowed to what follows the release
  (`gh issue view 82 -R groundnote/groundnote --json state` → `CLOSED`, or its text names only
  what follows the release: PR 6–12 and 4f-2b-2 and 4f-2b-3 (E-009), and spike S2b, which the interactive holder of
  PR 6 needs and §2 names as residual). Narrowed 2026-11-19 at 13:48 UTC: its text names exactly these and points to §2
  for the manual proofs; it stays open.

## 2. Manual proofs on the real system

Each is a script in the maintainers' private repository hq (`docs/konzepte/2026-11-10-tresor-bau/`,
not public) that ends with "passed" or the step that failed, and writes a result file without paths,
names or keys. Run from the root of hq against a Groundnote checkout at the release candidate's
commit (`<gn>`, unchanged, the same commit on both machines), then record the result in
architecture.md where the row says. `S=docs/konzepte/2026-11-10-tresor-bau`.

| Proof | Where | Command (hq root) | Records in |
|---|---|---|---|
| 4c, 4e-1b and 4e-4: `sealed op`, `sealed create` with Secretive and Touch ID, `sealed dates` on it | MacBook | `bash $S/tresor-nachweis.sh --signer --groundnote <gn>` | §16.12 "Proof, 4c and 4e-1b" |
| 4d-2, 4e (4e-3): launchd, stop and resume, reboot, dead man, decryption without a prompt | always-on holder, started from the signer's machine | `bash $S/nachweis-zum-mini.sh --mini <ssh target> --commit <gn commit>`, then `ssh -t <ssh target> "bash ~/.groundnote-nachweise/hq/$S/nachweise-mini.sh --commit <gn commit> --mit-neustart"` (`$S` expanded on the signer's machine); before the next due reboot `bash $S/nachweise-neustart.sh vorher --mini <ssh target>`, the reboot, then `… nachher --mini <ssh target>` | §16.12 "Proof, 4d-2 and 4e, first part" and "Proof, 4e-3 after the reboot" (4e-3) |
| 4h: revocation past the host, receipts, `reset-state` until `resend` | signer's machine (hardware key), controlling the always-on holder's machine over ssh | `bash $S/tresor-nachweis.sh --direkt --groundnote <gn> --mini <ssh target> --mini-groundnote <gn on the holder>` | §16.14 4h "Proof, 4h" and "Proof, 4h on `b8269735`" |
| 4f-1: manifest signed with Touch ID; the reporter as root | MacBook; disposable VM | as §16.16 names it | §16.16 |
| 4f-2: root-session push | disposable VM | as §16.14 4f-2 names it | §16.14 4f-2 |
| 4i (4i-7): release into a local test endpoint with the hardware key, a stop refusing the next request, the `release` block gone again | signer's machine (the signer tool refuses ssh), controlling the holder's machine and the test instance's host over ssh | `bash $S/tresor-nachweis.sh --freigabe --groundnote <gn> --mini <ssh target> --mini-groundnote <gn on the holder> --host <ssh target> --host-groundnote <gn on the host>` and the further inputs of §16.18 4i-7 (guide [holder-release.md](guide/holder-release.md)) | §16.18 4i-7 |
| 4j (4j-5): a value sealed to standard epoch k re-sealed to a newly pinned epoch, generation 2 verified and released through the map, a stop halting a run, the chain the host serves after `reset-state` | signer's machine (the signer tool refuses ssh), controlling the holder's machine and the test instance's host over ssh | `bash $S/tresor-nachweis.sh --neu-versiegeln --groundnote <gn> --mini <ssh target> --mini-groundnote <gn on the holder> --host <ssh target> --host-groundnote <gn on the host>` and the further inputs of §16.18 4i-7 (mode name proposed; guide [holder-release.md](guide/holder-release.md#re-seal)) | §16.19 4j-5 |
| 5e: one `caller` release through `sealed_release` and `sealed_release_status` from the operator's own MCP client, and whether and how the value reached the model | signer's machine with the operator's MCP client, controlling the holder's machine and the test instance's host over ssh | `bash $S/tresor-nachweis.sh --mcp-freigabe --groundnote <gn> --mini <ssh target> --mini-groundnote <gn on the holder> --host <ssh target> --host-groundnote <gn on the host>` and the further inputs of §16.18 4i-7; the operator calls `/mcp`, the script never does | §16.15 "Proof, 5e" |
| Spike S3 reboot of the always-on holder | always-on holder, started from the signer's machine | in the same run as 4e-3: `bash $S/nachweise-neustart.sh vorher --mini <ssh target>`, the reboot, `… nachher --mini <ssh target>` | §16.12 "Open spike points" and "Proof, 4e-3 after the reboot" |

- [x] Every row passed and is recorded: each script's result file says passed, or a departure records the row by
  hand (D487), and
  `rg -n -i "proof[^.]*is open|open manual proof" docs/architecture.md` finds none of these rows
  (on 2026-11-17 it finds 4c with 4e-1b, 4d-2 and 4h). The 4h proof checks the always-on holder's entry of
  `status --json`; interactive holders stay named until PR 6 (§16.14 4h).
  4h passed with a reservation on 2026-11-20 on `d5739bfe` and on 2026-11-27 on `b8269735`, recorded in §16.14 4h
  "Proof, 4h" and "Proof, 4h on `b8269735`":
  `sealed revocations status` ends with exit 1 there, as §16.14 4h specifies until PR 6, since the interactive holder
  has no direct path and so no receipt. That is the residual of 4h for 0.1.0, closed with PR 6, which is not in this
  release.
  4c with 4e-1b passed on 2026-11-20 on `d5739bfe` and, with 4e-4, on 2026-11-25 on `b8269735`, recorded in §16.12
  "Proof, 4c and 4e-1b".
  4f-2 passed with a reservation on 2026-11-25 on `b8269735`, recorded in §16.14 "Proof, 4f-2": the journal service
  missed its first canary right after journald's restart and pinged in its second cycle. A false `canary-missing`,
  never a lost session; the guide names it, and the canary's attribution follows the release.
  5e passed on 2026-11-25 on `b8269735`, recorded in §16.15 "Proof, 5e".
  State on 2026-11-27: every row is recorded on `b8269735`: 4c with 4e-1b and 4e-4, 4d-2 and 4e with 4e-3 (its first
  part on 2026-11-25; the part after the reboot of 2026-11-26 with a reservation, §16.12 "Proof, 4e-3 after the
  reboot"), 4f-1 (§16.16), 4f-2, 4h, 4i-7, 4j-5, 5e and spike S3 reboot. One result file does not say passed: the
  `--nach-neustart` run of 2026-11-27 failed in the script's own check (D486), and its state was gone, so steps 2 and 3
  are recorded from the holder's log and the dead-man check's history on the coordinator's decision (D487), without the
  new lock naming the new boot, the hello at the host after the reboot and the person's confirmation of the alarm; a run
  checked by the script follows at the next reboot of the Mac mini that is due anyway and does not hold back this
  release. The check above finds none of these rows.
- [x] The open spike points of §16.12 (S2b from another macOS user, S6 plaintext lifetime in Node,
  S8 Secretive signing from the signed bytes) are each passed, or named as residual in the guide.
  S6 is measured (2026-11-18, §16.12 "Spike S6"): no reachable string holding the value after the request on the
  JSON seal path and a caller delivery fetched over HTTP; what it does not cover (unreachable copies, documents,
  the MCP fetch, `restore`, error paths, moved small buffers) is the residual the guide already names (plain text through the host's memory, no swap, no core
  dumps). S8 is proven with the proof of 4c (2026-11-20, §16.12 "Proof, 4c and 4e-1b"), and the guide no longer
  names it as open. S2b needs the MacBook and stays open, named as residual since 2026-11-19 in
  [Security for operators](guide/security.md#sealed-store-what-stays-risky-on-the-host), with the interactive holder of
  a later release.
- [x] After the release, once: the image index digest of the real release checked with
  `gh attestation verify` as in [releasing.md](releasing.md#checking-the-image-digest).
  Done 2026-11-28 on `82f6ba1c`: the digest `sha256:7e66c561f77dbe87606a302949f9186e2d45135a783fe459b1f45fd5a6a28e0d` of `v0.1.0`
  (the one in the release notes and in `image-digest.txt`) verifies with exit 0, SLSA provenance v1 from
  `release.yml@refs/tags/v0.1.0`.
  Moved out of this list on 2026-11-28 (decided by the coordinator): `groundnote sealed manifest verify --expect`
  against that digest ([host-integrity.md](guide/host-integrity.md)) follows once the production host runs the release
  image by its digest, and is tracked with that switch. The release digest exists; only the host still runs a locally
  built image, so there is nothing on the host to compare yet. `verify` then runs on the operator's own machine against
  the draft taken from the host.

## 3. Residual risks (§16) are named where an operator reads them

The contract accepts these residuals; each must stand in the operator's guide and, where it bears
on the threat model, in [SECURITY.md](../SECURITY.md) (section "Sealed store"). The host's
residuals stand in [Security for operators](guide/security.md#sealed-store-what-stays-risky-on-the-host)
since 2026-11-18; the holder's three in the holder's guide ([holder-release.md](guide/holder-release.md#what-stays-risky-on-the-always-on-holders-machine),
in the repository only) since 4j-4. Check per item: the guide named beside it holds a paragraph on it
(`rg -n -i "<keyword>" docs/guide/`), and the pull request that ticks it quotes the line.

- [x] **Host and always-on holder on one machine** (§16.8): root there reads every `standard` blob
  and can withhold a revocation and sign its receipt. The guide says they must run on separate
  machines, and `doctor` warns where it can tell. Guide: holder-release.md, "What stays risky on the always-on
  holder's machine" (4j-4).
- [x] **Root on the always-on holder's own machine** reads `standard` there; `strict` stays with the
  interactive holder (§16.8). Guide: the same section (4j-4).
- [x] **Revocations** (§16.8): a `revoke-op` the host withholds and the direct path does not deliver
  binds at the latest when its operation expires (7 days); against an active root only the holder
  stop and switching the host off work; a `lock` or `delete` a holder never got does not bind
  operations signed before it.
- [x] **Renames and labels** (§16.6, §16.8): a rename by whoever may call `entity_update`, or by a
  host under active root, binds only through two acts of a person, and a person who accepts a
  misleading name twice is not caught.
- [x] **Fresh holder state** (§16.14 4d-2, V7): until the holder sees them anew, an older blob with an
  older confirmation passes rollback and hash pin for a new operation. Guide: the same section (4j-4).
- [x] **Integrity manifest** (§16.16, "Residuals after 4f-1", items 1–11).
- [x] **Root-session push without status and binding** (only while 4f-2b-2 and 4f-2b-3 come after the
  release, section 1): `doctor` does not show whether the journal service runs, and the manifest
  does not bind its files, so a root that stops or swaps it is noticed only by the missing push at
  the dead-man check (S5 of 4f-2, open until 4f-2b).
- [x] **Plaintext through the host's own seal path** (§16.1, residual below the table): a value or
  document the host seals itself (`sealed_create`, `POST /v1/sealed`) passes the host's memory in plain
  text, where root reads it; only a client seal with `groundnote sealed create` keeps it off the host's seal
  path (a release to `caller` or `restore` passes the host all the same, §16.8).
  Guide: [Security for operators](guide/security.md#sealed-store-what-stays-risky-on-the-host), the item on
  hardening against root.
- [x] **No hardening against root on the host beyond the contract** (decided 2026-11-17): the guide
  says what the host's root can do and that the holder stop is the answer.
- [x] SECURITY.md gains a section on the sealed store: what it protects (S1–S3 of §16.1), the
  residuals above in one sentence each with a link to the guide, and that a vulnerability report
  of the sealed store goes the same private way. The section stands with the host's residuals
  ("Sealed store" in SECURITY.md, 2026-11-18) and the holder's three (one machine, root on the
  holder's machine, fresh holder state) since 4j-4.

## 4. Repository and legal

- [x] **License.** `LICENSE` is Apache-2.0 and `package.json` says so; `NOTICE` names the bundled
  snowball stemmers. Check the runtime dependencies:

  ```sh
  pnpm licenses list --prod --json | jq -r 'keys[]'
  ```

  On 2026-11-17: MIT, BSD-3-Clause, ISC, Apache-2.0, BlueOak-1.0.0, BSD-2-Clause, `(MIT OR
  EUPL-1.1+)`, `(MIT OR CC0-1.0)` and one **LGPL-3.0-or-later**: the prebuilt `libvips` of `sharp`
  (`@img/sharp-libvips-*`), pulled in by `@huggingface/transformers`. The image ships it, and it
  cannot be left out: `@huggingface/transformers` lists `sharp` among its dependencies and imports it
  at load, so the embedder of stages b and c needs it. Fixed in #254: `NOTICE` names it with its
  bundled libraries, their source and the offer of it, and the image carries
  `licenses/LGPL-3.0-or-later.txt`. Check: `rg -n libvips NOTICE` finds that section. Each licence
  of the list is then one the maintainers accept, recorded in the pull request. Again on 2026-11-19 (`main` at
  `fb627718`, on the MacBook, so the native packages are the `darwin-arm64` builds; the image carries their
  `linux-*` builds): the same nine licences, 174 packages, LGPL-3.0-or-later still only `@img/sharp-libvips-*`.
  The maintainer accepted these nine licences on 2026-11-19. Again on 2026-11-24 (`main` at `1b0967d7`, on the
  MacBook): the same nine licences, 174 packages, LGPL-3.0-or-later still only `@img/sharp-libvips-*`.
- [x] **Licenses of the image.** The list above covers npm packages of the machine it runs on, not
  the image: Debian's base, Node, Litestream, `age`, `sqlite3` and the native libraries of the
  image's own platforms. Checked from the image's SBOM for amd64 and arm64 and fixed in the pull
  request #257, again after the move from Alpine to `debian:trixie-slim` (glibc):
  - Copyleft in the Debian layer (glibc, coreutils, bash, util-linux, readline, libstdc++6,
    perl-base and others under GPL and LGPL; ca-certificates: MPL-2.0; libdb5.3: Sleepycat):
    `NOTICE` names them with their source and the offer of it. The image ships each package's
    terms in `/usr/share/doc/<pkg>/copyright` and Debian's texts in `/usr/share/common-licenses`
    (the `docker` job checks both). The SBOM joins every license a copyright file names with AND,
    also those of single files, so Debian packages are checked against
    `.github/scripts/image-licenses-deb.txt`: the ids that occur, each with its reason.
  - Copyleft in `@napi-rs/canvas` (four Rust crates under MPL-2.0) and in
    `@img/sharp-libvips-linux-*` (LGPL-3.0-or-later): `NOTICE` names them with their source and
    the offer of it; the texts are in `licenses/`.
  - Node's and ONNX Runtime's license files were missing from the image (`onnxruntime-node` ships
    none): now in `licenses/`. Litestream (Apache-2.0) and the Go modules in it and in `age` are
    all permissive.
  - `onnxruntime-node` brought its Windows and macOS builds, with Microsoft's `DirectML.dll` under
    its own terms: the Dockerfile keeps only `linux/<arch>`.

  `.github/scripts/check-image-licenses.sh` keeps it so: the `docker` job of CI runs it on the SBOM
  of every pull request's build, and `release.yml` on the SBOM of each platform of the pushed image
  before attesting it. A licence outside its list (for a Debian package: outside its list and
  `image-licenses-deb.txt`), or a copyleft one of another package without its text in
  `licenses/`, fails the run. Locally:

  ```sh
  docker buildx build --platform linux/arm64 --sbom=true --output type=local,dest=<dir> .
  .github/scripts/check-image-licenses.sh <dir>/sbom.spdx.json licenses
  ```
- [x] **Open dependency alerts.** Check: `gh api repos/groundnote/groundnote/dependabot/alerts
  --jq '.[] | select(.state == "open") | .number'` names no alert other than one recorded here.
  Done 2026-11-19 at 13:50 UTC on `fb627718`: the check names no open alert, and `pnpm audit` finds no known
  vulnerability, also not among the development dependencies. The one alert recorded before, Dependabot #9
  (GHSA-fc5q-39xc-vjpf, ReDoS in `picomatch` ≤ 4.0.7, high, a development dependency only), was kept open on purpose
  (decided by the coordinator, 2026-11-18) while no fixed version existed; GitHub withdrew that advisory on
  2026-11-18 at 15:38 UTC, and Dependabot then closed #9 as `fixed` with `picomatch` still at 4.0.7, so no update is
  waiting for it. Again on 2026-11-26 at `70690d08`: the check names no open alert, and `pnpm audit` finds none at any
  severity.
- [x] **README.** The badge and the sections Quickstart and Status say "early", no longer "unreleased"
  (README.md, README.de.md, `site/src/content/`), and the guides and `llms.txt` start from the published image
  ([releasing.md](releasing.md#steps) step 3, #389). The Status section names the sealed store and what of it is not
  built. Check: `rg -n -i "unreleased|unveröffentlicht|noch nicht veröffentlicht|no published image" README.md README.de.md site/src/content docs/guide llms.txt`
  finds nothing, and `rg -n -i "sealed" README.md` finds the Status section. Both hold on 2026-11-24 (#389 with
  `main` at `1b0967d7` merged in).
- [x] **CHANGELOG.** Everything under `[Unreleased]` moves into `## [0.1.0] - YYYY-MM-DD`, and the
  older heading `## [0.1.0] - Unreleased` is merged into it, so `release-notes.sh` finds one dated
  section. Check: `.github/scripts/release-notes.sh 0.1.0` prints the notes and exits 0.
  Moved in #389 (2026-11-24): the entries are under `## [0.1.0] - YYYY-MM-DD`, with the date still literal, and an
  empty `[Unreleased]` stands above it. The date is the day the repository goes public, so a pull request of that
  day sets it before the tag and moves in what came under `[Unreleased]` since ([releasing.md](releasing.md#steps)
  step 3; decided by the coordinator, 2026-11-24). Until then the check exits 1, so no tag of an undated section is
  released; with the heading dated in a scratch copy it prints the notes and exits 0.
  Again on 2026-11-26 on `70690d08`: exit 1 on the real file, exit 0 on a dated scratch copy; the notes are 99,285
  bytes, below GitHub's limit of 125,000 characters for a release body, so what comes under `[Unreleased]` until the
  day leaves about 25,000 for itself and the digest paragraph.
  Done 2026-11-28 on `82f6ba1c`: `.github/scripts/release-notes.sh 0.1.0` prints the notes and exits 0; the release `v0.1.0` carries them.
- [x] **Versions.** `package.json` and `server.json` (`version`, the tag of
  `packages[0].identifier`) say `0.1.0`. Check: `jq -r .version package.json server.json` prints
  `0.1.0` twice, `jq -r '.packages[0].identifier' server.json` ends in `:0.1.0`. Both already say so (checked on `fb627718`,
  2026-11-19), so the release pull request of [releasing.md](releasing.md#steps) step 3 changes no version for 0.1.0.
- [x] **SECURITY.md, mail**: `security@groundnote.dev` receives. Checked 2026-11-19: a test mail sent at
  14:30:51 UTC was forwarded by the Email Routing rule `security` (literal match on that address, action forward)
  and logged as `delivered` at 14:30:53 UTC, SPF, DKIM and DMARC `pass` (Cloudflare Email Routing activity, read
  with a read-only token).
- [x] **SECURITY.md, private vulnerability reporting** is on once public
  (`gh api repos/groundnote/groundnote/private-vulnerability-reporting --jq .enabled` → `true`; while the repository
  is private the endpoint answers 404). Done 2026-11-28 on `82f6ba1c`: the endpoint answers `true`.
- [x] **No security issue goes public with the repository.** While the repository is private, repository security
  advisories are not available (the endpoint answers 404), so a security finding is tracked in an issue of this
  repository, which becomes public with it, closed or not. Before the repository goes public: the fix of issue #424
  is merged, and the issue is deleted or transferred to a private repository; once advisories work, an advisory
  follows if an operator ran an affected `main`. Check:
  `gh issue view 424 -R groundnote/groundnote --json state --jq .state` fails with
  `Could not resolve to an issue or pull request with the number of 424` (any other error is not a pass).
  On 2026-11-24: the fix is merged (#429, 2026-11-21), and #424 is still there (closed); deleting or transferring it
  is the step right before the repository goes public. No other issue of the 17 the repository holds is about a
  security finding.
  Again on 2026-11-26 (`main` at `70690d08`), read only: code scanning answers 403 (needs Advanced Security while private) and secret scanning 404 (off while
  private), so their first results come with step 5.2 and the first `analyze` run of 5.3, and until then the
  gitleaks scan of "Test data and history" stands in for secret scanning, and nothing for code scanning; repository security advisories still answer 404. The
  repository still holds 17 issues, none opened since 2026-11-23, and #424 is still there (closed), so the box stays
  open until it is deleted or transferred.
  Done 2026-11-28 on `82f6ba1c`: the check fails with `Could not resolve to an issue or pull request with the number of 424`, so the
  issue is gone from the repository.
- [x] **Test data and history.** No real meeting, mail, name or customer data in the tree or in the
  history that becomes public (AGENTS.md). Check: a secret scan over the whole history
  (`gitleaks detect --log-opts=--all` or secret scanning after step 5.2) shows nothing, and the
  maintainers have looked at `eval/` and `test/` for real data. Scanned on 2026-11-18 with gitleaks
  and `scripts/scan-test-data.mjs` over all refs: [test-data-scan.md](test-data-scan.md) lists the hits
  without their values; the two IBANs and two role addresses it raised are replaced in HEAD, and the
  history stays as it is (nothing in it belongs to a real person). Again on 2026-11-19 over what came since: see the
  last section of the report. The maintainer decided on 2026-11-19 that the scan and its review stand in for a
  person's look at every finding (residual risk accepted). Again on 2026-11-24 over the whole tree, all refs and the
  identities of the history: test data and documents carry no real person's data, but commits outside `main`, the
  first commit of `main` and the heads of the pull requests carry the maintainer's private mail address (last
  section of the report). The maintainer accepted that on 2026-11-24 (E-041): rewriting the history would need a
  force push, and the heads of the pull requests would keep the address anyway. `.mailmap` shows them, and those
  under the project address, under the GitHub noreply address that new commits carry (E-042); it changes the display
  of `git log` and `git shortlog`, not the commits.

## 5. GitHub, CI and the release workflow

In this order; the commands are those of [github-setup.md](github-setup.md#checklist).

1. [x] The pull request with the CI changes (§6 below) is merged.
   Done 2026-11-27 on `1a55f46f`: the CI changes are on `main` as `3df520ed` (2026-11-25), committed directly
   from #476, which replaced #251; both pull requests show `CLOSED`, not merged, and `git merge-base --is-ancestor
   3df520ed origin/main` holds;
   §6 checked against it again the same day.
2. [x] Repository public; `.github/scripts/apply-public-settings.sh` run; the rulesets `main`,
   `release-tags` and `release-tag-creation`, the environment `release` with its reviewer and the
   tag rule `v*`, private vulnerability reporting and secret scanning with push protection are on.
   Checked 2026-11-28 on `82f6ba1c`: visibility `PUBLIC`; the three rulesets exist; the environment `release` has required
   reviewers and a branch policy; `security_and_analysis` shows secret scanning and push protection `enabled`;
   private vulnerability reporting answers `true`.
3. [x] GitHub Actions enabled. The first run of `ci`, `dco` and `analyze` on a pull request is green;
   then the three are required checks in `.github/rulesets/main.json` and the script runs again.
   Checked 2026-11-28 on `82f6ba1c`: Actions are enabled; `ci`, `dco` and `analyze` are `SUCCESS` on #515 (merged 2026-11-28 at 20:24 UTC),
   and they are the required checks since #507.
4. [x] Pull request #106 (CI on the self-hosted notebook runners) is closed
   (`gh pr view 106 -R groundnote/groundnote --json state` → `CLOSED`): it was made for a
   private repository's billed minutes; a public repository runs on GitHub-hosted runners free, and
   a self-hosted runner must never take a public repository's pull requests.
   Done 2026-11-27: the command prints `{"state":"CLOSED"}`.
5. [x] The open Dependabot pull requests are merged or closed once CI runs
   (`gh pr list -R groundnote/groundnote --author app/dependabot` prints nothing).
   Open 2026-11-27: #498–#504 wait for the first `ci` run, so this is a step of the publication day (§7).
   Done 2026-11-28 on `82f6ba1c`: `gh pr list -R groundnote/groundnote --author app/dependabot --state open` prints nothing.
6. [x] Immutable releases on: `gh api repos/groundnote/groundnote/immutable-releases --jq .enabled` →
   `true` ([releasing.md](releasing.md#steps) step 2). Done 2026-11-28 on `82f6ba1c`: the command prints `true`.
7. [x] Visibility is `PUBLIC` when the tag is pushed, so the release is attested and carries no
   `attestation.txt`: `gh repo view groundnote/groundnote --json visibility --jq .visibility`.
   Done 2026-11-28 on `82f6ba1c`: the command prints `PUBLIC`; `v0.1.0` carries only `image-digest.txt`.
8. [x] [releasing.md](releasing.md) steps 3–8; after step 7 there `gh release verify v0.1.0` and
   `gh attestation verify` as written there pass, and the package is public.
   Steps 3–7 are done on 2026-11-28 (`main` at `82f6ba1c`): the tag `v0.1.0` is verified (signature `valid`, made with the maintainer's
   signing key `groundnote-release`) and the latest release;
   the image pulls without a login (anonymous token, manifest answers 200) and carries SLSA provenance for amd64 and arm64;
   `gh release verify v0.1.0` prints `✓ Release v0.1.0 verified!`; `gh attestation verify` of the index digest exits 0.
   Step 8 done 2026-11-29 on `82f6ba1c`, publishing the `server.json` of `v0.1.0` (`d75768fc`, unchanged since): the TXT record `v=MCPv1; k=ed25519; p=IIfMa+ngNpYGvJJ9t+j5X8ekRm2QBi0hKvGFWyjdVas=` on
   `groundnote.dev` resolves, `mcp-publisher` 1.8.21 printed `✓ Successfully published` at 01:38:32 UTC, and
   `curl -fsS https://registry.modelcontextprotocol.io/v0.1/servers/dev.groundnote%2Fgroundnote/versions/0.1.0` answers
   `dev.groundnote/groundnote` in version `0.1.0`, status `active`, `isLatest` true, package
   `ghcr.io/groundnote/groundnote:0.1.0`.

## 6. Review of the release workflow against this list

`release.yml` with immutable releases and the build provenance attestation (#226), checked on
2026-11-17 and again on 2026-11-25 against `main` (`actionlint` and `zizmor` clean):

- **Holds:** the tag must match `package.json`, `server.json` and a dated changelog section; the
  image is multi-arch with SBOM and `mode=max` provenance; the index digest is attested through
  `actions/attest-build-provenance` (pinned), skipped only on an explicit `private`, so a failed
  visibility query keeps it required; the GitHub Release is created only after the image job, from
  an existing tag (`--verify-tag`), with `image-digest.txt` checked by `release-notes.sh`; every
  action is pinned to a SHA; the `release` environment needs a maintainer's approval.
- **Gap, fixed in the CI pull request:** nothing tied a release to a green CI. A `v*` tag on a commit
  whose `ci` failed, or that never ran, released. The `verify` job now requires the tagged commit to
  be on `main` and the newest run of `ci.yml` for its push to `main` to have concluded `success`; a
  pull request's run on the same commit does not count. A cancelled or failed run is started again
  (`gh run rerun`), then the release (releasing.md step 4).
- **Hardened in the CI pull request:** the image job read the GitHub Actions build cache that every
  `ci` run on `main` writes, so a layer poisoned there would have been released with a genuine
  provenance; the release now builds without cache.
- **Not checkable by the workflow, so a step of this list:** immutable releases (the API needs the
  admin role, which `GITHUB_TOKEN` never has; 5.6), the visibility at the time of the tag (5.7), and
  that the package is public (releasing.md step 6).
- **Stale:** [github-setup.md](github-setup.md#checklist) started its checklist with "Merge
  `integrate/phase1` into `main`", a branch that no longer exists, and listed it as open point 1;
  both updated in this pull request (its table of settings stays a record of the dates it names).
- **Checked again on 2026-11-27 against `main` at `1a55f46f`**, every point above holding:
  - the gate (`release.yml:42-57`), the version and changelog steps (`:58-65`), no cache (`:121`), the license
    check from the SBOM (`:125-133`), the attestation skipped only on `private` (`:137-160`) and the release from
    an existing tag with `image-digest.txt` (`:173-194`); `actionlint` clean, `zizmor` 1.30.1 "No findings"; every
    `uses:` of `.github/workflows/` pinned to a 40-character SHA;
  - the gate's jq filter, read from `release.yml`, against ten answers of the runs API: no run (`none`), queued,
    running, cancelled and failed refuse; success passes, also after an older cancelled run; a newer failure after
    an older success refuses in either order of the list, and so does a newer cancelled run. The undated `[0.1.0]` section is refused, as it must be
    until the publication day;
  - the image job's build locally, publishing nothing: the same `docker buildx build` (both platforms,
    `provenance: mode=max`, `sbom: true`, `no-cache`, the tags `0.1.0`, `0.1` and `sha-1a55f46`) pushed to a
    registry on `127.0.0.1` in 914 s, index digest `sha256:edf866a8…71c8`; the license check per platform from the
    image's own SBOM passed (537 packages each, 132 without a declared license); the provenance of each platform is
    mode `max` (its `buildConfig` holds the LLB definition); `release-notes.sh` with a dated copy of the changelog and
    that `image-digest.txt` names the digest, and with the `attestation.txt` of a private release adds its
    "Build provenance" section. The local builder ran one step at a time (`max-parallelism = 1`): a VM of 4 GB ran
    out of memory with amd64 under emulation beside arm64; the hosted runner is not limited so;
  - not checkable before the publication day, since GitHub Actions is off and attestations need a public
    repository: the Sigstore attestation of the digest, the `release` environment's approval, `gh release create`
    with immutable releases, `gh release verify` and `gh attestation verify`. §7 steps 10 and 12 prove them.
- **Repository state on 2026-11-27:** `PRIVATE`, Actions `enabled: false`, immutable releases `enabled: false`, no
  release, no tag, no environment; all as intended until §7.

## 7. Publication day, in order

Prepared on 2026-11-27 against `main` at `1a55f46f`. Steps marked **Maintainer** are theirs alone: the visibility,
the tag signature with the hardware key, the approval of the `release` environment (its only reviewer, releasing.md
"Who releases") and the MCP Registry key, which stays with them. Everything else is a command for whoever assists,
run from a checkout of `main`. The changelog is dated on this day only (step 4, releasing.md step 3), and nothing is
tagged before step 8 says green.

1. **Maintainer:** make the repository public (Settings → General → Danger Zone → Change visibility). Check:
   `gh repo view groundnote/groundnote --json visibility --jq .visibility` → `PUBLIC` (5.7).
2. Apply the public settings and read them back (5.2):

   ```sh
   bash .github/scripts/apply-public-settings.sh
   gh api repos/groundnote/groundnote/rulesets --jq '[.[].name] | sort | join(" ")'
   gh api repos/groundnote/groundnote/environments/release --jq '[.protection_rules[] | select(.type == "required_reviewers") | .reviewers[].reviewer.login] | join(" ")'
   gh api repos/groundnote/groundnote/environments/release/deployment-branch-policies --jq '[.branch_policies[] | "\(.type) \(.name)"]'
   gh api repos/groundnote/groundnote --jq '.security_and_analysis | [.secret_scanning.status, .secret_scanning_push_protection.status] | join(" ")'
   gh api repos/groundnote/groundnote/private-vulnerability-reporting --jq .enabled
   ```

   Expected: `main release-tag-creation release-tags`; `rubensyv` (the reviewer of `.github/environments/release.json`); `["tag v*"]`;
   `enabled enabled`; `true`. Upload `assets/brand/social-preview.png` in Settings → General (no API).
3. Turn on immutable releases and GitHub Actions (5.6, 5.3):

   ```sh
   gh api -X PUT repos/groundnote/groundnote/immutable-releases
   gh api repos/groundnote/groundnote/immutable-releases --jq .enabled
   gh api -X PUT repos/groundnote/groundnote/actions/permissions -F enabled=true -f allowed_actions=all
   gh api repos/groundnote/groundnote/actions/permissions --jq .enabled
   ```

   Expected: `true` twice.
4. Open the pull request that dates the changelog (releasing.md step 3: for 0.1.0 the date is the day the repository
   goes public): in `CHANGELOG.md` the heading becomes
   `## [0.1.0] - <today>` with today's date in Europe/Berlin (`TZ=Europe/Berlin date +%F`), and what was added under
   `[Unreleased]` since moves into the section. The image and release tags of releasing.md step 3 already name
   0.1.0. Check before the push: `.github/scripts/release-notes.sh 0.1.0 > /dev/null` exits 0. Its `ci`, `dco` and
   `analyze` are the first runs; when the three are green, add them as required checks to
   `.github/rulesets/main.json` (releasing.md, "Workflows and required checks") in the same pull request.
5. The Dependabot pull requests (5.5): `gh pr comment <n> -R groundnote/groundnote --body "@dependabot rebase"` for
   each of `gh pr list -R groundnote/groundnote --author app/dependabot --json number --jq '.[].number'`; merge each
   whose `ci` is green with `gh pr merge <n> -R groundnote/groundnote --squash`, close the rest with a reason. Once the
   imapflow update is merged, the pull request of step 4 sets the version `docs/memory/sources.md` names (Proton row)
   to the one in `package.json`. Check: the list command prints nothing.
6. Merge the pull request of step 4, then run `bash .github/scripts/apply-public-settings.sh` again so the
   required checks apply (5.3).
7. Wait for `ci` of the merge commit on `main` (releasing.md step 4):

   ```sh
   git switch main && git pull --ff-only
   gh run list --repo groundnote/groundnote --workflow ci.yml --branch main --event push \
     --commit "$(git rev-parse HEAD)" --json databaseId,status,conclusion \
     --jq '.[0] // empty | "\(.status) \(.conclusion) \(.databaseId)"'
   ```

   Expected: `completed success <run id>`; otherwise as releasing.md step 4 says.
8. Check that nothing is in the way: `gh repo view groundnote/groundnote --json visibility --jq .visibility` →
   `PUBLIC`, `gh api repos/groundnote/groundnote/immutable-releases --jq .enabled` → `true`, and
   `.github/scripts/release-notes.sh 0.1.0 > /dev/null` exits 0 on this commit.
9. **Maintainer:** sign the tag with the hardware key (Touch ID), on the commit of step 7:
   `git tag -s v0.1.0 -m "Groundnote 0.1.0" "$(git rev-parse HEAD)"`. Then push it:
   `git push origin v0.1.0`. The push starts `release.yml`.
10. **Maintainer:** approve the `release` environment of that run, once `verify` has passed. The run must exist and
    wait for the approval; otherwise the chain stops before the approval (run it again in a minute):

    ```sh
    run="$(gh run list --repo groundnote/groundnote --workflow release.yml --branch v0.1.0 --json databaseId --jq '.[0].databaseId // empty')"
    env_id="$(gh api repos/groundnote/groundnote/environments/release --jq .id)"
    test -n "$run" && test "$(gh run view "$run" --repo groundnote/groundnote --json status --jq .status)" = waiting &&
      gh api -X POST "repos/groundnote/groundnote/actions/runs/$run/pending_deployments" \
        -F "environment_ids[]=$env_id" -f state=approved -f comment="Groundnote 0.1.0"
    ```

    When the run has ended, `gh run view "$run" --repo groundnote/groundnote --json conclusion --jq .conclusion`
    prints `success`.

11. Set the package public (Packages → `groundnote` → Package settings → Change visibility; no API), releasing.md
    step 6.
12. Check the result as releasing.md step 7 and "Checking the image digest" say (5.8), with the digest of the release:

    ```sh
    docker pull ghcr.io/groundnote/groundnote:0.1.0
    docker buildx imagetools inspect ghcr.io/groundnote/groundnote:0.1.0 --format '{{json .Provenance}}'
    gh release verify v0.1.0 --repo groundnote/groundnote
    digest="$(gh release download v0.1.0 --repo groundnote/groundnote --pattern image-digest.txt --output -)"
    gh attestation verify "oci://ghcr.io/groundnote/groundnote@$digest" -R groundnote/groundnote \
      --cert-identity https://github.com/groundnote/groundnote/.github/workflows/release.yml@refs/tags/v0.1.0 \
      --source-ref refs/tags/v0.1.0 --deny-self-hosted-runners
    gh release download v0.1.0 --repo groundnote/groundnote --pattern attestation.txt --output -
    gh release view --repo groundnote/groundnote --json tagName --jq .tagName
    ```

    Expected: the pull without a login, a provenance per platform, `✓ Release v0.1.0 verified!`,
    `✓ Verification succeeded!`, `no assets match the file pattern` for `attestation.txt`, and `v0.1.0`.
13. **Maintainer:** publish to the MCP Registry with their key (releasing.md step 8).
