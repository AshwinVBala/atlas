using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.Engine;

public enum ToolStatus
{
    Preparing,
    Running,
    Completed,
    Failed,
}

/// <summary>What a tool call is doing, for one collapsible row.</summary>
public sealed record ToolActivity(string CallID, string Name, ToolStatus Status, JsonNode? Input, string RawInput, string Output, string? Error)
{
    private static readonly string[] SummaryKeys = ["description", "command", "filePath", "path", "pattern", "url", "query", "name"];

    /// <summary>One line describing the call, e.g. the command or the file it touches.</summary>
    public string Summary
    {
        get
        {
            if (Input is null) return OneLine(RawInput);
            foreach (var key in SummaryKeys)
                if (Input.Str(key) is { Length: > 0 } value) return OneLine(value);
            var text = Json.Canonical(Input);
            return text == "{}" ? "" : OneLine(text);
        }
    }

    public static string OneLine(string text, int limit = 140)
    {
        var line = text.Replace("\n", " ", StringComparison.Ordinal).Trim(' ', '\t');
        return line.Length > limit ? line[..limit] + "…" : line;
    }

    public static string OutputText(IEnumerable<JsonNode?> content) => string.Join("\n", content.Select(item => item.Str("type") switch
    {
        "text" => item.Str("text"),
        "file" => "[file] " + (item.Str("name") ?? item.Str("uri") ?? ""),
        _ => null,
    }).OfType<string>());

    /// <summary>A tool call as one sentence: "Ran echo hello", "Read notes.md", "Couldn't edit plan.md".</summary>
    public ToolSentence Sentence
    {
        get
        {
            string Value(params string[] keys)
            {
                foreach (var key in keys)
                    if (Input.Str(key) is { Length: > 0 } text) return OneLine(text);
                return "";
            }
            string FileName(params string[] keys)
            {
                var path = Value(keys);
                if (path.Length == 0) return "";
                var last = path.TrimEnd('/', '\\');
                var cut = last.LastIndexOfAny(['/', '\\']);
                last = cut >= 0 ? last[(cut + 1)..] : last;
                return last.Length == 0 ? path : last;
            }
            var running = Status is ToolStatus.Preparing or ToolStatus.Running;
            var failed = Status == ToolStatus.Failed;
            string Verb(string present, string past, string failure) => failed ? failure : running ? present : past;
            switch (Name.ToLowerInvariant())
            {
                case "shell" or "bash":
                    var command = Value("command");
                    return new ToolSentence(Verb("Running", "Ran", "Couldn't run"), command.Length == 0 ? Value("description") : command, command.Length > 0);
                case "read":
                    return new ToolSentence(Verb("Reading", "Read", "Couldn't read"), FileName("filePath", "path"), true);
                case "write":
                    return new ToolSentence(Verb("Writing", "Wrote", "Couldn't write"), FileName("filePath", "path"), true);
                case "edit" or "multiedit" or "patch" or "apply_patch":
                    return new ToolSentence(Verb("Editing", "Edited", "Couldn't edit"), FileName("filePath", "path"), true);
                case "glob" or "grep" or "search" or "codesearch":
                    return new ToolSentence(Verb("Searching for", "Searched for", "Couldn't search for"), Value("pattern", "query"), true);
                case "list" or "ls":
                    return new ToolSentence(Verb("Listing", "Listed", "Couldn't list"), FileName("path"), true);
                case "webfetch" or "fetch":
                    return new ToolSentence(Verb("Opening", "Opened", "Couldn't open"), Value("url"), false);
                case "websearch":
                    return new ToolSentence(Verb("Searching the web for", "Searched the web for", "Couldn't search the web for"), Value("query"), false);
                case "todowrite" or "todoread":
                    return new ToolSentence(Verb("Updating the plan", "Updated the plan", "Couldn't update the plan"), "", false);
                case "task":
                    return new ToolSentence(Verb("Working on", "Worked on", "Couldn't finish"), Value("description"), false);
                default:
                    return new ToolSentence(Verb("Using", "Used", "Couldn't use"), Name.Replace('_', ' '), false);
            }
        }
    }
}

