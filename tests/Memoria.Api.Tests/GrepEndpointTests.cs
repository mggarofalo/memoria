using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Memoria.Core.Contracts;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;

namespace Memoria.Api.Tests;

/// <summary><c>POST /v1/grep</c> and the MCP <c>grep</c> tool, against a sidecar that answers what each test says.</summary>
public sealed class GrepEndpointTests(MemoriaApiFactory factory) : IClassFixture<MemoriaApiFactory>
{
	private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

	private HttpClient Client(string response = SidecarFixtures.GrepResponse)
	{
		factory.Sidecar.Requests.Clear();
		factory.Sidecar.On("POST", "/grep", HttpStatusCode.OK, response);
		return factory.CreateClient();
	}

	private async Task<McpClient> ConnectAsync()
	{
		HttpClient http = factory.CreateClient();
		HttpClientTransport transport = new(new HttpClientTransportOptions
		{
			Endpoint = new Uri(http.BaseAddress!, "/mcp"),
			TransportMode = HttpTransportMode.StreamableHttp,
			Name = "memoria-tests",
		}, http);
		return await McpClient.CreateAsync(transport);
	}

	private static JsonElement SentBody(FakeSidecar.RecordedRequest request)
	{
		using JsonDocument body = JsonDocument.Parse(request.Body!);
		return body.RootElement.Clone();
	}

	// --- REST -------------------------------------------------------------------------------------------------------

	[Fact]
	public async Task Grep_SendsOnlyWhatWasAsked_AndAnUnscopedCallerSearchesEveryCollection()
	{
		HttpClient client = Client();

		HttpResponseMessage response = await client.PostAsJsonAsync("/v1/grep", new { pattern = "ECONNRESET:" });

		Assert.Equal(HttpStatusCode.OK, response.StatusCode);
		JsonElement sent = SentBody(factory.Sidecar.Single());
		Assert.Equal("""{"pattern":"ECONNRESET:","allCollections":true}""", sent.GetRawText());
	}

	[Fact]
	public async Task Grep_PassesOptionsAndFilters_AndReturnsMatchesWithAnExplicitNullReason()
	{
		HttpClient client = Client();

		HttpResponseMessage response = await client.PostAsJsonAsync("/v1/grep", new
		{
			pattern = "foo.bar(",
			@fixed = true,
			ignoreCase = true,
			word = false,
			collections = new[] { "claude-sessions" },
			paths = new[] { "claude-sessions/2026-11*.md" },
			filters = new { project = new[] { "Memoria" }, since = "2026-11-01", tags = Array.Empty<string>() },
			context = 2,
			filesOnly = false,
			maxMatches = 50,
			maxPerDocument = 5,
		});

		Assert.Equal(HttpStatusCode.OK, response.StatusCode);
		JsonElement sent = SentBody(factory.Sidecar.Single());
		Assert.Equal(
			"""{"pattern":"foo.bar(","fixed":true,"ignoreCase":true,"word":false,"collections":["claude-sessions"],"paths":["claude-sessions/2026-11*.md"],"filters":{"project":["Memoria"],"since":"2026-11-01"},"context":2,"filesOnly":false,"maxMatches":50,"maxPerDocument":5}""",
			sent.GetRawText());

		using JsonDocument body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
		JsonElement root = body.RootElement;
		Assert.Equal(JsonValueKind.Null, root.GetProperty("truncatedReason").ValueKind);
		GrepResult result = root.Deserialize<GrepResult>(Json)!;
		Assert.Equal(2, result.Matches.Count);
		GrepMatch first = result.Matches[0];
		Assert.Equal(("claude-sessions/2026-11-20_a.md", 812, "f6feba", false), (first.File, first.Line, first.Docid, first.Stale));
		Assert.Equal(["retrying"], first.Before);
		Assert.True(result.Matches[1].Stale);
		Assert.Equal((40, 2, 1, 31), (result.DocumentsSearched, result.DocumentsMatched, result.DocumentsSkipped, result.TookMs));
	}

	[Fact]
	public async Task Grep_ATruncatedRun_SaysWhy_ButAReasonTheContractDoesNotNameIsDropped()
	{
		string truncated = SidecarFixtures.GrepResponse.Replace("\"truncated\": false, \"truncatedReason\": null", "\"truncated\": true, \"truncatedReason\": \"timeout\"", StringComparison.Ordinal);
		GrepResult timedOut = (await (await Client(truncated).PostAsJsonAsync("/v1/grep", new { pattern = "x" })).Content.ReadFromJsonAsync<GrepResult>(Json))!;
		Assert.Equal((true, "timeout"), (timedOut.Truncated, timedOut.TruncatedReason));

		string odd = truncated.Replace("\"timeout\"", "\"/srv/corpus/x.md\"", StringComparison.Ordinal);
		GrepResult unknown = (await (await Client(odd).PostAsJsonAsync("/v1/grep", new { pattern = "x" })).Content.ReadFromJsonAsync<GrepResult>(Json))!;
		Assert.Equal((true, null), (unknown.Truncated, unknown.TruncatedReason));
	}

