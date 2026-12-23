using System.Text.Json.Nodes;
using SeyaliCore.Http;
using SeyaliCore.Remote;
using static SeyaliCore.Remote.WireJson;

namespace SeyaliCore.Handoff;

// The console's cloud handoff API, as `apps/seyali-admin/docs/cloud-handoff.md` describes it, ported from the Mac app's
// `HandoffWire.swift`. Times are epoch milliseconds, hashes lowercase hex sha256. Unknown fields are ignored.

/// <summary><c>{ code, message }</c>: why a session does not move, or why a handoff failed.</summary>
public sealed record HandoffReason(string Code, string Message)
{
    public static HandoffReason? FromJson(JsonNode? node) =>
        node is JsonObject ? new HandoffReason(Str(node, "code", nameof(HandoffReason)), node.Str("message") ?? "") : null;
}

public sealed record HandoffLimits(long MaxFolderBytes = 2_147_483_648, long MaxFileBytes = 104_857_600, int MaxFiles = 100_000, long MaxSessionBytes = 268_435_456)
{
    public static HandoffLimits FromJson(JsonNode? node)
    {
        var defaults = new HandoffLimits();
        return new HandoffLimits(node.Get("maxFolderBytes").AsLong() ?? defaults.MaxFolderBytes, node.Get("maxFileBytes").AsLong() ?? defaults.MaxFileBytes,
            node.Get("maxFiles").AsInt() ?? defaults.MaxFiles, node.Get("maxSessionBytes").AsLong() ?? defaults.MaxSessionBytes);
    }
}

/// <summary>What applies to this PC: <c>GET</c> and <c>PUT /v1/handoff/settings</c>.</summary>
public sealed record HandoffSettings
{
    public required bool OrganizationEnabled { get; init; }
    public required bool ComputerEnabled { get; init; }
    public required bool CloudAvailable { get; init; }
    public HandoffReason? CloudReason { get; init; }
    public HandoffLimits Limits { get; init; } = new();
    public long OfflineMoveMs { get; init; } = 120_000;
    public long RetentionMs { get; init; } = 604_800_000;
    public ValueList<string> DefaultIgnores { get; init; } = HandoffFileSet.DefaultIgnores;

    /// <summary>Checkpoints are saved only while the organization and this PC allow it and the console can run cloud sessions.</summary>
    public bool SavesCheckpoints => OrganizationEnabled && ComputerEnabled && CloudAvailable;

    public static HandoffSettings FromJson(JsonNode node)
    {
        const string type = nameof(HandoffSettings);
        return new HandoffSettings
        {
            OrganizationEnabled = Bool(node.Get("organization"), "enabled", type),
            ComputerEnabled = Bool(node.Get("computer"), "enabled", type),
            CloudAvailable = Bool(node.Get("cloud"), "available", type),
            CloudReason = HandoffReason.FromJson(node.Get("cloud").Get("reason")),
            Limits = HandoffLimits.FromJson(node.Get("limits")),
            OfflineMoveMs = node.Get("offlineMoveMs").AsLong() ?? 120_000,
            RetentionMs = node.Get("retentionMs").AsLong() ?? 604_800_000,
            DefaultIgnores = node.Get("defaultIgnores") is JsonArray ? StringList(node, "defaultIgnores") : HandoffFileSet.DefaultIgnores,
        };
    }
}

/// <summary><c>running</c>, <c>waiting</c> (for the person) or <c>idle</c>.</summary>
public enum HandoffSessionStatus
{
    Running,
    Waiting,
    Idle,
}

public enum HandoffState
{
    Local,
    Checkpointed,
    Moving,
    Cloud,
    Returning,
    Returned,
    Discarded,
    Failed,
    Other,
}

public static class HandoffText
{
    public static string Wire(this HandoffSessionStatus status) => status switch
    {
        HandoffSessionStatus.Running => "running",
        HandoffSessionStatus.Waiting => "waiting",
        _ => "idle",
    };