/// <summary>A tool call as one sentence. <see cref="Detail"/> is drawn monospaced when <see cref="IsCode"/>.</summary>
public sealed record ToolSentence(string Verb, string Detail, bool IsCode);

public abstract record PartKind
{
    public sealed record Text(string Value) : PartKind;
    public sealed record Reasoning(string Value) : PartKind;
    public sealed record Tool(ToolActivity Activity) : PartKind;
}

public sealed record TranscriptPart(string Id, PartKind Kind);

public enum MessageRole
{
    User,
    Assistant,
    Notice,
}

public sealed class TranscriptMessage
{
    public required string Id { get; init; }
    public required MessageRole Role { get; init; }
    public List<TranscriptPart> Parts { get; init; } = [];
    public string? Error { get; set; }
    public bool Streaming { get; set; }
    /// <summary>When the message was sent or the step started, and when the step finished, in milliseconds since 1970.</summary>
    public double? Created { get; set; }
    public double? Completed { get; set; }
    /// <summary>The model that wrote an assistant message.</summary>
    public EngineModelRef? Model { get; set; }
    /// <summary>Images and files the person attached to their message.</summary>
    public IReadOnlyList<TranscriptAttachment> Attachments { get; init; } = [];
    /// <summary>Goes up on every change, so a view can tell which rows to redraw.</summary>
    public int Revision { get; set; }

    public string Text => string.Join("\n\n", Parts.Select(part => part.Kind).OfType<PartKind.Text>().Select(text => text.Value));
}

/// <summary>
/// The messages of one session, built from <c>GET /api/session/:id/message</c> and kept current by applying stream
/// events. Pure logic, so the streaming rules are unit tested without an engine.
/// </summary>
public sealed class Transcript
{
    public string SessionID { get; }
    public List<TranscriptMessage> Messages { get; } = [];
    /// <summary>True between <c>session.execution.started</c> and its end.</summary>
    public bool Running { get; private set; }
    /// <summary>The last execution failure, shown under the transcript.</summary>
    public string? Failure { get; private set; }
    public int Revision { get; private set; }

    public Transcript(string sessionID) => SessionID = sessionID;

    public Transcript(string sessionID, IEnumerable<EngineMessage> messages, bool running = false)
    {
        SessionID = sessionID;
        Running = running;
        Load(messages);
    }

    public void Load(IEnumerable<EngineMessage> engineMessages)
    {
        Messages.Clear();
        Failure = null;
        foreach (var message in engineMessages)
        {
            switch (message)
            {
                case EngineMessage.User user:
                    Messages.Add(new TranscriptMessage
                    {
                        Id = user.Id, Role = MessageRole.User, Parts = [new TranscriptPart("text", new PartKind.Text(user.Text))],
                        Created = user.Created > 0 ? user.Created : null, Attachments = user.Files,
                    });
                    break;
                case EngineMessage.Assistant { Message: var assistant }:
                    var parts = new List<TranscriptPart>();
                    var textOrdinal = 0;
                    var reasoningOrdinal = 0;
                    foreach (var content in assistant.Content)
                    {
                        switch (content)
                        {
                            case EngineContent.Text text:
                                parts.Add(new TranscriptPart($"text-{textOrdinal++}", new PartKind.Text(text.Value)));
                                break;
                            case EngineContent.Reasoning reasoning:
                                parts.Add(new TranscriptPart($"reasoning-{reasoningOrdinal++}", new PartKind.Reasoning(reasoning.Value)));
                                break;
                            case EngineContent.Tool tool:
                                parts.Add(new TranscriptPart($"tool-{tool.Call.Id}", new PartKind.Tool(Activity(tool.Call))));
                                break;
                        }
                    }
                    Messages.Add(new TranscriptMessage
                    {
                        Id = assistant.Id, Role = MessageRole.Assistant, Parts = parts, Error = assistant.Error is { } failure ? GuardRefusal.PlainMessage(failure.Message) : null,
                        Streaming = !assistant.Completed && Running, Created = assistant.CreatedAt, Completed = assistant.CompletedAt, Model = assistant.Model,
                    });
                    break;
                case EngineMessage.Notice notice:
                    Messages.Add(new TranscriptMessage { Id = notice.Id, Role = MessageRole.Notice, Parts = [new TranscriptPart("text", new PartKind.Text(notice.Text))] });
                    break;
                case EngineMessage.Shell shell:
                    var activity = new ToolActivity(shell.Id, "shell", ToolStatus.Completed, new JsonObject { ["command"] = shell.Command }, shell.Command, shell.Output ?? "", null);
                    Messages.Add(new TranscriptMessage { Id = shell.Id, Role = MessageRole.Notice, Parts = [new TranscriptPart($"tool-{shell.Id}", new PartKind.Tool(activity))] });
                    break;
                case EngineMessage.Idle idle:
                    Failure = idle.Outcome == "failed" ? (idle.Error is { } failed ? GuardRefusal.PlainMessage(failed.Message) : "The agent stopped with an error.") : null;
                    break;
            }
        }
        Revision++;
    }

