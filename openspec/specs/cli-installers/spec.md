# cli-installers Specification

## Purpose

This capability covers the two scripts that install the `memoria` CLI from a GitHub release: `install.sh` for Linux and macOS, and `install.ps1` for Windows. It covers how they pick a release and an asset, what they verify before unpacking, where they install, and how they replace an existing binary. The scripts are tested in `cli/install_test.go`. The asset names and `checksums.txt` they consume are defined by the `releases` spec, and updating an installed CLI is the `cli-self-update` spec.

## Requirements

### Requirement: Supported Unix platforms select one release asset
`install.sh` SHALL run only where `uname -s` reports Linux or Darwin, and SHALL map `uname -m` values `x86_64` or `amd64` to `amd64`, and `aarch64` or `arm64` to `arm64`. It SHALL download the asset `memoria_<version>_<os>_<arch>.tar.gz`, where `<os>` is `linux` or `darwin` and `<version>` is the tag without its leading `v`. Any other operating system or architecture SHALL stop the script with an error before any download.

#### Scenario: Linux on x86_64
- **WHEN** `sh install.sh --version v1.2.3` runs where `uname -s` is `Linux` and `uname -m` is `x86_64`
- **THEN** it downloads `https://github.com/mggarofalo/memoria/releases/download/v1.2.3/memoria_1.2.3_linux_amd64.tar.gz`

#### Scenario: Unsupported system
- **WHEN** `install.sh` runs where `uname -s` reports neither Linux nor Darwin
- **THEN** it exits 1 with an error naming the system and pointing to `install.ps1` for Windows

### Requirement: Supported Windows platforms select one release asset
`install.ps1` SHALL map the `PROCESSOR_ARCHITECTURE` environment variable `AMD64` to `amd64` and `ARM64` to `arm64`, and SHALL download `memoria_<version>_windows_<arch>.zip`. These names, and those `install.sh` downloads, are the CLI asset names of the release asset contract. Any other architecture SHALL stop the script with an error before any download.

#### Scenario: Windows on ARM64
- **WHEN** `install.ps1 -Version v1.2.3` runs with `PROCESSOR_ARCHITECTURE` set to `ARM64`
- **THEN** it downloads `memoria_1.2.3_windows_arm64.zip` from the `v1.2.3` release

### Requirement: Shell installer options
`install.sh` SHALL accept `--version vX.Y.Z` (or `--version=vX.Y.Z`), `--prefix DIR` (or `--prefix=DIR`), and `--help` or `-h`, which prints usage and exits 0. An option without its value, or any other argument, SHALL stop the script with exit 1, printing `--version needs a value`, `--prefix needs a value`, or `unknown option: <arg>`.

#### Scenario: Unknown option
- **WHEN** `sh install.sh --nope` runs
- **THEN** it exits 1 with `unknown option: --nope` and downloads nothing

#### Scenario: Help
- **WHEN** `sh install.sh -h` runs
- **THEN** it prints the usage text and exits 0

### Requirement: PowerShell installer options
`install.ps1` SHALL accept `-Version`, `-InstallDir`, the switch `-NoPathUpdate`, and `-EnvironmentKey`, the registry key under `HKEY_CURRENT_USER` that holds the user environment, which defaults to `Environment` and exists for tests. It SHALL fail, before changing anything in the registry, when that key does not exist.

#### Scenario: Default path variable
- **WHEN** `install.ps1` runs without `-EnvironmentKey` or `-NoPathUpdate`
- **THEN** it extends the value `Path` under `HKCU\Environment`

#### Scenario: Private key for tests
- **WHEN** `install.ps1 -EnvironmentKey Software\memoria-test-1` runs and that key exists
- **THEN** it extends the value `Path` under `HKCU\Software\memoria-test-1` and writes nothing under `HKCU\Environment`

### Requirement: Latest release lookup
When no version is given, each script SHALL ask `https://api.github.com/repos/mggarofalo/memoria/releases/latest` for the latest release and use its `tag_name`.

#### Scenario: Latest release
- **WHEN** `install.sh` runs without `--version` and the latest release's `tag_name` is `v1.2.3`
- **THEN** it installs the `v1.2.3` assets

### Requirement: Release version format
Whether given or found, the version SHALL match `v` followed by three dot-separated decimal numbers with no leading zeros and at most 9 digits each, optionally followed by a hyphen and 1 to 64 characters from `0-9A-Za-z.-`. The match SHALL be case-sensitive and anchored to the whole value, so a trailing newline or a non-ASCII digit fails.

#### Scenario: Unicode digit on Windows
- **WHEN** `install.ps1 -Version` is given `v` followed by an Arabic-Indic digit one and `.2.3`
- **THEN** it fails with `Not a release version` and installs nothing

