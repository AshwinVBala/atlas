using System.Globalization;
using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using static SeyaliCore.Remote.WireJson;

namespace SeyaliCore.Remote;

// The phone side of the console's remote sessions API (`apps/seyali-admin/docs/remote-sessions.md`, "Phone API"),
// ported from the Mac app's `ControllerWire.swift`. Every type decodes the console's JSON as it is; unknown fields are
// ignored and missing optional fields default, so a newer console never breaks an older client. The Windows app uses
// it to show what phones see, and the live tests use it as the phone.

/// <summary><c>{code, message}</c> of a failed turn or command, with <c>retryable</c> where the console sends it.</summary>
public sealed record ControllerFailure(string Code, string Message, bool? Retryable = null)
{
    public static ControllerFailure? FromJson(JsonNode? node) => node is JsonObject
        ? new ControllerFailure(Str(node, "code", nameof(ControllerFailure)), Str(node, "message", nameof(ControllerFailure)), node.Get("retryable").AsBool())
        : null;
}

/// <summary>A model as the computer names it: <c>{providerId, modelId, variant}</c>.</summary>
public sealed record ControllerModelRef(string ProviderId, string ModelId, string? Variant = null)
{
    public JsonNode ToJson() => new JsonObject { ["providerId"] = ProviderId, ["modelId"] = ModelId, ["variant"] = Value(Variant) };

    public static ControllerModelRef? FromJson(JsonNode? node) => node is JsonObject
        ? new ControllerModelRef(Str(node, "providerId", nameof(ControllerModelRef)), Str(node, "modelId", nameof(ControllerModelRef)), node.Str("variant"))
        : null;
}

// Computers

/// <summary>A folder of a computer, as <c>GET /v1/sessions</c> lists it.</summary>
public sealed record ControllerFolder(string WorkspaceId, string Name, bool Active)
{
    public static ControllerFolder FromJson(JsonNode? node)
    {
        var id = Str(node, "workspaceId", nameof(ControllerFolder));
        return new ControllerFolder(id, node.Str("name") ?? id, node.Get("active").AsBool() ?? false);
    }
}

public enum ControllerPlatform
{
    Mac,
    Windows,
    Linux,
    Other,
    /// <summary>The console's "Cloud": sessions that moved there from a computer while it was away.</summary>
    Cloud,
}

/// <summary>One of the member's computers.</summary>
public sealed record ControllerComputer
{
    public required string ComputerId { get; init; }
    public string Label { get; init; } = "Computer";
    public string? Platform { get; init; }
    /// <summary><c>computer</c> or <c>cloud</c>; older consoles leave it out.</summary>
    public string? Kind { get; init; }
    public string? AppVersion { get; init; }
    public bool Online { get; init; }
    public string? LastSeenAt { get; init; }
    public bool SupportsAccess { get; init; }
    public bool CanAnswer { get; init; }
    public string? Access { get; init; }
    public bool Chosen { get; init; } = true;
    /// <summary>What phones can reach now: <c>off</c>, <c>created</c> or <c>all</c>.</summary>
    public string EffectiveAccess { get; init; } = "off";
    public string? SessionsUpdatedAt { get; init; }
    public ValueList<ControllerFolder> Workspaces { get; init; } = [];

    /// <summary>True for the console's Cloud, which only continues sessions that moved there.</summary>
    public bool IsCloud => Kind == "cloud";

    public ControllerPlatform PlatformKind => IsCloud ? ControllerPlatform.Cloud : Platform switch
    {
        "darwin" => ControllerPlatform.Mac,
        "win32" => ControllerPlatform.Windows,
        "linux" => ControllerPlatform.Linux,
        _ => ControllerPlatform.Other,
    };

    public DateTimeOffset? LastSeen => ControllerTime.Date(LastSeenAt);

    /// <summary>True when a new task can start here: online, not turned off by its owner or the organization, and not the Cloud, which refuses new tasks (<c>cloud_continues_only</c>).</summary>
    public bool TakesTasks => Online && EffectiveAccess != "off" && !IsCloud;

