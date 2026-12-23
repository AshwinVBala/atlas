using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Remote
{
    /// <summary>A folder in the PC's sidebar.</summary>
    public sealed record RunnerFolder(string Path, bool Active);

    /// <summary>
    /// A session as the engine describes it (<c>Session.Info</c>), with what the runner checks: its folder, its metadata
    /// (which command started it) and whether it runs.
    /// </summary>
    public sealed record RunnerEngineSession
    {
        public required string Id { get; init; }
        public string? ParentID { get; init; }
        public string? Title { get; init; }
        public string? Directory { get; init; }
        public EngineModelRef? Model { get; init; }
        public JsonNode? Metadata { get; init; }
        /// <summary>Epoch milliseconds.</summary>
        public double Updated { get; init; }
        public bool Busy { get; init; }
        public bool Archived { get; init; }

        public static RunnerEngineSession FromJson(JsonNode? node)
        {
            var time = node.Get("time");
            return new RunnerEngineSession
            {
                Id = WireJson.Str(node, "id", "Session"),
                ParentID = node.Str("parentID"),
                Title = node.Str("title"),
                Model = node.Get("model") is JsonObject model ? EngineModelRef.FromJson(model) : null,
                Directory = node.Get("location").Str("directory"),
                Metadata = node.Get("metadata")?.DeepClone(),
                Updated = time.Get("updated").AsDouble() ?? time.Get("created").AsDouble() ?? 0,
                Busy = (time.Get("busy").AsDouble() ?? 0) > (time.Get("idle").AsDouble() ?? 0),
                Archived = time.Get("archived") is JsonValue,
            };
        }
    }

    /// <summary>
    /// What the runner needs from this PC: the sidebar's folders and the engine's sessions. The app implements it with its
    /// <see cref="EngineClient"/> and workspace list. A call made while the engine is not running throws
    /// <see cref="RunnerFailure.Unreachable"/>.
    /// </summary>
    public interface IRunnerEngine
    {
        /// <summary>The sidebar's folders, in order.</summary>
        Task<IReadOnlyList<RunnerFolder>> FoldersAsync();
        /// <summary>Adds a folder to the sidebar without making it the active one. False when it is not a folder on disk.</summary>
        Task<bool> IncludeFolderAsync(string path);
        /// <summary>The models the person may use here, as the composer offers them.</summary>
        Task<IReadOnlyList<ModelOption>> ModelOptionsAsync();
        /// <summary>A phone started this session: show it in the sidebar.</summary>
        Task SessionStartedAsync(RunnerEngineSession session);

        Task<RunnerEngineSession> SessionAsync(string id, CancellationToken cancellationToken = default);
        /// <summary>Top-level, unarchived sessions in a folder, newest first.</summary>
        Task<IReadOnlyList<RunnerEngineSession>> SessionsAsync(string directory, int limit, CancellationToken cancellationToken = default);
        /// <summary>Creates a session with a caller-chosen id. The same id again returns the existing session unchanged.</summary>
        Task<RunnerEngineSession> CreateSessionAsync(string directory, string id, string title, EngineModelRef? model, JsonObject metadata, CancellationToken cancellationToken = default);
        /// <summary>The newest <paramref name="limit"/> messages (at most 200), oldest first.</summary>
        Task<IReadOnlyList<EngineMessage>> MessagesAsync(string sessionID, int limit, CancellationToken cancellationToken = default);
        Task<bool> IsRunningAsync(string sessionID, CancellationToken cancellationToken = default);
        Task SwitchModelAsync(string sessionID, EngineModelRef model, CancellationToken cancellationToken = default);
        /// <summary>Sends a user message with this id. The same id again never adds a second message.</summary>
        Task PromptAsync(string sessionID, string messageID, string text, CancellationToken cancellationToken = default);
        Task<bool> InterruptAsync(string sessionID, CancellationToken cancellationToken = default);
        Task<IReadOnlyList<PermissionRequest>> PermissionsAsync(string sessionID, CancellationToken cancellationToken = default);
        /// <summary>Pending forms (the agent's questions), as the engine sends them.</summary>
        Task<IReadOnlyList<JsonNode?>> FormsAsync(string sessionID, CancellationToken cancellationToken = default);
        Task ReplyPermissionAsync(string sessionID, string requestID, PermissionDecision decision, CancellationToken cancellationToken = default);
        Task ReplyFormAsync(string sessionID, string formID, IReadOnlyDictionary<string, JsonNode> values, CancellationToken cancellationToken = default);
        Task CancelFormAsync(string sessionID, string formID, CancellationToken cancellationToken = default);
    }
}

namespace SeyaliCore.Engine
{
    using SeyaliCore.Remote;

