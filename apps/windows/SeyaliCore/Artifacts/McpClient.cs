using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Artifacts;

/// <summary>A tool an MCP server offers.</summary>
public sealed record McpTool
{
    public string Name { get; }
    public string? Title { get; }
    public string? Description { get; }
    public bool ReadOnly { get; }
    /// <summary>Who may call it: <c>model</c>, <c>app</c>, or both. Empty when the server does not say, which means everyone.</summary>
    public IReadOnlyList<string> Visibility { get; }
    public string? ResourceUri { get; }
    public JsonNode Raw { get; }

    public McpTool(JsonNode raw)
    {
        Raw = raw;
        Name = raw.Str("name") ?? "";
        Title = raw.Str("title");
        Description = raw.Str("description");
        var annotations = raw.Get("annotations");
        ReadOnly = annotations.Get("readOnlyHint").AsBool() == true && annotations.Get("destructiveHint").AsBool() != true;
        var ui = raw.Get("_meta").Get("ui");
        Visibility = (ui.Get("visibility").AsArrayOrNull() ?? []).Select(item => item.AsString()).OfType<string>().ToList();
        ResourceUri = ui.Str("resourceUri") ?? raw.Get("_meta").Str("ui/resourceUri");
    }

    public bool VisibleToApp => Visibility.Count == 0 || Visibility.Contains("app");
}

/// <summary>JSON-RPC over HTTP POST to one MCP server (the console's artifact servers answer plain JSON, not SSE).</summary>
public sealed class McpClient(Uri endpoint, string token, IHttpTransport transport)
{
    public const string ProtocolVersion = "2025-06-18";
    public const string HtmlMimeType = "text/html;profile=mcp-app";

    public Uri Endpoint { get; } = endpoint;
    private readonly Lock gate = new();
    private int nextID = 1;
    private string? sessionID;

    public async Task<JsonNode> InitializeAsync(string clientName = "seyali-agent-windows", string clientVersion = "0.1.0", CancellationToken cancellationToken = default)
    {
        var result = await CallAsync("initialize", new JsonObject
        {
            ["protocolVersion"] = ProtocolVersion,
            ["capabilities"] = new JsonObject { ["extensions"] = new JsonObject { ["io.modelcontextprotocol/ui"] = new JsonObject { ["mimeTypes"] = new JsonArray(HtmlMimeType) } } },
            ["clientInfo"] = new JsonObject { ["name"] = clientName, ["version"] = clientVersion },
        }, cancellationToken).ConfigureAwait(false);
        await NotifyAsync("notifications/initialized", null, cancellationToken).ConfigureAwait(false);
        return result;
    }

    public async Task<List<McpTool>> ListToolsAsync(CancellationToken cancellationToken = default)
    {
        var result = await CallAsync("tools/list", new JsonObject(), cancellationToken).ConfigureAwait(false);
        return (result.Get("tools").AsArrayOrNull() ?? []).OfType<JsonNode>().Select(tool => new McpTool(tool.DeepClone())).ToList();
    }

    public Task<JsonNode> CallToolAsync(string name, JsonNode arguments, CancellationToken cancellationToken = default) =>
        CallAsync("tools/call", new JsonObject { ["name"] = name, ["arguments"] = arguments.DeepClone() }, cancellationToken);

    /// <summary>The HTML of an MCP App resource (<c>text/html;profile=mcp-app</c>).</summary>
    public async Task<string> ReadHtmlAsync(string uri, CancellationToken cancellationToken = default)
    {
        var result = await CallAsync("resources/read", new JsonObject { ["uri"] = uri }, cancellationToken).ConfigureAwait(false);
        var contents = (result.Get("contents").AsArrayOrNull() ?? []).OfType<JsonNode>().ToList();
        var entry = contents.FirstOrDefault(item => (item.Str("mimeType") ?? "").StartsWith("text/html", StringComparison.Ordinal)) ?? contents.FirstOrDefault()
            ?? throw SeyaliException.Mcp(-32002, "The artifact has no page.");
        if (entry.Str("text") is { } text) return text;
        if (entry.Str("blob") is { } blob)
        {
            try
            {
                return Encoding.UTF8.GetString(Convert.FromBase64String(blob));
            }
            catch (FormatException)
            {
            }
        }
        throw SeyaliException.Mcp(-32002, "The artifact's page is empty.");
    }

