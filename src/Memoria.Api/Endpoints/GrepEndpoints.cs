using Memoria.Api.Configuration;
using Memoria.Api.Http;
using Memoria.Api.Search;
using Memoria.Core.Contracts;
using Memoria.Core.Sidecar;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.Extensions.Options;

namespace Memoria.Api.Endpoints;

public static class GrepEndpoints
{
	public static RouteGroupBuilder MapGrep(this RouteGroupBuilder group)
	{
		group.MapPost("/grep", GrepAsync)
			.WithName("grep")
			.WithSummary("Find exact text or a pattern")
			.WithDescription(
				"Runs ripgrep over the indexed documents: exact text with `fixed`, or a regular expression, which search cannot match "
				+ "(`foo.bar(`, `ECONNRESET:`, a path fragment). Each match is a `file` and `line`: `GET /v1/docs/{file}?fromLine={line}` reads around it. "
				+ "Documents run newest first. The engine never backtracks, so backreferences and look-around are refused with 400 `invalid_pattern`. "
				+ "A run stops at `maxMatches` (default 100), at the response budget, or at the sidecar's deadline (default 10 s), and still answers 200 "
				+ "with what it found, `truncated` and `truncatedReason`. `stale` marks a match in a file changed since the index last read it, "
				+ "where the document endpoint may not show that line yet. 501 `grep_unavailable` means the sidecar has no usable ripgrep.")
			.WithTags("Search")
			.ProducesValidationProblem()
			.ProducesProblem(StatusCodes.Status400BadRequest)
			.ProducesProblem(StatusCodes.Status501NotImplemented);
		return group;
	}

	private static async Task<Results<Ok<GrepResult>, ValidationProblem>> GrepAsync(
		GrepRequest request,
		ScopedCorpus corpus,
		ICallerScope scope,
		IOptions<MemoriaOptions> options,
		CancellationToken cancellationToken)
	{
		SidecarGrepRequest? sidecarRequest = GrepRequestFactory.TryBuild(request, options.Value.Search, scope, out Dictionary<string, string[]> errors);
		if (sidecarRequest is null)
		{
			return TypedResults.ValidationProblem(errors);
		}

		return TypedResults.Ok(await corpus.GrepAsync(sidecarRequest, cancellationToken));
	}
}
