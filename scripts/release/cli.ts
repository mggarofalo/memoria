import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildAssets, SHARED_FILES } from "./assets.ts";
import { requiredChecks, trackerReferences, unmetChecks, type CheckRun } from "./gates.ts";
import { classifyCommit, compareVersions, highestBump, latestTag, nextVersion, parseTag, tagProblem, type Bump, type Semver } from "./version.ts";
import { describedVersion } from "../../worker/src/version.ts";

/**
 * The release commands. docs/releasing.md explains the scheme; `run` takes its
 * tools as arguments so tests can drive it on a temporary repository and a fake gh.
 */

export interface Tools {
  /** Repository root. */
  root: string;
  /** `owner/name`, for GitHub API calls. */
  repo: string;
  /** Run git in the root and return stdout. Throws on a non-zero exit. */
  git: (args: string[]) => string;
  /** Run gh in the root and return stdout. Throws on a non-zero exit. */
  gh: (args: string[]) => string;
  /** Run go in the CLI module with extra environment. Throws on a non-zero exit. */
  go: (args: string[], env: Record<string, string>) => void;
  /** Run any command in a directory. Throws on a non-zero exit. */
  exec: (command: string, args: string[], cwd: string) => void;
  /** Run docker and return stdout. Throws on a non-zero exit. */
  docker: (args: string[]) => string;
  /** The response body, or undefined while nothing answers successfully. A bearer token, when given, goes on stdin, never in an argument. */
  httpGet: (url: string, bearer?: string) => string | undefined;
  sleep: (ms: number) => void;
  print: (line: string) => void;
}

export interface Commit {
  sha: string;
  message: string;
}

const USAGE = `usage: release <command>
  next [--json]              compute the next version from commits since the last tag
  describe                   print the version of this checkout, as every component derives it
  validate <tag>             refuse a tag that is not strict, not on main, not the computed version, or not green
  build <version> [--out d]  build every release asset and checksums.txt (default out: cli/dist)
  notes <tag> --out <file>   write the release notes, refusing any tracker reference
  read-checks <sha>          prove this token can read what validate reads, without judging the result
  verify-image <ref> <ver>   run an image and refuse unless /health reports the version to a key, and to no one else
  verify-sidecar-image <ref> <ver>  the same for the sidecar image, which must also hold no llama.cpp binaries
  tag-image <ref@digest...> <tag...>  point tags at verified digests, several as one index, and confirm each resolves to it`;

class ReleaseError extends Error {}

function fail(message: string): never {
  throw new ReleaseError(message);
}

function subjectOf(message: string): string {
  return message.split("\n", 1)[0] as string;
}

/** The latest release tag reachable from `ref`; given `before`, only tags lower than it, so a tag can look behind itself. */
export function previousTag(tools: Tools, ref: string, before?: string): string | undefined {
  const tags = tools.git(["tag", "--merged", ref, "--list", "v*"]).split("\n").map((tag) => tag.trim());
  const limit = before === undefined ? undefined : parseTag(before);
  return latestTag(tags.filter((tag) => isBelow(tag, limit)));
}

function isBelow(tag: string, limit: Semver | undefined): boolean {
  const version = parseTag(tag);
  return version !== undefined && (limit === undefined || compareVersions(version, limit) < 0);
}

export function commitsSince(tools: Tools, last: string | undefined, ref: string): Commit[] {
  const log = tools.git(["log", "--format=%H%x00%B%x1e", last ? `${last}..${ref}` : ref]);
  return log
    .split("\u001e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha, message] = entry.split("\u0000") as [string, string];
      return { sha, message };
    });
}

function describeBump(last: string | undefined, bump: Bump): string {
  return last ? `${bump} bump over ${last}` : "first release";
}

function nextCommand(tools: Tools, json: boolean): void {
  const last = previousTag(tools, "HEAD");
  const commits = commitsSince(tools, last, "HEAD");
  const next = nextVersion(last, commits.map((commit) => commit.message));
  const rows = commits.map((commit) => ({ sha: commit.sha.slice(0, 12), bump: classifyCommit(commit.message), subject: subjectOf(commit.message) }));

  if (json) {
    tools.print(JSON.stringify({ last: last ?? null, next: next ?? null, tag: next ? `v${next}` : null, commits: rows }, null, 2));
    return;
  }
  tools.print(`last tag: ${last ?? "none"}`);
  tools.print(next ? `next: v${next} (${describeBump(last, highestBump(commits.map((commit) => commit.message)))})` : "next: nothing to release");
  for (const row of rows) tools.print(`  ${row.bump.padEnd(5)} ${row.sha} ${row.subject}`);
}

