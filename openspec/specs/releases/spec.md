# releases Specification

## Purpose

This capability covers how a Memoria release is versioned, built, checked and published. It covers the version computed from Conventional Commits, the `vX.Y.Z` tag, how each component is stamped, the release asset contract, and the gates a tag must pass. The code is `scripts/release/` (the `release.ts` commands, `version.ts`, `assets.ts`, `gates.ts`, `verify-services.sh` and their tests), `.github/workflows/release.yml`, the tag jobs of `.github/workflows/docker.yml`, and the release skill in `.claude/skills/release/SKILL.md`. Installing the CLI from these assets is the `cli-installers` spec, and updating it is the `cli-self-update` spec. How the API, sidecar and worker report their version at runtime belongs to their own specs.

## Requirements

### Requirement: The git tag is the only version
The repository SHALL have one version, held only in a git tag of the form `vX.Y.Z`, where each part is a decimal number with no leading zero. Only such strict tags SHALL count as releases; a tag with a pre-release or build suffix, an uppercase `V`, or missing parts SHALL be ignored.

#### Scenario: Non-release tags are ignored
- **WHEN** the reachable tags are `nightly`, `v1.2`, `v9.9.9-rc1` and nothing else
- **THEN** there is no previous release, and the next release is computed as the first one

#### Scenario: Highest tag wins numerically
- **WHEN** the reachable tags are `v0.9.0`, `v0.10.0` and `v0.2.0`
- **THEN** `v0.10.0` is the previous release

### Requirement: No source file holds a version
No source file SHALL hold a real version number: `sidecar/package.json`, `worker/package.json` and their lockfiles SHALL say `0.0.0`, `Memoria.Api.csproj` SHALL say `0.0.0-dev`, and the CLI's `Version` variable SHALL default to `dev`. The release tooling's policy test SHALL fail if any of these changes.

#### Scenario: Version written into a package file
- **WHEN** `worker/package.json` is changed to hold a version other than `0.0.0`
- **THEN** the release tooling's policy test fails

### Requirement: Commits are classified by Conventional Commits
Each commit message SHALL be classified as one bump. Unless the commit is breaking, a subject of the form `type(scope): text`, with the type matched case-insensitively and a space after the colon, SHALL mean minor for `feat`, patch for `fix` or `perf`, and none for any other type. A message that does not match that form SHALL mean none. The strongest bump among the commits since the previous release SHALL decide, in any order.

#### Scenario: Types
- **WHEN** the commits are `docs: a`, `fix: b` and `chore: c`
- **THEN** the bump is patch

#### Scenario: Not quite conventional
- **WHEN** the subjects are `feature: x`, `fix a thing` and `feat:no space`
- **THEN** none of them is releasable

### Requirement: Breaking commits are major
A `BREAKING CHANGE: ` or `BREAKING-CHANGE: ` footer at the start of any line of a commit message, or a `!` after the type and optional scope in the subject, SHALL mean a major bump, whatever the type.

#### Scenario: Breaking footer in the body
- **WHEN** a commit message is `docs: a` with a body line `BREAKING CHANGE: b`
- **THEN** that commit is major

### Requirement: Next version computation
The next version SHALL be computed from the highest strict release tag reachable from the commit and the commits after it. With no releasable commit there SHALL be nothing to release. With no previous release and at least one releasable commit, the next version SHALL be `0.1.0`, whatever the bump.

#### Scenario: First release over a breaking commit
- **WHEN** there is no previous tag and the commits are `feat: a` and `fix!: b`
- **THEN** the next version is `0.1.0`

### Requirement: Version bump arithmetic
When a previous release exists, a major bump SHALL increment the major version and reset the minor and patch versions, a minor bump SHALL increment the minor and reset the patch, and a patch bump SHALL increment the patch. While the major version is 0, a major bump SHALL act as a minor bump.

#### Scenario: Breaking change before 1.0
- **WHEN** the previous tag is `v0.2.3` and a commit is `feat!: a`
- **THEN** the next version is `0.3.0`

#### Scenario: Breaking change after 1.0
- **WHEN** the previous tag is `v1.2.3` and a commit is `feat!: a`
- **THEN** the next version is `2.0.0`

