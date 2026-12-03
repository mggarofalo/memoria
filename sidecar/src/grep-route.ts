import type { FastifyInstance } from "fastify";
import type { AppContext } from "./app.ts";
import { HttpError } from "./errors.ts";
import { GREP_BATCH_BYTES, GREP_BATCH_PATHS, GREP_HASH_BYTES, runGrep } from "./grep.ts";
import { selectTargets } from "./grep-select.ts";
import { checkedFilters, type SearchFilters } from "./metadata.ts";
import { globViolation, MAX_GLOBS_PER_REQUEST } from "./multi-get.ts";
import { MAX_COLUMNS } from "./ripgrep.ts";
import { Busy } from "./search-gate.ts";
import { errorResponses, filtersSchema } from "./schemas.ts";

export class GrepBusy extends Busy {
  constructor() {
    super("grep_busy", "Too many greps are running. Try again shortly.");
  }
}

export const MAX_PATTERN_LENGTH = 1024;
export const MAX_CONTEXT = 3;
const DEFAULT_MAX_MATCHES = 100;
const DEFAULT_MAX_PER_DOCUMENT = 10;

interface GrepBody {
  pattern: string;
  fixed: boolean;
  ignoreCase: boolean;
  word: boolean;
  collections?: string[];
  allCollections?: boolean;
  paths?: string[];
  filters?: SearchFilters;
  context: number;
  filesOnly: boolean;
  maxMatches: number;
  maxPerDocument: number;
}

const matchSchema = {
  type: "object",
  required: ["file", "collection", "path", "docid", "line", "text", "before", "after", "stale"],
  properties: {
    file: { type: "string", description: "`collection/path`. `GET /docs/{file}:{line}` reads around the match." },
    collection: { type: "string" },
    path: { type: "string" },
    docid: { type: "string" },
    line: { type: "integer", description: "1-based, as `get` counts lines." },
    text: { type: "string", description: `The matching line. One longer than ${MAX_COLUMNS} bytes is cut short and ends in rg's "[... omitted end of long line]".` },
    before: { type: "array", items: { type: "string" }, description: "Context lines just before the match, in order." },
    after: { type: "array", items: { type: "string" }, description: "Context lines just after the match, in order." },
    stale: {
      type: "boolean",
      description: "True when the file differs from what the index holds, or was not checked: it changed after the last scan, so `get` may not show this line yet.",
    },
  },
} as const;

/** Collections named, or every one asked for in so many words: never an empty list read as everything. */
async function grepCollections(ctx: AppContext, body: GrepBody): Promise<string[]> {
  const named = body.collections ?? [];
  if ((named.length > 0) === (body.allCollections === true)) {
    throw new HttpError(400, "validation", "Provide either a non-empty `collections` or `allCollections: true`");
  }
  const known = (await ctx.backend.listCollections()).map((c) => c.name);
  if (body.allCollections) return known;
  const unknown = named.filter((c) => !known.includes(c));
  if (unknown.length > 0) throw new HttpError(400, "unknown_collection", `Unknown collection(s): ${unknown.join(", ")}`);
  return [...new Set(named)];
}

function checkedGlobs(globs: readonly string[] | undefined): string[] {
  for (const glob of globs ?? []) {
    const violation = globViolation(glob);
    if (violation) throw new HttpError(400, "validation", `Invalid path glob: ${violation}`);
  }
  return [...(globs ?? [])];
}

