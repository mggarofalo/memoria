import type { Judgment } from "./types.ts";
import type { PoolEntry } from "./pool.ts";

/**
 * Prompts for an LLM relevance judge and the parsing of its answers. The judge sees the
 * query, its intent when there is one, and for each pooled document its title and the
 * passage search picked; never which configuration found it or at what rank.
 */

export const GRADE_SCALE = `3 = exactly what the searcher wanted: this passage answers the query or is the conversation they are looking for.
2 = clearly relevant: about the same specific problem, project or decision, and useful, but not the exact thing.
1 = related only by topic or shared keywords; the searcher would not want to open it.
0 = unrelated.`;

export interface JudgeQuery {
  id: string;
  query: string;
  intent?: string;
}

export interface JudgeStyle {
  /** Names the judge in the judgments it produces. */
  name: string;
  preamble: string;
}

/** The primary judge: a careful grader working from a four-point scale. */
export const PRIMARY_JUDGE: JudgeStyle = {
  name: "primary",
  preamble: `You are grading search results for a personal search engine over one person's past AI-assistant conversations (coding sessions, chats). For the query below, grade each numbered passage on this scale:

${GRADE_SCALE}

Judge the passage you are shown together with its title. Do not reward keyword overlap alone. Judge each passage independently of the others.`,
};

/** A deliberately different second judge, for estimating agreement: phrased as the searcher's own decision. */
export const SECOND_JUDGE: JudgeStyle = {
  name: "second",
  preamble: `Imagine you are the person who typed the search below into a tool that searches your own old conversations with AI assistants. For each result, decide how glad you would be to see it:
3 = this is it, the thing I was looking for.
2 = useful; it is about my actual question, though not the exact conversation.
1 = same general subject, but I would skip it.
0 = nothing to do with what I asked.`,
};

export const MAX_PASSAGE_CHARS = 2400;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)} …`;
}

export function buildJudgePrompt(query: JudgeQuery, entries: readonly PoolEntry[], style: JudgeStyle = PRIMARY_JUDGE, maxChars = MAX_PASSAGE_CHARS): string {
  const header = [style.preamble, "", `Query: ${query.query}`, ...(query.intent ? [`What the searcher meant: ${query.intent}`] : [])];
  const passages = entries.map((e, i) => `### Result ${i + 1}\nTitle: ${clip(e.title, 200)}\n${clip(e.chunk, maxChars)}`);
  const footer = `Answer with ONLY a JSON array of ${entries.length} integers, the grade for result 1, result 2, and so on, in order. Example for three results: [0, 3, 1]`;
  return [...header, "", ...passages, "", footer].join("\n");
}

/** Reads the judge's array of grades. Throws unless there is exactly one valid grade per entry. */
export function parseGrades(text: string, expected: number): number[] {
  const match = /\[[\s\d,]*\]/.exec(text);
  if (!match) throw new Error("The judge returned no array of grades");
  const grades = JSON.parse(match[0]) as unknown[];
  if (grades.length !== expected) throw new Error(`The judge returned ${grades.length} grades for ${expected} results`);
  for (const g of grades) {
    if (typeof g !== "number" || !Number.isInteger(g) || g < 0 || g > 3) throw new Error(`Bad grade: ${String(g)}`);
  }
  return grades as number[];
}

export function toJudgments(queryId: string, entries: readonly PoolEntry[], grades: readonly number[], judge: string): Judgment[] {
  return entries.map((e, i) => ({ queryId, doc: e.doc, grade: grades[i]!, judge }));
}

/** Splits a pool into batches small enough for one judge call. */
export function batches<T>(items: readonly T[], size: number): T[][] {
  if (size < 1) throw new Error("Batch size must be at least 1");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