    public static ControllerComputer FromJson(JsonNode? node) => new()
    {
        ComputerId = Str(node, "computerId", nameof(ControllerComputer)),
        Label = node.Str("label") ?? "Computer",
        Platform = node.Str("platform"),
        Kind = node.Str("kind"),
        AppVersion = node.Str("appVersion"),
        Online = node.Get("online").AsBool() ?? false,
        LastSeenAt = node.Str("lastSeenAt"),
        SupportsAccess = node.Get("supportsAccess").AsBool() ?? false,
        CanAnswer = node.Get("canAnswer").AsBool() ?? false,
        Access = node.Str("access"),
        Chosen = node.Get("chosen").AsBool() ?? true,
        EffectiveAccess = node.Str("effectiveAccess") ?? "off",
        SessionsUpdatedAt = node.Str("sessionsUpdatedAt"),
        Workspaces = Items(node, "workspaces").Select(ControllerFolder.FromJson).ToValueList(),
    };
}

/// <summary>A model a computer offers in one folder.</summary>
public sealed record ControllerInventoryModel(string ProviderId, string ModelId, string Name)
{
    public string Id => ProviderId + "/" + ModelId;
    public ControllerModelRef Ref => new(ProviderId, ModelId);
}

/// <summary>A folder with its models, from <c>GET /v1/remote-sessions/computers/{computerId}</c>.</summary>
public sealed record ControllerInventoryFolder(string WorkspaceId, string Name, bool Active, string? Engine, ControllerModelRef? DefaultModel, ValueList<ControllerInventoryModel> Models)
{
    public static ControllerInventoryFolder FromJson(JsonNode? node)
    {
        const string type = nameof(ControllerInventoryFolder);
        var id = Str(node, "workspaceId", type);
        return new ControllerInventoryFolder(id, node.Str("name") ?? id, node.Get("active").AsBool() ?? false, node.Str("engine"),
            ControllerModelRef.FromJson(node.Get("defaultModel")),
            Items(node, "models").Select(model => new ControllerInventoryModel(Str(model, "providerId", type), Str(model, "modelId", type), Str(model, "name", type))).ToValueList());
    }
}

/// <summary><c>GET /v1/remote-sessions/computers/{computerId}</c>.</summary>
public sealed record ControllerComputerDetail(ControllerComputer Computer, ValueList<ControllerInventoryFolder> Workspaces)
{
    /// <summary>The folder a new task starts in: the computer's active folder, else its first.</summary>
    public ControllerInventoryFolder? DefaultFolder => Workspaces.FirstOrDefault(folder => folder.Active) ?? Workspaces.FirstOrDefault();

    public static ControllerComputerDetail FromJson(JsonNode node) =>
        new(ControllerComputer.FromJson(Required(node, "computer", nameof(ControllerComputerDetail))), Items(node, "workspaces").Select(ControllerInventoryFolder.FromJson).ToValueList());
}

// Pending requests

/// <summary>A permission the agent asks for.</summary>
public sealed record ControllerPermission(string RequestId, string Title, string Detail = "", string? Command = null)
{
    public static ControllerPermission FromJson(JsonNode? node) =>
        new(Str(node, "requestId", nameof(ControllerPermission)), node.Str("title") ?? "", node.Str("detail") ?? "", node.Str("command"));
}

public sealed record ControllerQuestionOption(string Label, string Description = "")
{
    public static ControllerQuestionOption FromJson(JsonNode? node) => new(Str(node, "label", nameof(ControllerQuestionOption)), node.Str("description") ?? "");
}

public sealed record ControllerQuestion(string Header, string Question, ValueList<ControllerQuestionOption> Options, bool Multiple, bool Custom)
{
    public static ControllerQuestion FromJson(JsonNode? node) =>
        new(node.Str("header") ?? "", node.Str("question") ?? "", Items(node, "options").Select(ControllerQuestionOption.FromJson).ToValueList(),
            node.Get("multiple").AsBool() ?? false, node.Get("custom").AsBool() ?? false);
}

/// <summary>What a session waits on the person for (the doc's <c>Pending</c>). Text only: never turned into links or run.</summary>
public abstract record ControllerPending(string RequestId)
{
    public sealed record Permission(ControllerPermission Value) : ControllerPending(Value.RequestId);
    public sealed record Question(string RequestId, ValueList<ControllerQuestion> Questions) : ControllerPending(RequestId);
    public sealed record Other(string Kind, string RequestId) : ControllerPending(RequestId);