function requireOnMain(tools: Tools, sha: string): void {
  try {
    tools.git(["merge-base", "--is-ancestor", sha, "origin/main"]);
  } catch {
    fail(`commit ${sha} is not on origin/main`);
  }
}

/** The required checks and this commit's runs. Anything unreadable refuses the tag: not knowing is not green. */
function readChecks(tools: Tools, sha: string): { required: string[]; runs: CheckRun[] } {
  let required: string[];
  let runs: CheckRun[];
  try {
    required = requiredChecks(JSON.parse(tools.gh(["api", `repos/${tools.repo}/rules/branches/main`])));
    const lines = tools.gh(["api", "--paginate", `repos/${tools.repo}/commits/${sha}/check-runs`, "--jq", ".check_runs[] | {name,status,conclusion}"]);
    runs = lines.split("\n").filter(Boolean).map((line) => JSON.parse(line) as CheckRun);
  } catch (error) {
    fail(`could not read the required checks for ${sha} with this token, so the tag is refused: ${(error as Error).message}`);
  }
  if (required.length === 0) fail("main reports no required status checks, so nothing proves this commit is green; the token may not be able to see the ruleset");
  return { required, runs };
}

function requireGreenChecks(tools: Tools, sha: string): void {
  const { required, runs } = readChecks(tools, sha);
  const unmet = unmetChecks(required, runs);
  if (unmet.length > 0) fail(`required checks have not passed on ${sha}:\n  ${unmet.join("\n  ")}`);
}

/** Prove this token can read what `validate` reads, without judging the result. */
function readChecksCommand(tools: Tools, sha: string | undefined): void {
  if (sha === undefined) fail("read-checks needs a commit");
  const { required, runs } = readChecks(tools, sha);
  tools.print(`read ${required.length} required checks and ${runs.length} runs on ${sha}`);
  const unmet = unmetChecks(required, runs);
  for (const name of required) tools.print(`  ${name}: ${unmet.some((line) => line.startsWith(`${name}:`)) ? "not met" : "met"}`);
}

const HEALTH_ATTEMPTS = 30;
const VERIFY_PORT = 18080;

function healthBody(tools: Tools, bearer?: string): string | undefined {
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt++) {
    const body = tools.httpGet(`http://127.0.0.1:${VERIFY_PORT}/health`, bearer);
    if (body !== undefined) return body;
    tools.sleep(1000);
  }
  return undefined;
}

function reportedVersion(tools: Tools, bearer?: string): string | undefined {
  const body = healthBody(tools, bearer);
  return body === undefined ? undefined : ((JSON.parse(body) as { version?: string | null }).version ?? undefined);
}

const ADMIN_KEY = /mem_[0-9a-f]{16}_[0-9a-f]{64}/;

/**
 * Run this exact image reference and compare what it reports. The Sidecar URL and the throwaway digest key only satisfy startup validation.
 * The API names its version only to a caller with a key, so this bootstraps a throwaway admin key in the container, and refuses an image
 * that names its version to an anonymous caller.
 */
function verifyImageCommand(tools: Tools, image: string | undefined, version: string | undefined): void {
  if (image === undefined || version === undefined) fail("verify-image needs an image and a version");
  const name = "memoria-verify";
  tools.docker(["run", "-d", "--name", name, "-p", `127.0.0.1:${VERIFY_PORT}:8080`, "-e", "Memoria__Sidecar__BaseUrl=http://127.0.0.1:8282", "-e", `Memoria__Ingest__DigestKey=${randomBytes(32).toString("base64url")}`, image]);
  try {
    const anonymous = healthBody(tools);
    if (anonymous === undefined) fail(`${image} reports version (no answer), expected ${version}`);
    if ((JSON.parse(anonymous) as { version?: string | null }).version != null) fail(`${image} names its version to an anonymous caller`);
    const key = ADMIN_KEY.exec(tools.docker(["exec", name, "dotnet", "Memoria.Api.dll", "--bootstrap-admin-key", "release-verify"]))?.[0];
    if (key === undefined) fail(`${image} printed no admin key from --bootstrap-admin-key`);
    const reported = reportedVersion(tools, key);
    if (reported !== version) fail(`${image} reports version ${reported ?? "(no answer)"}, expected ${version}`);
    tools.print(`${image} reports ${reported} to a key, and no version without one`);
  } finally {
    tools.docker(["rm", "-f", name]);
  }
}