### Requirement: The next command
`node scripts/release/release.ts next` SHALL print `last tag: <tag or none>`, then `next: v<version> (<bump> bump over <tag>)`, `next: v0.1.0 (first release)`, or `next: nothing to release`, then one line per commit with its bump, 12-character short SHA and subject. With `--json` it SHALL print an object with `last`, `next`, `tag` (each `null` when absent) and `commits`, an array of `{sha, bump, subject}`. It SHALL read only git, so the same history always gives the same answer.

#### Scenario: Nothing releasable
- **WHEN** the only commit since `v1.2.3` is `docs: a`
- **THEN** `next` prints `next: nothing to release` and exits 0

#### Scenario: JSON output
- **WHEN** `next --json` runs with no previous tag and one `feat: a` commit
- **THEN** it prints `last: null`, `next: "0.1.0"`, `tag: "v0.1.0"`, and that commit with bump `minor`

### Requirement: Tag validation
`release.ts validate <tag>` SHALL refuse, with exit 1, a tag that is not strict `vX.Y.Z` (`not a strict vX.Y.Z release tag: <tag>`, or `(none)` when missing), whose commit is not an ancestor of `origin/main` (`commit <sha> is not on origin/main`), or that is not the computed next version. The version check SHALL happen before any GitHub API call.

#### Scenario: Wrong version
- **WHEN** the only commit is `feat: a` and the tag is `v3.0.0`
- **THEN** validate exits 1 with `the commits since the start of history call for v0.1.0, not v3.0.0` and makes no GitHub call

### Requirement: Validation baseline and the 1.0.0 exception
`release.ts validate` SHALL compute the expected version from the highest strict tag below the given tag that is reachable from its commit, so a re-run of the workflow gets the same answer. The one exception SHALL be `v1.0.0`, which is accepted whenever the previous tag's major version is 0, even with no releasable commits.

#### Scenario: Leaving 0.x
- **WHEN** the previous tag is `v0.4.2`, the only commit since is `docs: a`, and the tag is `v1.0.0`
- **THEN** the version check passes

#### Scenario: Re-run
- **WHEN** `v0.1.0` and then `v0.1.1` are tagged on `main` and validate runs twice for `v0.1.1`
- **THEN** both runs succeed

### Requirement: Required checks gate
After the version check, validate SHALL read the status checks that `main`'s ruleset requires (`GET repos/<repo>/rules/branches/main`) and every check run on the tagged commit. It SHALL refuse the tag unless every required check has at least one run and every run with that name concluded `success`, listing each unmet check as `<name>: no run found` or `<name>: <conclusion or status>`.

#### Scenario: Unfinished check
- **WHEN** a required check is still `in_progress` on the commit
- **THEN** validate exits 1 with `required checks have not passed on <sha>:` followed by `<name>: in_progress`

### Requirement: Unreadable or empty ruleset refuses the tag
If either read of the required checks gate fails, or the ruleset requires no checks, validate SHALL refuse the tag rather than treat it as green.

#### Scenario: Token cannot read the ruleset
- **WHEN** the GitHub call for the ruleset fails
- **THEN** validate exits 1 with a message starting `could not read the required checks for <sha> with this token, so the tag is refused`

#### Scenario: Ruleset requires nothing
- **WHEN** the ruleset response holds no `required_status_checks` rule
- **THEN** validate exits 1 saying nothing proves the commit is green

### Requirement: Reading checks without judging them
`release.ts read-checks <sha>` SHALL perform the same reads as the required checks gate, print how many checks and runs it read and whether each check is met, and fail only when the reads fail or no checks are required.

#### Scenario: Unmet check is reported, not refused
- **WHEN** `release.ts read-checks <sha>` runs and one required check has no successful run
- **THEN** it prints the counts it read and that check as `not met`, and exits 0

### Requirement: Checkout version mapping
`release.ts describe` SHALL print the checkout's version from `git describe` restricted to strict release tags, mapped the same way the sidecar and worker map it in a development checkout. Exactly on `v1.2.3` it SHALL be `1.2.3`. Five commits after `v1.2.3` it SHALL be `1.2.4-dev.5+g<12-hex sha>`. With no tag reachable it SHALL be `0.0.0-dev+g<sha>`.

#### Scenario: Ahead of a tag
- **WHEN** the checkout is 5 commits after `v1.2.3`
- **THEN** describe prints `1.2.4-dev.5+g` followed by the commit's short SHA

