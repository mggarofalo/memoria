using Memoria.Api.Configuration;
using Memoria.Api.Http;
using Memoria.Core.Contracts;
using Memoria.Core.Sidecar;

namespace Memoria.Api.Search;

/// <summary>
/// Turns a caller's grep into a sidecar request: validation against the sidecar's own limits,
/// and the caller's collection scope. REST and MCP both go through here. Limits the sidecar
/// sets in its own configuration (its default and maximum match counts, the deadline) stay
/// there: a value left out here takes the sidecar's default.
/// </summary>
public static class GrepRequestFactory
{
	public const int MaxPatternLength = 1024;
	public const int MaxContext = 3;
	public const int MaxMatches = 1000;
	public const int MaxPerDocument = 100;
	public const int MaxCollections = 50;

	/// <summary>
	/// Returns the request, or null with one message per offending field in <paramref name="errors"/>.
	/// Throws <see cref="CollectionForbiddenException"/> for a collection outside the scope. With no
	/// collections named, a scoped caller searches theirs, and anyone else the configured default set,
	/// else every collection, which the sidecar must be told in so many words.
	/// </summary>
	public static SidecarGrepRequest? TryBuild(GrepRequest input, SearchOptions defaults, ICallerScope scope, out Dictionary<string, string[]> errors)
	{
		ArgumentNullException.ThrowIfNull(input);
		ArgumentNullException.ThrowIfNull(defaults);
		ArgumentNullException.ThrowIfNull(scope);

		errors = Validate(input);
		if (errors.Count > 0)
		{
			return null;
		}

		IReadOnlyList<string>? collections = scope.Resolve(SearchRequestFactory.NonEmpty(input.Collections))
			?? (defaults.DefaultCollections is { Length: > 0 } configured ? configured : null);
		return new SidecarGrepRequest
		{
			Pattern = input.Pattern!,
			Fixed = input.Fixed,
			IgnoreCase = input.IgnoreCase,
			Word = input.Word,
			Collections = collections,
			AllCollections = collections is null ? true : null,
			Paths = SearchRequestFactory.NonEmpty(input.Paths),
			Filters = Filters(input.Filters),
			Context = input.Context,
			FilesOnly = input.FilesOnly,
			MaxMatches = input.MaxMatches,
			MaxPerDocument = input.MaxPerDocument,
		};
	}

	private static SidecarSearchFilters? Filters(FrontmatterFilters? given)
	{
		if (given is null)
		{
			return null;
		}

		SidecarSearchFilters filters = new(
			Project: SearchRequestFactory.NonEmpty(given.Project),
			Branch: SearchRequestFactory.NonEmpty(given.Branch),
			Since: SearchRequestFactory.Trimmed(given.Since),
			Until: SearchRequestFactory.Trimmed(given.Until),
			Tags: SearchRequestFactory.NonEmpty(given.Tags));
		return filters.IsEmpty ? null : filters;
	}

	private static Dictionary<string, string[]> Validate(GrepRequest input)
	{
		Dictionary<string, string[]> errors = [];

		if (PatternProblem(input.Pattern) is string problem)
		{
			errors["pattern"] = [problem];
		}

		if (SearchRequestFactory.NonEmpty(input.Collections) is { Count: > MaxCollections })
		{
			errors["collections"] = [$"At most {MaxCollections} collections per request."];
		}

		if (PathsProblem(input.Paths) is string paths)
		{
			errors["paths"] = [paths];
		}

		CheckRange(errors, "context", input.Context, 0, MaxContext);
		CheckRange(errors, "maxMatches", input.MaxMatches, 1, MaxMatches);
		CheckRange(errors, "maxPerDocument", input.MaxPerDocument, 1, MaxPerDocument);
		return errors;
	}

	private static void CheckRange(Dictionary<string, string[]> errors, string field, int? value, int min, int max)
	{
		if (value is int given && (given < min || given > max))
		{
			errors[field] = [$"{field} must be between {min} and {max}."];
		}
	}

	private static string? PatternProblem(string? pattern)
	{
		if (string.IsNullOrEmpty(pattern))
		{
			return "A non-empty pattern is required.";
		}

		if (pattern.Length > MaxPatternLength)
		{
			return $"The pattern may be at most {MaxPatternLength} characters.";
		}

		return pattern.AsSpan().IndexOfAny('\0', '\n', '\r') >= 0 ? "The pattern may not contain a NUL or a line break." : null;
	}

	/// <summary>The globs the document selectors take, so a bad one is refused here rather than by the sidecar.</summary>
	private static string? PathsProblem(IReadOnlyList<string>? paths)
	{
		IReadOnlyList<string> globs = SearchRequestFactory.NonEmpty(paths) ?? [];
		if (globs.Count > MultiGetPolicy.MaxGlobsPerRequest)
		{
			return $"At most {MultiGetPolicy.MaxGlobsPerRequest} globs per request.";
		}

		return globs.Select(MultiGetPolicy.GlobViolation).FirstOrDefault(static v => v is not null);
	}
}
