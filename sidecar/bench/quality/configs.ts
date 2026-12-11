import type { BackendSearchOptions } from "../../src/store.ts";
import type { QualityQuery } from "./types.ts";

/**
 * The search configurations the benchmark pools and scores. `default` is what the API
 * sends for a plain query today: unexpanded, reranked, QMD's own candidate limit.
 */

export const POOL_DEPTH = 20;

type Builder = (query: QualityQuery, collections: string[]) => BackendSearchOptions;

const plain = (query: QualityQuery, collections: string[]) => ({
  query: query.query,
  expand: false,
  ...(query.intent ? { intent: query.intent } : {}),
  collections,
  limit: POOL_DEPTH,
  minScore: 0,
});

export const CONFIGS: Record<string, Builder> = {
  default: (q, c) => ({ ...plain(q, c), rerank: true }),
  "no-rerank": (q, c) => ({ ...plain(q, c), rerank: false }),
  "bm25-only": (q, c) => ({ queries: [{ type: "lex", query: q.query }], collections: c, limit: POOL_DEPTH, minScore: 0, rerank: false }),
  "vector-only": (q, c) => ({ queries: [{ type: "vec", query: q.query }], collections: c, limit: POOL_DEPTH, minScore: 0, rerank: false }),
  "candidates-100": (q, c) => ({ ...plain(q, c), candidateLimit: 100, rerank: true }),
};

export function configNamed(name: string): Builder {
  const build = CONFIGS[name];
  if (!build) throw new Error(`Unknown configuration ${name}; known: ${Object.keys(CONFIGS).join(", ")}`);
  return build;
}
