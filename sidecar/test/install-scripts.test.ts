import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.ts";

/**
 * What can be checked without installing anything: scripts parse, the plan a
 * dry run prints is right, and the ACL helpers work on a temp directory. No test
 * here registers a service, creates an account, or runs NSSM.
 */

const repo = fileURLToPath(new URL("../../", import.meta.url));
const at = (...parts: string[]) => path.join(repo, ...parts);
const SECRET_CANARY = "canary-secret-value-0123456789";

function findPowerShell(): string | undefined {
  for (const exe of ["pwsh", "powershell"]) {
    if (spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { stdio: "ignore" }).status === 0) return exe;
  }
  return undefined;
}

const powershell = findPowerShell();
const needsPowerShell = powershell ? false : "PowerShell is not installed";
// Git Bash and WSL disagree with Node about paths on Windows; this runs on POSIX hosts, and by hand on Windows.
const needsPosixBash = process.platform === "win32" || spawnSync("bash", ["--version"], { stdio: "ignore" }).status !== 0 ? "needs bash on a POSIX host" : false;

function runPowerShell(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 120_000 });
}

const scripts = [
  at("worker", "scripts", "install-service.ps1"),
  at("worker", "scripts", "uninstall-service.ps1"),
  at("deploy", "windows", "MemoriaService.psm1"),
  at("sidecar", "test", "fixtures", "memoria-service-checks.ps1"),
];

test("every PowerShell script parses", { skip: needsPowerShell }, () => {
  for (const script of scripts) {
    const command = `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${script.replace(/'/g, "''")}', [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }`;
    const run = runPowerShell(["-Command", command]);
    assert.equal(run.status, 0, `${script}\n${run.stdout}${run.stderr}`);
  }
});

test("the service module's checks pass, including real ACLs on Windows", { skip: needsPowerShell }, () => {
  const run = runPowerShell(["-File", at("sidecar", "test", "fixtures", "memoria-service-checks.ps1"), "-ModulePath", at("deploy", "windows", "MemoriaService.psm1")]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /all checks passed/);
});

const dirs = ["-InstallDir", "/pf/svc", "-StateDir", "/pd/svc"];

function workerDryRun(extra: string[] = [], env: NodeJS.ProcessEnv = {}) {
  return runPowerShell(["-File", at("worker", "scripts", "install-service.ps1"), "-WhatIf", ...dirs, "-LlamaServer", "/pf/llama/llama-server", "-ModelDir", "/models", ...extra], { MEMORIA_WORKER_TOKEN: "", ...env });
}

test("the worker's dry run keeps the token out, and grants read on models and llama-server", { skip: needsPowerShell }, () => {
  const refused = workerDryRun(["-BindHost", "192.168.1.20"], { MEMORIA_WORKER_TOKEN: SECRET_CANARY });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /AllowHttpOnPrivateNetwork/);
  const run = workerDryRun(["-BindHost", "192.168.1.20", "-AllowHttpOnPrivateNetwork"], { MEMORIA_WORKER_TOKEN: SECRET_CANARY });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(!(run.stdout + run.stderr).includes(SECRET_CANARY));
  assert.match(run.stdout, /MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK=1/);
  assert.match(run.stdout, /MEMORIA_WORKER_TOKEN_FILE=/);
  assert.doesNotMatch(run.stdout, /MEMORIA_WORKER_TOKEN=/);
  assert.match(run.stdout, /NT SERVICE\\memoria-worker/);
  // The install has no .git, so the copy must be stamped or it could only report `unknown`.
  assert.match(run.stdout, /write-version\.ts/);
  assert.match(run.stdout, /AppKillProcessTree 1/);
  assert.match(run.stdout, /\/models \/grant .*RX/);
  assert.match(run.stdout, /[\\/]pf[\\/]llama \/grant .*RX/);
});

test("the worker's service runs with no heap limit of its own", { skip: needsPowerShell }, () => {
  const worker = workerDryRun();
  assert.equal(worker.status, 0, worker.stdout + worker.stderr);
  assert.doesNotMatch(worker.stdout, /--max-old-space-size/);
});