    // Engine calls the chat does not use: the runner's and cloud handoff's.
    public sealed partial class EngineClient
    {
        /// <summary><c>GET /api/session/:id</c>, with the session's folder and metadata.</summary>
        public async Task<RunnerEngineSession> RunnerSessionAsync(string id, CancellationToken cancellationToken = default) =>
            RunnerEngineSession.FromJson((await transport.JsonNodeAsync(Request("GET", $"/api/session/{RequestBuilder.Segment(id)}"), cancellationToken).ConfigureAwait(false)).Get("data"));

        /// <summary><c>GET /api/session?directory=...</c>: top-level, unarchived sessions in a folder, newest first.</summary>
        public async Task<List<RunnerEngineSession>> RunnerSessionsAsync(string directory, int limit, CancellationToken cancellationToken = default)
        {
            var query = new Dictionary<string, string>
            {
                ["directory"] = directory, ["order"] = "desc", ["limit"] = limit.ToString(), ["archived"] = "false", ["parentID"] = "null",
            };
            var page = await transport.JsonNodeAsync(Request("GET", "/api/session", query), cancellationToken).ConfigureAwait(false);
            return WireJson.Items(page, "data").Select(RunnerEngineSession.FromJson).Where(session => session.ParentID is null && !session.Archived).ToList();
        }

        /// <summary><c>POST /api/session</c> with a chosen id and metadata. If a session with this id exists it comes back unchanged.</summary>
        public async Task<RunnerEngineSession> RunnerCreateSessionAsync(string directory, string id, string title, EngineModelRef? model, JsonObject metadata,
            CancellationToken cancellationToken = default)
        {
            var body = new JsonObject { ["id"] = id, ["title"] = title };
            if (model is not null) body["model"] = ModelJson(model);
            body["location"] = new JsonObject { ["directory"] = directory };
            body["metadata"] = metadata.DeepClone();
            return RunnerEngineSession.FromJson((await transport.JsonNodeAsync(Request("POST", "/api/session", body: body), cancellationToken).ConfigureAwait(false)).Get("data"));
        }

        /// <summary><c>GET /api/session/active</c>: the sessions whose agent runs now.</summary>
        public async Task<HashSet<string>> RunnerActiveSessionsAsync(CancellationToken cancellationToken = default)
        {
            var answer = await transport.JsonNodeAsync(Request("GET", "/api/session/active"), cancellationToken).ConfigureAwait(false);
            return answer.Get("data") is JsonObject data ? data.Select(pair => pair.Key).ToHashSet() : [];
        }

        /// <summary>The engine's list of running sessions, or the session's own busy time on an engine without that list.</summary>
        public async Task<bool> IsRunningAsync(string sessionID, CancellationToken cancellationToken = default)
        {
            try
            {
                return (await RunnerActiveSessionsAsync(cancellationToken).ConfigureAwait(false)).Contains(sessionID);
            }
            catch (SeyaliException error) when (error.Kind == SeyaliErrorKind.Http && error.Status == 404)
            {
                return (await RunnerSessionAsync(sessionID, cancellationToken).ConfigureAwait(false)).Busy;
            }
        }

        /// <summary><c>POST /api/session/:id/prompt</c> with <c>{id, text}</c>: the same id again returns the original message.</summary>
        public Task RunnerPromptAsync(string sessionID, string messageID, string text, CancellationToken cancellationToken = default) =>
            transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/prompt", body: new JsonObject { ["id"] = messageID, ["text"] = text }), cancellationToken);

        /// <summary><c>GET /api/session/:id/form</c>: the questions the agent waits on.</summary>
        public async Task<List<JsonNode?>> RunnerFormsAsync(string sessionID, CancellationToken cancellationToken = default)
        {
            var value = await transport.JsonNodeAsync(Request("GET", $"/api/session/{RequestBuilder.Segment(sessionID)}/form"), cancellationToken).ConfigureAwait(false);
            return ((value.Get("data") as JsonArray) ?? (value as JsonArray) ?? []).Select(item => item?.DeepClone()).ToList();
        }

        /// <summary><c>POST /api/session/:id/form/:formID/reply</c> with <c>{answer}</c>.</summary>
        public Task RunnerReplyFormAsync(string sessionID, string formID, IReadOnlyDictionary<string, JsonNode> values, CancellationToken cancellationToken = default)
        {
            var answer = new JsonObject(values.Select(pair => KeyValuePair.Create(pair.Key, (JsonNode?)pair.Value.DeepClone())));
            return transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/form/{RequestBuilder.Segment(formID)}/reply",
                body: new JsonObject { ["answer"] = answer }), cancellationToken);
        }

        /// <summary><c>DELETE /api/session/:id/form/:formID</c>: closes a question unanswered.</summary>
        public Task RunnerCancelFormAsync(string sessionID, string formID, CancellationToken cancellationToken = default) =>
            transport.CheckedAsync(Request("DELETE", $"/api/session/{RequestBuilder.Segment(sessionID)}/form/{RequestBuilder.Segment(formID)}"), cancellationToken);
    }
}
