using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Http;
using static SeyaliCore.Remote.WireJson;

namespace SeyaliCore.Remote;

// The console's remote-session runner API (`apps/seyali-admin/docs/remote-sessions.md`, "Computer API"), as this PC
// speaks it. Field names, nullability and limits follow the console's schemas exactly: a required nullable field is
// sent as `null`, an optional one is left out. Unknown fields in answers are ignored. Ported from the Mac app's
// `RunnerWire.swift`.

/// <summary>What other devices may reach on this PC: nothing, only sessions a phone started, or also sessions started here once a phone attaches to one.</summary>
public enum RunnerAccess
{
    Off,
    Created,
    All,
}

public static class RunnerAccessText
{
    public static string Wire(this RunnerAccess access) => access switch
    {
        RunnerAccess.Off => "off",
        RunnerAccess.Created => "created",
        _ => "all",
    };

    public static RunnerAccess? Parse(string? text) => text switch
    {
        "off" => RunnerAccess.Off,
        "created" => RunnerAccess.Created,
        "all" => RunnerAccess.All,
        _ => null,
    };

    /// <summary>The narrower of the two.</summary>
    public static RunnerAccess Narrowed(this RunnerAccess access, RunnerAccess other) => (int)access <= (int)other ? access : other;
}

/// <summary>The organization's policy, repeated on every work poll and session report: the most an owner may allow, and whether a computer whose owner never chose allows nothing.</summary>
public sealed record RunnerAccessPolicy(RunnerAccess Ceiling, bool OptIn)
{
    /// <summary>A ceiling this app does not know is treated as the narrowest.</summary>
    public static RunnerAccessPolicy? FromJson(JsonNode? node) =>
        node is JsonObject ? new RunnerAccessPolicy(RunnerAccessText.Parse(node.Str("ceiling")) ?? RunnerAccess.Off, node.Get("optIn").AsBool() ?? false) : null;

    /// <summary>
    /// The access in force: the owner's choice, or what applies when they never chose, narrowed to the ceiling. Without
    /// a policy only sessions a phone started can be reached. <c>all</c> also needs the console to have accepted
    /// <c>remote_session_access_v1</c>.
    /// </summary>
    public static RunnerAccess Effective(RunnerAccess? choice, RunnerAccessPolicy? policy, bool accessCapable = true)
    {
        if (choice == RunnerAccess.Off) return RunnerAccess.Off;
        var basis = choice ?? (policy?.OptIn == true ? RunnerAccess.Off : RunnerAccess.Created);
        var narrowed = basis.Narrowed(policy?.Ceiling ?? RunnerAccess.Created);
        return narrowed == RunnerAccess.All && !accessCapable ? RunnerAccess.Created : narrowed;
    }
}

// Registration

/// <summary><c>POST /v1/session-runners/token</c>.</summary>
public sealed record RunnerRegistration(string RunnerId, string AppVersion)
{
    /// <summary>What the native Windows runner can do. It never runs scheduled Automations.</summary>
    public static readonly ValueList<string> Capabilities =
    [
        "remote_session_v1", "remote_session_control_v1", "remote_session_recovery_v1", "remote_session_answer_v1",
        "remote_session_access_v1", "remote_session_choice_v1", "remote_session_only_v1",
    ];

    public const string Platform = "win32";

    /// <summary>A new runner id for this PC: <c>win-</c> and a random UUID, kept in the app's settings.</summary>
    public static string NewRunnerId() => "win-" + Guid.NewGuid().ToString("D");

    public JsonNode ToJson() => new JsonObject
    {
        ["runnerId"] = RunnerId,
        ["protocolVersion"] = 1,
        ["supportedExecutionTargets"] = Strings(["desktop"]),
        ["capabilities"] = Strings(Capabilities),
        ["appVersion"] = AppVersion,
        ["platform"] = Platform,
        ["concurrency"] = 1,
    };

    public static RunnerRegistration FromJson(JsonNode? node) =>
        new(Str(node, "runnerId", nameof(RunnerRegistration)), Str(node, "appVersion", nameof(RunnerRegistration)));
}

/// <summary>The answer to a token request. The token lasts one hour and is opaque.</summary>
public sealed record RunnerTokenGrant(string Token, long ExpiresAt, string? EventsPath)
{
    public static RunnerTokenGrant FromJson(JsonNode node) =>
        new(Str(node, "token", nameof(RunnerTokenGrant)), Long(node, "expiresAt", nameof(RunnerTokenGrant)), node.Str("eventsPath"));
}

