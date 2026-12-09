# Relevance benchmark

Tells whether a change to search lowers result quality. `bench/parity.ts` checks that two ways of running the same models agree. This benchmark checks something else: whether the results are *good*, judged against a fixed query set.

Only code lives here. The query set, the recorded runs and the judgments hold transcript text, so keep them outside the repository.

## The pieces

| File | What it does |
|---|---|
| `types.ts` | The shapes of queries, runs and judgments. |
| `metrics.ts` | nDCG@10 with gain 2^g − 1, MRR@10, Recall@10 and Recall@40. MRR and recall count a grade of 2 or more as relevant. An unjudged document counts as 0, and `judged@10` says how often that happened. |
| `gate.ts` | The relevance gate, described below. |
| `kappa.ts` | Cohen's kappa, unweighted, linear or quadratic, for agreement between two judges. |
| `split.ts` | Dev/test assignment from a hash of each query's group: 60% dev, 40% test. Near-duplicate queries share a group, so they land on the same side. |
| `pool.ts` | Pools each configuration's top 20 per query. It also handles leakage: a mined query is never judged against the session that issued it. |
| `configs.ts` | The pooled configurations: `default` (unexpanded and reranked, what the API sends for a plain query), `no-rerank`, `bm25-only`, `vector-only`, and `candidates-100` (reranked, with 100 candidates). |
| `judge.ts`, `judging.ts` | Judge prompts, grade parsing, batching, retries, and a sample spread over grades for the second judge. |
| `report.ts` | Per-query scores, summaries, and the Markdown tables. |
| `run-configs.ts` | CLI. Runs configurations over a query set on a real index through a worker. |
| `judge-cli.ts` | CLI. Grades pools with `claude -p`. It uses no tools, no MCP servers and no settings, and saves no session, so the judge's own transcripts never land in the corpus. |
| `score-cli.ts` | CLI. Prints the metric table, the gate rows and the judges' agreement. |

## The gate

A candidate passes against a baseline when both of these hold over the queries both runs answered:

1. **No real loss.** The lower end of a 95% paired-bootstrap interval on mean ΔnDCG@10 is −0.01 or higher. The bootstrap uses 10,000 resamples with a fixed seed.
2. **Losses don't outnumber gains.** Queries that dropped by more than 0.05 nDCG@10 are no more numerous than queries that gained by more than 0.05.

Both thresholds are parameters (`GateOptions`). Read the gate on the **test** split, and tune on dev.

## Running it

```bash
# Use a copy of the index: QMD writes its rerank cache into it.
MEMORIA_QMD_WORKER_URL=http://127.0.0.1:8383 MEMORIA_QMD_WORKER_TOKEN=... \
MEMORIA_QMD_EMBED_DIMENSIONS=1024 QMD_EMBED_MODEL=... QMD_RERANK_MODEL=... \
  node --max-old-space-size=6144 bench/quality/run-configs.ts \
    --db /copy/index.sqlite --queries queries.jsonl --out-dir runs/ --configs default --split dev

node bench/quality/judge-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl --split dev
node bench/quality/judge-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl --judge second --model sonnet --sample 100
node bench/quality/score-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl
```

`QMD_EMBED_MODEL` and `QMD_RERANK_MODEL` must name the same files the index was built with. If they don't, the worker's answers are refused as a model mismatch.

To test a change, run it as a new configuration into the same `runs/` directory. Judge whatever it surfaced that the pool did not already hold, then score it against `default`. A change that brings up many unjudged documents shows a low `judged@10`. Judge those documents before trusting its numbers.

## Query file

One JSON object per line:

```json
{"id": "real-000", "kind": "real", "query": "...", "intent": "...", "group": "...", "split": "dev", "excludeSessions": ["<session id>"]}
{"id": "ki-codex-001", "kind": "known-item", "query": "...", "group": "ki-codex-001", "split": "test", "target": "codex-sessions/<path>"}
```

`kind` is one of:

- `real`: mined from past searches in the transcripts.
- `bench`: from `bench/queries.json`.
- `known-item`: written by an LLM from a sampled passage, to find that passage again.
