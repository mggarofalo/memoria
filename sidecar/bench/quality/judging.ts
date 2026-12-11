import { batches, buildJudgePrompt, parseGrades, toJudgments, type JudgeStyle } from "./judge.ts";
import type { PoolEntry } from "./pool.ts";
import type { Judgment, QualityQuery } from "./types.ts";

/** Sends one prompt to a judge model and returns its text. */
export type JudgeCall = (prompt: string) => Promise<string>;

export interface JudgeRunOptions {
  style: JudgeStyle;
  call: JudgeCall;
  batchSize: number;
  /** Tries per batch before it is given up and reported. */
  attempts?: number;
  /** Called with each batch's judgments as soon as they are in, so they can be saved. */
  onJudged: (judgments: Judgment[]) => void;
  onError?: (queryId: string, message: string) => void;
}

async function judgeBatch(query: QualityQuery, entries: PoolEntry[], options: JudgeRunOptions): Promise<boolean> {
  const attempts = options.attempts ?? 3;
  let last = "";
  for (let i = 0; i < attempts; i++) {
    try {
      const grades = parseGrades(await options.call(buildJudgePrompt(query, entries, options.style)), entries.length);
      options.onJudged(toJudgments(query.id, entries, grades, options.style.name));
      return true;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
  }
  options.onError?.(query.id, last);
  return false;
}

/** Judges every entry of one query's pool, in batches. Returns how many batches failed. */
export async function judgeQuery(query: QualityQuery, entries: readonly PoolEntry[], options: JudgeRunOptions): Promise<number> {
  let failed = 0;
  for (const batch of batches(entries, options.batchSize)) {
    if (!(await judgeBatch(query, batch, options))) failed++;
  }
  return failed;
}

/** Pool entries this judge has not graded yet. */
export function unjudged(entries: readonly PoolEntry[], judgments: readonly Judgment[], judge: string): PoolEntry[] {
  const done = new Set(judgments.filter((j) => j.judge === judge).map((j) => `${j.queryId}\u0000${j.doc}`));
  return entries.filter((e) => !done.has(`${e.queryId}\u0000${e.doc}`));
}

/** Runs `work` over `items` with at most `limit` in flight. */
export async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
}

/**
 * A sample of the primary judge's judgments for a second judge to grade, spread evenly
 * over the grades so agreement is not measured almost entirely on easy zeros.
 */
export function stratifiedSample(judgments: readonly Judgment[], size: number, seedRandom: () => number): Judgment[] {
  const byGrade = new Map<number, Judgment[]>();
  for (const j of judgments) byGrade.set(j.grade, [...(byGrade.get(j.grade) ?? []), j]);
  const grades = [...byGrade.keys()].sort();
  const picked: Judgment[] = [];
  for (const [i, grade] of grades.entries()) {
    const pool = [...byGrade.get(grade)!];
    const want = Math.floor(size / grades.length) + (i < size % grades.length ? 1 : 0);
    for (let n = 0; n < want && pool.length > 0; n++) picked.push(pool.splice(Math.floor(seedRandom() * pool.length), 1)[0]!);
  }
  return picked;
}