#### Scenario: Pre-release tag is not a release
- **WHEN** the only tag reachable is `v1.2.3-rc1`
- **THEN** describe prints a `0.0.0-dev+g<sha>` version

### Requirement: Dirty and unknown checkout versions
In `release.ts describe`, uncommitted changes SHALL add `.dirty` to a dev form, and a tagged commit with changes SHALL become `1.2.4-dev.0+g<sha>.dirty`. When git cannot answer within 5 seconds the version SHALL be `0.0.0-dev+unknown`.

#### Scenario: Tagged commit with changes
- **WHEN** the checkout is exactly on `v1.2.3` and has uncommitted changes
- **THEN** describe prints `1.2.4-dev.0+g<sha>.dirty`

### Requirement: Each component is stamped from the tag
A release SHALL stamp the version into each component. The CLI SHALL be built with `-ldflags "-s -w -buildid= -X github.com/mggarofalo/memoria/cli/cmd.Version=<version>"`, and `memoria --version` SHALL print `memoria version <version>`. The API image SHALL be built with the build argument `MEMORIA_VERSION` from `release.ts describe`, passed to `dotnet publish -p:Version=`.

#### Scenario: Tag build of the CLI
- **WHEN** the release for `v1.2.3` extracts `memoria_1.2.3_linux_amd64.tar.gz` and runs `memoria --version`
- **THEN** it prints `memoria version 1.2.3`

### Requirement: Service version files
The sidecar package SHALL hold `dist/VERSION` and the worker package `src/VERSION`, each containing the version and a newline. The sidecar and worker SHALL prefer a non-empty `VERSION` file beside their code over `git describe`.

#### Scenario: Service stamp
- **WHEN** `memoria-worker_1.2.3.tar.gz` is extracted
- **THEN** `src/VERSION` contains `1.2.3`

### Requirement: Release asset contract
A release SHALL publish exactly nine assets, where `<version>` is the tag without its `v`. Six SHALL be CLI archives: `memoria_<version>_{linux,darwin}_{amd64,arm64}.tar.gz` holding `memoria`, and `memoria_<version>_windows_{amd64,arm64}.zip` holding `memoria.exe`, each with the binary as the only entry at the archive root. Two SHALL be service packages, `memoria-sidecar_<version>.tar.gz` and `memoria-worker_<version>.tar.gz`. The ninth SHALL be `checksums.txt`.

#### Scenario: CLI asset names
- **WHEN** assets are built for version `1.2.3`
- **THEN** the CLI archives are `memoria_1.2.3_darwin_amd64.tar.gz`, `memoria_1.2.3_darwin_arm64.tar.gz`, `memoria_1.2.3_linux_amd64.tar.gz`, `memoria_1.2.3_linux_arm64.tar.gz`, `memoria_1.2.3_windows_amd64.zip` and `memoria_1.2.3_windows_arm64.zip`

### Requirement: Service package contents
The sidecar package SHALL hold `dist/` with `dist/VERSION`, `scripts/patch-qmd.ts`, `.env.example`, `README.md`, `package.json` and `package-lock.json`. The worker package SHALL hold `src/` with `src/VERSION`, `scripts/`, `README.md`, `package.json`, `package-lock.json` and `deploy/windows/MemoriaService.psm1`. A file missing from a service's list SHALL fail the build.

#### Scenario: Missing packaged file
- **WHEN** a file on the sidecar's list is missing when the package is built
- **THEN** the build fails

### Requirement: Service package names
Service package names SHALL start `memoria-` with a hyphen, so they never match the self-updater's `memoria_` prefix.

#### Scenario: Service packages cannot pass for the CLI
- **WHEN** service packages are named for `0.0.0-dryrun` or `1.2.4-dev.5+gabc`
- **THEN** neither name starts with `memoria_`

### Requirement: Checksums file
`checksums.txt` SHALL list the SHA-256 of each of the eight archives in `sha256sum` format, as a lowercase hex digest, two spaces and the asset name, one line each. Lines SHALL be sorted by asset name, so the file's bytes do not depend on build order. `checksums.txt` SHALL NOT list itself.

#### Scenario: Verifying a download
- **WHEN** a user runs `sha256sum -c checksums.txt` in a directory holding all nine assets
- **THEN** every archive reports OK

