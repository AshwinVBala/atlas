using System.Text.Json.Nodes;
using SeyaliCore.Http;

namespace SeyaliCore.Engine;

/// <summary>
/// One event from the engine's <c>GET /api/event</c> stream: <c>{id, type, created, location?, data, durable?}</c>.
/// <see cref="Data"/> stays open-ended so a new field or event type never breaks the stream.
/// </summary>
public sealed record EngineEvent(string Id, string Type, JsonNode Data, string? Directory = null, double? Created = null)
{
    /// <summary>Decodes one SSE <c>data:</c> payload. Returns null for text that is not an event.</summary>
    public static EngineEvent? Decode(string text)
    {
        var value = Json.Parse(text);
        if (value.AsString() is { } inner && Json.Parse(inner) is { } parsed) value = parsed;
        var type = value.Str("type");
        if (type is null) return null;
        return new EngineEvent(value.Str("id") ?? "", type, value.Get("data")?.DeepClone() ?? new JsonObject(),
            value.Get("location").Str("directory"), value.Get("created").AsDouble());
    }

    public static EngineEvent Make(string id, string type, JsonNode data) => new(id, type, data);

    public string? SessionID => Data.Str("sessionID");
    public string? MessageID => Data.Str("assistantMessageID");
    public int Ordinal => Data.Get("ordinal").AsInt() ?? 0;
    public string? CallID => Data.Str("id");
    public string? Delta => Data.Str("delta");
    public string? Text => Data.Str("text");
    public string? ErrorMessage => Data.Get("error").Str("message");

    /// <summary>The pending request in a <c>permission.asked</c> event.</summary>
    public PermissionRequest? Permission => Type == "permission.asked" ? Json.Decode<PermissionRequest>(Data) : null;

    private static readonly HashSet<string> SessionListTypes =
    [
        "session.created", "session.renamed", "session.deleted", "session.archived", "session.unarchived",
        "session.execution.started", "session.execution.succeeded", "session.execution.failed",
        "session.execution.interrupted", "session.moved",
    ];

    private static readonly HashSet<string> ModelTypes = ["model.updated", "provider.updated", "catalog.updated", "location.shutdown"];

    /// <summary>Events after which the session list may have changed.</summary>
    public bool ChangesSessionList => SessionListTypes.Contains(Type);

    /// <summary>Events after which the model list may have changed.</summary>
    public bool ChangesModels => ModelTypes.Contains(Type);

    private static readonly HashSet<string> ComposerCatalogTypes = ["command.updated", "skill.updated", "agent.updated", "reference.updated", "location.shutdown"];

    /// <summary>Events after which what the <c>/</c> and <c>@</c> menus offer may have changed.</summary>
    public bool ChangesComposerCatalog => ComposerCatalogTypes.Contains(Type);
}