test("no install script offers a secret as a parameter, and no comment claims the old behaviour", async () => {
  for (const file of [at("worker", "scripts", "install-service.ps1")]) {
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(text, /\[string\]\$(Secret|Token)\b/);
    assert.doesNotMatch(text, /environment block/);
    assert.doesNotMatch(text, /LocalSystem/i);
  }
});

test("a dry run refuses a LAN bind with no token, and takes one from a file", { skip: needsPowerShell }, async () => {
  const worker = workerDryRun(["-BindHost", "192.168.1.20"]);
  assert.notEqual(worker.status, 0);
  assert.match(worker.stdout + worker.stderr, /token is required/);

  const file = path.join(await tempDir("memoria-install-"), "t.txt");
  await writeFile(file, `${SECRET_CANARY}\n`);
  const fromFile = workerDryRun(["-BindHost", "192.168.1.20", "-AllowHttpOnPrivateNetwork", "-TokenFile", file]);
  assert.equal(fromFile.status, 0, fromFile.stdout + fromFile.stderr);
  assert.ok(!(fromFile.stdout + fromFile.stderr).includes(SECRET_CANARY));
  assert.match(fromFile.stdout, /MEMORIA_WORKER_TOKEN_FILE=/);
});

test("the uninstall dry run removes the token and keeps the logs", { skip: needsPowerShell }, () => {
  for (const [component, service] of [["worker", "memoria-worker"]] as const) {
    const run = runPowerShell(["-File", at(component, "scripts", "uninstall-service.ps1"), "-WhatIf", ...dirs, "-DataPath", "/data"]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, new RegExp(`icacls\\.exe /data /remove "?NT SERVICE\\\\${service}`));
    assert.match(run.stdout, /Remove the secret/);
    assert.doesNotMatch(run.stdout, /logs/);
  }
});

// --- launchd ---------------------------------------------------------------------

const launchd = at("worker", "scripts", "install-launchd.sh");
const launchdUninstall = at("worker", "scripts", "uninstall-launchd.sh");

function launchdDryRun(f: LaunchdFixture, env: NodeJS.ProcessEnv, extra: string[] = []) {
  return spawnSync("bash", [launchd, "--dry-run", "--root", f.root, "--user", "alice", "--home", f.home, "--llama-server", f.llama, ...extra], { encoding: "utf8", env: { ...process.env, MEMORIA_WORKER_TOKEN: "", ...env } });
}

type LaunchdFixture = { root: string; home: string; llama: string; plist: string; agentPlist: string; tokenFile: string };

async function launchdFixture(): Promise<LaunchdFixture> {
  const root = await tempDir("memoria-launchd-");
  const home = path.join(root, "Users", "alice");
  const llama = path.join(root, "llama-server");
  await writeFile(llama, "#!/bin/sh\n", { mode: 0o755 });
  return {
    root,
    home,
    llama,
    plist: path.join(root, "Library", "LaunchDaemons", "com.memoria.worker.plist"),
    agentPlist: path.join(home, "Library", "LaunchAgents", "com.memoria.worker.plist"),
    tokenFile: path.join(home, "Library", "Application Support", "memoria-worker", "token"),
  };
}

