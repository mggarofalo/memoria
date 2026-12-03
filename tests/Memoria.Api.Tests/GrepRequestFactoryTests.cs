using Memoria.Api.Configuration;
using Memoria.Api.Http;
using Memoria.Api.Search;
using Memoria.Core.Contracts;
using Memoria.Core.Sidecar;

namespace Memoria.Api.Tests;

/// <summary>Which collections a grep asks the sidecar for. It must name them, or say all of them outright.</summary>
public sealed class GrepRequestFactoryTests
{
	private static SidecarGrepRequest Build(GrepRequest input, string[]? scope, string[]? defaults = null)
	{
		SidecarGrepRequest? request = GrepRequestFactory.TryBuild(input, new SearchOptions { DefaultCollections = defaults }, new FixedScope(scope), out Dictionary<string, string[]> errors);
		Assert.Empty(errors);
		return request!;
	}

	[Fact]
	public void AnUnscopedCaller_NamingNothing_GetsTheDefaultSet_ElseEveryCollection()
	{
		SidecarGrepRequest all = Build(new GrepRequest("x"), null);
		Assert.Equal((null, true), (all.Collections, all.AllCollections));

		SidecarGrepRequest emptyDefaults = Build(new GrepRequest("x"), null, []);
		Assert.Equal((null, true), (emptyDefaults.Collections, emptyDefaults.AllCollections));

		SidecarGrepRequest defaults = Build(new GrepRequest("x"), null, ["claude-sessions"]);
		Assert.Equal(["claude-sessions"], defaults.Collections);
		Assert.Null(defaults.AllCollections);
	}

	[Fact]
	public void AScopedCaller_NamingNothing_GetsTheirCollections_AndNeverAll()
	{
		SidecarGrepRequest mine = Build(new GrepRequest("x"), ["mine"], ["claude-sessions"]);
		Assert.Equal(["mine"], mine.Collections);
		Assert.Null(mine.AllCollections);

		SidecarGrepRequest none = Build(new GrepRequest("x", Collections: [" "]), []);
		Assert.Equal([], none.Collections);
		Assert.Null(none.AllCollections);
	}

	[Fact]
	public void AScopedCaller_NamingAnotherCollection_IsRefused()
	{
		CollectionForbiddenException refused = Assert.Throws<CollectionForbiddenException>(() => Build(new GrepRequest("x", Collections: ["mine", "theirs"]), ["mine"]));
		Assert.Equal("theirs", refused.Collection);
	}

	[Fact]
	public void BlankFilters_AndBlankPaths_AreLeftOut()
	{
		SidecarGrepRequest request = Build(new GrepRequest("x", Paths: ["", " "], Filters: new FrontmatterFilters(Project: [" "], Since: " ", Tags: [])), null);

		Assert.Null(request.Paths);
		Assert.Null(request.Filters);
	}

	[Fact]
	public void TheCollectionCap_CountsOnlyNamedCollections()
	{
		string[] fifty = Enumerable.Range(0, 50).Select(i => $"c{i}").ToArray();

		Assert.NotNull(GrepRequestFactory.TryBuild(new GrepRequest("x", Collections: [.. fifty, "", " "]), new SearchOptions(), new FixedScope(null), out _));
		Assert.Null(GrepRequestFactory.TryBuild(new GrepRequest("x", Collections: [.. fifty, "c50"]), new SearchOptions(), new FixedScope(null), out Dictionary<string, string[]> errors));
		Assert.Contains("collections", errors.Keys);
	}

	private sealed class FixedScope(string[]? collections) : ICallerScope
	{
		public IReadOnlyCollection<string>? Collections => collections;

		public bool SeesBackendDetails => false;
	}
}