    public static ControllerPending? FromJson(JsonNode? node)
    {
        if (node is not JsonObject) return null;
        const string type = nameof(ControllerPending);
        var kind = Str(node, "kind", type);
        var requestId = Str(node, "requestId", type);
        return kind switch
        {
            "permission" => new Permission(ControllerPermission.FromJson(node)),
            "question" => new Question(requestId, Items(node, "questions").Select(ControllerQuestion.FromJson).ToValueList()),
            _ => new Other(kind, requestId),
        };
    }
}

/// <summary>The list's short form of a pending request.</summary>
public sealed record ControllerPendingSummary(string Kind, string RequestId, string? Title, string? Question, ValueList<string> Options, int? QuestionCount)
{
    /// <summary>One line for the session list: the permission's title or the question.</summary>
    public string Line => Kind == "permission" ? Title ?? "Wants to do something" : Question ?? Title ?? "";

    public static ControllerPendingSummary? FromJson(JsonNode? node) => node is JsonObject
        ? new ControllerPendingSummary(Str(node, "kind", nameof(ControllerPendingSummary)), node.Str("requestId") ?? "", node.Str("title"), node.Str("question"),
            StringList(node, "options"), node.Get("questionCount").AsInt())
        : null;
}

// Sessions

/// <summary>What a session row shows, from its <c>state</c> and <c>waitingFor</c>.</summary>
public enum ControllerSessionStatus
{
    Starting,
    Running,
    NeedsApproval,
    Question,
    Idle,
    Failed,
    Unknown,
}

public static class ControllerSessionStatusText
{
    public static string Label(this ControllerSessionStatus status) => status switch
    {
        ControllerSessionStatus.Starting => "Starting",
        ControllerSessionStatus.Running => "Running",
        ControllerSessionStatus.NeedsApproval => "Needs approval",
        ControllerSessionStatus.Question => "Has a question",
        ControllerSessionStatus.Idle => "Idle",
        ControllerSessionStatus.Failed => "Error",
        _ => "Not reported",
    };

    /// <summary>True for the states that wait on the person.</summary>
    public static bool NeedsPerson(this ControllerSessionStatus status) => status is ControllerSessionStatus.NeedsApproval or ControllerSessionStatus.Question;
}

/// <summary>One session in <c>GET /v1/sessions</c>.</summary>
public sealed record ControllerSession
{
    /// <summary><c>sessionRef</c>, or <c>command:&lt;commandId&gt;</c> while a new session starts.</summary>
    public required string Key { get; init; }
    public string? SessionRef { get; init; }
    public required string ComputerId { get; init; }
    public string? ComputerLabel { get; init; }
    public string? WorkspaceId { get; init; }
    public string? WorkspaceName { get; init; }
    public string? SessionId { get; init; }
    public string Title { get; init; } = "";
    /// <summary><c>remote</c> (a phone started it) or <c>local</c>.</summary>
    public string Origin { get; init; } = "remote";
    /// <summary><c>reachable</c>, <c>connecting</c> or <c>attachable</c>.</summary>
    public string Reach { get; init; } = "reachable";
    public string? CommandId { get; init; }
    /// <summary><c>starting</c>, <c>running</c>, <c>waiting</c>, <c>idle</c>, <c>error</c> or <c>unknown</c>.</summary>
    public string State { get; init; } = "unknown";
    public string? WaitingFor { get; init; }
    public ControllerPendingSummary? Pending { get; init; }
    public ControllerPending? PendingDetail { get; init; }
    public string? LatestStep { get; init; }
    public string? Preview { get; init; }
    public ControllerFailure? Error { get; init; }
    public string? UpdatedAt { get; init; }

    public ControllerSessionStatus Status => State switch
    {
        "starting" => ControllerSessionStatus.Starting,
        "running" => ControllerSessionStatus.Running,
        "waiting" => WaitingFor == "question" ? ControllerSessionStatus.Question : ControllerSessionStatus.NeedsApproval,
        "idle" => ControllerSessionStatus.Idle,
        "error" => ControllerSessionStatus.Failed,
        _ => ControllerSessionStatus.Unknown,
    };

    public string DisplayTitle => Title.Trim() is { Length: > 0 } trimmed ? trimmed : "Untitled task";

    public DateTimeOffset? Updated => ControllerTime.Date(UpdatedAt);

    /// <summary>The permission waiting for an answer, when there is one.</summary>
    public ControllerPermission? Permission => PendingDetail is ControllerPending.Permission permission ? permission.Value : null;