    public static HandoffState State(string? raw) => raw switch
    {
        "local" => HandoffState.Local,
        "checkpointed" => HandoffState.Checkpointed,
        "moving" => HandoffState.Moving,
        "cloud" => HandoffState.Cloud,
        "returning" => HandoffState.Returning,
        "returned" => HandoffState.Returned,
        "discarded" => HandoffState.Discarded,
        "failed" => HandoffState.Failed,
        _ => HandoffState.Other,
    };

    /// <summary>The session belongs to the cloud: the PC must not run, prompt or checkpoint it.</summary>
    public static bool InCloud(this HandoffState state) => state is HandoffState.Moving or HandoffState.Cloud or HandoffState.Returning;
}

/// <summary>The console's record for one session of this PC.</summary>
public sealed record HandoffRecord
{
    public sealed record CheckpointInfo(string CheckpointId, long StepAt, long? CommittedAt, int Files, long Bytes);

    public required string HandoffId { get; init; }
    public required string WorkspaceId { get; init; }
    public required string SessionId { get; init; }
    public required HandoffState State { get; init; }
    public string RawState { get; init; } = "";
    public string? SessionStatus { get; init; }
    public CheckpointInfo? Checkpoint { get; init; }
    public HandoffReason? Reason { get; init; }
    public HandoffReason? Error { get; init; }
    public long? MovedAt { get; init; }
    public bool ReturnReady { get; init; }
    public long? UpdatedAt { get; init; }
    /// <summary>Set on <c>GET /v1/handoff/returns</c> items once the package is ready.</summary>
    public string? PackagePath { get; init; }

    public static HandoffRecord? FromJson(JsonNode? node)
    {
        if (node is not JsonObject) return null;
        const string type = "Handoff";
        var raw = Str(node, "state", type);
        var checkpoint = node.Get("checkpoint");
        return new HandoffRecord
        {
            HandoffId = Str(node, "handoffId", type),
            WorkspaceId = Str(node, "workspaceId", type),
            SessionId = Str(node, "sessionId", type),
            State = HandoffText.State(raw),
            RawState = raw,
            SessionStatus = node.Str("sessionStatus"),
            Checkpoint = checkpoint is JsonObject
                ? new CheckpointInfo(Str(checkpoint, "checkpointId", type), Long(checkpoint, "stepAt", type), checkpoint.Get("committedAt").AsLong(),
                    Int(checkpoint, "files", type), Long(checkpoint, "bytes", type))
                : null,
            Reason = HandoffReason.FromJson(node.Get("reason")),
            Error = HandoffReason.FromJson(node.Get("error")),
            MovedAt = node.Get("movedAt").AsLong(),
            ReturnReady = node.Get("returnReady").AsBool() ?? false,
            UpdatedAt = node.Get("updatedAt").AsLong(),
            PackagePath = node.Str("packagePath"),
        };
    }

    public static ValueList<HandoffRecord> ListFromJson(JsonNode node) => Items(node, "items").Select(FromJson).OfType<HandoffRecord>().ToValueList();
}

/// <summary><c>PUT /v1/handoff/status</c>.</summary>
public sealed record HandoffStatusReport(string WorkspaceId, string SessionId, string FolderName, HandoffSessionStatus Status, long? LastStepAt)
{
    public JsonNode ToJson() => new JsonObject
    {
        ["workspaceId"] = WorkspaceId,
        ["sessionId"] = SessionId,
        ["folderName"] = FolderName,
        ["status"] = Status.Wire(),
        ["lastStepAt"] = Value(LastStepAt),
    };
}

/// <summary>One path of a checkpoint: a file with its hash, size and permission bits, or a symbolic link with its target.</summary>
public abstract record HandoffEntry(string Path)
{
    public sealed record File(string Path, string Sha256, long Size, int Mode) : HandoffEntry(Path);
    public sealed record Symlink(string Path, string Target) : HandoffEntry(Path);