/// <summary>What a client may read from a runner token: its first segment is base64url JSON.</summary>
public sealed record RunnerTokenClaims(string? A, string? O, string? M, string? R, ValueList<string>? C)
{
    public static RunnerTokenClaims? Read(string token)
    {
        var first = token.Split('.')[0];
        var text = first.Replace('-', '+').Replace('_', '/');
        while (text.Length % 4 != 0) text += "=";
        try
        {
            var node = Json.Parse(Convert.FromBase64String(text));
            if (node is not JsonObject) return null;
            var capabilities = node.Get("c") is JsonArray ? StringList(node, "c") : null;
            return new RunnerTokenClaims(node.Str("a"), node.Str("o"), node.Str("m"), node.Str("r"), capabilities);
        }
        catch (FormatException)
        {
            return null;
        }
    }
}

// Work

/// <summary><c>GET /v1/automation-runner/work</c>.</summary>
public sealed record RunnerWork(ValueList<RunnerWorkItem> Items, RunnerAccessPolicy? SessionAccess)
{
    public static RunnerWork FromJson(JsonNode node) =>
        new(WireJson.Items(node, "items").Select(RunnerWorkItem.FromJson).OfType<RunnerWorkItem>().ToValueList(), RunnerAccessPolicy.FromJson(node.Get("sessionAccess")));
}

/// <summary>One item of the work list. Kinds this runner does not know are ignored.</summary>
public sealed record RunnerWorkItem(string Kind, string? CommandId, string? RequestId)
{
    public bool IsCommand => Kind is "remote_session_create" or "remote_session_attach" && CommandId is not null;
    public bool IsRequest => Kind == "remote_session_request" && RequestId is not null;

    public static RunnerWorkItem? FromJson(JsonNode? node) => node.Str("kind") is { } kind ? new RunnerWorkItem(kind, node.Str("commandId"), node.Str("requestId")) : null;
}

// Commands

/// <summary><c>{providerId, modelId, variant}</c>. The console names its own models with provider <c>lpr_seyali</c>.</summary>
public sealed record RunnerModel(string ProviderId, string ModelId, string? Variant = null)
{
    public JsonNode ToJson()
    {
        var json = new JsonObject { ["providerId"] = ProviderId, ["modelId"] = ModelId };
        json.Optional("variant", Value(Variant));
        return json;
    }

    public static RunnerModel? FromJson(JsonNode? node) =>
        node is JsonObject ? new RunnerModel(Str(node, "providerId", nameof(RunnerModel)), Str(node, "modelId", nameof(RunnerModel)), node.Str("variant")) : null;
}

public enum RunnerCommandKind
{
    Create,
    Attach,
}

/// <summary>A claimed command: start a session with a first prompt, or attach to one that was started on this PC.</summary>
public sealed record RunnerCommand(
    string CommandId,
    RunnerCommandKind Kind,
    string Title,
    string? Prompt,
    RunnerModel? Model,
    long ExpiresAt,
    string? WorkspaceId,
    string? SessionId = null)
{
    public JsonNode ToJson()
    {
        var json = new JsonObject
        {
            ["commandId"] = CommandId,
            ["kind"] = Kind == RunnerCommandKind.Create ? "remote_session_create" : "remote_session_attach",
            ["title"] = Title,
        };
        json.Optional("prompt", Value(Prompt));
        json.Optional("model", Model?.ToJson());
        json["expiresAt"] = ExpiresAt;
        json.Optional("workspaceId", Value(WorkspaceId));
        json.Optional("sessionId", Value(SessionId));
        return json;
    }

    public static RunnerCommand FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerCommand);
        var kind = Str(node, "kind", type) switch
        {
            "remote_session_create" => RunnerCommandKind.Create,
            "remote_session_attach" => RunnerCommandKind.Attach,
            _ => throw Missing(type, "kind"),
        };
        return new RunnerCommand(Str(node, "commandId", type), kind, Str(node, "title", type), node.Str("prompt"), RunnerModel.FromJson(node.Get("model")),
            Long(node, "expiresAt", type), node.Str("workspaceId"), node.Str("sessionId"));
    }
}

/// <summary>The local session a delivered command holds.</summary>
public sealed record RunnerReceipt(string SessionId, string WorkspaceId)
{
    public JsonNode ToJson() => new JsonObject { ["sessionId"] = SessionId, ["workspaceId"] = WorkspaceId };

    public static RunnerReceipt? FromJson(JsonNode? node) =>
        node is JsonObject ? new RunnerReceipt(Str(node, "sessionId", nameof(RunnerReceipt)), Str(node, "workspaceId", nameof(RunnerReceipt))) : null;
}

