import path from "node:path";
import { homedir } from "node:os";
import { buildApp, warmup, type App } from "./app.ts";
import { probeRipgrep, spawnRipgrep } from "./ripgrep.ts";
import { DeadLetterBook } from "./dead-letters.ts";
import { isLoopbackHost, llmOptionsFrom, loadConfig, type SidecarConfig } from "./config.ts";
import { openJobStore, retryJobStore, queueDbPathFor, type SqliteJobStore } from "./queue-store.ts";
import { shutDown } from "./shutdown.ts";
import { openBackend } from "./store.ts";
import { FTS_THREADS } from "./fts-pool.ts";

/** Past the drain, what the rest of shutdown may take before it gives up: see `shutDown`. */
const SHUTDOWN_BACKSTOP_MS = 3_000;

/**
 * Process entry point. Opens the index once, builds the app, warms the
 * models, listens, and shuts down cleanly on SIGINT/SIGTERM.
 */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  // Mirrors qmd's own default without calling getDefaultDbPath(), which the
  // SDK only permits after its CLI flips an unexported production flag.
  const cacheDir = env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(cacheDir, "qmd", "index.sqlite");
}

function logExposure(app: App, config: SidecarConfig): void {
  if (config.secretGenerated) {
    app.log.warn({ host: config.host }, "MEMORIA_QMD_SECRET is not set, so this run made its own and nothing else can call it. Set one to use this sidecar.");
    // Only to a person's terminal. Never to a log, which is what stderr is under a service.
    if (process.stderr.isTTY) process.stderr.write(`Secret for this run: ${config.secret}\n`);
  }
  if (!isLoopbackHost(config.host)) {
    app.log.info({ host: config.host }, "binding a routable address; bearer auth is enforced on every route except /health and /openapi.json");
  }
}

/** The queue file's set-asides, or a book in memory while that file is not ours. */
function lettersIn(store: SqliteJobStore | null): DeadLetterBook {
  return new DeadLetterBook(store ? store.deadLetters() : null);
}

type Log = { info: (o: object, m: string) => void };

/** Log lines that come before the logger does: held, then written once it arrives. */
class HeldLog {
  #log: Log | undefined;
  #held: Array<(log: Log) => void> = [];

  say(line: (log: Log) => void): void {
    if (this.#log) line(this.#log);
    else this.#held.push(line);
  }

  attach(log: Log): void {
    this.#log = log;
    for (const line of this.#held.splice(0)) line(log);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const dbPath = config.dbPath ?? defaultDbPath();

  // The logger arrives with the app, after the backend opens.
  let log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void } | undefined;
  // Beside the index but not in it: rebuilding index.sqlite leaves jobs alone. Only
  // job records live here, so nothing about this file may stop search from starting.
  const earlyWarnings: string[] = [];
  const vectorLoaded = new HeldLog();
  const queueFile = config.queueDbPath ?? queueDbPathFor(dbPath);
  const opened = openJobStore(queueFile, (message) => earlyWarnings.push(message));
  let jobStore = opened.store;
  // Documents set aside from embedding live in the same file, so they too outlive a rebuilt index.
  const deadLetters = lettersIn(jobStore);
  const backend = await openBackend({
    deadLetters,
    dbPath,
    keepWarm: config.keepWarm,
    llm: llmOptionsFrom(config),
    onLlmCall: (entry) => log?.info(entry, "llm worker call"),
    onLlmDegraded: (entry) => log?.warn(entry, "llm worker call degraded"),
    onLlmWarning: (message) => (log ? log.warn({}, message) : earlyWarnings.push(message)),
    vectorIndex: config.vectorIndex,
    // A small index loads before the logger arrives, so the line waits for it.
    onVectorIndexReady: (info) => vectorLoaded.say((l) => l.info({ rows: info.rows, mebibytes: Math.round(info.bytes / 2 ** 20), ms: Math.round(info.ms) }, "vector index loaded")),
    ftsThreads: FTS_THREADS,
    ranker: config.ranker,
    onVectorRepair: (rows) => earlyWarnings.push(`Removed ${rows} vector rows left with no vector by an interrupted write. Those documents will embed again.`),
  });
  const rg = spawnRipgrep();
  const grepStatus = await probeRipgrep(rg);
  if (grepStatus.reason !== null) earlyWarnings.push(`Grep is off, and POST /grep answers 501. ${grepStatus.reason}`);
  const app = await buildApp({
    backend,
    config,
    grep: { rg, status: grepStatus },
    ...(jobStore ? { jobStore } : {}),
    logger: {
      level: config.logLevel,
      redact: { paths: ["req.headers.authorization"], censor: "[redacted]" },
    },
  });
  log = app.log;
  for (const message of earlyWarnings) app.log.warn(message);
  vectorLoaded.attach(app.log);
  if (jobStore && jobStore.quarantined > 0) app.log.warn({ rows: jobStore.quarantined }, "set aside unreadable job rows in jobs_quarantine");
  app.log.info({ llm: config.llm.mode, rerankTransport: backend.llm.rerankTransport }, "llm mode");
  logExposure(app, config);

  const stopRetrying = opened.locked
    ? retryJobStore(queueFile, (store) => {
        jobStore = store;
        app.ctx.jobs.adoptStore(store);
        deadLetters.adopt(store.deadLetters());
        app.log.warn("The job queue file came free. Jobs and set-aside documents now persist, and its waiting jobs have joined this queue.");
      }, (message) => app.log.warn(message))
    : () => {};

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    stopRetrying();
    app.log.info({ signal, pendingJobs: app.ctx.jobs.pending }, "shutting down");
    // Should a step hang, still exit before the container's grace runs out, and say so.
    setTimeout(() => {
      app.log.error({ timeoutMs: config.shutdownDrainMs + SHUTDOWN_BACKSTOP_MS }, "shutdown did not finish in time");
      process.exit(1);
    }, config.shutdownDrainMs + SHUTDOWN_BACKSTOP_MS).unref();
    try {
      await shutDown({ closeServer: () => app.close(), jobs: app.ctx.jobs, backend, closeStore: () => jobStore?.close(), log: app.log }, config.shutdownDrainMs);
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, "shutdown failed");
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ host: config.host, port: config.port });
  app.log.info({ dbPath: backend.dbPath, metadataDocuments: app.ctx.metadata.size, keepWarm: config.keepWarm }, "memoria-qmd listening");

  if (config.warmup) {
    // Not awaited: the listener is up and /ready reports model residency.
    void warmup(app.ctx, app.log);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