### Requirement: Rejected release versions
A version that fails the format check SHALL stop the script with `not a release version (expected vX.Y.Z)` (`install.sh`) or `Not a release version (expected vX.Y.Z).` (`install.ps1`), and a given version that fails SHALL cause no network request.

#### Scenario: Malformed version
- **WHEN** `install.sh` runs with `--version` set to `1.2.3`, `v1.2`, `v01.2.3`, `v1.2.3;id`, `$(id)` or `v1234567890.0.0`
- **THEN** it exits 1 with `not a release version` and makes no download request

### Requirement: Downloads use HTTPS only
`install.sh` SHALL fetch every URL with `curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL`, with `-q` first so a `~/.curlrc` cannot override the other flags. Every request SHALL go to an `https://` URL, redirects included. `install.ps1` SHALL set the .NET security protocol to TLS 1.2 and fetch only `https://` URLs.

#### Scenario: Pinned install request log
- **WHEN** `install.sh --version v1.2.3` downloads the archive and `checksums.txt`
- **THEN** each curl call starts with `-q`, carries `--proto =https`, `--proto-redir =https` and `--tlsv1.2`, and requests a URL under `https://github.com/mggarofalo/memoria/releases/download/v1.2.3/`

### Requirement: Archive checksum is verified before unpacking
Each script SHALL download `checksums.txt` from the same release and find the line whose file-name field equals the archive name exactly, also accepting a `*` before the name. It SHALL compare that SHA-256 with the downloaded archive's SHA-256 before unpacking anything. On success each script SHALL print `Checksum verified.`.

#### Scenario: Only a longer name is listed
- **WHEN** `checksums.txt` lists `memoria_1.2.3_linux_amd64.tar.gz.sbom` but not `memoria_1.2.3_linux_amd64.tar.gz`
- **THEN** the script fails with `not listed in checksums.txt` and installs nothing

### Requirement: Checksum failures stop the install
A missing `checksums.txt` line for the archive SHALL stop the script with `<archive> is not listed in checksums.txt`, and a different hash SHALL stop it with a checksum mismatch message saying nothing was installed.

#### Scenario: Tampered archive
- **WHEN** the downloaded archive's SHA-256 differs from its line in `checksums.txt`
- **THEN** the script exits with `checksum mismatch for <archive>; nothing was installed` (or `Checksum mismatch for <archive>; nothing was installed.` on Windows)
- **AND** no `memoria` binary exists in the install directory

### Requirement: Archive contents are checked before the binary is written
The archive SHALL contain the binary (`memoria` in a `.tar.gz`, `memoria.exe` in a `.zip`) exactly once, under that exact root-level name. `install.sh` SHALL also require the tar member to be a regular file, not a symlink. Both scripts SHALL refuse an archive whose binary, or whose decompressed tar stream, exceeds 134217728 bytes (128 MiB), checking the listed size and counting bytes while unpacking, so a sparse member or padding in another member is caught. Only the binary SHALL be extracted.

#### Scenario: Binary missing
- **WHEN** the archive holds only `something-else`
- **THEN** the script fails with `the archive has no memoria binary` (`The archive has no memoria.exe.` on Windows) and installs nothing

#### Scenario: Duplicate or symlinked binary
- **WHEN** the tar archive names `memoria` twice, or its `memoria` member is a symlink to `/etc/passwd`
- **THEN** `install.sh` fails with `more than once` or `is not a regular file` respectively, and installs nothing

#### Scenario: Decompression bomb
- **WHEN** the archive is a sparse member with a real size of 134217729 bytes, or holds a 134217729-byte padding member before `memoria`
- **THEN** `install.sh` fails with `the archive unpacks to more than the size limit`

### Requirement: Install location
`install.sh` SHALL install to `--prefix` when given, otherwise to `/usr/local/bin` when run as root (user id 0) and `~/.local/bin` otherwise. `install.ps1` SHALL install to `-InstallDir` when given, otherwise to `%LOCALAPPDATA%\memoria`. The scripts SHALL create the directory when it is missing.

#### Scenario: Default for a normal user
- **WHEN** a non-root user runs `install.sh` with no `--prefix`
- **THEN** the binary is installed as `~/.local/bin/memoria`

### Requirement: Install directory must be absolute
The install directory SHALL be absolute: on Windows that means a drive letter followed by a slash or backslash, or a UNC path starting `\\`. A relative directory SHALL stop the script with `--prefix must be an absolute path` or `InstallDir must be an absolute path.`.

#### Scenario: Relative prefix
- **WHEN** `install.sh --prefix relative/bin --version v1.2.3` runs
- **THEN** it exits 1 with a message containing `absolute` and installs nothing