/// <summary><c>{code, message}</c>: a failed command, request or turn. The console takes a code of at most 60 characters and a message of 1 to 2000.</summary>
public sealed record RunnerError
{
    public string Code { get; }
    public string Message { get; }

    public RunnerError(string code, string message)
    {
        var trimmedCode = code.Trim();
        var trimmedMessage = message.Trim();
        Code = Prefix(trimmedCode.Length == 0 ? "execution_failed" : trimmedCode, 60);
        Message = Prefix(trimmedMessage.Length == 0 ? "Something went wrong on the computer." : trimmedMessage, 2000);
    }

    public static string Prefix(string text, int count) => text.Length <= count ? text : text[..count];

    public JsonNode ToJson() => new JsonObject { ["code"] = Code, ["message"] = Message };

    public static RunnerError? FromJson(JsonNode? node) =>
        node is JsonObject ? new RunnerError(Str(node, "code", nameof(RunnerError)), Str(node, "message", nameof(RunnerError))) : null;
}

/// <summary><c>POST /v1/remote-session-commands/{id}/complete</c>.</summary>
public abstract record RunnerCompletion
{
    public sealed record Delivered(RunnerReceipt Receipt) : RunnerCompletion;
    public sealed record Failed(RunnerError Failure) : RunnerCompletion;

    public RunnerError? Error => this is Failed failed ? failed.Failure : null;

    public JsonNode ToJson() => this switch
    {
        Delivered delivered => new JsonObject { ["status"] = "delivered", ["sessionId"] = delivered.Receipt.SessionId, ["workspaceId"] = delivered.Receipt.WorkspaceId },
        Failed failed => new JsonObject { ["status"] = "failed", ["error"] = failed.Failure.ToJson() },
        _ => throw new InvalidOperationException(),
    };

    public static RunnerCompletion FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerCompletion);
        if (Str(node, "status", type) == "delivered")
            return new Delivered(new RunnerReceipt(Str(node, "sessionId", type), Str(node, "workspaceId", type)));
        return new Failed(RunnerError.FromJson(node.Get("error")) ?? throw Missing(type, "error"));
    }
}

// Session state

public enum RunnerStatus
{
    Running,
    Waiting,
    Idle,
    Error,
}

public enum RunnerWaitingFor
{
    Permission,
    Question,
}

internal static class RunnerEnums
{
    public static string Wire(this RunnerStatus status) => status switch
    {
        RunnerStatus.Running => "running",
        RunnerStatus.Waiting => "waiting",
        RunnerStatus.Idle => "idle",
        _ => "error",
    };

    public static RunnerStatus Status(JsonNode? node, string key, string type) => node.Str(key) switch
    {
        "running" => RunnerStatus.Running,
        "waiting" => RunnerStatus.Waiting,
        "idle" => RunnerStatus.Idle,
        "error" => RunnerStatus.Error,
        _ => throw Missing(type, key),
    };

    public static string Wire(this RunnerWaitingFor waiting) => waiting == RunnerWaitingFor.Permission ? "permission" : "question";

    public static RunnerWaitingFor? WaitingFor(JsonNode? node, string key) => node.Str(key) switch
    {
        "permission" => RunnerWaitingFor.Permission,
        "question" => RunnerWaitingFor.Question,
        _ => null,
    };

    public static JsonNode? Wire(this RunnerWaitingFor? waiting) => waiting is { } value ? JsonValue.Create(value.Wire()) : null;
}

public sealed record RunnerQuestionOption(string Label, string Description = "")
{
    public JsonNode ToJson() => new JsonObject { ["label"] = Label, ["description"] = Description };

    public static RunnerQuestionOption FromJson(JsonNode? node) => new(Str(node, "label", nameof(RunnerQuestionOption)), node.Str("description") ?? "");
}

public sealed record RunnerQuestion(string Header, string Question, ValueList<RunnerQuestionOption> Options, bool Multiple, bool Custom)
{
    public JsonNode ToJson() => new JsonObject
    {
        ["header"] = Header,
        ["question"] = Question,
        ["options"] = List(Options, option => option.ToJson()),
        ["multiple"] = Multiple,
        ["custom"] = Custom,
    };

    public static RunnerQuestion FromJson(JsonNode? node) =>
        new(node.Str("header") ?? "", node.Str("question") ?? "", Items(node, "options").Select(RunnerQuestionOption.FromJson).ToValueList(),
            node.Get("multiple").AsBool() ?? false, node.Get("custom").AsBool() ?? false);
}

