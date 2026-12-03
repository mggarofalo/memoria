namespace Memoria.Core.Contracts;

/// <summary>
/// Body of <c>POST /v1/grep</c>: exact text or a regular expression over the indexed documents.
/// Only <see cref="Pattern"/> is required.
/// </summary>
public sealed record GrepRequest(
	string? Pattern,
	bool? Fixed = null,
	bool? IgnoreCase = null,
	bool? Word = null,
	IReadOnlyList<string>? Collections = null,
	IReadOnlyList<string>? Paths = null,
	FrontmatterFilters? Filters = null,
	int? Context = null,
	bool? FilesOnly = null,
	int? MaxMatches = null,
	int? MaxPerDocument = null);

/// <summary>Frontmatter filters. Documents without frontmatter never match an active one.</summary>
public sealed record FrontmatterFilters(
	IReadOnlyList<string>? Project = null,
	IReadOnlyList<string>? Branch = null,
	string? Since = null,
	string? Until = null,
	IReadOnlyList<string>? Tags = null);

/// <summary>
/// Result of <c>POST /v1/grep</c>. A run that stopped early, at a limit or the deadline, still
/// answers with what it found, <see cref="Truncated"/> and <see cref="TruncatedReason"/>.
/// </summary>
public sealed record GrepResult(
	IReadOnlyList<GrepMatch> Matches,
	int DocumentsSearched,
	int DocumentsMatched,
	int DocumentsSkipped,
	bool Truncated,
	string? TruncatedReason,
	int TookMs);

/// <summary>
/// One matching line. <see cref="File"/> and <see cref="Line"/> are the address the document
/// endpoint reads around. <see cref="Stale"/> means the file changed after the index last read it,
/// or was not checked, so the document endpoint may not show <see cref="Text"/> at that line yet.
/// </summary>
public sealed record GrepMatch(
	string Docid,
	string File,
	string Collection,
	string Path,
	int Line,
	string Text,
	IReadOnlyList<string> Before,
	IReadOnlyList<string> After,
	bool Stale);

/// <summary>Why a grep stopped early. Only these tokens go out.</summary>
public static class GrepTruncation
{
	public const string MaxMatches = "max_matches";
	public const string Bytes = "bytes";
	public const string Timeout = "timeout";

	public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal) { MaxMatches, Bytes, Timeout };
}