    /// <summary>True when read, send, stop and answer work without attaching first.</summary>
    public bool IsReachable => Reach == "reachable" && SessionRef is not null;

    public static ControllerSession FromJson(JsonNode? node) => new()
    {
        Key = Str(node, "key", nameof(ControllerSession)),
        SessionRef = node.Str("sessionRef"),
        ComputerId = Str(node, "computerId", nameof(ControllerSession)),
        ComputerLabel = node.Str("computerLabel"),
        WorkspaceId = node.Str("workspaceId"),
        WorkspaceName = node.Str("workspaceName"),
        SessionId = node.Str("sessionId"),
        Title = node.Str("title") ?? "",
        Origin = node.Str("origin") ?? "remote",
        Reach = node.Str("reach") ?? "reachable",
        CommandId = node.Str("commandId"),
        State = node.Str("state") ?? "unknown",
        WaitingFor = node.Str("waitingFor"),
        Pending = ControllerPendingSummary.FromJson(node.Get("pending")),
        PendingDetail = ControllerPending.FromJson(node.Get("pendingDetail")),
        LatestStep = node.Str("latestStep"),
        Preview = node.Str("preview"),
        Error = ControllerFailure.FromJson(node.Get("error")),
        UpdatedAt = node.Str("updatedAt"),
    };
}

/// <summary><c>GET /v1/sessions</c>, and the stream's <c>snapshot</c>.</summary>
public sealed record ControllerSessionList(ValueList<ControllerComputer> Computers, ValueList<ControllerSession> Sessions, string? Ceiling = null, bool? OptIn = null)
{
    public static ControllerSessionList FromJson(JsonNode node) =>
        new(Items(node, "computers").Select(ControllerComputer.FromJson).ToValueList(), Items(node, "sessions").Select(ControllerSession.FromJson).ToValueList(),
            node.Str("ceiling"), node.Get("optIn").AsBool());
}

// Transcripts

/// <summary>A tool call, from a message's <c>toolCalls</c> or a <c>tool</c> part.</summary>
public sealed record ControllerToolCall(string Id, string Name, string? Status, string? Title, string? Input, string? Output, string? Error, bool Truncated, double? StartedAt, double? EndedAt)
{
    public static ControllerToolCall FromJson(JsonNode? node) =>
        new(node.Str("id") ?? "", node.Str("name") ?? "tool", node.Str("status"), node.Str("title"), node.Str("input"), node.Str("output"), node.Str("error"),
            node.Get("truncated").AsBool() ?? false, node.Get("startedAt").AsDouble(), node.Get("endedAt").AsDouble());
}

/// <summary>One step of a message, in the order the computer recorded it.</summary>
public abstract record ControllerPart
{
    public sealed record Text(string Value) : ControllerPart;
    public sealed record Reasoning(string Value) : ControllerPart;
    public sealed record Tool(ControllerToolCall Call) : ControllerPart;
    /// <summary>An image attached to the person's message. Only its type, name and size travel; the bytes stay on the computer.</summary>
    public sealed record Image(string Mime, string? Name, long? Bytes) : ControllerPart;
    public sealed record Unknown : ControllerPart;

    public static ControllerPart FromJson(JsonNode? node) => (node.Str("type") ?? "") switch
    {
        "text" => new Text(node.Str("text") ?? ""),
        "reasoning" => new Reasoning(node.Str("text") ?? ""),
        "tool" => new Tool(ControllerToolCall.FromJson(node)),
        "image" => new Image(node.Str("mime") ?? "image", node.Str("name"), node.Get("bytes").AsLong()),
        _ => new Unknown(),
    };
}

public sealed record ControllerMessage
{
    public required string Id { get; init; }
    /// <summary><c>user</c> or <c>assistant</c>.</summary>
    public string Role { get; init; } = "assistant";
    /// <summary>Milliseconds since 1970.</summary>
    public double? CreatedAt { get; init; }
    public double? CompletedAt { get; init; }
    public string Text { get; init; } = "";
    public bool Truncated { get; init; }
    public ValueList<ControllerToolCall> ToolCalls { get; init; } = [];
    public ControllerFailure? Error { get; init; }
    public ValueList<ControllerPart>? Parts { get; init; }