/// <summary>What a session waits on the person for. Text only.</summary>
public abstract record RunnerPending(string RequestId)
{
    public sealed record Permission(string RequestId, string Title, string Detail, string? Command) : RunnerPending(RequestId);
    public sealed record Question(string RequestId, ValueList<RunnerQuestion> Questions) : RunnerPending(RequestId);

    public RunnerWaitingFor Kind => this is Permission ? RunnerWaitingFor.Permission : RunnerWaitingFor.Question;

    public JsonNode ToJson()
    {
        switch (this)
        {
            case Permission permission:
                var json = new JsonObject { ["kind"] = "permission", ["requestId"] = RequestId, ["title"] = permission.Title, ["detail"] = permission.Detail };
                json.Optional("command", Value(permission.Command));
                return json;
            case Question question:
                return new JsonObject { ["kind"] = "question", ["requestId"] = RequestId, ["questions"] = List(question.Questions, item => item.ToJson()) };
            default:
                throw new InvalidOperationException();
        }
    }

    public static RunnerPending? FromJson(JsonNode? node)
    {
        if (node is not JsonObject) return null;
        const string type = nameof(RunnerPending);
        var requestId = Str(node, "requestId", type);
        if (Str(node, "kind", type) == "permission")
            return new Permission(requestId, Str(node, "title", type), node.Str("detail") ?? "", node.Str("command"));
        return new Question(requestId, Array(node, "questions", type).Select(RunnerQuestion.FromJson).ToValueList());
    }
}

/// <summary><c>POST /v1/remote-session-commands/{id}/session</c> without its tail: how a held session is doing.</summary>
public sealed record RunnerProgress
{
    public required RunnerStatus Status { get; init; }
    public RunnerWaitingFor? WaitingFor { get; init; }
    public string? Engine { get; init; }
    public RunnerModel? Model { get; init; }
    /// <summary>Only on <c>idle</c>: the last answer, at most 20 000 characters.</summary>
    public string? FinalText { get; init; }
    public RunnerError? Error { get; init; }
    public int? MessageCount { get; init; }
    /// <summary>What the agent does now, in words, at most 240 characters.</summary>
    public string? LatestStep { get; init; }
    public RunnerPending? Pending { get; init; }
    /// <summary>Epoch milliseconds. Never goes backwards for one command.</summary>
    public required long ObservedAt { get; init; }

    /// <summary>Same report apart from when it was observed.</summary>
    public bool SameObservation(RunnerProgress? other) => other is not null && (other with { ObservedAt = ObservedAt }) == this;

    public JsonObject ToJson()
    {
        var json = new JsonObject { ["status"] = Status.Wire(), ["waitingFor"] = WaitingFor.Wire() };
        json.Optional("engine", Value(Engine));
        json["model"] = Model?.ToJson();
        json.Optional("finalText", Value(FinalText));
        json["error"] = Error?.ToJson();
        json.Optional("messageCount", Value(MessageCount));
        json["latestStep"] = Value(LatestStep);
        json["pending"] = Pending?.ToJson();
        json["observedAt"] = ObservedAt;
        return json;
    }

    public static RunnerProgress? FromJson(JsonNode? node)
    {
        if (node is not JsonObject) return null;
        const string type = nameof(RunnerProgress);
        return new RunnerProgress
        {
            Status = RunnerEnums.Status(node, "status", type),
            WaitingFor = RunnerEnums.WaitingFor(node, "waitingFor"),
            Engine = node.Str("engine"),
            Model = RunnerModel.FromJson(node.Get("model")),
            FinalText = node.Str("finalText"),
            Error = RunnerError.FromJson(node.Get("error")),
            MessageCount = node.Get("messageCount").AsInt(),
            LatestStep = node.Str("latestStep"),
            Pending = RunnerPending.FromJson(node.Get("pending")),
            ObservedAt = Long(node, "observedAt", type),
        };
    }
}

/// <summary>The body of a progress report: the progress and, when it could be read, the newest transcript page.</summary>
public sealed record RunnerProgressReport(RunnerProgress Progress, RunnerReadResult? Tail)
{
    public JsonNode ToJson()
    {
        var json = Progress.ToJson();
        if (Tail is not null) json["tail"] = (Tail with { MessageCount = Math.Max(Tail.MessageCount, Progress.MessageCount ?? 0) }).ToJson();
        return json;
    }
}

// Transcript

public sealed record RunnerToolCall(string Id, string Name, string? Status, string? Input, string? Output, string? Error, bool Truncated)
{
    public void Write(JsonObject json)
    {
        json["id"] = Id;
        json["name"] = Name;
        json["status"] = Value(Status);
        json["input"] = Value(Input);
        json["output"] = Value(Output);
        json["error"] = Value(Error);
        json["truncated"] = Truncated;
    }

