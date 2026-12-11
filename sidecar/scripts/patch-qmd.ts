/**
 * Fixes scans in the QMD SDK that let one large document freeze or kill the
 * process. They sit inside functions the SDK calls directly, so no wrapper can reach
 * them. Those results do not change: test/hardening.test.ts holds the patched code to the
 * original's output. Drop this when the SDK has the fixes.
 *
 * Also carries the reranker blend fix from upstream tobi/qmd#1032, which does change
 * results, on purpose: test/rerank-blend.test.ts. And it stops the config sync deleting
 * collection records a config does not name, which a missing config did to all of them
 * (upstream tobi/qmd#1048): test/integration-collections.test.ts.
 *
 * And it makes in-process embedding evaluate each chunk whole, as a llama-server worker does,
 * with a fingerprint of its own so vectors made the stock way are embedded again rather than
 * mixed in (upstream tobi/qmd#993). That one also edits dist/llm.js.
 *
 * And it takes work off a search's path without changing its answer: keyword search awaited,
 * so the sidecar can answer it on threads of its own (src/fts-pool.ts), and its collection
 * filter run from the matches rather than every document; the query's embedding and vector
 * search started alongside keyword search; and an unreranked search chunking only what it
 * returns. test/hardening.test.ts holds the keyword rows and the chunks to the originals.
 *
 * A plain script rather than patch-package, which would add a dozen runtime dependencies
 * to run one replacement. It stops the install if the SDK's text has moved, so a version
 * bump cannot silently lose the fixes. Running it twice changes nothing. The sidecar also
 * checks the functions themselves at start: see src/sdk-check.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const BINARY_SEARCH = `
// Index of the first item whose key is at least \`target\`, in a sorted list.
function firstAtLeast(items, target, keyOf) {
    let low = 0;
    let high = items.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (keyOf(items[middle]) < target)
            low = middle + 1;
        else
            high = middle;
    }
    return low;
}
// A turn for other requests, between steps that read whole documents.
const letOthersRun = () => new Promise((resolve) => setImmediate(resolve));
`;

// The stretch before the blend, the same in hybridQuery and structuredSearch.
const BEFORE_BLEND = `    const candidateMap = new Map(candidates.map(c => [c.file, {
            displayPath: c.displayPath, title: c.title, body: c.body,
        }]));
    const rrfRankMap = new Map(candidates.map((c, i) => [c.file, i + 1]));
    const blended = reranked.map(r => {
        const rrfRank = rrfRankMap.get(r.file) || candidateLimit;
        let rrfWeight;
        if (rrfRank <= 3)
            rrfWeight = 0.75;
        else if (rrfRank <= 10)
            rrfWeight = 0.60;
        else
            rrfWeight = 0.40;
        const rrfScore = 1 / rrfRank;
`;
const STOCK_BLEND = `        const blendedScore = rrfWeight * rrfScore + (1 - rrfWeight) * r.score;`;
const FIXED_BLEND = `        const blendedScore = r.score;`;
const STOCK_SORT = `    }).sort((a, b) => b.score - a.score);`;
const FIXED_SORT = `    }).sort((a, b) => b.score - a.score || (rrfRankMap.get(a.file) ?? candidateLimit) - (rrfRankMap.get(b.file) ?? candidateLimit));`;
const BLEND_WHY = "The tiered blend is not monotonic in rank: at one reranker score, rank 11 outscores rank 3.";

// The replacement text is what tobi/qmd#1032 compiles to, comments included, so a release
// holding that change as it stands passes through untouched. Any other form of the fix
// matches neither side and stops the install.
const BLEND_EDITS = [
  {
    why: BLEND_WHY,
    from: `    // Step 7: Blend RRF position score with reranker score
    // Position-aware weights: top retrieval results get more protection from reranker disagreement
${BEFORE_BLEND}${STOCK_BLEND}`,
    to: `    // Step 7: Order by reranker score; RRF rank breaks ties.
    // The previous position-aware blend (tiered weight × 1/rank) was not monotonic in rank:
    // at equal reranker score, a candidate at RRF rank 11-40 outscored one at rank 3-10
    // (rank 3 → 0.75/3 + 0.25·s, rank 11 → 0.40/11 + 0.60·s), so strong reranker
    // judgments pushed mid-ranked hits below deep candidates.
${BEFORE_BLEND}${FIXED_BLEND}`,
  },
  {
    why: BLEND_WHY,
    from: `    // Step 6: Blend RRF position score with reranker score
${BEFORE_BLEND}${STOCK_BLEND}`,
    to: `    // Step 6: Blend RRF position score with reranker score
${BEFORE_BLEND}${FIXED_BLEND}`,
  },
  {
    why: "Equal reranker scores must keep their rank-fusion order.",
    from: `${STOCK_SORT}
    // Step 8: Dedup by file (safety net`,
    to: `${FIXED_SORT}
    // Step 8: Dedup by file (safety net`,
  },
  {
    why: "The same, in structured search.",
    from: `${STOCK_SORT}
    // Step 7: Dedup by file`,
    to: `${FIXED_SORT}
    // Step 7: Dedup by file`,
  },
];

// Every qmd CLI command, and createStore with a config, first copies the config into the
// index. A missing file reads as an empty config, so stock QMD then deletes every collection
// record, and the global context, while their documents stay (upstream tobi/qmd#1048). In the
// image the config directory is always empty, because nothing writes a config there.
const CONFIG_SYNC_EDIT = {
  why: "A missing or partial config deletes the index's collection records.",
  from: `    // Delete collections not in config
    const dbCollections = db.prepare(\`SELECT name FROM store_collections\`).all();
    for (const row of dbCollections) {
        if (!configNames.has(row.name)) {
            db.prepare(\`DELETE FROM store_collections WHERE name = ?\`).run(row.name);
        }
    }
    // Sync global context
    if (config.global_context !== undefined) {
        setStoreGlobalContext(db, config.global_context);
    }
    else {
        setStoreGlobalContext(db, undefined);
    }`,
  to: `    // Memoria: a collection the config does not name keeps its record. A missing config reads
    // as naming nothing, so stock QMD deleted them all here. \`qmd collection remove\` still
    // removes a collection. A config that names collections and no global context clears it,
    // which is how \`qmd context rm /\` works; one naming no collection, as a missing file
    // reads, leaves it.
    if (config.global_context !== undefined) {
        setStoreGlobalContext(db, config.global_context);
    }
    else if (configNames.size > 0) {
        setStoreGlobalContext(db, undefined);
    }`,
};

/** Keyword search awaited, so the store's `searchFTS` may answer later (src/fts-pool.ts). Awaiting a plain array changes nothing. */
function awaitingFts(line: string): string {
  return line.replace("= store.searchFTS(", "= await store.searchFTS(");
}

