# cli-self-update Specification

## Purpose

This capability covers how the `memoria` CLI reports its version and replaces itself with a GitHub release: `memoria version`, `memoria --version` and `memoria self-update`. The code is in `cli/cmd/selfupdate.go`, `cli/cmd/root.go` (the `Version` variable) and `cli/internal/selfupdate/`. How releases and their assets, checksums and attestations are produced belongs to the `releases` spec, and the shell and PowerShell installers belong to `cli-installers`.

## Requirements

### Requirement: Version reporting
The CLI SHALL report the version stamped into it at build time through the Go linker variable `github.com/mggarofalo/memoria/cli/cmd.Version`, and SHALL report `dev` for a build with no stamp. `memoria version` SHALL print `memoria <version>`, and `memoria --version` SHALL print `memoria version <version>`.

#### Scenario: Stamped build
- **WHEN** the CLI is built with `-ldflags "-X github.com/mggarofalo/memoria/cli/cmd.Version=9.8.7"` and run with `--version`
- **THEN** it prints `memoria version 9.8.7`

#### Scenario: Unstamped build
- **WHEN** the CLI is built with no version stamp and `memoria version` is run
- **THEN** it prints `memoria dev`

### Requirement: Release source and transport
`self-update` SHALL read releases from `https://api.github.com/repos/mggarofalo/memoria/releases?per_page=100` and download assets from the URLs that list gives. Every request and every redirect SHALL use https, and anything else SHALL be refused before it is sent. It SHALL follow at most 10 redirects, send `User-Agent: memoria-self-update`, send no credentials (not even a `GITHUB_TOKEN` from the environment), and time out each request after 5 minutes.

#### Scenario: Redirect to http
- **WHEN** a download redirects to an `http://` URL
- **THEN** the request is refused with "refusing a non-https release URL" and nothing is installed

#### Scenario: Token in the environment
- **WHEN** `GITHUB_TOKEN` is set and `self-update` runs
- **THEN** no request carries an `Authorization` header

### Requirement: Response status and size limits
`self-update` SHALL treat a response other than 200 as an error. The release list and `checksums.txt` SHALL be limited to 16 MiB, the archive to 64 MiB, and each attestation bundle to 16 MiB, and a response over its limit SHALL fail rather than be cut short.

#### Scenario: Oversized archive
- **WHEN** the archive download is larger than 64 MiB
- **THEN** the update fails with "the response exceeds the size limit" rather than reading a cut-short archive, and nothing is installed

### Requirement: Candidate releases
`self-update` SHALL consider only releases that are not drafts, whose tag matches `vX.Y.Z` or `vX.Y.Z-<prerelease>` (each number at most 9 digits with no leading zero, the prerelease part 1 to 64 of `[0-9A-Za-z.-]`), and that have an asset named `memoria_<version>_<os>_<arch>.tar.gz`, or `.zip` on Windows, where `<version>` is the tag without its `v` and `<os>` and `<arch>` are Go's names for the running platform. When no release fits, it SHALL exit 4.

#### Scenario: No build for this platform
- **WHEN** no release has an asset for the running OS and architecture
- **THEN** the command exits 4 with an error that names the platform

### Requirement: Choosing a release
Without `--version`, `self-update` SHALL pick the highest semantic version among stable releases, treating a release as a prerelease if GitHub flags it or its tag has a `-` part, and SHALL include prereleases only with `--prerelease`. With `--version <tag>`, it SHALL pick only that tag.

#### Scenario: Newest stable release
- **WHEN** the releases are `v1.2.0`, `v1.3.0` and an unflagged `v9.9.9-evil`, and no flags are given
- **THEN** `v1.3.0` is chosen

### Requirement: Release selection errors
A `--version` that is not a valid tag SHALL exit 2 with "--version must look like v1.2.3". A chosen release with no `checksums.txt` SHALL be refused with exit 5, as SHALL a failure to list releases.

#### Scenario: Bad version flag
- **WHEN** a user runs `memoria self-update --version 1.2`
- **THEN** the command exits 2

### Requirement: Update policy
`self-update` SHALL decide, before downloading, whether to install the chosen release. A release flagged as a prerelease, or with a prerelease tag, SHALL be refused unless `--prerelease` is given. A running version that is not a semantic version, such as `dev`, SHALL be refused with a message about a development build unless `--force` is given. A refusal SHALL exit 1 with the reason.

