## 1. Installer

- [x] 1.1 Write a LaunchDaemon with `UserName`, `HOME`, `USER` and `PATH` in `worker/scripts/install-launchd.sh`, require `sudo` and `--user` (not root), add `--home` and `--node`, write the user's files through `sudo -u`, and test it in `sidecar/test/install-scripts.test.ts` (daemon keys, plist mode 644, refusals for no user and root)
- [x] 1.2 Boot out and remove a LaunchAgent an earlier install left, and test that its plist is gone after a dry run
- [x] 1.3 Keep the plain-http opt-in and token checks; port their tests to the daemon fixture

## 2. Uninstaller

- [x] 2.1 Make `worker/scripts/uninstall-launchd.sh` remove the daemon, the old agent and the token, keep models and logs, and add `--dry-run --root --home`; test it

## 3. Docs

- [x] 3.1 Update `docs/deployment.md`, `docs/workers.md`, `deploy/macos/README.md` and `worker/README.md`