    public static ToolActivity Activity(EngineToolCall call)
    {
        var status = call.Status switch
        {
            "streaming" => ToolStatus.Preparing,
            "completed" => ToolStatus.Completed,
            "error" => ToolStatus.Failed,
            _ => ToolStatus.Running,
        };
        return new ToolActivity(call.Id, call.Name, status, call.Input, call.RawInput ?? "", ToolActivity.OutputText(call.Content), call.Error?.Message);
    }

    /// <summary>Applies one stream event. Returns true when anything visible changed.</summary>
    public bool Apply(EngineEvent e)
    {
        if (e.SessionID != SessionID) return false;
        var changed = ApplyChange(e);
        if (changed) Revision++;
        return changed;
    }

    private bool ApplyChange(EngineEvent e)
    {
        switch (e.Type)
        {
            case "session.execution.started":
                Running = true;
                Failure = null;
                return true;
            case "session.execution.succeeded" or "session.execution.interrupted":
                Running = false;
                FinishStreaming(e.Created);
                return true;
            case "session.execution.failed":
                Running = false;
                Failure = e.ErrorMessage ?? "The agent stopped with an error.";
                FinishStreaming(e.Created);
                return true;
            case "session.inbox.enqueued":
            {
                var id = e.Data.Str("inboxID");
                var item = e.Data.Get("item");
                if (id is null || item.Str("type") != "user" || Messages.Any(message => message.Id == id)) return false;
                var payload = item.Get("payload");
                var files = (payload.Get("files").AsArrayOrNull() ?? []).Select(EngineFile.FromJson).OfType<EngineFile>().ToList();
                Messages.Add(new TranscriptMessage
                {
                    Id = id, Role = MessageRole.User, Parts = [new TranscriptPart("text", new PartKind.Text(payload.Str("text") ?? ""))],
                    Created = e.Created, Attachments = EngineFile.Attachments(files, id),
                });
                return true;
            }
            case "session.inbox.cancelled":
            {
                var id = e.Data.Str("inboxID");
                var index = Messages.FindIndex(message => message.Id == id);
                if (id is null || index < 0) return false;
                Messages.RemoveAt(index);
                return true;
            }
            case "session.step.started":
            {
                if (e.MessageID is not { } id) return false;
                var message = Assistant(id);
                message.Created ??= e.Created;
                if (message.Model is null && EngineModelRef.FromJson(e.Data.Get("model")) is { } model) message.Model = model;
                message.Revision++;
                return true;
            }
            case "session.step.failed":
            {
                if (e.MessageID is not { } id) return false;
                var message = Assistant(id);
                message.Error = e.ErrorMessage;
                message.Streaming = false;
                message.Completed = e.Created ?? message.Completed;
                message.Revision++;
                return true;
            }
            case "session.step.ended":
            {
                var message = Messages.Find(item => item.Id == e.MessageID);
                if (message is null) return false;
                message.Streaming = false;
                message.Completed = e.Created ?? message.Completed;
                message.Revision++;
                return true;
            }
            case "session.text.started": return UpdateText(e, false, _ => "");
            case "session.text.delta": return UpdateText(e, false, current => current + (e.Delta ?? ""));
            case "session.text.ended": return UpdateText(e, false, current => e.Text ?? current);
            case "session.reasoning.started": return UpdateText(e, true, _ => "");
            case "session.reasoning.delta": return UpdateText(e, true, current => current + (e.Delta ?? ""));
            case "session.reasoning.ended": return UpdateText(e, true, current => e.Text ?? current);
            case "session.tool.input.started":
                return UpdateTool(e, activity => activity with { Name = e.Data.Str("name") ?? activity.Name, Status = ToolStatus.Preparing });
            case "session.tool.input.delta":
                return UpdateTool(e, activity => activity with { RawInput = activity.RawInput + (e.Delta ?? "") });
            case "session.tool.input.ended":
                return UpdateTool(e, activity => activity with { RawInput = e.Text ?? activity.RawInput });
            case "session.tool.called":
                return UpdateTool(e, activity => activity with { Input = e.Data.Get("input")?.DeepClone(), Status = ToolStatus.Running });
            case "session.tool.success":
                return UpdateTool(e, activity => activity with { Status = ToolStatus.Completed, Output = ToolActivity.OutputText(e.Data.Get("content").AsArrayOrNull() ?? []) });
            case "session.tool.failed":
                return UpdateTool(e, activity => activity with
                {
                    Status = ToolStatus.Failed, Error = e.ErrorMessage, Output = ToolActivity.OutputText(e.Data.Get("content").AsArrayOrNull() ?? []),
                });
            default:
                return false;
        }
    }

