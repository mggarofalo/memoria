# Relevance benchmark

Tells whether a change to search lowers result quality. `bench/parity.ts` checks that two ways of running the same models agree. This benchmark checks something else: whether the results are *good*, judged against a fixed query set.

Only code lives here. The query set, the recorded runs and the judgments hold transcript text, so keep them outside the repository.

## The pieces

| File | What it does |
|---|---|
| `types.ts` | The shapes of queries, runs and judgments. |
| `metrics.ts` | nDCG@10 with gain 2^g − 1, MRR@10, Recall@10 and Recall@40. MRR and recall count a grade of 2 or more as relevant. An unjudged document counts as 0, and `judged@10` says how often that happened. |
| `gate.ts` | The relevance gate, described below. |
| `known.ts` | The judge-free test. A known-item query's source document, and any document the issuing session opened after a mined search, count as right answers that no judge graded. It also measures the judge: the share of known source documents it graded 2 or more. |
| `controls.ts` | The judge's false-positive check. It plants an unrelated document (a random one, or another query's top hit) among a query's real results, and the judge grades the batch blind. The planted documents graded relevant give the false-positive rate. The real results, graded a second time, show how repeatable the judge is. |
| `kappa.ts` | Cohen's kappa, unweighted, linear or quadratic, for agreement between two judges. |
| `split.ts` | Dev/test assignment from a hash of each query's group: 60% dev, 40% test. Near-duplicate queries share a group, so they land on the same side. |
| `pool.ts` | Pools each configuration's top 20 per query. It also handles leakage: a mined query is never judged against the session that issued it. |
| `configs.ts` | The pooled configurations: `default` (unexpanded and reranked, what the API sends for a plain query), `no-rerank`, `bm25-only`, `vector-only`, and `candidates-100` (reranked, with 100 candidates). |
| `judge.ts`, `judging.ts` | Judge prompts, grade parsing, batching, retries, and a sample spread over grades for the second judge. |
| `report.ts` | Per-query scores, summaries, and the Markdown tables. |
| `run-configs.ts` | CLI. Runs configurations over a query set on a real index through a worker. |
| `judge-cli.ts` | CLI. Grades pools through `claude-call.ts`, so the judge's own transcripts never land in the corpus. |
| `controls-cli.ts` | CLI. Runs the false-positive check and prints the rate and the retest agreement. |
| `claude-call.ts` | The judges' transport: `claude -p` with no tools, no MCP servers and no settings, and no saved session. |
| `score-cli.ts` | CLI. Prints the judged, known-item and behavioural tables with their gate rows, the judges' agreement, and how the judge graded the known source documents. |

## The gate

The same rule runs on two metrics:

- **nDCG@10 from the LLM grades**, over every query;
- **MRR@10 of the known documents**, over the known-item queries. No judge is involved, so this half can't be fooled by a judge that is wrong.

On each one, a candidate passes against a baseline when both of these hold over the queries both runs answered:

1. **No real loss.** The lower end of a 95% paired-bootstrap interval on the mean Δ is −0.01 or higher. The bootstrap uses 10,000 resamples with a fixed seed.
2. **Losses don't outnumber gains.** Queries that dropped by more than 0.05 are no more numerous than queries that gained by more than 0.05.

Both thresholds are parameters (`GateOptions`). Read the gate on the **test** split, and tune on dev.

Behavioural positives (documents a session opened right after a search) are scored the same way as known items when a query has them. They are few, so read them as a check, not a gate.

## Running it

```bash
# Use a copy of the index: QMD writes its rerank cache into it.
MEMORIA_QMD_WORKER_URL=http://127.0.0.1:8383 MEMORIA_QMD_WORKER_TOKEN=... \
MEMORIA_QMD_EMBED_DIMENSIONS=1024 QMD_EMBED_MODEL=... QMD_RERANK_MODEL=... \
  node --max-old-space-size=6144 bench/quality/run-configs.ts \
    --db /copy/index.sqlite --queries queries.jsonl --out-dir runs/ --configs default --split dev

node bench/quality/judge-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl --split dev
node bench/quality/judge-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl --judge second --model sonnet --sample 100
node bench/quality/controls-cli.ts --queries queries.jsonl --runs-dir runs/ --random-docs random.jsonl --judgments judgments.jsonl --out controls.jsonl
node bench/quality/score-cli.ts --queries queries.jsonl --runs-dir runs/ --judgments judgments.jsonl [--style paraphrase]
```

`QMD_EMBED_MODEL` and `QMD_RERANK_MODEL` must name the same files the index was built with. If they don't, the worker's answers are refused as a model mismatch.

To test a change, run it as a new configuration into the same `runs/` directory. Judge whatever it surfaced that the pool did not already hold, then score it against `default`. A change that brings up many unjudged documents shows a low `judged@10`. Judge those documents before trusting its numbers.

## Query file

One JSON object per line:

```json
{"id": "real-000", "kind": "real", "query": "...", "intent": "...", "group": "...", "split": "dev", "excludeSessions": ["<session id>"]}
{"id": "ki-codex-001", "kind": "known-item", "query": "...", "group": "ki-codex-001", "split": "test", "target": "codex-sessions/<path>"}
```

A known-item query may carry `"style"` (`keywords`, `question`, `recall` or `paraphrase`, the last written without the passage's words), which `score-cli --style` filters on.

A mined query may also carry `"positives": ["claude-sessions/<path>", ...]`: the documents its session opened right after the search.

`kind` is one of:

- `real`: mined from past searches in the transcripts.
- `bench`: from `bench/queries.json`.
- `known-item`: written by an LLM from a sampled passage, to find that passage again.