### Requirement: Build command
`release.ts build <version> [--out <dir>]` SHALL build every asset into `<dir>`, which defaults to `cli/dist`, replacing whatever the directory held, and print each written path ending with `checksums.txt`. A version not matching `^[0-9A-Za-z][0-9A-Za-z.+-]*$` SHALL be refused.

#### Scenario: Unsafe version
- **WHEN** `release.ts build ../1.2.3` runs
- **THEN** the version is refused

### Requirement: Build inputs
The release build SHALL build the CLI with `CGO_ENABLED=0`, `GOFLAGS=-mod=readonly`, `-trimpath` and `-buildvcs=false`. Service packages SHALL be built from `git archive` of `HEAD`, not the working tree, with the sidecar compiled after `npm ci --ignore-scripts`.

#### Scenario: Uncommitted edit
- **WHEN** `worker/README.md` has an uncommitted change and `build 1.2.3` runs
- **THEN** the worker package holds the committed `README.md`

### Requirement: Reproducible builds
Archives SHALL record only each entry's name, mode, size and the commit's timestamp as their time, with owner 0, entries sorted by name, and gzip's operating-system byte set to unknown (255). Zip entries SHALL be deflated and dated in UTC. The same commit SHALL give byte-identical assets for the same Go and Node versions.

#### Scenario: Output directory does not change bytes
- **WHEN** `build 1.2.3` runs once into `cli/dist` and once with `--out elsewhere`
- **THEN** both `checksums.txt` files are identical, and each tar entry's time is the commit timestamp

### Requirement: Release workflow on a tag
Pushing a tag matching `v*.*.*` SHALL run the release workflow. Its build job, with only `contents: read` and `checks: read`, SHALL run the release tooling's tests, validate the tag, and check that `release.ts describe` equals the tag's version.

#### Scenario: Validation fails
- **WHEN** a pushed tag is not the computed version
- **THEN** the build job fails and no release, attestation or asset is published

### Requirement: Release build verification
After validating the tag, the build job SHALL build the assets, and build them again into another directory with an empty Go cache, failing if the two `checksums.txt` differ. It SHALL then run `sha256sum -c checksums.txt` and check the Linux amd64 binary's `--version`. It SHALL install both service packages outside any checkout and check that each reports the version. Finally it SHALL test that the API built with the version reports it from `/health`.

#### Scenario: Builds differ
- **WHEN** the second build's `checksums.txt` differs from the first
- **THEN** the build job fails and nothing is published

### Requirement: Release publish job
Only after the build job passes SHALL a separate publish job, with `contents: write`, `id-token: write` and `attestations: write`, attest build provenance for every asset and run `gh release create <tag> --verify-tag` with the notes and all assets.

#### Scenario: Provenance
- **WHEN** a release is published
- **THEN** `gh attestation verify <asset> --repo mggarofalo/memoria` succeeds for each of its assets

### Requirement: Pull request dry run
A pull request to `main` that touches `.github/workflows/release.yml`, `scripts/release/`, `cli/`, `sidecar/` or `worker/` SHALL run the release build job with version `0.0.0-dryrun`. Instead of validating a tag it SHALL run `release.ts next` and `release.ts read-checks` on `origin/main` under the same permissions a tag gets. It SHALL NOT run the publish job.

#### Scenario: CLI change
- **WHEN** a pull request changes a file under `cli/`
- **THEN** the build job builds and verifies `memoria_0.0.0-dryrun_*` assets, and nothing is published

### Requirement: Service packages work outside a checkout
`scripts/release/verify-services.sh <asset-dir> <version> <empty-work-dir>` SHALL extract both service packages into the work directory and fail unless `dist/VERSION` and `src/VERSION` equal the version and neither directory is inside a git checkout. It SHALL run the packaged worker installer with `-WhatIf` and check that the worker module reports the version.

#### Scenario: Wrong worker stamp
- **WHEN** the extracted worker package's `src/VERSION` does not equal the version given
- **THEN** the script fails

### Requirement: Packaged sidecar starts
`verify-services.sh` SHALL run `npm ci --omit=dev` for the extracted sidecar, start it on a new empty index, and fail unless its `/health` reports the version within 60 seconds.

#### Scenario: Sidecar exits early
- **WHEN** the packaged sidecar exits before answering `/health`
- **THEN** the script fails with `the sidecar exited before answering`

