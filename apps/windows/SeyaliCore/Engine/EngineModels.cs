using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using SeyaliCore.Http;

namespace SeyaliCore.Engine;

/// <summary><c>providerID/id</c> reference to a model in the engine, e.g. <c>paraframes/qwen-coder</c>.</summary>
public sealed record EngineModelRef(
    [property: JsonPropertyName("providerID")] string ProviderID,
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("variant")] string? Variant = null)
{
    /// <summary>Parses <c>provider/model</c>, where the model ID may itself contain <c>/</c> (e.g. <c>paraframes/openai/gpt-5</c>).</summary>
    public static EngineModelRef? Parse(string text)
    {
        var slash = text.IndexOf('/');
        if (slash <= 0) return null;
        var model = text[(slash + 1)..];
        return model.Length == 0 ? null : new EngineModelRef(text[..slash], model);
    }

    [JsonIgnore]
    public string Text => $"{ProviderID}/{Id}";

    /// <summary>Same model, whatever variant the engine filled in.</summary>
    public bool SameModel(EngineModelRef other) => Id == other.Id && ProviderID == other.ProviderID;

    /// <summary><c>{providerID, id}</c> or <c>"provider/model"</c>, as events may carry either.</summary>
    public static EngineModelRef? FromJson(JsonNode? value)
    {
        if (value.AsString() is { } text) return Parse(text);
        var id = value.Str("id");
        var provider = value.Str("providerID");
        return id is null || provider is null ? null : new EngineModelRef(provider, id, value.Str("variant"));
    }
}

public sealed record EngineLocation([property: JsonPropertyName("directory")] string Directory);

/// <summary><c>GET /api/info</c>.</summary>
public sealed record EngineInfo(string Version, int Pid);

/// <summary>A session (<c>Session.Info</c>). Times are epoch milliseconds.</summary>
public sealed record EngineSession
{
    public sealed record Times(double Created, double Updated, double? Busy = null, double? Idle = null, double? Archived = null);

    public required string Id { get; init; }
    [JsonPropertyName("parentID")] public string? ParentID { get; init; }
    public string? Title { get; init; }
    public EngineModelRef? Model { get; init; }
    public EngineLocation? Location { get; init; }
    public string? Outcome { get; init; }
    public double? Cost { get; init; }
    public required Times Time { get; init; }

    [JsonIgnore]
    public string DisplayTitle => string.IsNullOrWhiteSpace(Title) ? "New session" : Title.Trim();

    /// <summary>Running now: its latest execution started after the previous one ended.</summary>
    [JsonIgnore]
    public bool IsBusy => Time.Busy is { } busy && busy > (Time.Idle ?? 0);
}

/// <summary><c>Model.Info</c>, reduced to what the picker needs.</summary>
public sealed record EngineModel
{
    public sealed record ModelCapabilities(IReadOnlyList<string>? Input);

    public required string Id { get; init; }
    [JsonPropertyName("providerID")] public required string ProviderID { get; init; }
    public required string Name { get; init; }
    public bool? Enabled { get; init; }
    public string? Status { get; init; }
    public ModelCapabilities? Capabilities { get; init; }

    [JsonIgnore] public EngineModelRef Ref => new(ProviderID, Id);

    /// <summary>True when the engine sends images to this model; null when it does not say.</summary>
    [JsonIgnore]
    public bool? AcceptsImages => Capabilities?.Input is { } inputs ? inputs.Any(input => input.StartsWith("image", StringComparison.Ordinal)) : null;
}

/// <summary><c>Permission.Request</c>: the agent asks before doing something the rules mark <c>ask</c>.</summary>
public sealed record PermissionRequest
{
    public sealed record RequestSource(string Type, [property: JsonPropertyName("messageID")] string? MessageID = null, string? Id = null);

    public required string Id { get; init; }
    [JsonPropertyName("sessionID")] public required string SessionID { get; init; }
    /// <summary>What the agent wants to do, e.g. <c>shell</c>, <c>edit</c>, <c>read</c>.</summary>
    public required string Action { get; init; }
    /// <summary>What it applies to: commands, paths or URLs.</summary>
    public IReadOnlyList<string> Resources { get; init; } = [];
    /// <summary>Patterns the engine remembers for "Always". Absent when the answer cannot be remembered.</summary>
    public IReadOnlyList<string>? Save { get; init; }
    public string? Message { get; init; }
    public JsonNode? Metadata { get; init; }
    public RequestSource? Source { get; init; }

    [JsonIgnore] public bool CanAlwaysAllow => Save is { Count: > 0 };

    /// <summary>A sentence for the prompt, e.g. "Run a command".</summary>
    [JsonIgnore]
    public string Title => Action switch
    {
        "shell" or "bash" => "Run a command",
        "edit" or "write" or "patch" => "Change files",
        "read" => "Read files",
        "external_directory" => "Work outside this folder",
        "webfetch" => "Fetch a web page",
        "mcp" => "Use a connector",
        _ => $"Use {Action}",
    };
}

