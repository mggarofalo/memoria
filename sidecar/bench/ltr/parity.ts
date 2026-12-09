/**
 * Computes the learned ranker's features and scores for recorded candidates (bench/ltr/extract.ts output),
 * so they can be compared with the training code's. Prints JSONL: { queryId, rows, scores, docs }.
 *
 *   node bench/ltr/parity.ts --cands cands.jsonl --queries queries.jsonl > ts-features.jsonl
 */
import { parseArgs } from "node:util";
import { featureRows, type RankCandidate } from "../../src/ranker/features.ts";
import type { Feedback } from "../../src/ranker/feedback.ts";
import { bundledModel, scoreRows } from "../../src/ranker/model.ts";
import { readJsonl } from "./io.ts";

interface Contribution { source: string; rank: number; backendScore: number }
interface Recorded {
  doc: string; title: string; rrfRank: number; body: string; bestChunk: string; bestChunkPos: number;
  explain?: { rrf?: { totalScore: number; topRankBonus: number; contributions: Contribution[] } };
  chunks: { pos: number; sim: number }[];
  feedback: Feedback;
}

function fromRecorded(c: Recorded): RankCandidate {
  const rrf = c.explain?.rrf ?? { totalScore: 0, topRankBonus: 0, contributions: [] };
  const fts = rrf.contributions.find((x) => x.source === "fts");
  const vec = rrf.contributions.find((x) => x.source === "vec");
  return {
    displayPath: c.doc, title: c.title, body: c.body, bestChunk: c.bestChunk, bestChunkPos: c.bestChunkPos,
    rrfRank: c.rrfRank, rrfTotal: rrf.totalScore, topBonus: rrf.topRankBonus,
    ...(fts ? { fts: { rank: fts.rank, score: fts.backendScore } } : {}),
    ...(vec ? { vec: { rank: vec.rank, score: vec.backendScore } } : {}),
    chunks: c.chunks,
    feedback: c.feedback,
  };
}

const { values } = parseArgs({ options: { cands: { type: "string" }, queries: { type: "string" } } });
const queries = new Map(readJsonl<{ id: string; query: string; intent?: string }>(values.queries!).map((q) => [q.id, q]));
for (const rec of readJsonl<{ queryId: string; cands: Recorded[] }>(values.cands!)) {
  const q = queries.get(rec.queryId)!;
  const rows = featureRows(q.query, q.intent, rec.cands.map(fromRecorded));
  process.stdout.write(`${JSON.stringify({ queryId: rec.queryId, rows, scores: scoreRows(bundledModel(), rows), docs: rec.cands.map((c) => c.doc) })}\n`);
}
