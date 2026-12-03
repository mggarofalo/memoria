using System.Net;
using System.Text.Json;
using Memoria.Api.Http;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;

namespace Memoria.Api.Tests;

/// <summary>
/// Clients such as Claude Code check a tool's <c>structuredContent</c> against its
/// <c>outputSchema</c> and discard a result that does not match. These call every
/// structured tool with sidecar bodies whose nullable fields are null, and hold the
/// result to the schema the server itself advertises. The caller is a collection-scoped
/// reader, as real clients are, so <c>status</c> also nulls the index-wide fields.
/// </summary>
public sealed class McpOutputSchemaTests(AuthApiFactory factory) : IClassFixture<AuthApiFactory>
{
	private const string SearchWithNulls = """
		{
		  "results": [
		    { "docid": "f6feba", "file": "claude-sessions/a.md", "collection": "claude-sessions", "path": "a.md", "title": "A", "score": 0.9, "context": null, "line": 3, "snippet": "...",
		      "metadata": { "project": "Receipts", "branch": null, "date": null, "startTime": null, "endTime": null, "tags": [], "sessionId": null, "source": null } },
		    { "docid": "a1b2c3", "file": "codex-sessions/b.md", "collection": "codex-sessions", "path": "b.md", "title": "B", "score": 0.4, "context": null, "line": 1, "snippet": "...", "metadata": { "tags": [] } },
		    { "docid": "d4e5f6", "file": "codex-sessions/c.md", "collection": "codex-sessions", "path": "c.md", "title": "C", "score": 0.3, "context": null, "line": 1, "snippet": "...", "metadata": null }
		  ],
		  "total": 3,
		  "tookMs": 12,
		  "query": { "collections": ["claude-sessions", "codex-sessions"], "rerank": false, "filtered": false, "fetched": 3, "limit": 10 }
		}
		""";

	private const string DocumentWithNulls = """
		{ "docid": "f6feba", "file": "claude-sessions/a.md", "collection": "claude-sessions", "path": "a.md", "title": "A", "context": null,
		  "modifiedAt": "2026-02-11T12:00:00.000Z", "bodyLength": 10, "fromLine": null, "maxLines": null, "body": null, "metadata": null }
		""";

	public static TheoryData<string> StructuredTools => ["search", "grep", "get_document", "get_documents", "list_collections", "status"];

	[Theory]
	[MemberData(nameof(StructuredTools))]
	public async Task StructuredContent_MatchesTheToolsOwnOutputSchema_WithNullFields(string tool)
	{
		factory.Sidecar.On("POST", "/search", HttpStatusCode.OK, SearchWithNulls);
		factory.Sidecar.On("POST", "/grep", HttpStatusCode.OK, SidecarFixtures.GrepResponse);
		factory.Sidecar.On("GET", "/docs/claude-sessions/a.md", HttpStatusCode.OK, DocumentWithNulls);
		factory.Sidecar.On("POST", "/docs:multiGet", HttpStatusCode.OK, SidecarFixtures.MultiGet);
		factory.Sidecar.On("GET", "/collections", HttpStatusCode.OK, SidecarFixtures.Collections);
		factory.Sidecar.On("GET", "/status", HttpStatusCode.OK, SidecarFixtures.Status);
		await using McpClient client = await ConnectAsync();

		McpClientTool listed = (await client.ListToolsAsync()).Single(t => t.Name == tool);
		Assert.NotNull(listed.ProtocolTool.OutputSchema);
		JsonElement schema = listed.ProtocolTool.OutputSchema!.Value;

		CallToolResult result = await client.CallToolAsync(tool, tool switch
		{
			"search" => new Dictionary<string, object?> { ["query"] = "auth" },
			"grep" => new Dictionary<string, object?> { ["pattern"] = "ECONNRESET" },
			"get_document" => new Dictionary<string, object?> { ["reference"] = "claude-sessions/a.md" },
			"get_documents" => new Dictionary<string, object?> { ["pattern"] = "*/*.md" },
			_ => new Dictionary<string, object?>(),
		});

		Assert.NotEqual(true, result.IsError);
		Assert.NotNull(result.StructuredContent);
		List<string> errors = [];
		SchemaCheck.Validate(schema, result.StructuredContent!.Value, "$", errors);
		Assert.True(errors.Count == 0, string.Join(Environment.NewLine, errors));
	}