	[Theory]
	[InlineData("""{}""", "pattern")]
	[InlineData("""{"pattern":""}""", "pattern")]
	[InlineData("""{"pattern":"a\nb"}""", "pattern")]
	[InlineData("""{"pattern":"a\u0000b"}""", "pattern")]
	[InlineData("""{"pattern":"x","context":4}""", "context")]
	[InlineData("""{"pattern":"x","maxMatches":0}""", "maxMatches")]
	[InlineData("""{"pattern":"x","maxMatches":1001}""", "maxMatches")]
	[InlineData("""{"pattern":"x","maxPerDocument":101}""", "maxPerDocument")]
	[InlineData("""{"pattern":"x","paths":["claude-sessions/{a,b}.md"]}""", "paths")]
	[InlineData("""{"pattern":"x","paths":["a","b","c","d","e","f","g","h","i","j","k"]}""", "paths")]
	public async Task Grep_ARequestOutsideTheLimits_IsA400_ThatNeverReachesTheSidecar(string body, string field)
	{
		HttpClient client = Client();

		HttpResponseMessage response = await client.PostAsync("/v1/grep", new StringContent(body, System.Text.Encoding.UTF8, "application/json"));

		Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
		using JsonDocument problem = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
		Assert.True(problem.RootElement.GetProperty("errors").TryGetProperty(field, out _), field);
		Assert.Empty(factory.Sidecar.Requests);
	}

	[Fact]
	public async Task Grep_APatternTooLong_IsRefused()
	{
		HttpClient client = Client();

		HttpResponseMessage response = await client.PostAsJsonAsync("/v1/grep", new { pattern = new string('a', 1025) });

		Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
		Assert.Empty(factory.Sidecar.Requests);
	}

	[Theory]
	[InlineData(HttpStatusCode.BadRequest, """{"error":"invalid_pattern","message":"Invalid pattern: backreferences are not supported"}""", 400, "invalid_pattern")]
	[InlineData(HttpStatusCode.NotImplemented, """{"error":"grep_unavailable","message":"Grep is not available: this sidecar has no usable rg."}""", 501, "grep_unavailable")]
	public async Task Grep_TheSidecarsRefusal_KeepsItsStatusAndCode(HttpStatusCode upstream, string error, int status, string code)
	{
		factory.Sidecar.Requests.Clear();
		factory.Sidecar.On("POST", "/grep", upstream, error);

		HttpResponseMessage response = await factory.CreateClient().PostAsJsonAsync("/v1/grep", new { pattern = "(a)\\1" });

		Assert.Equal(status, (int)response.StatusCode);
		using JsonDocument problem = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
		Assert.Equal(code, problem.RootElement.GetProperty("code").GetString());
	}

	[Fact]
	public async Task Grep_WhenGrepsQueueUp_TheCallerIsToldHowLongToWait()
	{
		factory.Sidecar.Requests.Clear();
		factory.Sidecar.On("POST", "/grep", (_, _) => IngestKit.Busy(2));

		HttpResponseMessage response = await factory.CreateClient().PostAsJsonAsync("/v1/grep", new { pattern = "x" });

		Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
		Assert.Equal("2", response.Headers.GetValues("Retry-After").Single());
	}

	// --- MCP --------------------------------------------------------------------------------------------------------

	[Fact]
	public async Task Mcp_Grep_IsReadOnly_AndItsDescriptionSaysWhenToUseIt()
	{
		await using McpClient client = await ConnectAsync();

		McpClientTool grep = (await client.ListToolsAsync()).Single(t => t.Name == "grep");

		Assert.True(grep.ProtocolTool.Annotations?.ReadOnlyHint);
		Assert.True(grep.ProtocolTool.Annotations?.IdempotentHint);
		Assert.Equal(["pattern"], grep.JsonSchema.GetProperty("required").EnumerateArray().Select(r => r.GetString()!).ToArray());
		Assert.True(grep.JsonSchema.GetProperty("properties").TryGetProperty("fixed", out _));
		Assert.Contains("get_document", grep.Description, StringComparison.Ordinal);
		Assert.Contains("search", grep.Description, StringComparison.Ordinal);
	}

	[Fact]
	public async Task Mcp_Grep_SendsTheSameRequestAsRest_AndWritesTheNullReason()
	{
		Client();
		await using McpClient client = await ConnectAsync();
		CallToolResult result = await client.CallToolAsync("grep", new Dictionary<string, object?>
		{
			["pattern"] = "ECONNRESET:",
			["fixed"] = true,
			["project"] = new[] { "Memoria" },
		});

		Assert.NotEqual(true, result.IsError);
		Assert.Equal(
			"""{"pattern":"ECONNRESET:","fixed":true,"allCollections":true,"filters":{"project":["Memoria"]}}""",
			SentBody(factory.Sidecar.Single()).GetRawText());
		JsonElement structured = result.StructuredContent!.Value;
		Assert.Equal("f6feba", structured.GetProperty("matches")[0].GetProperty("docid").GetString());
		Assert.Equal(JsonValueKind.Null, structured.GetProperty("truncatedReason").ValueKind);
	}

	[Fact]
	public async Task Mcp_Grep_ABadRequest_IsAToolError_NamingTheField()
	{
		Client();
		await using McpClient client = await ConnectAsync();

		CallToolResult result = await client.CallToolAsync("grep", new Dictionary<string, object?> { ["pattern"] = "x", ["context"] = 9 });

		Assert.True(result.IsError);
		Assert.Contains("context", Assert.Single(result.Content.OfType<TextContentBlock>()).Text, StringComparison.Ordinal);
		Assert.Empty(factory.Sidecar.Requests);
	}
}
