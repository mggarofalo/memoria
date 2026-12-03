/**
 * Entry point: `node scripts/e2e/run.ts [--no-build]`. Needs Node 26.13+, Go, the
 * .NET SDK, and `npm ci` in sidecar/. See README.md.
 */
import { auditTrail, authModes, boundAdmin, finishExpiry, knownGood, revocation, rotation, startExpiry } from "./auth-keys.ts";
import { forwardedHeaders, limits } from "./auth-limits.ts";
import { issueScopeKeys, mcpScope, multiGetLimits, scopeMatrix, secretsAbsent, sendCanaries } from "./auth-reads.ts";
import { bootstrap, keyManagement, login, mcp, noModels, rateLimits, scopedReads, scopeErrors, traversal, type Keys } from "./checks.ts";
import { Harness } from "./harness.ts";
import { ComposeHarness } from "./compose-layout.ts";
import { skillMatchesTheServer } from "./skill.ts";
import { ingest, INGEST_SERVER, keyMaker } from "./ingest.ts";
import { migrate } from "./migrate.ts";
import { operations } from "./ops.ts";
import { migratePush } from "./migrate-push.ts";
import { ingestConnection } from "./ingest-connection.ts";
import { filters } from "./filters.ts";
import { grep } from "./grep.ts";
import { ingestRendered } from "./ingest-rendered.ts";
import { ingestRaces } from "./ingest-races.ts";
import { sourcesSync } from "./sources.ts";

async function runAll(h: Harness): Promise<void> {
  h.seedIndex();
  await h.choosePorts();
  await h.startSidecar();
  await h.startProxy();
  const admin = bootstrap(h);
  await h.startApi();
  const keys = keyManagement(h, admin);
  scopeErrors(h, keys);
  scopedReads(h, keys);
  await traversal(h, keys);
  mcp(h, keys);
  skillMatchesTheServer(h, keys.reader);
  login(h, keys);
  await authChecks(h, keys);
  await operations(h, keys.admin);
  await rateLimits(h, keys);
  noModels(h);
  secretsAbsent(h, keys.reader);
}

async function authChecks(h: Harness, { admin, reader }: Keys): Promise<void> {
  const expiring = await startExpiry(h, admin);
  await authModes(h, admin);
  await rotation(h, admin);
  await revocation(h, admin);
  await boundAdmin(h, admin);
  await knownGood(h, admin);
  await auditTrail(h, admin, reader);
  await limits(h, admin);
  await forwardedHeaders(h, admin);
  const scopeKeys = await issueScopeKeys(h, admin);
  await multiGetLimits(h, { wide: scopeKeys.wide.token, reader });
  await scopeMatrix(h, scopeKeys);
  await mcpScope(h, scopeKeys);
  await sendCanaries(h, reader);
  await finishExpiry(h, admin, expiring);
}

/** On a server of its own, because it needs settings of its own and uses a different rate budget. */
async function runIngest(h: Harness): Promise<void> {
  h.buildCli();
  h.seedIndex();
  await h.choosePorts();
  await h.startSidecar();
  await h.startProxy();
  const admin = bootstrap(h);
  await h.startApi();
  await ingest(h, admin);
  await filters(h, await keyMaker(h, admin)("filter-writer", ["ingest"]), await keyMaker(h, admin)("filter-reader", ["read"]));
  await grep(h, await keyMaker(h, admin)("grep-writer", ["ingest"]), await keyMaker(h, admin)("grep-reader", ["read"]));
  await ingestRaces(h, keyMaker(h, admin));
  // These two steer or read the recording proxy between the API and the sidecar, which the deployed layout does not have.
  if (h.hasProxy) await ingestConnection(h, keyMaker(h, admin));
  else console.log("NOT RUN connection: every check (they steer the recording proxy; the process layout runs them)");
  await ingestRendered(h, keyMaker(h, admin));
  if (h.hasProxy) await sourcesSync(h, admin);
  else console.log("NOT RUN sources sync: every check (they read the recording proxy; the process layout runs them)");
  await migrate(h);
  await migratePush(h, admin);
  noModels(h);
}

async function guarded(h: Harness, body: (h: Harness) => Promise<void>): Promise<boolean> {
  let crashed = false;
  try {
    await body(h);
  } catch (error) {
    console.error(h.scrub(String(error instanceof Error ? error.stack : error)));
    crashed = true;
  } finally {
    // The logs go with the cleanup, so a failure shows them first. Reading them must not stop the cleanup.
    if (crashed || h.results.some((result) => !result.ok)) {
      try {
        h.dumpLogs();
      } catch (error) {
        console.error(`could not print the service logs: ${h.scrub(String(error))}`);
      }
    }
    await h.cleanUp();
  }
  return crashed;
}

const started = Date.now();
// `--layout compose` runs the ingest server as deployed, from deploy/compose.yaml. The first server's checks are of the API's own surface, and
// connect from chosen loopback addresses that a published container port would rewrite, so they run in the process layout only.
const compose = process.argv.join(" ").includes("--layout compose");
const h = new Harness();
const ingestServer = compose ? new ComposeHarness(INGEST_SERVER) : new Harness(INGEST_SERVER);
// `--only-ingest` is for running the redaction proof many times over.
let crashed = await guarded(h, async (first) => {
  if (!process.argv.includes("--no-build")) first.buildServers();
  if (compose) console.log("NOT RUN the first server's checks (the API's own surface; the process layout runs them)");
  if (!process.argv.includes("--only-ingest") && !compose) {
    first.buildCli();
    await runAll(first);
  }
});
crashed = (await guarded(ingestServer, runIngest)) || crashed;

const results = [...h.results, ...ingestServer.results];
const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, in ${Math.round((Date.now() - started) / 1000)}s`);
for (const result of failed) console.log(`  FAILED: ${result.name}`);
process.exitCode = failed.length > 0 || crashed ? 1 : 0;