### Requirement: Existing binary is replaced without following planted files
`install.sh` SHALL write the new binary into a new randomly named file `.memoria.XXXXXX` in the install directory, created with `mktemp`, then rename it over `memoria`. When `memoria` already exists the new file SHALL take the old file's mode, and otherwise it SHALL get mode 0755. After a successful install by either script the directory SHALL hold no staging file.

#### Scenario: Existing binary keeps its mode
- **WHEN** `~/bin/memoria` exists with mode 0700 and `install.sh --prefix ~/bin --version v1.2.3` succeeds
- **THEN** `~/bin/memoria` holds the new binary with mode 0700, and it is the only entry in `~/bin`

### Requirement: Windows binary replacement
`install.ps1` SHALL unpack into a new file `.memoria.exe.<random>` that it creates only if nothing exists at that name. It SHALL rename any existing `memoria.exe` to `.memoria.exe.old`, move the new file into place, and move the old file back if that move fails. It SHALL then delete `.memoria.exe.old` when it can, and an earlier leftover `.memoria.exe.old` SHALL be deleted first.

#### Scenario: Running Windows binary
- **WHEN** `memoria.exe` is running while `install.ps1` replaces it
- **THEN** the old file is renamed to `.memoria.exe.old`, the new file takes its place, and the leftover is deleted by a later install or self-update if it cannot be deleted now

### Requirement: PATH handling
`install.sh` SHALL NOT change any shell profile, and SHALL print a note when the install directory is not on `PATH`. Unless `-NoPathUpdate` is given, `install.ps1` SHALL append the install directory to the value `Path` under the key named by `-EnvironmentKey`. It SHALL leave the value unchanged when the directory is already one of its `;`-separated entries.

#### Scenario: Directory already on the user PATH
- **WHEN** the user `Path` value already contains the install directory as an entry
- **THEN** `install.ps1` leaves the value unchanged

#### Scenario: Opt out
- **WHEN** `install.ps1 -NoPathUpdate` runs
- **THEN** no user environment variable is read or written

### Requirement: Windows PATH value is preserved and broadcast
When `install.ps1` changes the user PATH variable, it SHALL read the unexpanded value and write it back as `REG_EXPAND_SZ`, so `%VAR%` entries survive. After changing it, and only when `-EnvironmentKey` is `Environment`, the script SHALL broadcast the change by setting and then deleting a temporary user variable `MEMORIA_INSTALL_REFRESH`.

#### Scenario: Unexpanded entry survives
- **WHEN** the user `Path` value holds `%USERPROFILE%\bin` and `install.ps1` appends the install directory
- **THEN** the value still holds `%USERPROFILE%\bin` unexpanded and is written as `REG_EXPAND_SZ`

#### Scenario: No broadcast for a private key
- **WHEN** `install.ps1` extends `Path` under a key other than `Environment`
- **THEN** it does not set `MEMORIA_INSTALL_REFRESH` or write anything else under `HKCU\Environment`

### Requirement: Installers do not verify attestation and are never piped to a shell
Neither script SHALL verify the release's build provenance attestation; the documented install tells the user to run `gh attestation verify <archive> --repo mggarofalo/memoria` on a first install. `install.sh`, `install.ps1`, `docs/cli.md` and `README.md` SHALL contain no line that pipes a download into `sh`, `bash`, `iex` or `Invoke-Expression`.

#### Scenario: Documentation check
- **WHEN** any of those four files gains a line such as `curl ... | sh`
- **THEN** the install test suite fails on that line

### Requirement: Installer messages
Each script SHALL send progress and errors to standard error prefixed with `[memoria]`, errors from `install.sh` as `[memoria] ERROR: <message>` with exit 1. The scripts SHALL end by printing the installed version and path, and `Next: memoria auth login --api-url https://your-server`.

#### Scenario: Successful install
- **WHEN** `install.sh --version v1.2.3` succeeds into `/opt/bin`
- **THEN** standard error shows `[memoria] Installed v1.2.3 to /opt/bin/memoria`

### Requirement: Required local tools
`install.sh` SHALL require `curl`, `tar` and `gzip`, and SHALL stop with `required command not found: <name>` when one is missing. It SHALL hash with `sha256sum`, or `shasum -a 256` when that is missing, and stop with a message saying the download cannot be verified when both are missing. The temporary download directory and any staging file SHALL be removed when the script exits, whether it succeeds or fails.

#### Scenario: No hashing tool
- **WHEN** neither `sha256sum` nor `shasum` is on `PATH`
- **THEN** `install.sh` exits 1 with `neither sha256sum nor shasum was found, so the download cannot be verified` before downloading anything
