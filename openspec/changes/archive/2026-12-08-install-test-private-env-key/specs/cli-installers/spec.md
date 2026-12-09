## MODIFIED Requirements

### Requirement: PowerShell installer options
`install.ps1` SHALL accept `-Version`, `-InstallDir`, the switch `-NoPathUpdate`, and `-EnvironmentKey`, the registry key under `HKEY_CURRENT_USER` that holds the user environment, which defaults to `Environment` and exists for tests. It SHALL fail, before changing anything in the registry, when that key does not exist.

#### Scenario: Default path variable
- **WHEN** `install.ps1` runs without `-EnvironmentKey` or `-NoPathUpdate`
- **THEN** it extends the value `Path` under `HKCU\Environment`

#### Scenario: Private key for tests
- **WHEN** `install.ps1 -EnvironmentKey Software\memoria-test-1` runs and that key exists
- **THEN** it extends the value `Path` under `HKCU\Software\memoria-test-1` and writes nothing under `HKCU\Environment`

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
