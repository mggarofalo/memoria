## 1. Refactor

- [x] 1.1 Separate the PATH update in `scripts/install/install.ps1` from the broadcast, behaviour unchanged

## 2. Installer and test

- [ ] 2.1 Replace `-PathVariable` with `-EnvironmentKey` (default `Environment`, always the value `Path`, fail on a missing key), broadcast only for the real `Environment`, and move `cli/install_windows_test.go` to a private `HKCU\Software\memoria-test-<random>` key that its cleanup deletes