const modeOf = async (p: string) => (await stat(p)).mode & 0o777;
const re = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("launchd: a daemon that runs as the user, holds a path and not the token, and keeps the user's files private", { skip: needsPosixBash }, async () => {
  const f = await launchdFixture();
  const run = launchdDryRun(f, { MEMORIA_WORKER_TOKEN: SECRET_CANARY }, ["--host", "192.168.1.30", "--allow-http-on-private-network"]);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!(run.stdout + run.stderr).includes(SECRET_CANARY));
  const plist = await readFile(f.plist, "utf8");
  assert.ok(!plist.includes(SECRET_CANARY), "the plist must not hold the token");
  assert.match(plist, /<key>UserName<\/key><string>alice<\/string>/);
  assert.match(plist, new RegExp(`<key>HOME</key><string>${re(f.home)}</string>`));
  assert.match(plist, /<key>USER<\/key><string>alice<\/string>/);
  assert.match(plist, new RegExp(`<key>PATH</key><string>[^<]*${re(path.dirname(f.llama))}:`));
  assert.match(plist, new RegExp(`<key>MEMORIA_WORKER_MODEL_DIR</key><string>${re(f.home)}/\\.cache/qmd/models</string>`));
  assert.match(plist, /<key>MEMORIA_WORKER_TOKEN_FILE<\/key>/);
  assert.doesNotMatch(plist, /<key>MEMORIA_WORKER_TOKEN<\/key>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>Umask<\/key><integer>63<\/integer>/);
  // Background would throttle CPU and I/O on the interactive search path.
  assert.match(plist, /<key>ProcessType<\/key><string>Standard<\/string>/);
  assert.equal(await readFile(f.tokenFile, "utf8"), `${SECRET_CANARY}\n`);
  // launchd refuses a daemon's plist that anyone but root can write; it holds no secret.
  assert.equal(await modeOf(f.plist), 0o644);
  assert.equal(await modeOf(f.tokenFile), 0o600);
  assert.equal(await modeOf(path.dirname(f.tokenFile)), 0o700);
  assert.equal(await modeOf(path.join(f.home, "Library", "Logs", "memoria-worker")), 0o700);

  // What the worker will accept is exactly what the script wrote.
  const { readSecretFile } = await import("../../worker/src/secret-file.ts");
  assert.equal(readSecretFile(f.tokenFile, "MEMORIA_WORKER_TOKEN_FILE"), SECRET_CANARY);
});

test("launchd: refuses no user and root", { skip: needsPosixBash }, async () => {
  const f = await launchdFixture();
  for (const [args, message] of [[[], /--user/], [["--user", "root"], /not root/]] as const) {
    const run = spawnSync("bash", [launchd, "--dry-run", "--root", f.root, "--home", f.home, "--llama-server", f.llama, ...args], { encoding: "utf8", env: { ...process.env, MEMORIA_WORKER_TOKEN: "" } });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, message);
    await assert.rejects(stat(f.plist), /ENOENT/);
  }
});

test("launchd: the install removes an agent an earlier install left", { skip: needsPosixBash }, async () => {
  const f = await launchdFixture();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(f.agentPlist), { recursive: true });
  await writeFile(f.agentPlist, "<plist/>");
  assert.equal(launchdDryRun(f, {}).status, 0);
  await assert.rejects(stat(f.agentPlist), /ENOENT/);
});

test("launchd: a reinstall narrows a file an earlier install left wide open", { skip: needsPosixBash }, async () => {
  const f = await launchdFixture();
  assert.equal(launchdDryRun(f, { MEMORIA_WORKER_TOKEN: SECRET_CANARY }).status, 0);
  const { chmod } = await import("node:fs/promises");
  await chmod(f.plist, 0o666);
  await chmod(f.tokenFile, 0o644);
  assert.equal(launchdDryRun(f, { MEMORIA_WORKER_TOKEN: SECRET_CANARY }).status, 0);
  assert.equal(await modeOf(f.plist), 0o644);
  assert.equal(await modeOf(f.tokenFile), 0o600);
});

test("launchd: token rules, and removing the token removes its file", { skip: needsPosixBash }, async () => {
  const f = await launchdFixture();
  const noToken = launchdDryRun(f, {}, ["--host", "192.168.1.30"]);
  assert.notEqual(noToken.status, 0);
  assert.match(noToken.stderr, /token is required/);
  const short = launchdDryRun(f, { MEMORIA_WORKER_TOKEN: "short" });
  assert.notEqual(short.status, 0);
  assert.match(short.stderr, /at least 16/);

  const source = path.join(f.root, "source-token");
  await writeFile(source, `${SECRET_CANARY}\n\n`);
  assert.equal(launchdDryRun(f, {}, ["--token-file", source]).status, 0);
  assert.equal(await readFile(f.tokenFile, "utf8"), `${SECRET_CANARY}\n`);

  // Reinstalling from the token file the last install wrote, as a migration does.
  assert.equal(launchdDryRun(f, {}, ["--token-file", f.tokenFile]).status, 0);
  assert.equal(await readFile(f.tokenFile, "utf8"), `${SECRET_CANARY}\n`);

  assert.equal(launchdDryRun(f, {}).status, 0);
  await assert.rejects(stat(f.tokenFile), /ENOENT/);
  assert.doesNotMatch(await readFile(f.plist, "utf8"), /MEMORIA_WORKER_TOKEN_FILE/);
});