    public JsonNode ToJson() => this switch
    {
        File file => new JsonObject { ["path"] = Path, ["kind"] = "file", ["sha256"] = file.Sha256, ["size"] = file.Size, ["mode"] = file.Mode },
        Symlink link => new JsonObject { ["path"] = Path, ["kind"] = "symlink", ["target"] = link.Target },
        _ => throw new InvalidOperationException(),
    };

    public static HandoffEntry FromJson(JsonNode? node)
    {
        const string type = nameof(HandoffEntry);
        var path = Str(node, "path", type);
        if (Str(node, "kind", type) == "symlink") return new Symlink(path, Str(node, "target", type));
        return new File(path, Str(node, "sha256", type), Long(node, "size", type), Int(node, "mode", type));
    }
}

/// <summary><c>{ sha256, size }</c> of a session export.</summary>
public sealed record HandoffBlobRef(string Sha256, long Size)
{
    public JsonNode ToJson() => new JsonObject { ["sha256"] = Sha256, ["size"] = Size };

    public static HandoffBlobRef FromJson(JsonNode? node) => new(Str(node, "sha256", nameof(HandoffBlobRef)), Long(node, "size", nameof(HandoffBlobRef)));
}

/// <summary><c>POST /v1/handoff/checkpoints</c>.</summary>
public sealed record HandoffBeginRequest(string WorkspaceId, string SessionId, string FolderName, HandoffSessionStatus SessionStatus, long StepAt,
    string? BaseCheckpointId, bool Git, ValueList<string> Ignores, HandoffBlobRef Session, ValueList<HandoffEntry> Files, ValueList<string> Deleted)
{
    public JsonNode ToJson() => new JsonObject
    {
        ["workspaceId"] = WorkspaceId,
        ["sessionId"] = SessionId,
        ["folderName"] = FolderName,
        ["sessionStatus"] = SessionStatus.Wire(),
        ["stepAt"] = StepAt,
        ["baseCheckpointId"] = Value(BaseCheckpointId),
        ["git"] = Git,
        ["ignores"] = Strings(Ignores),
        ["session"] = Session.ToJson(),
        ["files"] = List(Files, entry => entry.ToJson()),
        ["deleted"] = Strings(Deleted),
    };
}

/// <summary>The 201 answer of <c>POST /v1/handoff/checkpoints</c>.</summary>
public sealed record HandoffBeginAnswer(string CheckpointId, string HandoffId, ValueList<string> Missing, long? ExpiresAt, int Files, long Bytes)
{
    public static HandoffBeginAnswer FromJson(JsonNode node)
    {
        const string type = nameof(HandoffBeginAnswer);
        return new HandoffBeginAnswer(Str(node, "checkpointId", type), Str(node, "handoffId", type), StringList(node, "missing"), node.Get("expiresAt").AsLong(),
            Int(node, "files", type), Long(node, "bytes", type));
    }
}

/// <summary><c>POST /v1/handoff/checkpoints/:id/commit</c>.</summary>
public sealed record HandoffCommitAnswer(string CheckpointId, HandoffRecord Handoff)
{
    public static HandoffCommitAnswer FromJson(JsonNode node) =>
        new(Str(node, "checkpointId", nameof(HandoffCommitAnswer)), HandoffRecord.FromJson(node.Get("handoff")) ?? throw Missing(nameof(HandoffCommitAnswer), "handoff"));
}

/// <summary><c>PUT /v1/handoff/blobs/:sha256</c>.</summary>
public sealed record HandoffUploadAnswer(string Sha256, long Size, bool Created)
{
    public static HandoffUploadAnswer FromJson(JsonNode node) =>
        new(Str(node, "sha256", nameof(HandoffUploadAnswer)), Long(node, "size", nameof(HandoffUploadAnswer)), node.Get("created").AsBool() ?? false);
}