    /// <summary>One JSON-RPC request. Throws a <see cref="SeyaliErrorKind.Mcp"/> error for a JSON-RPC error.</summary>
    public async Task<JsonNode> CallAsync(string method, JsonNode @params, CancellationToken cancellationToken = default)
    {
        int id;
        lock (gate) id = nextID++;
        var message = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id, ["method"] = method, ["params"] = @params.DeepClone() };
        var reply = await transport.SendAsync(Request(message), cancellationToken).ConfigureAwait(false);
        if (reply.Header("Mcp-Session-Id") is { } session)
            lock (gate) sessionID = session;
        var body = DecodeBody(reply.Body, reply.Header("Content-Type") ?? "");
        if (body.Get("error") is { } error)
            throw SeyaliException.Mcp(error.Get("code").AsInt() ?? -32000, error.Str("message") ?? "The server refused the request.");
        if (!reply.IsSuccess) throw SeyaliException.FromResponse(reply.Status, reply.Body);
        return body.Get("result") ?? throw SeyaliException.InvalidResponse($"{method} returned no result");
    }

    public async Task NotifyAsync(string method, JsonNode? @params = null, CancellationToken cancellationToken = default)
    {
        var message = new JsonObject { ["jsonrpc"] = "2.0", ["method"] = method };
        if (@params is not null) message["params"] = @params.DeepClone();
        await transport.SendAsync(Request(message), cancellationToken).ConfigureAwait(false);
    }

    private HttpRequest Request(JsonNode message)
    {
        var headers = new Dictionary<string, string>
        {
            ["Content-Type"] = "application/json",
            ["Accept"] = "application/json, text/event-stream",
            ["MCP-Protocol-Version"] = ProtocolVersion,
            ["Authorization"] = $"Bearer {token}",
        };
        lock (gate)
            if (sessionID is not null) headers["Mcp-Session-Id"] = sessionID;
        return new HttpRequest("POST", Endpoint, headers, Encoding.UTF8.GetBytes(message.ToJsonString(Json.Options)));
    }

    /// <summary>Reads a JSON body, or the last JSON-RPC message of a <c>text/event-stream</c> body.</summary>
    internal static JsonNode? DecodeBody(byte[] data, string contentType)
    {
        if (data.Length == 0) return null;
        if (contentType.Contains("text/event-stream", StringComparison.OrdinalIgnoreCase))
        {
            var parser = new SseParser();
            var messages = parser.Feed(data);
            messages.AddRange(parser.Feed("\n\n"));
            var last = messages.LastOrDefault(message => message.Data.Length > 0);
            return last is null ? null : JsonNode.Parse(last.Data);
        }
        return Json.Parse(data);
    }
}

/// <summary>An error for the artifact page, as a JSON-RPC error object.</summary>
public sealed class ArtifactHostException(int code, string message) : Exception(message)
{
    public int Code { get; } = code;
    public string JsonText => new JsonObject { ["code"] = Code, ["message"] = Message }.ToJsonString(Json.Options);
}

/// <summary>
/// The host side of MCP Apps for one artifact, as the console's browser page does it: it opens the artifact over MCP,
/// answers the page's <c>ui/initialize</c>, and runs the page's tool calls, asking the person first for any tool that is
/// not read-only. The window only moves messages between the page and this object.
/// </summary>
public sealed class ArtifactHost(McpClient client)
{
    private readonly Lock gate = new();
    private List<McpTool> tools = [];
    private JsonNode? opened;

    /// <summary>Connects, lists tools, launches the artifact (<c>open_app</c>) and reads its page. Returns the page HTML.</summary>
    public async Task<string> OpenAsync(ConsoleArtifact artifact, CancellationToken cancellationToken = default)
    {
        await client.InitializeAsync(cancellationToken: cancellationToken).ConfigureAwait(false);
        var listed = await client.ListToolsAsync(cancellationToken).ConfigureAwait(false);
        var launch = await client.CallToolAsync(artifact.ToolName, new JsonObject { ["input"] = new JsonObject() }, cancellationToken).ConfigureAwait(false);
        if (launch.Get("isError").AsBool() == true)
        {
            var text = string.Join("\n", (launch.Get("content").AsArrayOrNull() ?? []).Select(item => item.Str("text")).OfType<string>());
            throw new ArtifactHostException(-32000, text.Length == 0 ? "This artifact could not be opened." : text);
        }
        var uri = listed.FirstOrDefault(tool => tool.Name == artifact.ToolName)?.ResourceUri ?? artifact.ResourceUri;
        var html = await client.ReadHtmlAsync(uri, cancellationToken).ConfigureAwait(false);
        lock (gate)
        {
            tools = listed;
            opened = launch;
        }
        return html;
    }