export async function registerGrepRoute(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { config } = ctx;
  app.post<{ Body: GrepBody }>(
    "/grep",
    {
      schema: {
        tags: ["search"],
        summary: "Grep the corpus",
        description:
          "Run ripgrep over the documents the index holds in the given collections, narrowed by path globs and frontmatter " +
          "filters, newest first. Finds exact text and regular expressions, which hybrid search cannot. The regex engine never " +
          "backtracks, so backreferences and look-around are refused. A run stops at `maxMatches`, at the response budget or at " +
          "the deadline, and answers with what it found so far, `truncated` and the reason. 501 when rg is not installed.",
        body: {
          type: "object",
          additionalProperties: false,
          required: ["pattern"],
          properties: {
            pattern: { type: "string", minLength: 1, maxLength: MAX_PATTERN_LENGTH, pattern: "^[^\\u0000\\n\\r]+$", description: "A regular expression, or a literal with `fixed`. No NUL or line break." },
            fixed: { type: "boolean", default: false, description: "Match `pattern` as a literal string." },
            ignoreCase: { type: "boolean", default: false },
            word: { type: "boolean", default: false, description: "Match whole words only." },
            collections: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 50, description: "Search only these. Give this or `allCollections`." },
            allCollections: { type: "boolean", description: "Search every collection. Must be said in so many words: a missing list never means all." },
            paths: {
              type: "array",
              items: { type: "string", minLength: 1 },
              maxItems: MAX_GLOBS_PER_REQUEST,
              description: "Globs over `collection/path` or `path`; a document matching any is searched. The multi-get grammar: `*`, `?` and whole-segment `**`.",
            },
            filters: filtersSchema,
            context: { type: "integer", minimum: 0, maximum: MAX_CONTEXT, default: 0, description: "Lines of context on each side of a match." },
            filesOnly: { type: "boolean", default: false, description: "One match per document, its first, without context: which documents match." },
            maxMatches: { type: "integer", minimum: 1, maximum: config.grepMaxMatches, default: Math.min(DEFAULT_MAX_MATCHES, config.grepMaxMatches) },
            maxPerDocument: { type: "integer", minimum: 1, maximum: config.grepMaxPerDocument, default: Math.min(DEFAULT_MAX_PER_DOCUMENT, config.grepMaxPerDocument) },
          },
        },
        response: {
          200: {
            type: "object",
            required: ["matches", "documentsSearched", "documentsMatched", "documentsSkipped", "truncated", "truncatedReason", "tookMs"],
            properties: {
              matches: { type: "array", items: matchSchema, description: "Newest document first; in line order within one." },
              documentsSearched: { type: "integer", description: "Documents handed to rg before the run stopped." },
              documentsMatched: { type: "integer" },
              documentsSkipped: { type: "integer", description: "Documents not searched because the file is larger than the sidecar searches." },
              truncated: { type: "boolean", description: "The run stopped early, so there may be more matches." },
              truncatedReason: { type: "string", nullable: true, enum: ["max_matches", "bytes", "timeout", null], description: "Null unless `truncated`." },
              tookMs: { type: "integer" },
            },
          },
          ...errorResponses,
          501: { $ref: "Error#", description: "rg is not installed in this sidecar: `grep_unavailable`." },
          503: { $ref: "Error#", description: "Too many greps are running. Retry after `Retry-After` seconds." },
        },
      },
    },
    async (request, reply) => {
      if (ctx.grep.status.version === null) throw new HttpError(501, "grep_unavailable", "Grep is not available: this sidecar has no usable rg.");
      const body = request.body;
      const collections = await grepCollections(ctx, body);
      const selection = { collections, globs: checkedGlobs(body.paths), filters: checkedFilters(body.filters) };
      const gone = new AbortController();
      reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) gone.abort();
      });
      const result = await ctx.grep.gate.run(async () => {
        const targets = await selectTargets(ctx.backend, ctx.metadata, selection);
        return runGrep(ctx.grep.rg, targets, body, {
          deadlineMs: config.grepDeadlineMs,
          maxResponseBytes: config.grepMaxResponseBytes,
          maxFileBytes: config.grepMaxFileBytes,
          batchPaths: GREP_BATCH_PATHS,
          batchBytes: GREP_BATCH_BYTES,
          hashBytes: GREP_HASH_BYTES,
        }, gone.signal);
      });
      // Counts only: the pattern and what it matched may be sensitive.
      request.log.info({ collections: collections.length, documentsSearched: result.documentsSearched, matches: result.matches.length, truncatedReason: result.truncatedReason, tookMs: result.tookMs }, "grep");
      return result;
    },
  );
}