    private TranscriptMessage Assistant(string id)
    {
        var found = Messages.Find(message => message.Id == id);
        if (found is not null) return found;
        var created = new TranscriptMessage { Id = id, Role = MessageRole.Assistant, Streaming = true };
        Messages.Add(created);
        return created;
    }

    private bool UpdateText(EngineEvent e, bool reasoning, Func<string, string> change)
    {
        if (e.MessageID is not { } id) return false;
        var message = Assistant(id);
        var partID = $"{(reasoning ? "reasoning" : "text")}-{e.Ordinal}";
        var index = message.Parts.FindIndex(part => part.Id == partID);
        var current = index >= 0 ? message.Parts[index].Kind switch
        {
            PartKind.Text text => text.Value,
            PartKind.Reasoning thought => thought.Value,
            _ => "",
        } : "";
        var next = change(current);
        PartKind kind = reasoning ? new PartKind.Reasoning(next) : new PartKind.Text(next);
        if (index >= 0) message.Parts[index] = message.Parts[index] with { Kind = kind };
        else message.Parts.Add(new TranscriptPart(partID, kind));
        message.Revision++;
        return true;
    }

    private bool UpdateTool(EngineEvent e, Func<ToolActivity, ToolActivity> change)
    {
        if (e.MessageID is not { } id || e.CallID is not { } callID) return false;
        var message = Assistant(id);
        var partID = $"tool-{callID}";
        var index = message.Parts.FindIndex(part => part.Id == partID);
        if (index >= 0 && message.Parts[index].Kind is PartKind.Tool tool)
        {
            message.Parts[index] = message.Parts[index] with { Kind = new PartKind.Tool(change(tool.Activity)) };
        }
        else
        {
            var activity = new ToolActivity(callID, e.Data.Str("name") ?? "tool", ToolStatus.Preparing, null, "", "", null);
            message.Parts.Add(new TranscriptPart(partID, new PartKind.Tool(change(activity))));
        }
        message.Revision++;
        return true;
    }

    private void FinishStreaming(double? time)
    {
        foreach (var message in Messages.Where(message => message.Streaming))
        {
            message.Streaming = false;
            message.Completed ??= time;
            message.Revision++;
        }
    }
}