/// <summary><c>POST /v1/handoff/leave</c>: the PC is quitting and asks the console to move these sessions now.</summary>
public sealed record HandoffLeaveRequest(ValueList<HandoffLeaveRequest.Session> Sessions)
{
    public sealed record Session(string WorkspaceId, string SessionId, long? LastStepAt);

    public JsonNode ToJson() => new JsonObject
    {
        ["sessions"] = List(Sessions, session => new JsonObject { ["workspaceId"] = session.WorkspaceId, ["sessionId"] = session.SessionId, ["lastStepAt"] = Value(session.LastStepAt) }),
    };
}

public sealed record HandoffLeaveAnswer(ValueList<HandoffLeaveAnswer.Item> Items)
{
    public sealed record Item(string WorkspaceId, string SessionId, bool Moving, HandoffRecord? Handoff, HandoffReason? Reason);

    public static HandoffLeaveAnswer FromJson(JsonNode node) => new(WireJson.Items(node, "items").Select(item => new Item(Str(item, "workspaceId", "HandoffLeaveItem"),
        Str(item, "sessionId", "HandoffLeaveItem"), Bool(item, "moving", "HandoffLeaveItem"), HandoffRecord.FromJson(item.Get("handoff")), HandoffReason.FromJson(item.Get("reason")))).ToValueList());
}

public enum HandoffChangeAction
{
    Write,
    Delete,
}

public enum HandoffKind
{
    File,
    Symlink,
}

/// <summary>A path the cloud wrote or deleted, with the checkpoint's entry it started from.</summary>
public sealed record HandoffChange(string Path, HandoffChangeAction Action, HandoffKind? Kind = null, string? Sha256 = null, long? Size = null, int? Mode = null,
    string? Target = null, HandoffChange.BaseEntry? Base = null)
{
    public sealed record BaseEntry(HandoffKind Kind, string? Sha256, string? Target);

    private static HandoffKind? KindOf(string? text) => text switch
    {
        "file" => HandoffKind.File,
        "symlink" => HandoffKind.Symlink,
        _ => null,
    };

    public static HandoffChange FromJson(JsonNode? node)
    {
        const string type = nameof(HandoffChange);
        var action = Str(node, "action", type) == "delete" ? HandoffChangeAction.Delete : HandoffChangeAction.Write;
        var basis = node.Get("base");
        return new HandoffChange(Str(node, "path", type), action, KindOf(node.Str("kind")), node.Str("sha256"), node.Get("size").AsLong(), node.Get("mode").AsInt(),
            node.Str("target"), basis is JsonObject ? new BaseEntry(KindOf(basis.Str("kind")) ?? throw Missing(type, "base.kind"), basis.Str("sha256"), basis.Str("target")) : null);
    }
}

/// <summary><c>GET /v1/handoff/sessions/:id/return</c>: the cloud's session and its file changes.</summary>
public sealed record HandoffReturnPackage(string HandoffId, string WorkspaceId, string SessionId, string? BaseCheckpointId, long? CreatedAt, bool Resume,
    string? CloudStatus, string? ContinuePrompt, HandoffBlobRef Session, ValueList<HandoffChange> Changes, ValueList<HandoffReturnPackage.Skipped> SkippedPaths, long? ExpiresAt)
{
    public sealed record Skipped(string Path, string Reason);

    public static HandoffReturnPackage FromJson(JsonNode node)
    {
        const string type = nameof(HandoffReturnPackage);
        return new HandoffReturnPackage(Str(node, "handoffId", type), Str(node, "workspaceId", type), Str(node, "sessionId", type), node.Str("baseCheckpointId"),
            node.Get("createdAt").AsLong(), Bool(node, "resume", type), node.Str("cloudStatus"), node.Str("continuePrompt"),
            HandoffBlobRef.FromJson(Required(node, "session", type)), Items(node, "changes").Select(HandoffChange.FromJson).ToValueList(),
            Items(node, "skipped").Select(item => new Skipped(Str(item, "path", type), item.Str("reason") ?? "")).ToValueList(), node.Get("expiresAt").AsLong());
    }
}