/// <summary>The three answers the engine accepts.</summary>
[JsonConverter(typeof(JsonStringEnumConverter<PermissionDecision>))]
public enum PermissionDecision
{
    [JsonStringEnumMemberName("once")] Once,
    [JsonStringEnumMemberName("always")] Always,
    [JsonStringEnumMemberName("reject")] Reject,
}

/// <summary>A failure the engine records on a message, step or execution.</summary>
public sealed record EngineError(string? Type, string Message)
{
    public static EngineError? FromJson(JsonNode? node) => node.Str("message") is { } message ? new EngineError(node.Str("type"), message) : null;
}

/// <summary>One item of <c>GET /api/session/:id/message</c>. Kinds the app does not draw decode as <see cref="Other"/>.</summary>
public abstract record EngineMessage(string Id, double Created)
{
    public sealed record User(string Id, double Created, string Text, IReadOnlyList<TranscriptAttachment> Files) : EngineMessage(Id, Created);
    public sealed record Assistant(EngineAssistantMessage Message) : EngineMessage(Message.Id, Message.CreatedAt ?? 0);
    public sealed record Notice(string Id, double Created, string Text) : EngineMessage(Id, Created);
    public sealed record Shell(string Id, double Created, string Command, string? Output) : EngineMessage(Id, Created);
    public sealed record Idle(string Id, double Created, string Outcome, EngineError? Error) : EngineMessage(Id, Created);
    public sealed record Other(string Id, double Created, string Type) : EngineMessage(Id, Created);

    public static EngineMessage? FromJson(JsonNode? node)
    {
        var id = node.Str("id");
        var type = node.Str("type");
        if (id is null || type is null) return null;
        var created = node.Get("time").Get("created").AsDouble() ?? 0;
        switch (type)
        {
            case "user":
                var files = (node.Get("files").AsArrayOrNull() ?? []).Select(EngineFile.FromJson).OfType<EngineFile>().ToList();
                return new User(id, created, node.Str("text") ?? "", EngineFile.Attachments(files, id));
            case "assistant":
                return new Assistant(EngineAssistantMessage.FromJson(node, id));
            case "synthetic" or "system":
                return new Notice(id, created, node.Str("description") ?? node.Str("text") ?? "");
            case "shell":
                var output = node.Get("output");
                return new Shell(id, created, node.Str("command") ?? "", output.AsString() ?? output.Str("text"));
            case "compaction":
                return new Notice(id, created, node.Str("status") == "failed" ? "Summarizing the conversation failed." : "The conversation was summarized to save space.");
            case "idle":
                return new Idle(id, created, node.Str("outcome") ?? "succeeded", EngineError.FromJson(node.Get("error")));
            default:
                return new Other(id, created, type);
        }
    }

    public static List<EngineMessage> ListFromJson(JsonNode? array) =>
        (array.AsArrayOrNull() ?? []).Select(FromJson).OfType<EngineMessage>().ToList();
}

public sealed record EngineAssistantMessage(
    string Id,
    EngineModelRef? Model,
    IReadOnlyList<EngineContent> Content,
    string? Finish,
    EngineError? Error,
    double? Cost,
    double? CreatedAt,
    double? CompletedAt)
{
    public bool Completed => CompletedAt is not null;

    public static EngineAssistantMessage FromJson(JsonNode? node, string id)
    {
        var content = (node.Get("content").AsArrayOrNull() ?? []).Select(EngineContent.FromJson).ToList();
        var model = node.Get("model") is JsonObject modelNode ? EngineModelRef.FromJson(modelNode) : null;
        return new EngineAssistantMessage(id, model, content, node.Str("finish"), EngineError.FromJson(node.Get("error")),
            node.Get("cost").AsDouble(), node.Get("time").Get("created").AsDouble(), node.Get("time").Get("completed").AsDouble());
    }
}

/// <summary>One piece of an assistant message.</summary>
public abstract record EngineContent
{
    public sealed record Text(string Value) : EngineContent;
    public sealed record Reasoning(string Value) : EngineContent;
    public sealed record Tool(EngineToolCall Call) : EngineContent;
    public sealed record Unknown(string Type) : EngineContent;

    public static EngineContent FromJson(JsonNode? node)
    {
        var type = node.Str("type") ?? "";
        return type switch
        {
            "text" => new Text(node.Str("text") ?? ""),
            "reasoning" => new Reasoning(node.Str("text") ?? ""),
            "tool" when EngineToolCall.FromJson(node) is { } call => new Tool(call),
            _ => new Unknown(type),
        };
    }
}

public sealed record EngineToolCall(
    string Id,
    string Name,
    string Status,
    JsonNode? Input,
    string? RawInput,
    IReadOnlyList<JsonNode?> Content,
    EngineError? Error)
{
    public static EngineToolCall? FromJson(JsonNode? node)
    {
        var id = node.Str("id");
        var state = node.Get("state");
        if (id is null || state is not JsonObject) return null;
        var input = state.Get("input");
        var raw = input.AsString();
        return new EngineToolCall(id, node.Str("name") ?? "tool", state.Str("status") ?? "running",
            raw is null ? input?.DeepClone() : null, raw,
            (state.Get("content").AsArrayOrNull() ?? []).Select(item => item?.DeepClone()).ToList(), EngineError.FromJson(state.Get("error")));
    }
}
