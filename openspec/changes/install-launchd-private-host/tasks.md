## 1. Installer

- [x] 1.1 Refuse a non-loopback `--host` without `--allow-http-on-private-network` in `worker/scripts/install-launchd.sh`, before anything is written, and test it in `sidecar/test/install-scripts.test.ts` (refused with nothing written; accepted with the flag and the plist set to `1`; loopback needs neither)
- [x] 1.2 Pass the flag in the existing LAN dry-run test