    public JsonNode ToJson()
    {
        var json = new JsonObject();
        Write(json);
        return json;
    }

    public static RunnerToolCall FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerToolCall);
        return new RunnerToolCall(Str(node, "id", type), Str(node, "name", type), node.Str("status"), node.Str("input"), node.Str("output"), node.Str("error"),
            node.Get("truncated").AsBool() ?? false);
    }
}

/// <summary>One step of a message, in order.</summary>
public abstract record RunnerTranscriptPart
{
    public sealed record Text(string Value) : RunnerTranscriptPart;
    public sealed record Reasoning(string Value) : RunnerTranscriptPart;
    public sealed record Tool(RunnerToolCall Call, string? Title) : RunnerTranscriptPart;
    /// <summary>An image the person attached: its type, name and size only. The bytes stay on the computer.</summary>
    public sealed record Image(string Mime, string? Name, long? Bytes) : RunnerTranscriptPart;

    public JsonNode ToJson()
    {
        switch (this)
        {
            case Text text:
                return new JsonObject { ["type"] = "text", ["text"] = text.Value };
            case Reasoning reasoning:
                return new JsonObject { ["type"] = "reasoning", ["text"] = reasoning.Value };
            case Tool tool:
                var json = new JsonObject { ["type"] = "tool" };
                json.Optional("title", Value(tool.Title));
                tool.Call.Write(json);
                return json;
            case Image image:
                var picture = new JsonObject { ["type"] = "image", ["mime"] = image.Mime };
                picture.Optional("name", Value(image.Name));
                picture.Optional("bytes", Value(image.Bytes));
                return picture;
            default:
                throw new InvalidOperationException();
        }
    }

    public static RunnerTranscriptPart FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerTranscriptPart);
        return Str(node, "type", type) switch
        {
            "text" => new Text(Str(node, "text", type)),
            "reasoning" => new Reasoning(Str(node, "text", type)),
            "image" => new Image(Str(node, "mime", type), node.Str("name"), node.Get("bytes").AsLong()),
            _ => new Tool(RunnerToolCall.FromJson(node), node.Str("title")),
        };
    }
}

public enum RunnerRole
{
    User,
    Assistant,
}

public sealed record RunnerTranscriptMessage(
    string Id,
    RunnerRole Role,
    long? CreatedAt,
    string Text,
    bool Truncated,
    ValueList<RunnerToolCall> ToolCalls,
    RunnerError? Error,
    ValueList<RunnerTranscriptPart>? Parts,
    long? CompletedAt)
{
    public JsonNode ToJson()
    {
        var json = new JsonObject
        {
            ["id"] = Id,
            ["role"] = Role == RunnerRole.User ? "user" : "assistant",
            ["createdAt"] = Value(CreatedAt),
            ["text"] = Text,
            ["truncated"] = Truncated,
            ["toolCalls"] = List(ToolCalls, call => call.ToJson()),
            ["error"] = Error?.ToJson(),
        };
        json.Optional("parts", Parts is null ? null : List(Parts, part => part.ToJson()));
        json.Optional("completedAt", Value(CompletedAt));
        return json;
    }

    public static RunnerTranscriptMessage FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerTranscriptMessage);
        return new RunnerTranscriptMessage(Str(node, "id", type), Str(node, "role", type) == "user" ? RunnerRole.User : RunnerRole.Assistant,
            node.Get("createdAt").AsLong(), Str(node, "text", type), node.Get("truncated").AsBool() ?? false,
            Items(node, "toolCalls").Select(RunnerToolCall.FromJson).ToValueList(), RunnerError.FromJson(node.Get("error")),
            node.Get("parts") is JsonArray ? Items(node, "parts").Select(RunnerTranscriptPart.FromJson).ToValueList() : null, node.Get("completedAt").AsLong());
    }
}

/// <summary>A transcript page: what <c>read</c> answers and what a progress report carries as its tail.</summary>
public sealed record RunnerReadResult
{
    public string? Title { get; init; }
    public required RunnerStatus Status { get; init; }
    public RunnerWaitingFor? WaitingFor { get; init; }
    public RunnerError? LastError { get; init; }
    public required int MessageCount { get; init; }
    /// <summary><c>start</c> or <c>end</c>.</summary>
    public required string From { get; init; }
    /// <summary>Oldest first.</summary>
    public required ValueList<RunnerTranscriptMessage> Messages { get; init; }
    public string? NextCursor { get; init; }
    /// <summary><c>full</c>, or <c>context</c> when only the newest part of the session could be read.</summary>
    public string? HistoryScope { get; init; }
    public RunnerPending? Pending { get; init; }
    public ValueList<RunnerPending>? PendingItems { get; init; }

