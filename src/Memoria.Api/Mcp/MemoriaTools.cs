using System.ComponentModel;
using Memoria.Api.Auth;
using Memoria.Api.Configuration;
using Memoria.Api.Http;
using Memoria.Api.Search;
using Memoria.Core.Contracts;
using Memoria.Core.Sidecar;
using Microsoft.Extensions.Options;
using ModelContextProtocol;
using ModelContextProtocol.Server;

namespace Memoria.Api.Mcp;

/// <summary>
/// The outward MCP surface. Each tool is a thin translation to
/// <see cref="ScopedCorpus"/> through the same request factory the REST
/// endpoints use, so a Claude Code session and a <c>curl</c> see the same
/// defaults and the same collections. Memoria owns this surface; QMD's own MCP
/// transport is never forwarded.
/// </summary>
[McpServerToolType]
public sealed class MemoriaTools(ScopedCorpus corpus, ICallerScope scope, IRequestAudit audit, IOptions<MemoriaOptions> options)
{
	[McpServerTool(Name = "search", Title = "Search Memoria", ReadOnly = true, Idempotent = true, UseStructuredContent = true)]
	[Description(
		"Search the accumulated record (agent transcripts, issues, notes) with hybrid BM25 + vector retrieval and LLM reranking. "
		+ "Use a natural-language query; add `intent` to say what you are trying to accomplish so reranking and snippets favour it. "
		+ "Reranked searches take a few seconds; pass rerank=false for a sub-second fused result when breadth matters more than precision. "
		+ "Each hit carries a `line`: pass it to get_document as fromLine to read the matching passage. "
		+ "`degraded` means the search ran without something a full search uses: results are valid but may rank worse, and `degradedReasons` says what.")]
	public Task<SearchResult> SearchAsync(
		[Description("Natural-language query.")] string query,
		[Description("Background context: what you are trying to do or decide. Steers reranking and snippet selection.")] string? intent = null,
		[Description("Collections to search. Omit for the default set; list_collections shows what exists.")] string[]? collections = null,
		[Description("Maximum results, 1 to 100. Default 10.")] int? limit = null,
		[Description("Drop hits scoring below this, 0 to 1.")] double? minScore = null,
		[Description("Run the LLM reranker. Default true. false is much faster but less precise.")] bool? rerank = null,
		[Description("Frontmatter filter: documents whose `project` is any of these.")] string[]? project = null,
		[Description("Frontmatter filter: documents whose git branch is any of these.")] string[]? branch = null,
		[Description("Frontmatter filter: only documents starting on or after this date (YYYY-MM-DD or ISO timestamp).")] string? since = null,
		[Description("Frontmatter filter: only documents starting on or before this date.")] string? until = null,
		[Description("Frontmatter filter: every listed tag must be present.")] string[]? tags = null,
		[Description("Let QMD's model expand the query into more sub-queries first. Slower, and no better on the measured corpus. Default: the server's setting, usually false.")] bool? expand = null,
		CancellationToken cancellationToken = default)
	{
		audit.SetOperation("mcp.search");
		return Guarded(async () =>
		{
			SearchInput input = new(query, collections, limit, minScore, rerank, intent, null, project, branch, since, until, tags, expand);
			SidecarSearchRequest? request = SearchRequestFactory.TryBuild(input, options.Value.Search, scope, out Dictionary<string, string[]> errors);
			if (request is null)
			{
				throw Rejected(StatusCodes.Status400BadRequest, string.Join(" ", errors.Select(e => $"{e.Key}: {string.Join(" ", e.Value)}")));
			}

			return await corpus.SearchAsync(request, cancellationToken);
		});
	}