#### Scenario: Development build
- **WHEN** a build reporting `dev` runs `memoria self-update`
- **THEN** it exits 1 saying this is a development build, and suggests `--force`

### Requirement: Version comparison
`self-update` SHALL report an equal version as up to date with `Already up to date (<version>).` and exit 0. A newer version SHALL be installed. An older pinned version SHALL be refused unless `--allow-downgrade` is given. When the newest release found is older than the running version and none was pinned, it SHALL report up to date. A refusal SHALL exit 1 with the reason.

#### Scenario: Pinned downgrade
- **WHEN** version 1.3.0 runs `memoria self-update --version v1.1.0`
- **THEN** it exits 1 saying v1.1.0 is older and suggests `--allow-downgrade`
- **AND** with `--allow-downgrade` the same command installs v1.1.0

#### Scenario: Yanked newer release
- **WHEN** version 1.4.0 runs `memoria self-update` and the newest release is v1.3.0
- **THEN** it reports that it is already up to date and exits 0

### Requirement: Check only
`memoria self-update --check` SHALL find the release and apply the update policy, print one line, change nothing, and exit 0 when it finds a release: `update available: <current> -> <tag>`, `up to date: <current> (latest release <tag>)`, or `found <tag>, but would not install it: <reason>`. Failures to find a release SHALL exit as they do without `--check`.

#### Scenario: Update available
- **WHEN** version 1.2.0 runs `memoria self-update --check` and v1.3.0 is the newest release
- **THEN** it prints `update available: 1.2.0 -> v1.3.0`, downloads no archive, and exits 0

#### Scenario: Refused but checked
- **WHEN** a `dev` build runs `memoria self-update --check`
- **THEN** it prints `found <tag>, but would not install it:` and the development build reason, and exits 0

### Requirement: Checksum verification
Before changing anything on disk, `self-update` SHALL compute the SHA-256 of the downloaded archive and find the archive's exact name in `checksums.txt`, read as `sha256sum` lines of exactly two fields, with an optional `*` before the name. The hex digest SHALL match without regard to case. An archive that is not listed, or whose digest differs, SHALL fail with "checksum verification failed" and nothing installed.

#### Scenario: Digest mismatch
- **WHEN** the archive's SHA-256 differs from its line in `checksums.txt`
- **THEN** the update fails with an error that the archive does not match `checksums.txt`, and the installed binary is unchanged

#### Scenario: Not listed
- **WHEN** `checksums.txt` has no line naming the archive
- **THEN** the update fails, and the installed binary is unchanged

### Requirement: Provenance attestation
Unless `--checksum-only` is given, `self-update` SHALL verify a GitHub build provenance attestation for the archive's SHA-256 before changing anything. It SHALL fetch the attestations from `/repos/mggarofalo/memoria/attestations/sha256:<digest>`, using an inline bundle or downloading and snappy-decoding `bundle_url`. It SHALL get Sigstore's trust root through TUF without a local cache.

#### Scenario: No attestation
- **WHEN** GitHub returns no attestations for the archive's digest
- **THEN** the update fails and nothing is installed

### Requirement: Attestation signature and identity
At least one attestation bundle SHALL verify with a signed certificate timestamp, a transparency log entry and an observer timestamp. It SHALL be signed by issuer `https://token.actions.githubusercontent.com` with the identity `https://github.com/mggarofalo/memoria/.github/workflows/release.yml@refs/tags/<tag>` for the exact tag being installed, and come from source repository `https://github.com/mggarofalo/memoria`.

#### Scenario: Attestation from another tag
- **WHEN** the only attestation for the archive was signed by the release workflow for a different tag
- **THEN** the update fails with "provenance attestation check failed" and nothing is installed

### Requirement: Attestation content
The verified attestation SHALL have predicate type `https://slsa.dev/provenance/v1` with a non-empty predicate, and name a subject with the archive's file name and SHA-256.

#### Scenario: Subject for another archive
- **WHEN** the attestation's subject names a SHA-256 other than the downloaded archive's
- **THEN** the update fails and nothing is installed

