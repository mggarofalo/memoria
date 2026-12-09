import { createHash } from "node:crypto";
import type { QualityQuery, Split } from "./types.ts";

/**
 * Dev/test assignment by a hash of the query's group, so it never changes when queries
 * are added or reordered, and near-duplicates (one group) share a side. Tuning looks at
 * dev only; the gate is read on test.
 */
export function splitFor(group: string, devShare = 0.6): Split {
  const bucket = createHash("sha256").update(group).digest().readUInt32BE(0) / 2 ** 32;
  return bucket < devShare ? "dev" : "test";
}

export function assignSplits(queries: readonly QualityQuery[], devShare = 0.6): QualityQuery[] {
  return queries.map((q) => ({ ...q, split: splitFor(q.group, devShare) }));
}