### Requirement: Release notes carry no tracker reference
`release.ts notes <tag> --out <file>` SHALL use `scripts/release/first-release-notes.md` when no strict release tag below `<tag>` is reachable. Otherwise it SHALL use GitHub's generated notes from the previous tag to `<tag>`. Before writing, it SHALL refuse notes that match `MEMORIA-<digits>` in any letter case, naming each match, and write nothing. A missing tag or `--out` SHALL exit 1 with `notes needs a tag and --out`.

#### Scenario: First release
- **WHEN** `notes v0.1.0` runs with no earlier tag
- **THEN** it writes the written first-release notes and makes no GitHub call

#### Scenario: Tracker reference in a pull request title
- **WHEN** a pull request title in the generated notes holds a work-item reference
- **THEN** notes exits 1 with `release notes contain tracker references, which must not be published: ` followed by the references found, and the output file is not written

### Requirement: Container images are published only after verification
The image workflow SHALL validate a pushed `v*.*.*` tag with the same `release.ts validate` gate, so a refused tag publishes no image. Each platform image, `linux/amd64` and `linux/arm64`, SHALL be built on its own architecture, pushed by digest with no tag, and run by that digest.

#### Scenario: Refused tag
- **WHEN** `release.ts validate` refuses a pushed tag in the image workflow
- **THEN** no image is published

### Requirement: Image verification
`release.ts verify-image` SHALL fail unless the API image's `/health` gives no version to an anonymous caller and the expected version to a throwaway admin key bootstrapped in the container. `release.ts verify-sidecar-image` SHALL fail unless the sidecar image reports the version and holds no `node_modules/@node-llama-cpp` entries. Both SHALL remove the container either way.

#### Scenario: Version leaked anonymously
- **WHEN** the API image's `/health` returns a non-null `version` without a key
- **THEN** verify-image exits 1 with `<image> names its version to an anonymous caller` and removes the container

### Requirement: Image tagging
`release.ts tag-image` SHALL join the verified digests into one index, point the tags at it, and fail unless every tag resolves to an index listing exactly those digests. On a release tag the tags SHALL be `<version>`, `<major>.<minor>` and `latest`, followed by a provenance attestation. On `main` they SHALL be `edge` and a `sha-` tag, and never `latest`.

#### Scenario: Tag resolves elsewhere
- **WHEN** after tagging, one tag resolves to a digest other than the verified index
- **THEN** tag-image exits 1 with `<tag> resolves to <digest>, not the verified <expected>`

### Requirement: Release command errors and usage
`release.ts` SHALL exit 0 on success and 1 on a release refusal, printing the refusal's message to standard error. An unknown or missing command SHALL print the usage text, which starts `usage: release <command>`, and exit 1. An unexpected error, such as a failing build tool, SHALL propagate rather than be reported as a refusal.

#### Scenario: Unknown command
- **WHEN** `node scripts/release/release.ts nope` runs
- **THEN** it prints the usage text to standard error and exits 1

### Requirement: Cutting a release asks a human first
The release skill SHALL refuse to tag unless the branch is `main`, the working tree is clean, `HEAD` equals `origin/main`, and every required check succeeded on that commit. It SHALL use the version `release.ts next` computes, show it with the commit list, and push a tag only after the human's explicit yes.

#### Scenario: Nothing to release
- **WHEN** `release.ts next` prints `next: nothing to release`
- **THEN** the skill reports that and stops without tagging

### Requirement: Release tag pushes are narrow
The release skill SHALL push only the annotated release tag, by `refs/tags/<tag>`, and never use `git push --tags`. It SHALL NOT move, delete or re-push a pushed tag or delete a published release without the human's explicit confirmation of that exact action. Creating, updating and deleting `refs/tags/v*` is restricted by the repository's `release tags` ruleset, so pushing needs an admin's credential.

#### Scenario: Push rejected
- **WHEN** the tag push is rejected by the ruleset
- **THEN** the skill reports it and does not retry under another name or credential

### Requirement: Checking a published release
After publishing, the release skill SHALL check the nine assets, the checksums, the CLI's `--version`, both service stamps, provenance on a CLI archive, a service package and both images, and each image's version.

#### Scenario: Post-release checks
- **WHEN** the release workflow has published a release
- **THEN** the skill checks the nine assets, the checksums, the CLI's `--version`, both service stamps, provenance on a CLI archive, a service package and both images, and each image's version