// Collection-filtered keyword search, as QMD 2.8.3 runs it: once per collection, the best
// 200 matches overall, then each joined to its document. With no statistics SQLite drives that
// join from the documents, walking every document in the collection, and the match itself is
// run again for each collection. These rows are the same, in the same order: the shared best
// matches, those in the collection, by bm25 and then document id, which is the order the
// statement's sort left ties in; bodies for the kept rows only. test/hardening.test.ts holds
// it to the stock statement.
const FTS_ROWS = `
// Memoria: the best \`ftsLimit\` matches, once per search however many collections it covers.
function ftsMatches(db, ftsQuery, ftsLimit, shared) {
    const key = \`\${ftsLimit}\\n\${ftsQuery}\`;
    let matches = shared?.get(key);
    if (!matches) {
        matches = db.prepare(\`SELECT rowid, bm25(documents_fts, 1.5, 4.0, 1.0) as bm25_score FROM documents_fts WHERE documents_fts MATCH ? ORDER BY bm25_score ASC LIMIT \${ftsLimit}\`).all(ftsQuery);
        shared?.set(key, matches);
    }
    return matches;
}
// Memoria: the rows the collection-filtered statement gave, looked up from the matches.
function ftsRowsIn(db, ftsQuery, ftsLimit, collection, limit, shared) {
    const lookup = db.prepare(\`SELECT d.id, 'qmd://' || d.collection || '/' || d.path as filepath, d.collection || '/' || d.path as display_path, d.title, d.hash
    FROM documents d JOIN content ON content.hash = d.hash
    WHERE d.id = ? AND d.active = 1 AND d.collection = ?\`);
    const rows = [];
    for (const m of ftsMatches(db, ftsQuery, ftsLimit, shared)) {
        const row = lookup.get(m.rowid, collection);
        if (row)
            rows.push({ ...row, bm25_score: m.bm25_score });
    }
    rows.sort((a, b) => a.bm25_score - b.bm25_score || a.id - b.id);
    // A write between these reads can drop a row's content (src/fts-pool.ts reads on threads of
    // its own while the main thread writes): that row is left out, as one statement would have.
    const bodyOf = db.prepare(\`SELECT doc FROM content WHERE hash = ?\`);
    const kept = [];
    for (const row of rows) {
        if (kept.length >= limit)
            break;
        const body = bodyOf.get(row.hash)?.doc;
        if (body !== undefined)
            kept.push({ ...row, body });
    }
    return kept;
}
`;

