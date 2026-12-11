/**
 * False-positive controls for the judge. A control pairs a query with a document that
 * should not answer it: a random document from the corpus, or the top hit of a different
 * query. Each control is hidden among real pooled results for its query and graded with
 * the same prompt, so the judge cannot tell it apart. The share of controls graded
 * relevant is the judge's false-positive rate. The real results in the same batch are
 * graded a second time, which also measures how repeatable the judge is.
 */
import type { PoolEntry } from "./pool.ts";
import type { QualityQuery } from "./types.ts";
import { RELEVANT_GRADE } from "./metrics.ts";

export type ControlKind = "random" | "other-query";

export interface Control {
  queryId: string;
  kind: ControlKind;
  entry: PoolEntry;
}

/** A batch for the judge: real entries with the control at a random position. */
export interface ControlBatch {
  control: Control;
  entries: PoolEntry[];
  /** Where the control sits in `entries`. */
  at: number;
}

export interface ControlGrade {
  queryId: string;
  kind: ControlKind;
  doc: string;
  grade: number;
}

/** Whether `doc` may serve as a control for `query`: not pooled for it, not its target, not from its own session. */
function unrelated(query: QualityQuery, pool: readonly PoolEntry[], doc: string): boolean {
  if (doc === query.target || query.positives?.includes(doc)) return false;
  if (pool.some((e) => e.doc === doc)) return false;
  return !(query.excludeSessions ?? []).some((s) => doc.includes(s.slice(0, 8)));
}

/** A seeded Fisher–Yates shuffle into a new array. */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)]!;
}

/**
 * Picks up to `count` controls of each kind. A query is used at most once per kind. A
 * random control takes a document from `randomDocs`. An other-query control takes the
 * top pooled document of a query from another group.
 */
export function pickControls(queries: readonly QualityQuery[], pools: ReadonlyMap<string, PoolEntry[]>, randomDocs: readonly PoolEntry[], count: number, random: () => number): Control[] {
  const usable = queries.filter((q) => (pools.get(q.id)?.length ?? 0) > 0);
  const order = shuffled(usable, random);
  const controls: Control[] = [];
  const add = (kind: ControlKind, choose: (q: QualityQuery, pool: PoolEntry[]) => PoolEntry | undefined) => {
    let made = 0;
    for (const query of order) {
      if (made >= count) break;
      const pool = pools.get(query.id)!;
      const entry = choose(query, pool);
      if (entry && unrelated(query, pool, entry.doc)) {
        controls.push({ queryId: query.id, kind, entry: { ...entry, queryId: query.id, seenBy: {} } });
        made++;
      }
    }
  };
  if (randomDocs.length > 0) add("random", () => pick(randomDocs, random));
  add("other-query", (query) => {
    const other = pick(usable, random);
    return other.group === query.group ? undefined : pools.get(other.id)![0];
  });
  return controls;
}

/** Hides `control` among up to `fillers` real entries of its query's pool, at a random position. */
export function controlBatch(control: Control, pool: readonly PoolEntry[], fillers: number, random: () => number): ControlBatch {
  const real = shuffled(pool, random).slice(0, fillers);
  const at = Math.floor(random() * (real.length + 1));
  const entries = [...real.slice(0, at), control.entry, ...real.slice(at)];
  return { control, entries, at };
}

export interface ControlSummary {
  controls: number;
  /** Controls graded relevant (grade 2 or more), as a share. */
  falsePositiveRate: number | null;
  byGrade: number[];
}

export function summarizeControls(grades: readonly ControlGrade[], kind?: ControlKind): ControlSummary {
  const kept = grades.filter((g) => !kind || g.kind === kind);
  const byGrade = [0, 0, 0, 0];
  for (const g of kept) byGrade[g.grade]!++;
  const relevant = byGrade.slice(RELEVANT_GRADE).reduce((a, b) => a + b, 0);
  return { controls: kept.length, falsePositiveRate: kept.length === 0 ? null : relevant / kept.length, byGrade };
}