    public static ControllerMessage FromJson(JsonNode? node) => new()
    {
        Id = Str(node, "id", nameof(ControllerMessage)),
        Role = node.Str("role") ?? "assistant",
        CreatedAt = node.Get("createdAt").AsDouble(),
        CompletedAt = node.Get("completedAt").AsDouble(),
        Text = node.Str("text") ?? "",
        Truncated = node.Get("truncated").AsBool() ?? false,
        ToolCalls = Items(node, "toolCalls").Select(ControllerToolCall.FromJson).ToValueList(),
        Error = ControllerFailure.FromJson(node.Get("error")),
        Parts = node.Get("parts") is JsonArray ? Items(node, "parts").Select(ControllerPart.FromJson).ToValueList() : null,
    };
}

/// <summary>A page of a transcript (the doc's <c>ReadResult</c>). Messages are oldest first.</summary>
public sealed record ControllerReadResult
{
    public string? Title { get; init; }
    /// <summary><c>running</c>, <c>waiting</c>, <c>idle</c> or <c>error</c>.</summary>
    public string Status { get; init; } = "idle";
    public string? WaitingFor { get; init; }
    public ControllerFailure? LastError { get; init; }
    public int MessageCount { get; init; }
    public string From { get; init; } = "end";
    public ValueList<ControllerMessage> Messages { get; init; } = [];
    /// <summary>The cursor of the next (older, for <c>from: end</c>) page, or null at the start.</summary>
    public string? NextCursor { get; init; }
    public string? HistoryScope { get; init; }
    public ControllerPending? Pending { get; init; }
    public ValueList<ControllerPending> PendingItems { get; init; } = [];

    public static ControllerReadResult FromJson(JsonNode? node)
    {
        var messages = Items(node, "messages").Select(ControllerMessage.FromJson).ToValueList();
        return new ControllerReadResult
        {
            Title = node.Str("title"),
            Status = node.Str("status") ?? "idle",
            WaitingFor = node.Str("waitingFor"),
            LastError = ControllerFailure.FromJson(node.Get("lastError")),
            Messages = messages,
            MessageCount = node.Get("messageCount").AsInt() ?? messages.Count,
            From = node.Str("from") ?? "end",
            NextCursor = node.Str("nextCursor"),
            HistoryScope = node.Str("historyScope"),
            Pending = ControllerPending.FromJson(node.Get("pending")),
            PendingItems = Items(node, "pendingItems").Select(ControllerPending.FromJson).OfType<ControllerPending>().ToValueList(),
        };
    }
}

/// <summary><c>GET /v1/remote-sessions/tail/{sessionRef}</c>.</summary>
public sealed record ControllerTail(string SessionRef, ControllerReadResult? Tail, double? UpdatedAt, double? ExpiresAt)
{
    public static ControllerTail FromJson(JsonNode node) =>
        new(Str(node, "sessionRef", nameof(ControllerTail)), node.Get("tail") is JsonObject tail ? ControllerReadResult.FromJson(tail) : null,
            node.Get("updatedAt").AsDouble(), node.Get("expiresAt").AsDouble());
}

// Commands and requests

/// <summary>A command view: the answer to create, attach and <c>GET /v1/remote-sessions/commands/{commandId}</c>.</summary>
public sealed record ControllerCommand(string CommandId, string Kind, string State, string ComputerId, string? WorkspaceId, string? SessionId, string? SessionRef,
    string? ExpiresAt, ControllerFailure? Error)
{
    public bool IsFailed => State == "failed";
    public bool IsDelivered => State is "started" or "attached";

    public static ControllerCommand FromJson(JsonNode node)
    {
        const string type = nameof(ControllerCommand);
        return new ControllerCommand(Str(node, "commandId", type), Str(node, "kind", type), Str(node, "state", type), Str(node, "computerId", type),
            node.Str("workspaceId"), node.Str("sessionId"), node.Str("sessionRef"), node.Str("expiresAt"), ControllerFailure.FromJson(node.Get("error")));
    }
}

/// <summary>Where "Open on this phone" is, as the session screen shows it.</summary>
public abstract record ControllerAttachState
{
    public sealed record Idle : ControllerAttachState;
    /// <summary>The console is asking the computer.</summary>
    public sealed record Opening : ControllerAttachState;
    /// <summary>The computer has not answered yet; the phone keeps waiting for it.</summary>
    public sealed record Waiting : ControllerAttachState;
    public sealed record Opened(string? SessionRef) : ControllerAttachState;
    /// <summary>The console's message.</summary>
    public sealed record Failed(string Message) : ControllerAttachState;