### Requirement: Skipping the attestation check
Any attestation failure SHALL install nothing and say that `--checksum-only` skips the check only if the user accepts the risk. `--checksum-only` SHALL print a warning that a compromised release would not be caught.

#### Scenario: Checksum only
- **WHEN** a user runs `memoria self-update --checksum-only`
- **THEN** no attestation is fetched, a warning is printed, and the archive is installed if its checksum matches

### Requirement: Safe unpacking
`self-update` SHALL take from the archive exactly one regular file named `memoria`, from a `.tar.gz`, or `memoria.exe`, from a `.zip` on Windows. It SHALL refuse an archive with no such entry, with the name more than once, or with that entry not a regular file. It SHALL refuse a binary larger than 128 MiB, whether declared in a tar header or produced on decompression.

#### Scenario: Duplicate entry
- **WHEN** a tar archive holds two entries named `memoria`
- **THEN** the update fails with "the archive names its binary more than once"

#### Scenario: Decompression bomb
- **WHEN** an archive's binary entry expands past 128 MiB
- **THEN** the update fails with "the archive unpacks to more than the size limit" and the installed binary is unchanged

### Requirement: Staging the new binary
`self-update` SHALL write the unpacked binary to a new, randomly named file `.<name>.new-*` created exclusively beside the installed binary, and give it the installed binary's permission bits.

#### Scenario: Mode kept
- **WHEN** the installed binary has mode 0750
- **THEN** the new binary has mode 0750

### Requirement: Package-managed binaries
Unless `--force` is given, `self-update` SHALL refuse to replace a binary that appears package-managed, resolving links first. A path is package-managed when it starts with `/usr/bin/`, `/bin/`, `/usr/sbin/`, `/sbin/`, `/nix/store/`, `/snap/`, `/opt/homebrew/`, `/usr/local/Cellar/` or `/home/linuxbrew/`, or contains, ignoring case, `/winget/packages/`, `/scoop/apps/`, `/program files/`, `/program files (x86)/`, `/chocolatey/`, `/.linuxbrew/`, `/.asdf/`, `/.local/share/mise/` or `/.mise/`.

#### Scenario: Homebrew binary
- **WHEN** the running binary resolves to `/opt/homebrew/bin/memoria`
- **THEN** the update fails saying it looks package-managed, to update it with that package manager or pass `--force`

### Requirement: Binary ownership
Unless `--force` is given, on Unix `self-update` SHALL also refuse a binary owned by a user other than the effective user. On Windows it SHALL make no ownership check, and a binary the user may not replace SHALL fail at the rename with nothing changed. The package-manager and ownership checks SHALL happen before the archive is downloaded.

#### Scenario: Another user's binary
- **WHEN** on Unix the binary is owned by another user
- **THEN** the update fails, and suggests `--force`

### Requirement: Replace in place
After every check passes, `self-update` SHALL replace the binary at its resolved path and keep the old one at `.<name>.old` beside it, removing any leftover backup first. On Unix it SHALL hard-link the old binary to the backup and rename the new one over the binary, so there is no moment with no binary; where a hard link fails, and on Windows, it SHALL rename the old binary aside and then the new one in, moving the old one back if that fails.

#### Scenario: Binary reached through a link
- **WHEN** `memoria` on `PATH` is a symlink to `~/bin/memoria-real`
- **THEN** `~/bin/memoria-real` is replaced and the symlink is left as it is

### Requirement: Checking the new binary and rolling back
After replacing the binary, `self-update` SHALL run `<binary> version` with a 30-second timeout and an environment holding only `PATH`, `SYSTEMROOT`, `TMP`, `TEMP` and `TMPDIR`, and require the output to contain the release version as a word, with or without a leading `v`. If that fails, it SHALL restore the backup and report that the previous version was restored, or name the backup path if restoring fails.

#### Scenario: New binary fails
- **WHEN** the installed release's `version` command exits non-zero
- **THEN** the previous binary is put back and the error says the previous version was restored

### Requirement: Finishing an update
When the new binary passes its version check, `self-update` SHALL delete the backup, or on Windows mark it hidden when it cannot be deleted, and print `Updated to <tag>.`.

#### Scenario: Successful update
- **WHEN** the new binary's `version` output contains the release version
- **THEN** `.<name>.old` is deleted and the command prints `Updated to <tag>.`