    public JsonNode ToJson()
    {
        var json = new JsonObject
        {
            ["title"] = Value(Title),
            ["status"] = Status.Wire(),
            ["waitingFor"] = WaitingFor.Wire(),
            ["lastError"] = LastError?.ToJson(),
            ["messageCount"] = MessageCount,
            ["from"] = From,
            ["messages"] = List(Messages, message => message.ToJson()),
            ["nextCursor"] = Value(NextCursor),
        };
        json.Optional("historyScope", Value(HistoryScope));
        json.Optional("pending", Pending?.ToJson());
        json.Optional("pendingItems", PendingItems is null ? null : List(PendingItems, item => item.ToJson()));
        return json;
    }

    public static RunnerReadResult FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerReadResult);
        return new RunnerReadResult
        {
            Title = node.Str("title"),
            Status = RunnerEnums.Status(node, "status", type),
            WaitingFor = RunnerEnums.WaitingFor(node, "waitingFor"),
            LastError = RunnerError.FromJson(node.Get("lastError")),
            MessageCount = Int(node, "messageCount", type),
            From = Str(node, "from", type),
            Messages = Array(node, "messages", type).Select(RunnerTranscriptMessage.FromJson).ToValueList(),
            NextCursor = node.Str("nextCursor"),
            HistoryScope = node.Str("historyScope"),
            Pending = RunnerPending.FromJson(node.Get("pending")),
            PendingItems = node.Get("pendingItems") is JsonArray ? Items(node, "pendingItems").Select(RunnerPending.FromJson).OfType<RunnerPending>().ToValueList() : null,
        };
    }

    /// <summary>The compact JSON of the messages, to tell whether a tail changed.</summary>
    public string MessagesDigest => List(Messages, message => message.ToJson()).ToJsonString();
}

// Requests

public sealed record RunnerReadInput(string From = "end", string? Cursor = null, int Limit = 30)
{
    public JsonNode ToJson() => new JsonObject { ["from"] = From, ["cursor"] = Value(Cursor), ["limit"] = Limit };

    public static RunnerReadInput FromJson(JsonNode? node) => new(Str(node, "from", nameof(RunnerReadInput)), node.Str("cursor"), Int(node, "limit", nameof(RunnerReadInput)));
}

public sealed record RunnerSendInput(string Prompt, string? MessageId, RunnerModel? Model)
{
    public JsonNode ToJson() => new JsonObject { ["prompt"] = Prompt, ["messageId"] = Value(MessageId), ["model"] = Model?.ToJson() };

    public static RunnerSendInput FromJson(JsonNode? node) =>
        new(Str(node, "prompt", nameof(RunnerSendInput)), node.Str("messageId"), RunnerModel.FromJson(node.Get("model")));
}

/// <summary>The person's answer. A phone never approves "always".</summary>
public abstract record RunnerAnswer(string RequestId)
{
    public sealed record Permission(string RequestId, string Decision) : RunnerAnswer(RequestId);
    public sealed record Question(string RequestId, ValueList<ValueList<string>> Answers) : RunnerAnswer(RequestId);
    public sealed record Dismiss(string RequestId) : RunnerAnswer(RequestId);

    public JsonNode ToJson() => this switch
    {
        Permission permission => new JsonObject { ["kind"] = "permission", ["requestId"] = RequestId, ["decision"] = permission.Decision },
        Question question => new JsonObject { ["kind"] = "question", ["requestId"] = RequestId, ["answers"] = List(question.Answers, answer => Strings(answer)) },
        _ => new JsonObject { ["kind"] = "dismiss", ["requestId"] = RequestId },
    };

    public static RunnerAnswer FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerAnswer);
        var requestId = Str(node, "requestId", type);
        return Str(node, "kind", type) switch
        {
            "permission" => new Permission(requestId, Str(node, "decision", type)),
            "question" => new Question(requestId, Array(node, "answers", type).Select(list => (list as JsonArray ?? throw Missing(type, "answers"))
                .Select(item => item.AsString() ?? throw Missing(type, "answers")).ToValueList()).ToValueList()),
            _ => new Dismiss(requestId),
        };
    }
}

/// <summary>What a request asks of a held session.</summary>
public abstract record RunnerCall
{
    public sealed record Read(RunnerReadInput Input) : RunnerCall;
    public sealed record Send(RunnerSendInput Input) : RunnerCall;
    /// <summary>Stop the turn whose user message is this one, or the last one this PC sent.</summary>
    public sealed record Stop(string? MessageId) : RunnerCall;
    public sealed record Answer(RunnerAnswer Value) : RunnerCall;