/**
 * The sidecar refuses to start without an index, so it makes one first. The worker address is one nothing listens on: this checks that it starts and what
 * it reports, and the image holding no llama.cpp binaries is what keeps model work off the host it runs on.
 */
function verifySidecarImageCommand(tools: Tools, image: string | undefined, version: string | undefined): void {
  if (image === undefined || version === undefined) fail("verify-sidecar-image needs an image and a version");
  const name = "memoria-verify";
  tools.docker(["run", "-d", "--name", name, "-p", `127.0.0.1:${VERIFY_PORT}:8282`, "-e", "MEMORIA_QMD_ALLOW_HTTP_ON_PRIVATE_NETWORK=1", "-e", "MEMORIA_QMD_WORKER_URL=http://127.0.0.1:9", "-e", `MEMORIA_QMD_SECRET=${randomBytes(32).toString("base64url")}`, "--entrypoint", "sh", image, "-c", "node scripts/init-index.mjs verify && exec node dist/main.js"]);
  try {
    const reported = reportedVersion(tools);
    if (reported !== version) fail(`${image} reports version ${reported ?? "(no answer)"}, expected ${version}`);
    if (tools.docker(["exec", name, "sh", "-c", "ls node_modules/@node-llama-cpp 2>/dev/null | wc -l"]).trim() !== "0") fail(`${image} holds llama.cpp binaries`);
    tools.print(`${image} reports ${reported} and holds no llama.cpp binaries`);
  } finally {
    tools.docker(["rm", "-f", name]);
  }
}

interface Manifest {
  digest?: string;
  manifests?: { digest: string }[];
}

function inspectManifest(tools: Tools, tag: string): Manifest {
  return JSON.parse(tools.docker(["buildx", "imagetools", "inspect", tag, "--format", "{{json .Manifest}}"])) as Manifest;
}

/** The digest of the index a tag resolves to, refused unless that index lists exactly the verified digests. */
function verifiedIndex(tools: Tools, tag: string, digests: readonly string[]): string {
  const index = inspectManifest(tools, tag);
  const listed = (index.manifests ?? []).map((entry) => entry.digest).sort();
  if (index.digest === undefined || listed.join() !== [...digests].sort().join()) fail(`${tag} lists ${listed.join(", ") || "nothing"}, not the verified ${digests.join(", ")}`);
  return index.digest;
}

/**
 * Point tags at verified digests without rebuilding, then confirm each tag resolves to them. One digest is tagged as it is. Several, one per platform,
 * are joined into one index, and every tag must resolve to the same index, which lists exactly those digests and nothing else.
 */
function tagImageCommand(tools: Tools, args: readonly string[]): void {
  const sources = args.filter((arg) => arg.includes("@"));
  const tags = args.slice(sources.length);
  const digests = sources.map((source) => source.slice(source.indexOf("@") + 1));
  if (sources.length === 0 || tags.length === 0 || tags.some((tag) => tag.includes("@")) || digests.includes("")) {
    fail("tag-image needs one or more image@digest and at least one tag");
  }
  // By default one image is wrapped in a new index, which has a different digest; the check below would catch it.
  tools.docker(["buildx", "imagetools", "create", "--prefer-index=false", ...tags.flatMap((tag) => ["-t", tag]), ...sources]);
  const expected = digests.length === 1 ? (digests[0] as string) : verifiedIndex(tools, tags[0] as string, digests);
  for (const tag of tags) {
    const resolved = inspectManifest(tools, tag).digest;
    if (resolved !== expected) fail(`${tag} resolves to ${resolved ?? "nothing"}, not the verified ${expected}`);
    tools.print(`${tag} -> ${expected}`);
  }
}

