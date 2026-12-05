using System.Threading.RateLimiting;
using Memoria.Api.Configuration;
using Memoria.Api.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Net.Http.Headers;

namespace Memoria.Api.Auth;

/// <summary>
/// Per-key request limits. A key has two buckets: one for ingest routes, and one for everything else. Ingest
/// gets its own, larger budget so a device draining a backlog of documents does not spend the permits its reads
/// need, and reads do not stall its uploads; the ingest routes' own <c>ingest_busy</c> backpressure sets their pace.
/// </summary>
internal static class KeyRateLimits
{
	private const string IngestPrefix = "ingest:";

	/// <summary>
	/// Partitions on the key id, so limits survive a reverse proxy that makes every caller the same IP. This runs before
	/// authorization, so only a key that holds the <c>ingest</c> scope spends the ingest bucket on an ingest route: a key
	/// without it is refused there, and those refusals spend its default bucket, so it cannot buy more 403s than before.
	/// </summary>
	public static RateLimitPartition<string> Partition(HttpContext context, RateLimitOptions limits)
	{
		string? keyId = context.User.FindFirst(MemoriaClaims.KeyId)?.Value;
		if (!limits.Enabled || keyId is null)
		{
			// Stryker disable once String : a partition with no limiter is never looked up by its key.
			return RateLimitPartition.GetNoLimiter(string.Empty);
		}

		return SpendsIngestBucket(context)
			? FixedWindow(IngestPrefix + keyId, limits.Ingest.PermitLimit, limits.Ingest.Window)
			: FixedWindow(keyId, limits.PermitLimit, limits.Window);
	}

	private static bool SpendsIngestBucket(HttpContext context)
	{
		return context.GetEndpoint()?.Metadata.GetMetadata<MemoriaScopeAttribute>()?.Scope == MemoriaScopes.Ingest
			&& context.User.HasClaim(MemoriaClaims.Scope, MemoriaScopes.Ingest);
	}

	private static RateLimitPartition<string> FixedWindow(string partition, int permitLimit, TimeSpan window)
	{
		return RateLimitPartition.GetFixedWindowLimiter(partition, _ => new FixedWindowRateLimiterOptions
		{
			PermitLimit = permitLimit,
			Window = window,
			QueueLimit = 0,
			// Stryker disable once Boolean : the partitioned limiter refills its partitions on its own timer either way.
			AutoReplenishment = true,
		});
	}

	public static async ValueTask WriteRejectionAsync(OnRejectedContext context, CancellationToken cancellationToken)
	{
		HttpContext http = context.HttpContext;
		if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out TimeSpan retryAfter))
		{
			http.Response.Headers[HeaderNames.RetryAfter] = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(System.Globalization.CultureInfo.InvariantCulture);
		}

		http.Response.StatusCode = StatusCodes.Status429TooManyRequests;
		await http.RequestServices.GetRequiredService<IProblemDetailsService>().WriteAsync(new ProblemDetailsContext
		{
			HttpContext = http,
			ProblemDetails = new ProblemDetails
			{
				Status = StatusCodes.Status429TooManyRequests,
				Title = "Too many requests",
				Detail = "This API key exceeded its rate limit; retry after the interval in Retry-After.",
				Extensions = { ["code"] = "rate_limited" },
			},
		});
	}
}