const FTS_EDITS = [
  {
    why: "Keyword search walked every document of each collection, and ran its match once per collection.",
    from: `export function searchFTS(db, query, limit = 20, collectionName) {
    const names = scopedCollectionNames(collectionName);
    // Search each requested collection before merging/truncating so a large
    // unrelated collection cannot occupy global top-k and starve the rest (#775).
    if (names && names.length > 1) {
        return mergeSearchResultsByScore(names.map(name => searchFTS(db, query, limit, name)), limit);
    }`,
    to: `${FTS_ROWS}export function searchFTS(db, query, limit = 20, collectionName, sharedMatches) {
    const names = scopedCollectionNames(collectionName);
    // Search each requested collection before merging/truncating so a large
    // unrelated collection cannot occupy global top-k and starve the rest (#775).
    if (names && names.length > 1) {
        const shared = new Map();
        return mergeSearchResultsByScore(names.map(name => searchFTS(db, query, limit, name, shared)), limit);
    }`,
  },
  {
    why: "The same.",
    from: `    sql += \` ORDER BY fm.bm25_score ASC LIMIT ?\`;
    params.push(limit);
    const rows = db.prepare(sql).all(...params);`,
    to: `    sql += \` ORDER BY fm.bm25_score ASC LIMIT ?\`;
    params.push(limit);
    const rows = collectionFilter
        ? ftsRowsIn(db, ftsQuery, ftsLimit, String(collectionFilter), limit, sharedMatches)
        : db.prepare(sql).all(...params);`,
  },
];

// Two helpers, put before hybridQuery.
//
// The original query's embedding and vector search depend on nothing keyword search finds, so
// when the sidecar has withheld expansion from the search (store.expansionWithheld, from
// withholdExpansion in src/store.ts), and the batch to embed is therefore the query alone,
// hybridQuery starts them alongside keyword search: the same request, the same search, sooner.
// A search that may expand embeds as before, after keyword search, so it makes no extra call.
//
// And the candidates an unreranked search returns, so that only they are chunked
// (UNRERANKED_CHUNK_EDITS).
const HYBRID_HELPERS = `
// Memoria: the original query's embedding, and its vector search, started before keyword search.
function startOriginalVectorSearch(store, query, collection) {
    const llm = getLlm(store);
    const embedModel = llm.embedModelName;
    const embedded = llm.embedBatch([formatQueryForEmbedding(query, embedModel)]);
    const searched = embedded.then((embeddings) => {
        const embedding = embeddings[0]?.embedding;
        return embedding ? store.searchVec(query, embedModel, 20, collection, undefined, embedding) : [];
    });
    // Awaited where the search would have made these calls, or not at all.
    embedded.catch(() => { });
    searched.catch(() => { });
    return { embedded, searched };
}
// Memoria: the candidates an unreranked search returns, as its filters below pick them: the first
// of each file, while the score of its rank reaches minScore, up to limit.
function returnedUnreranked(candidates, minScore, limit) {
    const seen = new Set();
    return candidates.filter((cand, i) => {
        if (seen.has(cand.file))
            return false;
        seen.add(cand.file);
        return 1 / (i + 1) >= minScore;
    }).slice(0, limit);
}
`;

const ORIGINAL_VECTOR_SEARCH = "            const vecResults = await store.searchVec(vecQueries[i].text, embedModel, 20, collection, undefined, embedding);";

/** hybridQuery's vector search of the original query, answered by the one started early when that is the whole batch. */
function awaitingEarly(line: string): string {
  return line === ORIGINAL_VECTOR_SEARCH
    ? "            const vecResults = early && vecQueries.length === 1 ? await early.searched : await store.searchVec(vecQueries[i].text, embedModel, 20, collection, undefined, embedding);"
    : line;
}

const EARLY_EDITS = [
  {
    why: "Keyword search, then the query's embedding, then its vector search, one after another though none needs another's answer.",
    from: `export async function hybridQuery(store, query, options) {`,
    to: `${HYBRID_HELPERS}export async function hybridQuery(store, query, options) {`,
  },
  {
    why: "The same.",
    from: `        const embeddings = await llm.embedBatch(textsToEmbed);
        hooks?.onEmbedDone?.(Date.now() - embedStart);
        // Run sqlite-vec lookups with pre-computed embeddings`,
    to: `        const embeddings = early && vecQueries.length === 1 ? await early.embedded : await llm.embedBatch(textsToEmbed);
        hooks?.onEmbedDone?.(Date.now() - embedStart);
        // Run sqlite-vec lookups with pre-computed embeddings`,
  },
];