function validateCommand(tools: Tools, tag: string | undefined): void {
  if (tag === undefined || !parseTag(tag)) fail(`not a strict vX.Y.Z release tag: ${tag ?? "(none)"}`);
  const sha = tools.git(["rev-parse", `refs/tags/${tag}^{commit}`]).trim();
  requireOnMain(tools, sha);

  const last = previousTag(tools, sha, tag);
  const problem = tagProblem(tag, last, commitsSince(tools, last, sha).map((commit) => commit.message));
  if (problem) fail(problem);

  requireGreenChecks(tools, sha);
  tools.print(`${tag} is valid: strict semver, on main, the computed version, required checks green`);
}

function buildCommand(tools: Tools, version: string | undefined, out: string | undefined): void {
  if (version === undefined) fail("build needs a version");
  const epoch = Number(tools.git(["log", "-1", "--format=%ct", "HEAD"]).trim());
  const outDir = path.resolve(tools.root, out ?? "cli/dist");
  const serviceTree = mkdtempSync(path.join(tmpdir(), "memoria-services-"));
  try {
    prepareServiceTree(tools, serviceTree);
    for (const name of buildAssets({ version, outDir, epoch, go: tools.go, serviceTree })) tools.print(path.join(outDir, name));
  } finally {
    rmSync(serviceTree, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * Export the services from the commit, not the working tree, and compile the
 * sidecar there, so a release holds what was committed and a developer's
 * node_modules survives. Install scripts stay off: the compiler needs no native code.
 */
function prepareServiceTree(tools: Tools, tree: string): void {
  // The eol attributes cover almost everything; this keeps a Windows setting from changing the rest.
  tools.git(["-c", "core.autocrlf=false", "archive", "--format=tar", "-o", path.join(tree, "source.tar"), "HEAD", "sidecar", "worker", ...SHARED_FILES]);
  tools.exec("tar", ["-xf", "source.tar"], tree);
  const sidecar = path.join(tree, "sidecar");
  tools.exec("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], sidecar);
  tools.exec(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], sidecar);
}

/** Refuse notes with a tracker reference; called on whatever the notes came from. */
export function assertPublishable(notes: string): void {
  const references = trackerReferences(notes);
  if (references.length > 0) fail(`release notes contain tracker references, which must not be published: ${references.join(", ")}`);
}

function notesCommand(tools: Tools, tag: string | undefined, out: string | undefined): void {
  if (tag === undefined || out === undefined) fail("notes needs a tag and --out");
  const previous = previousTag(tools, `refs/tags/${tag}`, tag);
  // The first release is written by hand: generating over the whole history would republish old subjects.
  const notes = previous
    ? tools.gh(["api", "-X", "POST", `repos/${tools.repo}/releases/generate-notes`, "-f", `tag_name=${tag}`, "-f", `previous_tag_name=${previous}`, "--jq", ".body"])
    : readFileSync(path.join(tools.root, "scripts/release/first-release-notes.md"), "utf8");
  assertPublishable(notes);
  writeFileSync(out, notes, "utf8");
  tools.print(`wrote ${out} (${previous ? `changes since ${previous}` : "first release"})`);
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
}

function dispatch(args: readonly string[], tools: Tools): void {
  const [command, first] = args;
  const out = flagValue(args, "--out");
  switch (command) {
    case "next":
      return nextCommand(tools, args.includes("--json"));
    case "describe":
      return tools.print(describedVersion(tools.root));
    case "validate":
      return validateCommand(tools, first);
    case "build":
      return buildCommand(tools, first, out);
    case "notes":
      return notesCommand(tools, first, out);
    case "read-checks":
      return readChecksCommand(tools, first);
    case "verify-image":
      return verifyImageCommand(tools, first, args[2]);
    case "verify-sidecar-image":
      return verifySidecarImageCommand(tools, first, args[2]);
    case "tag-image":
      return tagImageCommand(tools, args.slice(1));
    default:
      fail(USAGE);
  }
}

/** Returns the process exit code. An unexpected error still throws. */
export function run(args: readonly string[], tools: Tools, printError: (line: string) => void): number {
  try {
    dispatch(args, tools);
    return 0;
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    printError(error.message);
    return 1;
  }
}
