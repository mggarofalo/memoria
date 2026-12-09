import type { QualityQuery, RunHit, RunRecord } from "./types.ts";

/**
 * Pooling: the documents worth judging for a query are the union of what every
 * configuration put in its top `depth`. A document outside every pool is unjudged and
 * scores as irrelevant, so the configurations pooled are the ones the gate can be
 * trusted to compare.
 */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The identifiers a session can be recognised by: any UUIDs in it, else the whole string. */
function sessionKeys(session: string): string[] {
  const ids = session.toLowerCase().match(UUID);
  return ids ?? [session.toLowerCase()];
}

/** Whether a document came from one of the sessions a query must not be judged against. */
export function leaks(hit: Pick<RunHit, "doc" | "session">, excluded: readonly string[] | undefined): boolean {
  if (!excluded || excluded.length === 0) return false;
  const keys = new Set(excluded.flatMap(sessionKeys));
  const own = [...(hit.session ? sessionKeys(hit.session) : []), ...(hit.doc.toLowerCase().match(UUID) ?? [])];
  return own.some((k) => keys.has(k));
}

/** A query's ranking with leaked documents removed, so they neither help nor hurt it. */
export function rankedDocs(record: RunRecord, query: Pick<QualityQuery, "excludeSessions">): string[] {
  return record.hits.filter((h) => !leaks(h, query.excludeSessions)).map((h) => h.doc);
}

export interface PoolEntry {
  queryId: string;
  doc: string;
  title: string;
  chunk: string;
  /** Configurations that surfaced it, with the rank each gave. */
  seenBy: Record<string, number>;
}

/**
 * Pools every run's top `depth` per query. The first configuration to surface a document
 * supplies the passage the judge reads; runs are taken in the order given, so list the
 * default configuration first.
 */
export function buildPools(queries: readonly QualityQuery[], runs: readonly RunRecord[], depth = 20): Map<string, PoolEntry[]> {
  const byId = new Map(queries.map((q) => [q.id, q]));
  const pools = new Map<string, Map<string, PoolEntry>>();
  for (const run of runs) {
    const query = byId.get(run.queryId);
    if (!query) continue;
    const pool = pools.get(run.queryId) ?? new Map<string, PoolEntry>();
    pools.set(run.queryId, pool);
    const kept = run.hits.filter((h) => !leaks(h, query.excludeSessions)).slice(0, depth);
    for (const [rank, hit] of kept.entries()) {
      const entry = pool.get(hit.doc) ?? { queryId: run.queryId, doc: hit.doc, title: hit.title, chunk: hit.chunk, seenBy: {} };
      entry.seenBy[run.config] ??= rank + 1;
      pool.set(hit.doc, entry);
    }
  }
  return new Map([...pools].map(([id, pool]) => [id, [...pool.values()]]));
}

/** Reads `session_id:` from a document's YAML frontmatter, if it has one. */
export function frontmatterSession(body: string): string | null {
  if (!body.startsWith("---")) return null;
  const end = body.indexOf("\n---", 3);
  const header = end < 0 ? body : body.slice(0, end);
  const match = /^session_id:\s*"?([^"\n]+)"?\s*$/m.exec(header);
  return match ? match[1]!.trim() : null;
}