	[McpServerTool(Name = "grep", Title = "Find exact text", ReadOnly = true, Idempotent = true, UseStructuredContent = true)]
	[Description(
		"Find exact text or a regular expression in the record, like ripgrep. Use it for what search cannot match: an error string, "
		+ "a code fragment such as `foo.bar(`, a path, an identifier. Use search to find by meaning. Each match has a `file` and a `line`: "
		+ "pass them to get_document as reference and fromLine to read around it. Documents run newest first. Set fixed=true for a literal. "
		+ "The regex engine never backtracks, so backreferences and look-around are refused. `truncated` means it stopped at a limit with more to find: "
		+ "narrow it with collections, paths, project or since. `stale` means the file changed after the index last read it, so get_document may not show that line yet.")]
	public Task<GrepResult> GrepAsync(
		[Description("A regular expression (Rust syntax), or a literal with fixed=true. At most 1024 characters, one line.")] string pattern,
		[Description("Match pattern as a literal string. Default false.")] bool? @fixed = null,
		[Description("Ignore case. Default false.")] bool? ignoreCase = null,
		[Description("Match whole words only. Default false.")] bool? word = null,
		[Description("Collections to grep. Omit for every collection you can read, or the server's default set if one is configured; list_collections shows what exists.")] string[]? collections = null,
		[Description("Globs over `collection/path` or `path`, such as `claude-sessions/2026-11*.md`; a document matching any is searched. Up to 10.")] string[]? paths = null,
		[Description("Lines of context on each side of a match, 0 to 3. Default 0.")] int? context = null,
		[Description("Return each matching document's first match only, without context: which documents match.")] bool? filesOnly = null,
		[Description("Most matches to return, 1 to 1000. Default 100.")] int? maxMatches = null,
		[Description("Most matches from one document, 1 to 100. Default 10.")] int? maxPerDocument = null,
		[Description("Frontmatter filter: documents whose `project` is any of these.")] string[]? project = null,
		[Description("Frontmatter filter: documents whose git branch is any of these.")] string[]? branch = null,
		[Description("Frontmatter filter: only documents starting on or after this date (YYYY-MM-DD or ISO timestamp).")] string? since = null,
		[Description("Frontmatter filter: only documents starting on or before this date.")] string? until = null,
		[Description("Frontmatter filter: every listed tag must be present.")] string[]? tags = null,
		CancellationToken cancellationToken = default)
	{
		audit.SetOperation("mcp.grep");
		return Guarded(async () =>
		{
			GrepRequest input = new(pattern, @fixed, ignoreCase, word, collections, paths, new FrontmatterFilters(project, branch, since, until, tags), context, filesOnly, maxMatches, maxPerDocument);
			SidecarGrepRequest? request = GrepRequestFactory.TryBuild(input, options.Value.Search, scope, out Dictionary<string, string[]> errors);
			if (request is null)
			{
				throw Rejected(StatusCodes.Status400BadRequest, string.Join(" ", errors.Select(e => $"{e.Key}: {string.Join(" ", e.Value)}")));
			}

			return await corpus.GrepAsync(request, cancellationToken);
		});
	}

	[McpServerTool(Name = "get_document", Title = "Get a document", ReadOnly = true, Idempotent = true, UseStructuredContent = true)]
	[Description(
		"Fetch one document by its `file` (collection/path.md) or six-character `docid` from a search hit. "
		+ "Documents can be long: pass fromLine (a hit's `line`) and maxLines to read just the relevant passage, "
		+ "or includeBody=false for metadata only.")]
	public Task<Document> GetDocumentAsync(
		[Description("`collection/path.md`, `qmd://collection/path.md`, or a docid.")] string reference,
		[Description("First line to return, 1-indexed.")] int? fromLine = null,
		[Description("How many lines to return from fromLine.")] int? maxLines = null,
		[Description("Prefix each line with its number.")] bool? lineNumbers = null,
		[Description("false returns metadata only. Default true.")] bool? includeBody = null,
		CancellationToken cancellationToken = default)
	{
		audit.SetOperation("mcp.get_document");
		if (string.IsNullOrWhiteSpace(reference))
		{
			throw Rejected(StatusCodes.Status400BadRequest, "reference is required.");
		}

		return Guarded(async () =>
		{
			Document? document = await corpus.GetDocumentAsync(reference, new SidecarDocumentQuery(fromLine, maxLines, lineNumbers, includeBody), cancellationToken);
			return document ?? throw Rejected(StatusCodes.Status404NotFound, $"not_found: {SidecarDisclosure.NotFoundMessage}");
		});
	}

