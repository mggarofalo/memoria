using System.Text.Json;
using System.Text.Json.Serialization;
using Memoria.Api.Configuration;
using Memoria.Api.Http;
using Memoria.Api.Sidecar;
using ModelContextProtocol;
using ModelContextProtocol.Protocol;

namespace Memoria.Api.Mcp;

public static class McpHosting
{
	/// <summary>
	/// The SDK's own options, except that null properties are written. The output
	/// schema it generates marks every property required, nullable ones as
	/// <c>[T, null]</c>, and clients such as Claude Code discard structured content
	/// that leaves one out, which the SDK's default <c>WhenWritingNull</c> does.
	/// Only the MCP surface uses these; the REST wire format is unchanged.
	/// </summary>
	internal static readonly JsonSerializerOptions ToolJson = new(McpJsonUtilities.DefaultOptions)
	{
		DefaultIgnoreCondition = JsonIgnoreCondition.Never,
	};

	/// <summary>
	/// Registers the outward MCP server over Streamable HTTP in stateless mode:
	/// no session ids, no server-to-client requests, so any number of Claude
	/// Code sessions on any machine can talk to the same endpoint without
	/// affinity. Tools are activated per request from the request's services,
	/// which is how <see cref="ICallerScope"/> reaches them.
	/// </summary>
	public static IServiceCollection AddMemoriaMcpServer(this IServiceCollection services)
	{
		services
			.AddMcpServer(options =>
			{
				options.ServerInfo = new Implementation { Name = "memoria", Title = "Memoria", Version = SidecarServiceCollectionExtensions.ApiVersion };
				options.ServerInstructions =
					"Memoria searches the user's own accumulated record: Claude Code and Codex transcripts, issues, notes. "
					+ "Start with `search` (add `intent` for better ranking), then `get_document` with the hit's `line` as fromLine "
					+ "to read the passage. For exact text, such as an error message or a code fragment, use `grep`, then `get_document` at the match's line. "
					+ "`list_collections` shows what is indexed. Reranked searches take a few seconds.";
			})
			.WithHttpTransport(options => options.Stateless = true)
			.WithTools<MemoriaTools>(ToolJson);

		return services;
	}

	/// <summary>Maps the MCP endpoint at <see cref="McpOptions.Path"/> inside the read scope.</summary>
	public static IEndpointConventionBuilder MapMemoriaMcp(this IEndpointRouteBuilder app, McpOptions options)
	{
		return app.MapMcp(options.Path).WithMemoriaScope(MemoriaScopes.Read);
	}
}