// An unreranked hybridQuery chunks every candidate, 40 by default, to pick each one's best
// chunk, and then returns 10. Only the returned ones' chunks are read, so only they are chunked.
const UNRERANKED_CHUNK_EDITS = [
  {
    why: "An unreranked search chunked every candidate, then returned a quarter of them.",
    from: `    const chunkStrategy = options?.chunkStrategy;
    for (const cand of candidates) {`,
    to: `    const chunkStrategy = options?.chunkStrategy;
    for (const cand of skipRerank ? returnedUnreranked(candidates, minScore, limit) : candidates) {`,
  },
];

const EDITS = [
  ...BLEND_EDITS,
  ...FTS_EDITS,
  ...EARLY_EDITS,
  ...UNRERANKED_CHUNK_EDITS,
  CONFIG_SYNC_EDIT,
  {
    why: "A linear search of every fence, for every break point: fences are sorted and do not overlap.",
    from: `export function isInsideCodeFence(pos, fences) {
    return fences.some(f => pos > f.start && pos < f.end);
}`,
    to: `${BINARY_SEARCH}export function isInsideCodeFence(pos, fences) {
    const after = firstAtLeast(fences, pos, (f) => f.start);
    const f = fences[after - 1];
    return f !== undefined && pos > f.start && pos < f.end;
}`,
  },
  {
    why: "A walk from the start of the document for every chunk: break points are sorted.",
    from: `    for (const bp of breakPoints) {
        if (bp.pos < windowStart)
            continue;
        if (bp.pos > targetCharPos)
            break; // sorted, so we can stop`,
    to: `    for (let i = firstAtLeast(breakPoints, windowStart, (b) => b.pos); i < breakPoints.length; i++) {
        const bp = breakPoints[i];
        if (bp.pos > targetCharPos)
            break; // sorted, so we can stop`,
  },
  {
    why: "The whole body once per matching chunk, though only one row per file is kept.",
    from: `      d.title,
      content.doc as body
    FROM content_vectors cv
    JOIN documents d ON d.hash = cv.hash AND d.active = 1
    JOIN content ON content.hash = d.hash
    WHERE cv.hash || '_' || cv.seq IN (\${placeholders})`,
    to: `      d.title
    FROM content_vectors cv
    JOIN documents d ON d.hash = cv.hash AND d.active = 1
    JOIN content ON content.hash = d.hash
    WHERE cv.hash || '_' || cv.seq IN (\${placeholders})`,
  },
  {
    why: "The body is read here instead, once per file that survived, and only for those.",
    from: `    return Array.from(seen.values())
        .sort((a, b) => a.bestDist - b.bestDist)
        .slice(0, limit)
        .map(({ row, bestDist }) => {
        const collectionName = row.filepath.split('//')[1]?.split('/')[0] || "";`,
    to: `    const bodyOf = db.prepare(\`SELECT doc FROM content WHERE hash = ?\`);
    return Array.from(seen.values())
        .sort((a, b) => a.bestDist - b.bestDist)
        .slice(0, limit)
        .map(({ row, bestDist }) => {
        row.body = bodyOf.get(row.hash)?.doc ?? "";
        const collectionName = row.filepath.split('//')[1]?.split('/')[0] || "";`,
  },
  {
    why: "Every candidate chunked with no turn for anything else, so one search shuts out every other request.",
    from: `        const chunks = await chunkDocumentAsync(cand.body, undefined, undefined, undefined, cand.file, chunkStrategy);`,
    to: `        await letOthersRun();
        const chunks = await chunkDocumentAsync(cand.body, undefined, undefined, undefined, cand.file, chunkStrategy);`,
  },
  {
    why: "The same, in structured search.",
    from: `        const chunks = await chunkDocumentAsync(cand.body, undefined, undefined, undefined, cand.file, ssChunkStrategy);`,
    to: `        await letOthersRun();
        const chunks = await chunkDocumentAsync(cand.body, undefined, undefined, undefined, cand.file, ssChunkStrategy);`,
  },
  ...[
    "            const ftsResults = store.searchFTS(q.query, 20, collection);",
    ORIGINAL_VECTOR_SEARCH,
    "                const ftsResults = store.searchFTS(search.query, 20, coll);",
    "                    const vecResults = await store.searchVec(vecSearches[i].query, embedModel, 20, coll, undefined, embedding);",
  ].map((line) => ({
    why: "Each sub-query reads up to 20 whole bodies, with no turn for anything else.",
    from: line,
    to: `await letOthersRun();\n${awaitingEarly(awaitingFts(line))}`,
  })),
  {
    why: "Keyword search held the main thread; awaited, the sidecar can answer it on a thread of its own (src/fts-pool.ts).",
    from: `    const initialFts = store.searchFTS(query, 20, collection);`,
    to: `    const early = hasVectors && store.expansionWithheld?.() ? startOriginalVectorSearch(store, query, collection) : undefined;
    const initialFts = await store.searchFTS(query, 20, collection);`,
  },
  {
    why: "A Map holds about 16.7 million entries, so a large enough document of blank lines threw, failing every search and embed job that reached it.",
    from: `    const seen = new Map(); // pos -> best break point at that pos
    for (const [pattern, score, type] of BREAK_PATTERNS) {
        for (const match of text.matchAll(pattern)) {
            const pos = match.index;
            const existing = seen.get(pos);`,
    to: `    const seen = new Map(); // pos -> best break point at that pos
    // More than any document within the 2 MiB ingest cap can have, so those chunk as before.
    // Past it, a document is cut at the plain chunk size.
    const MAX_BREAK_POINTS = 2_200_000;
    for (const [pattern, score, type] of BREAK_PATTERNS) {
        for (const match of text.matchAll(pattern)) {
            const pos = match.index;
            const existing = seen.get(pos);
            if (!existing && seen.size >= MAX_BREAK_POINTS)
                break;`,
  },
  // Goes with WHOLE_CHUNK_EDIT in llm.js: the two are applied together or not at all.
  {
    why: "Vectors of a whole chunk and of its last 512 tokens carried one fingerprint, so an index could mix them unseen.",
    from: `        \`chunk_overlap_tokens:\${CHUNK_OVERLAP_TOKENS}\`,
    ].join("\\n");`,
    to: `        \`chunk_overlap_tokens:\${CHUNK_OVERLAP_TOKENS}\`,
        // Memoria: each chunk is evaluated whole, in-process as on a llama-server worker. Stock
        // QMD's in-process vectors cover a chunk's last 512 tokens (upstream tobi/qmd#993), so
        // its vectors read as pending here and are embedded again.
        "embed_batch:whole_chunk",
    ].join("\\n");`,
  },
];