	[Fact]
	public void SchemaCheck_ReportsAMissingRequiredProperty()
	{
		using JsonDocument schema = JsonDocument.Parse("""{ "type": "object", "properties": { "context": { "type": ["string", "null"] } }, "required": ["context"] }""");
		using JsonDocument value = JsonDocument.Parse("{}");
		List<string> errors = [];

		SchemaCheck.Validate(schema.RootElement, value.RootElement, "$", errors);

		Assert.Equal(["$: missing required property 'context'"], errors);
	}

	private async Task<McpClient> ConnectAsync()
	{
		(_, string token) = await factory.IssueAsync([MemoriaScopes.Read], ["claude-sessions", "codex-sessions"]);
		HttpClient http = AuthApiFactory.Authorized(factory.CreateClient(), token);
		HttpClientTransport transport = new(new HttpClientTransportOptions
		{
			Endpoint = new Uri(http.BaseAddress!, "/mcp"),
			TransportMode = HttpTransportMode.StreamableHttp,
			Name = "memoria-tests",
		}, http);
		return await McpClient.CreateAsync(transport);
	}

	/// <summary>
	/// The part of JSON Schema the SDK's generated output schemas use. A keyword it
	/// does not know is reported as an error, so a schema change cannot pass unchecked.
	/// </summary>
	private static class SchemaCheck
	{
		private static readonly HashSet<string> Annotations = ["description", "title", "default", "$schema", "format"];

		public static void Validate(JsonElement schema, JsonElement value, string at, List<string> errors)
		{
			foreach (JsonProperty keyword in schema.EnumerateObject())
			{
				Action<JsonElement, JsonElement, string, List<string>>? check = keyword.Name switch
				{
					"type" => CheckType,
					"required" => CheckRequired,
					"properties" => CheckProperties,
					"items" => CheckItems,
					_ => null,
				};
				if (check is not null)
				{
					check(keyword.Value, value, at, errors);
				}
				else if (!Annotations.Contains(keyword.Name))
				{
					errors.Add($"{at}: schema keyword '{keyword.Name}' is not checked here");
				}
			}
		}

		private static void CheckType(JsonElement type, JsonElement value, string at, List<string> errors)
		{
			string[] types = type.ValueKind == JsonValueKind.Array
				? type.EnumerateArray().Select(t => t.GetString()!).ToArray()
				: [type.GetString()!];
			if (!types.Any(t => IsType(value, t)))
			{
				errors.Add($"{at}: {value.ValueKind} is not {string.Join(" or ", types)}");
			}
		}

		private static void CheckRequired(JsonElement required, JsonElement value, string at, List<string> errors)
		{
			if (value.ValueKind != JsonValueKind.Object)
			{
				return;
			}

			foreach (string name in required.EnumerateArray().Select(n => n.GetString()!))
			{
				if (!value.TryGetProperty(name, out _))
				{
					errors.Add($"{at}: missing required property '{name}'");
				}
			}
		}

		private static void CheckProperties(JsonElement properties, JsonElement value, string at, List<string> errors)
		{
			if (value.ValueKind != JsonValueKind.Object)
			{
				return;
			}

			foreach (JsonProperty property in properties.EnumerateObject())
			{
				if (value.TryGetProperty(property.Name, out JsonElement child))
				{
					Validate(property.Value, child, $"{at}.{property.Name}", errors);
				}
			}
		}

		private static void CheckItems(JsonElement items, JsonElement value, string at, List<string> errors)
		{
			if (value.ValueKind != JsonValueKind.Array)
			{
				return;
			}

			int index = 0;
			foreach (JsonElement item in value.EnumerateArray())
			{
				Validate(items, item, $"{at}[{index++}]", errors);
			}
		}

		private static bool IsType(JsonElement value, string type) => type switch
		{
			"object" => value.ValueKind == JsonValueKind.Object,
			"array" => value.ValueKind == JsonValueKind.Array,
			"string" => value.ValueKind == JsonValueKind.String,
			"boolean" => value.ValueKind is JsonValueKind.True or JsonValueKind.False,
			"null" => value.ValueKind == JsonValueKind.Null,
			"number" => value.ValueKind == JsonValueKind.Number,
			"integer" => value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out _),
			_ => false,
		};
	}
}