test("launchd: the uninstall removes the daemon, the old agent and the token, and keeps models and logs", { skip: needsPosixBash }, async () => {
  const f = await launchdFixture();
  const models = path.join(path.dirname(f.tokenFile), "models");
  assert.equal(launchdDryRun(f, { MEMORIA_WORKER_TOKEN: SECRET_CANARY }, ["--model-dir", models]).status, 0);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(models);
  await writeFile(path.join(models, "m.gguf"), "x");
  await mkdir(path.dirname(f.agentPlist), { recursive: true });
  await writeFile(f.agentPlist, "<plist/>");
  const run = spawnSync("bash", [launchdUninstall, "--dry-run", "--root", f.root, "--user", "alice", "--home", f.home], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  await assert.rejects(stat(f.plist), /ENOENT/);
  await assert.rejects(stat(f.agentPlist), /ENOENT/);
  await assert.rejects(stat(f.tokenFile), /ENOENT/);
  assert.ok((await stat(path.join(models, "m.gguf"))).isFile());
  assert.ok((await stat(path.join(f.home, "Library", "Logs", "memoria-worker"))).isDirectory());
});

test("launchd: a LAN bind needs the plain-http opt-in, and is refused before anything is written", { skip: needsPosixBash }, async () => {
  const f = await launchdFixture();
  const refused = launchdDryRun(f, { MEMORIA_WORKER_TOKEN: SECRET_CANARY }, ["--host", "192.168.1.30"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--allow-http-on-private-network/);
  await assert.rejects(stat(f.plist), /ENOENT/);
  await assert.rejects(stat(f.tokenFile), /ENOENT/);

  const allowed = launchdDryRun(f, { MEMORIA_WORKER_TOKEN: SECRET_CANARY }, ["--host", "192.168.1.30", "--allow-http-on-private-network"]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(await readFile(f.plist, "utf8"), /<key>MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK<\/key><string>1<\/string>/);

  // Loopback needs neither a token nor the opt-in, whatever its case, as the worker sees it.
  const upper = launchdDryRun(f, {}, ["--host", "LocalHost"]);
  assert.equal(upper.status, 0, upper.stderr);
  const loopback = launchdDryRun(f, {});
  assert.equal(loopback.status, 0, loopback.stderr);
  assert.match(await readFile(f.plist, "utf8"), /<key>MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK<\/key><string>0<\/string>/);
});

// --- deploy/macos ------------------------------------------------------------------

const colimaDaemon = at("deploy", "macos", "install-colima-daemon.sh");

async function colimaDryRun(extra: string[] = []) {
  const root = await tempDir("memoria-colima-");
  const colima = path.join(root, "colima");
  await writeFile(colima, "#!/bin/sh\n", { mode: 0o755 });
  const run = spawnSync("bash", [colimaDaemon, "--dry-run", "--root", root, "--colima", colima, "--home", "/Users/alice", ...extra], { encoding: "utf8" });
  return { run, colima, plist: path.join(root, "Library", "LaunchDaemons", "com.memoria.colima.plist") };
}

test("colima daemon: runs the memoria profile in the foreground, as the user, at boot", { skip: needsPosixBash }, async () => {
  const { run, colima, plist } = await colimaDryRun(["--user", "alice"]);
  assert.equal(run.status, 0, run.stderr);
  const text = await readFile(plist, "utf8");
  assert.match(text, /<key>UserName<\/key><string>alice<\/string>/);
  const args = [...text.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  const start = args.indexOf(colima);
  assert.deepEqual(args.slice(start, start + 14), [colima, "start", "memoria", "--foreground", "--vm-type", "vz", "--mount-type", "virtiofs", "--cpus", "4", "--memory", "8", "--disk", "100"]);
  assert.match(text, /<key>HOME<\/key><string>\/Users\/alice<\/string>/);
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(text, /<key>KeepAlive<\/key><true\/>/);
  // launchd refuses a daemon's plist that anyone but root can write.
  assert.equal(await modeOf(plist), 0o644);
});

test("colima daemon: sizes and the profile are options", { skip: needsPosixBash }, async () => {
  const { run, plist } = await colimaDryRun(["--user", "alice", "--profile", "memoria-test", "--cpus", "6", "--memory", "12", "--disk", "200"]);
  assert.equal(run.status, 0, run.stderr);
  const text = await readFile(plist, "utf8");
  assert.match(text, /<string>start<\/string>\s*<string>memoria-test<\/string>/);
  assert.match(text, /<string>--cpus<\/string><string>6<\/string>/);
  assert.match(text, /<string>--memory<\/string><string>12<\/string>/);
  assert.match(text, /<string>--disk<\/string><string>200<\/string>/);
});

test("colima daemon: refuses the default profile, root, no user, and a size that is not a number", { skip: needsPosixBash }, async () => {
  const cases: [string[], RegExp][] = [
    [["--user", "alice", "--profile", "default"], /default profile/],
    [["--user", "alice", "--profile", "a b"], /profile name/],
    [["--user", "root"], /not root/],
    [[], /--user/],
    [["--user", "alice", "--cpus", "0"], /whole numbers/],
    [["--user", "alice", "--memory", "8g"], /whole numbers/],
  ];
  for (const [extra, message] of cases) {
    const { run, plist } = await colimaDryRun(extra);
    assert.notEqual(run.status, 0, extra.join(" "));
    assert.match(run.stderr, message);
    await assert.rejects(stat(plist), /ENOENT/);
  }
});

const macBackup = at("deploy", "macos", "backup.sh");

test("mac backup: snapshot, then backup, then forget, on the profile's socket and never an inherited one", { skip: needsPosixBash }, () => {
  const run = spawnSync("bash", [macBackup, "--dry-run", "--check"], {
    encoding: "utf8",
    env: { ...process.env, HOME: "/Users/alice", DOCKER_HOST: "unix:///Users/alice/.colima/default/docker.sock", MEMORIA_ENV_FILE: "/Users/alice/.config/memoria/env" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^DOCKER_HOST=unix:\/\/\/Users\/alice\/\.colima\/memoria\/docker\.sock$/m);
  const steps = run.stdout.split("\n").filter((l) => l.startsWith("+ "));
  assert.equal(steps.length, 4);
  for (const step of steps) {
    assert.match(step, /-f \S+\/deploy\/compose\.yaml -f \S+\/deploy\/backup\.yaml -f \S+\/deploy\/macos\/backup-sftp\.yaml --env-file \/Users\/alice\/\.config\/memoria\/env /);
  }
  const [snapshot, backup, forget, check] = steps as [string, string, string, string];
  assert.match(snapshot, / run --rm snapshot$/);
  assert.match(backup, / run --rm backup$/);
  assert.match(forget, / run --rm backup forget --prune --keep-daily 7 --keep-weekly 4 --keep-monthly 6$/);
  assert.match(check, / run --rm backup check$/);
});

test("mac backup: no check unless asked, and the profile is an option", { skip: needsPosixBash }, () => {
  const run = spawnSync("bash", [macBackup, "--dry-run"], { encoding: "utf8", env: { ...process.env, HOME: "/Users/alice", MEMORIA_COLIMA_PROFILE: "memoria-test", MEMORIA_ENV_FILE: "" } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\.colima\/memoria-test\/docker\.sock/);
  assert.doesNotMatch(run.stdout, /--env-file|backup check/);
});