/**
 * node-llama-cpp's embedding context evaluates 512 tokens at a time unless told otherwise, and
 * its pooled output is the last batch's alone. llama-server evaluates the chunk whole, or
 * refuses it. Measured on 47 chunks of 513 to 1,118 tokens, against a worker: stock in-process
 * vectors had a mean cosine of 0.73 and a lowest of 0.14; with this, 0.9996 or better, as short
 * text always had.
 */
const WHOLE_CHUNK_EDIT = {
  why: "An embedding of more than 512 tokens covered only its last 512.",
  from: `                    this.embedContexts.push(await model.createEmbeddingContext({
                        contextSize: LlamaCpp.EMBED_CONTEXT_SIZE,
`,
  to: `                    this.embedContexts.push(await model.createEmbeddingContext({
                        contextSize: LlamaCpp.EMBED_CONTEXT_SIZE,
                        // Memoria: the whole chunk in one batch, as llama-server evaluates it.
                        batchSize: LlamaCpp.EMBED_CONTEXT_SIZE,
`,
};

function applied(source: string, edits: ReadonlyArray<{ from: string; to: string; why: string }>): string {
  // Git on Windows or a package tool may have changed the line endings.
  let out = source.replace(/\r\n/g, "\n");
  for (const { from, to, why } of edits) {
    if (out.includes(to)) continue;
    if (out.split(from).length !== 2) throw new Error(`The QMD SDK has changed, so this fix cannot be applied: ${why} Review sidecar/scripts/patch-qmd.ts.`);
    out = out.replace(from, () => to);
  }
  return out;
}

export function patchedStore(source: string): string {
  return applied(source, EDITS);
}

export function patchedLlm(source: string): string {
  return applied(source, [WHOLE_CHUNK_EDIT]);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = new URL("../node_modules/@tobilu/qmd/dist/store.js", import.meta.url);
  const llm = new URL("../node_modules/@tobilu/qmd/dist/llm.js", import.meta.url);
  // Both are worked out before either is written, so a failure leaves neither file changed.
  const storeText = patchedStore(readFileSync(store, "utf8"));
  const llmText = patchedLlm(readFileSync(llm, "utf8"));
  writeFileSync(llm, llmText);
  writeFileSync(store, storeText);
}