    public string Action => this switch
    {
        Read => "read",
        Send => "send",
        Stop => "stop",
        _ => "answer",
    };
}

/// <summary>A claimed request about a session a delivered command holds.</summary>
public sealed record RunnerRequest(string RequestId, string CommandId, string SessionId, string WorkspaceId, long ExpiresAt, RunnerCall Call, string? Engine = null)
{
    public JsonNode ToJson() => new JsonObject
    {
        ["requestId"] = RequestId,
        ["kind"] = "remote_session_request",
        ["commandId"] = CommandId,
        ["sessionId"] = SessionId,
        ["workspaceId"] = WorkspaceId,
        ["engine"] = Value(Engine),
        ["expiresAt"] = ExpiresAt,
        ["action"] = Call.Action,
        ["input"] = Call switch
        {
            RunnerCall.Read read => read.Input.ToJson(),
            RunnerCall.Send send => send.Input.ToJson(),
            RunnerCall.Stop stop => new JsonObject { ["messageId"] = Value(stop.MessageId) },
            RunnerCall.Answer answer => answer.Value.ToJson(),
            _ => throw new InvalidOperationException(),
        },
    };

    public static RunnerRequest FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerRequest);
        var input = node.Get("input");
        RunnerCall call = Str(node, "action", type) switch
        {
            "read" => new RunnerCall.Read(RunnerReadInput.FromJson(input)),
            "send" => new RunnerCall.Send(RunnerSendInput.FromJson(input)),
            "stop" => new RunnerCall.Stop(input is JsonObject ? input.Str("messageId") : throw Missing(type, "input")),
            "answer" => new RunnerCall.Answer(RunnerAnswer.FromJson(input)),
            _ => throw SeyaliException.InvalidResponse($"{type}: unknown request action"),
        };
        return new RunnerRequest(Str(node, "requestId", type), Str(node, "commandId", type), Str(node, "sessionId", type), Str(node, "workspaceId", type),
            Long(node, "expiresAt", type), call, node.Str("engine"));
    }
}

/// <summary>What a finished request reports.</summary>
public abstract record RunnerOutcome
{
    public sealed record Read(RunnerReadResult Page) : RunnerOutcome;
    public sealed record Send(string? MessageId, bool AlreadyPresent) : RunnerOutcome;
    public sealed record Stop(bool Stopped, string? Reason) : RunnerOutcome;
    public sealed record Answer(string RequestId, bool AlreadyAnswered) : RunnerOutcome;

    public JsonNode ToJson() => this switch
    {
        Read read => new JsonObject { ["action"] = "read", ["result"] = read.Page.ToJson() },
        Send send => new JsonObject { ["action"] = "send", ["result"] = new JsonObject { ["messageId"] = Value(send.MessageId), ["alreadyPresent"] = send.AlreadyPresent } },
        Stop stop => new JsonObject { ["action"] = "stop", ["result"] = new JsonObject { ["stopped"] = stop.Stopped, ["reason"] = Value(stop.Reason) } },
        Answer answer => new JsonObject { ["action"] = "answer", ["result"] = new JsonObject { ["requestId"] = answer.RequestId, ["alreadyAnswered"] = answer.AlreadyAnswered } },
        _ => throw new InvalidOperationException(),
    };

    public static RunnerOutcome FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerOutcome);
        var result = Required(node, "result", type);
        return Str(node, "action", type) switch
        {
            "read" => new Read(RunnerReadResult.FromJson(result)),
            "send" => new Send(result.Str("messageId"), Bool(result, "alreadyPresent", type)),
            "stop" => new Stop(Bool(result, "stopped", type), result.Str("reason")),
            _ => new Answer(Str(result, "requestId", type), Bool(result, "alreadyAnswered", type)),
        };
    }
}

/// <summary><c>POST /v1/remote-session-requests/{id}/complete</c>.</summary>
public abstract record RunnerRequestCompletion
{
    public sealed record Done(RunnerOutcome Outcome) : RunnerRequestCompletion;
    public sealed record Failed(RunnerError Failure) : RunnerRequestCompletion;

    public RunnerError? Error => this is Failed failed ? failed.Failure : null;

    public JsonNode ToJson() => this switch
    {
        Done done => new JsonObject { ["status"] = "done", ["outcome"] = done.Outcome.ToJson() },
        Failed failed => new JsonObject { ["status"] = "failed", ["error"] = failed.Failure.ToJson() },
        _ => throw new InvalidOperationException(),
    };