	[McpServerTool(Name = "get_documents", Title = "Get several documents", ReadOnly = true, Idempotent = true, UseStructuredContent = true)]
	[Description(
		"Fetch several documents at once by a list of references (files or docids) or by a glob such as `claude-sessions/2026-05*.md`. "
		+ "Bodies are capped at maxBytes each (default 64 KiB); documents over the cap are listed under `skipped`. Use ids or pattern, not both.")]
	public Task<MultiGetResult> GetDocumentsAsync(
		[Description("Files (collection/path.md) or docids, up to 200.")] string[]? ids = null,
		[Description("Glob over `collection/path`, e.g. `claude-sessions/2026-10*.md`.")] string? pattern = null,
		[Description("Per-document body cap in bytes. Default 65536.")] int? maxBytes = null,
		[Description("Truncate each body to this many lines.")] int? maxLines = null,
		[Description("false returns metadata only. Default true.")] bool? includeBody = null,
		CancellationToken cancellationToken = default)
	{
		audit.SetOperation("mcp.get_documents");
		Dictionary<string, string[]> errors = MultiGetPolicy.Validate(ids, pattern, maxBytes, maxLines);
		if (errors.Count > 0)
		{
			throw Rejected(StatusCodes.Status400BadRequest, string.Join(" ", errors.Select(e => $"{e.Key}: {string.Join(" ", e.Value)}")));
		}

		bool hasIds = ids is { Length: > 0 };
		bool hasPattern = !string.IsNullOrWhiteSpace(pattern);
		return Guarded(() => corpus.MultiGetAsync(new SidecarMultiGetRequest
		{
			Ids = hasIds ? ids : null,
			Pattern = hasPattern ? pattern : null,
			MaxBytes = maxBytes,
			MaxLines = maxLines,
			IncludeBody = includeBody,
		}, cancellationToken));
	}

	[McpServerTool(Name = "list_collections", Title = "List collections", ReadOnly = true, Idempotent = true, UseStructuredContent = true)]
	[Description("List the collections you can search, with document counts and a short description of what each holds.")]
	public Task<CollectionList> ListCollectionsAsync(CancellationToken cancellationToken = default)
	{
		audit.SetOperation("mcp.list_collections");
		return Guarded(() => corpus.ListCollectionsAsync(cancellationToken));
	}

	[McpServerTool(Name = "status", Title = "Index status", ReadOnly = true, Idempotent = true, UseStructuredContent = true)]
	[Description("Totals for the collections you can read: documents indexed, whether vector search is available, and per-collection counts. needsEmbedding covers the whole index, so it is null for a collection-scoped key.")]
	public Task<IndexStatus> GetStatusAsync(CancellationToken cancellationToken = default)
	{
		audit.SetOperation("mcp.status");
		return Guarded(() => corpus.GetStatusAsync(cancellationToken));
	}

	/// <summary>
	/// A tool failure travels as HTTP 200 with <c>isError</c>, so the audit record
	/// has to be told how the call really ended.
	/// </summary>
	private McpException Rejected(int status, string message)
	{
		audit.SetOutcome(status);
		return new McpException(message);
	}

	/// <summary>
	/// The SDK hides the message of any exception that is not an <see cref="McpException"/>;
	/// surface the sidecar's code and whatever <see cref="SidecarDisclosure"/> lets
	/// this caller see, so the model can act on "not_found" or "sidecar_unreachable"
	/// instead of a generic failure.
	/// </summary>
	private async Task<T> Guarded<T>(Func<Task<T>> action)
	{
		try
		{
			return await action();
		}
		catch (SidecarException ex)
		{
			audit.SetOutcome(MemoriaExceptionHandler.Map(ex).Status);
			SidecarFailureView view = SidecarDisclosure.For(ex, scope);
			string retry = MemoriaExceptionHandler.RetryAfterSeconds(ex) is int seconds ? $" Try again in {seconds} seconds." : "";
			throw new McpException($"{view.Code}: {view.Message}{retry}", ex);
		}
		catch (CollectionForbiddenException ex)
		{
			audit.SetOutcome(StatusCodes.Status403Forbidden, ex.Requested);
			throw new McpException(ex.Message, ex);
		}
		catch (Exception ex) when (ex is not McpException and not OperationCanceledException)
		{
			audit.SetOutcome(StatusCodes.Status500InternalServerError);
			throw;
		}
	}
}