    /// <summary>Answers one request from the page. <paramref name="hostContext"/> describes the window (theme, size, locale).</summary>
    public async Task<JsonNode> AnswerAsync(string method, JsonNode? @params, JsonNode hostContext, Func<string, Task<bool>> confirm, CancellationToken cancellationToken = default)
    {
        switch (method)
        {
            case "ui/initialize":
                return new JsonObject
                {
                    ["protocolVersion"] = @params.Str("protocolVersion") ?? "2026-01-26",
                    ["hostInfo"] = new JsonObject { ["name"] = "Seyali Agent", ["version"] = "1.0.0" },
                    ["hostCapabilities"] = new JsonObject { ["serverTools"] = new JsonObject() },
                    ["hostContext"] = hostContext.DeepClone(),
                };
            case "ping":
                return new JsonObject();
            case "tools/call":
                var name = @params.Str("name") ?? throw new ArtifactHostException(-32602, "Name the tool to call.");
                McpTool? found;
                lock (gate) found = tools.FirstOrDefault(tool => tool.Name == name);
                if (found is null || !found.VisibleToApp) throw new ArtifactHostException(-32602, $"Unknown tool {name}");
                if (!found.ReadOnly && !await confirm(name).ConfigureAwait(false)) throw new ArtifactHostException(-32000, "You declined this action.");
                try
                {
                    return await client.CallToolAsync(name, @params.Get("arguments") ?? new JsonObject(), cancellationToken).ConfigureAwait(false);
                }
                catch (SeyaliException error)
                {
                    throw new ArtifactHostException(error.Kind == SeyaliErrorKind.Mcp ? error.Status : -32000, error.Message);
                }
            default:
                throw new ArtifactHostException(-32601, $"{method} is not available in Seyali Agent");
        }
    }

    /// <summary>Messages for the page once it says <c>ui/notifications/initialized</c>: the launch input, then its result.</summary>
    public List<JsonNode> MessagesAfterInitialized()
    {
        JsonNode? launch;
        lock (gate) launch = opened;
        if (launch is null) return [];
        return
        [
            new JsonObject { ["jsonrpc"] = "2.0", ["method"] = "ui/notifications/tool-input", ["params"] = new JsonObject { ["arguments"] = new JsonObject { ["input"] = new JsonObject() } } },
            new JsonObject { ["jsonrpc"] = "2.0", ["method"] = "ui/notifications/tool-result", ["params"] = launch.DeepClone() },
        ];
    }

    /// <summary>
    /// The window's page: the artifact in a sandboxed frame (scripts only, opaque origin) and a relay that passes the
    /// frame's JSON-RPC messages to the app through WebView2's <c>window.chrome.webview</c>, matching each reply by id.
    /// </summary>
    public static string ShellHtml(string artifactHtml, string title)
    {
        const string script = """
        (function () {
          const frame = document.getElementById("artifact");
          const pending = new Map();
          let next = 1;
          function post(message) {
            if (frame.contentWindow) frame.contentWindow.postMessage(Object.assign({ jsonrpc: "2.0" }, message), "*");
          }
          function ask(text) {
            return new Promise(function (resolve, reject) {
              const ticket = next++;
              pending.set(ticket, { resolve: resolve, reject: reject });
              window.chrome.webview.postMessage(JSON.stringify({ ticket: ticket, message: text }));
            });
          }
          window.chrome.webview.addEventListener("message", function (event) {
            const answer = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
            const waiting = pending.get(answer.ticket);
            if (!waiting) return;
            pending.delete(answer.ticket);
            if (answer.error) waiting.reject(new Error(answer.error)); else waiting.resolve(answer.reply);
          });
          window.addEventListener("message", async function (event) {
            if (event.source !== frame.contentWindow) return;
            const message = event.data;
            if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;
            const notification = message.id === undefined || message.id === null;
            try {
              const reply = await ask(JSON.stringify(message));
              if (notification) {
                const deliveries = reply ? JSON.parse(reply) : [];
                if (Array.isArray(deliveries)) deliveries.forEach(function (item) { post(item); });
                return;
              }
              post({ id: message.id, result: JSON.parse(reply) });
            } catch (error) {
              if (notification) return;
              let code = -32000;
              let text = String((error && error.message) || error);
              try { const parsed = JSON.parse(text); code = parsed.code; text = parsed.message; } catch (ignored) {}
              post({ id: message.id, error: { code: code, message: text } });
            }
          });
        })();
        """;
        return $"""
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <title>{EscapeHtml(title)}</title>
        <style>html,body{"{"}margin:0;padding:0;height:100%;background:transparent{"}"}iframe{"{"}border:0;display:block;width:100%;height:100%{"}"}</style>
        </head>
        <body>
        <iframe id="artifact" title="{EscapeHtml(title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="{EscapeHtml(artifactHtml)}"></iframe>
        <script>{script}</script>
        </body>
        </html>
        """;
    }

    public static string EscapeHtml(string text) => text.Replace("&", "&amp;", StringComparison.Ordinal).Replace("<", "&lt;", StringComparison.Ordinal)
        .Replace(">", "&gt;", StringComparison.Ordinal).Replace("\"", "&quot;", StringComparison.Ordinal).Replace("'", "&#39;", StringComparison.Ordinal);
}