    internal const string Unlisted = "This session can't be opened from here. Refresh the list and try again.";
    internal const string Refused = "The computer couldn't open this session.";

    public bool IsBusy => this is Opening or Waiting;
    public string? Failure => this is Failed failed ? failed.Message : null;
}

/// <summary>The answer to read, send, stop and answer, and to <c>GET /v1/remote-sessions/requests/{requestId}</c>.</summary>
public sealed record ControllerRequestResult
{
    /// <summary><c>pending</c>, <c>done</c> (read), <c>sent</c>, <c>stopped</c>, <c>answered</c> or <c>failed</c>.</summary>
    public required string State { get; init; }
    public string RequestId { get; init; } = "";
    public string? CommandId { get; init; }
    public string? SessionRef { get; init; }
    public string Action { get; init; } = "";
    /// <summary>The transcript page of a finished read.</summary>
    public ControllerReadResult? Page { get; init; }
    public string? MessageId { get; init; }
    public bool? AlreadyPresent { get; init; }
    public bool? Stopped { get; init; }
    public string? Reason { get; init; }
    public string? AnsweredRequestId { get; init; }
    public bool? AlreadyAnswered { get; init; }
    /// <summary>Set when the computer failed the request: the doc sends <c>error</c> as a code string here, with <c>message</c>.</summary>
    public ControllerFailure? Failure { get; init; }

    public bool IsPending => State == "pending";

    public static ControllerRequestResult FromJson(JsonNode node)
    {
        var state = Str(node, "state", nameof(ControllerRequestResult));
        return new ControllerRequestResult
        {
            State = state,
            RequestId = node.Str("requestId") ?? "",
            CommandId = node.Str("commandId"),
            SessionRef = node.Str("sessionRef"),
            Action = node.Str("action") ?? "",
            MessageId = node.Str("messageId"),
            AlreadyPresent = node.Get("alreadyPresent").AsBool(),
            Stopped = node.Get("stopped").AsBool(),
            Reason = node.Str("reason"),
            AnsweredRequestId = node.Str("answeredRequestId"),
            AlreadyAnswered = node.Get("alreadyAnswered").AsBool(),
            Page = state == "done" ? ControllerReadResult.FromJson(node) : null,
            Failure = state == "failed"
                ? new ControllerFailure(node.Str("error") ?? "failed", node.Str("message") ?? "The computer couldn't do that.", node.Get("retryable").AsBool())
                : null,
        };
    }
}

/// <summary>The stream's <c>request</c> event.</summary>
public sealed record ControllerRequestEvent(string RequestId, string? CommandId, string? SessionRef, string Action, string State)
{
    public static ControllerRequestEvent FromJson(JsonNode node)
    {
        const string type = nameof(ControllerRequestEvent);
        return new ControllerRequestEvent(Str(node, "requestId", type), node.Str("commandId"), node.Str("sessionRef"), Str(node, "action", type), Str(node, "state", type));
    }
}

// Push devices

public sealed record ControllerPushDevice(string Id, string Platform, string Environment, string Name, bool Enabled, string TokenSuffix, double? CreatedAt, double? UpdatedAt)
{
    public static ControllerPushDevice FromJson(JsonNode? node)
    {
        const string type = nameof(ControllerPushDevice);
        return new ControllerPushDevice(Str(node, "id", type), Str(node, "platform", type), Str(node, "environment", type), Str(node, "name", type),
            Bool(node, "enabled", type), Str(node, "tokenSuffix", type), node.Get("createdAt").AsDouble(), node.Get("updatedAt").AsDouble());
    }
}

// Times

public static class ControllerTime
{
    /// <summary>Parses the console's ISO 8601 times, with or without fractional seconds.</summary>
    public static DateTimeOffset? Date(string? text) =>
        !string.IsNullOrEmpty(text) && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var date)
            ? date : null;

    /// <summary>"now", "5m ago", "3h ago", "2d ago".</summary>
    public static string Ago(DateTimeOffset? date, DateTimeOffset? now = null)
    {
        if (date is not { } then) return "";
        var current = now ?? DateTimeOffset.UtcNow;
        if ((current - then).TotalSeconds < 45) return "now";
        return ChatTurn.RelativeAge(then.ToUnixTimeMilliseconds(), current.ToUnixTimeMilliseconds()) + " ago";
    }
}