    public static RunnerRequestCompletion FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerRequestCompletion);
        if (Str(node, "status", type) == "done") return new Done(RunnerOutcome.FromJson(Required(node, "outcome", type)));
        return new Failed(RunnerError.FromJson(node.Get("error")) ?? throw Missing(type, "error"));
    }
}

// Inventory and session list

/// <summary><c>PUT /v1/automation-runner/inventory</c>: this PC's name and folders, for the phone's folder and model pickers.</summary>
public sealed record RunnerInventory(RunnerInventory.ComputerInfo Computer, ValueList<RunnerInventory.Workspace> Workspaces)
{
    public sealed record ComputerInfo(string Label, string Platform, string AppVersion);
    public sealed record Model(string ProviderId, string ModelId, string Name);
    public sealed record Workspace(string WorkspaceId, string Name, bool Active, string Engine, RunnerModel? DefaultModel, ValueList<Model> Models);

    public JsonNode ToJson() => new JsonObject
    {
        ["computer"] = new JsonObject { ["label"] = Computer.Label, ["platform"] = Computer.Platform, ["appVersion"] = Computer.AppVersion },
        ["workspaces"] = List(Workspaces, workspace => new JsonObject
        {
            ["workspaceId"] = workspace.WorkspaceId,
            ["name"] = workspace.Name,
            ["active"] = workspace.Active,
            ["engine"] = workspace.Engine,
            ["defaultModel"] = workspace.DefaultModel?.ToJson(),
            ["models"] = List(workspace.Models, model => new JsonObject { ["providerId"] = model.ProviderId, ["modelId"] = model.ModelId, ["name"] = model.Name }),
        }),
    };

    public static RunnerInventory FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerInventory);
        var computer = Required(node, "computer", type);
        return new RunnerInventory(new ComputerInfo(Str(computer, "label", type), Str(computer, "platform", type), Str(computer, "appVersion", type)),
            Items(node, "workspaces").Select(workspace => new Workspace(Str(workspace, "workspaceId", type), Str(workspace, "name", type),
                Bool(workspace, "active", type), Str(workspace, "engine", type), RunnerModel.FromJson(workspace.Get("defaultModel")),
                Items(workspace, "models").Select(model => new Model(Str(model, "providerId", type), Str(model, "modelId", type), Str(model, "name", type))).ToValueList()))
                .ToValueList());
    }
}

/// <summary><c>PUT /v1/session-runners/sessions</c>.</summary>
public sealed record RunnerSessionReport(RunnerAccess Access, bool Chosen, ValueList<RunnerSessionReport.Session> Sessions)
{
    public sealed record Session(string WorkspaceId, string SessionId, string Title, string Engine, long UpdatedAt, bool Working);

    public JsonNode ToJson() => new JsonObject
    {
        ["access"] = Access.Wire(),
        ["chosen"] = Chosen,
        ["sessions"] = List(Sessions, session => new JsonObject
        {
            ["workspaceId"] = session.WorkspaceId,
            ["sessionId"] = session.SessionId,
            ["title"] = session.Title,
            ["engine"] = session.Engine,
            ["updatedAt"] = session.UpdatedAt,
            ["working"] = session.Working,
        }),
    };

    public static RunnerSessionReport FromJson(JsonNode? node)
    {
        const string type = nameof(RunnerSessionReport);
        return new RunnerSessionReport(RunnerAccessText.Parse(node.Str("access")) ?? throw Missing(type, "access"), Bool(node, "chosen", type),
            Items(node, "sessions").Select(session => new Session(Str(session, "workspaceId", type), Str(session, "sessionId", type), Str(session, "title", type),
                Str(session, "engine", type), Long(session, "updatedAt", type), Bool(session, "working", type))).ToValueList());
    }
}

internal static class RunnerText
{
    /// <summary>The first <paramref name="count"/> characters, counting a surrogate pair once, as Swift's <c>prefix</c> does.</summary>
    public static string Prefix(string text, int count)
    {
        if (text.Length <= count) return text;
        var enumerator = System.Globalization.StringInfo.GetTextElementEnumerator(text);
        var builder = new StringBuilder();
        var taken = 0;
        while (taken < count && enumerator.MoveNext())
        {
            builder.Append(enumerator.GetTextElement());
            taken++;
        }
        return builder.ToString();
    }

    /// <summary>Characters as Swift counts them: grapheme clusters.</summary>
    public static int Count(string text) => new System.Globalization.StringInfo(text).LengthInTextElements;
}
