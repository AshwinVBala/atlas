using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.Remote;

// How a local session looks from the phone: its state, transcript pages and what it waits on. Pure functions over the
// engine's messages, ported from the Mac app's `RunnerTranscript.swift` (itself from the Electron runner), with the
// console's limits.

public static partial class RunnerTranscript
{
    internal const int TextLimit = 20_000;
    internal const int ReasoningLimit = 4_000;
    internal const int ToolFieldLimit = 2_000;
    internal const int PartsLimit = 200;
    internal const int ToolCallsLimit = 200;
    internal const int ToolBudgetBytes = 64 * 1024;
    internal const int PageBudgetBytes = 224 * 1024;
    internal const int MessageLimit = 2_000;
    internal const int LatestStepLimit = 120;
    public const int PendingItemsLimit = 5;

    /// <summary>What one look at a session says: the doc's session states.</summary>
    public sealed record State(RunnerStatus Status, RunnerWaitingFor? WaitingFor, string? FinalText, RunnerError? Error, int MessageCount,
        string? LastUserMessageId, bool RepliedAfterLastUser);

    /// <summary>The user and assistant messages, the only ones the phone sees.</summary>
    public static List<EngineMessage> Visible(IReadOnlyList<EngineMessage> messages) =>
        messages.Where(message => message is EngineMessage.User or EngineMessage.Assistant).ToList();

    /// <summary>Running, waiting on the person (only while running), failed (the current turn's last reply or its end failed) or idle with the last answer.</summary>
    public static State StateOf(IReadOnlyList<EngineMessage> messages, bool running, RunnerWaitingFor? waitingFor)
    {
        var shown = Visible(messages);
        var lastUser = -1;
        for (var index = messages.Count - 1; index >= 0; index--)
        {
            if (messages[index] is not EngineMessage.User) continue;
            lastUser = index;
            break;
        }
        var turn = lastUser >= 0 ? messages.Skip(lastUser + 1).ToList() : messages.ToList();
        var replies = turn.OfType<EngineMessage.Assistant>().Select(item => item.Message).ToList();
        var lastUserId = lastUser >= 0 ? messages[lastUser].Id : null;
        var replied = replies.Any(HasOutput);
        RunnerError? failure = null;
        if (replies.LastOrDefault(reply => reply.Error is not null)?.Error is { } error) failure = Classify(error);
        foreach (var message in turn)
            if (message is EngineMessage.Idle idle)
                failure = idle.Outcome == "failed" ? Classify(idle.Error ?? new EngineError(null, "The agent stopped with an error.")) : null;
        var state = new State(RunnerStatus.Idle, null, null, null, shown.Count, lastUserId, replied);
        if (failure is not null && !running) return state with { Status = RunnerStatus.Error, Error = failure };
        if (running && waitingFor is not null) return state with { Status = RunnerStatus.Waiting, WaitingFor = waitingFor };
        if (running) return state with { Status = RunnerStatus.Running };
        var text = Enumerable.Reverse(replies).Select(ReplyText).FirstOrDefault(value => value.Length > 0);
        return text is null ? state : state with { FinalText = RunnerText.Prefix(text, TextLimit) };
    }

    /// <summary>
    /// One page of the transcript. Cursors are message ids: from <c>start</c> a page goes forward after the cursor, from
    /// <c>end</c> backward before it. Pages stop early to stay within the console's 256 KiB answer.
    /// </summary>
    public static RunnerReadResult Page(IReadOnlyList<EngineMessage> messages, RunnerReadInput input, string? title, bool running,
        RunnerPending? pending, IReadOnlyList<RunnerPending>? pendingItems, bool completeHistory)
    {
        var shown = Visible(messages);
        var limit = Math.Clamp(input.Limit, 1, 100);
        var cursorIndex = -1;
        if (input.Cursor is { } cursor)
        {
            cursorIndex = shown.FindIndex(message => message.Id == cursor);
            if (cursorIndex < 0) throw new RunnerFailure("invalid_cursor", $"No message {cursor} in this session; read again without a cursor.");
        }
        var forward = input.From == "start";
        var page = new List<RunnerTranscriptMessage>();
        var bytes = 0;
        var index = forward ? (input.Cursor is not null ? cursorIndex + 1 : 0) : (input.Cursor is not null ? cursorIndex - 1 : shown.Count - 1);
        while (index >= 0 && index < shown.Count && page.Count < limit)
        {
            var mapped = TranscriptMessage(shown[index]);
            var size = JsonBytes(mapped.ToJson());
            if (page.Count > 0 && bytes + size > PageBudgetBytes) break;
            page.Add(mapped);
            bytes += size;
            index += forward ? 1 : -1;
        }
        var more = index >= 0 && index < shown.Count;
        if (!forward) page.Reverse();
        var observed = StateOf(messages, running, pending?.Kind);
        return new RunnerReadResult
        {
            Title = title is null ? null : RunnerText.Prefix(title, 240),
            Status = observed.Status,
            WaitingFor = observed.Status == RunnerStatus.Waiting ? observed.WaitingFor : null,
            LastError = observed.Error,
            MessageCount = shown.Count,
            From = forward ? "start" : "end",
            Messages = page,
            NextCursor = more && page.Count > 0 ? (forward ? page[^1].Id : page[0].Id) : null,
            HistoryScope = completeHistory ? "full" : "context",
            Pending = pending,
            PendingItems = pendingItems?.Take(PendingItemsLimit).ToValueList(),
        };
    }

    internal static int JsonBytes(JsonNode node) => Encoding.UTF8.GetByteCount(node.ToJsonString());

    internal static bool HasOutput(EngineAssistantMessage reply) => reply.Content.Any(content => content switch
    {
        EngineContent.Tool => true,
        EngineContent.Text text => text.Value.Trim().Length > 0,
        EngineContent.Reasoning reasoning => reasoning.Value.Trim().Length > 0,
        _ => false,
    });

    internal static string ReplyText(EngineAssistantMessage reply) =>
        string.Join("\n\n", reply.Content.OfType<EngineContent.Text>().Select(text => text.Value.Trim()).Where(text => text.Length > 0));

    /// <summary>A turn's failure as the phone shows it. A provider's credential refusal is named; anything else keeps the engine's message.</summary>
    internal static RunnerError Classify(EngineError error)
    {
        var text = $"{error.Type ?? ""} {error.Message}";
        if (error.Type == "ProviderAuthError" || CredentialRefusal().IsMatch(text))
            return new RunnerError("provider_auth_failed", "The model provider rejected its credentials.");
        return new RunnerError("execution_failed", RunnerText.Prefix(error.Message, MessageLimit));
    }

    [GeneratedRegex(@"invalid\s+api\s+key|authentication\s+failed|unauthori[sz]ed|\b401\b", RegexOptions.IgnoreCase)]
    private static partial Regex CredentialRefusal();

    internal static long? Millis(double? value) => value is { } number && double.IsFinite(number) && number >= 0 ? (long)number : null;

    private static (string? Text, bool Cut) Bounded(string? text)
    {
        if (text is null) return (null, false);
        return RunnerText.Count(text) > ToolFieldLimit ? (RunnerText.Prefix(text, ToolFieldLimit), true) : (text, false);
    }

    internal static RunnerToolCall ToolCall(EngineToolCall call)
    {
        var inputText = call.Input is not null ? Json.Canonical(call.Input) : call.RawInput;
        var output = ToolActivity.OutputText(call.Content);
        var (input, inputCut) = Bounded(inputText);
        var (outText, outputCut) = Bounded(output.Length == 0 ? null : output);
        var (error, errorCut) = Bounded(call.Error?.Message);
        return new RunnerToolCall(RunnerText.Prefix(call.Id, 240), RunnerText.Prefix(call.Name, 240), RunnerText.Prefix(call.Status, 60),
            input, outText, error, inputCut || outputCut || errorCut);
    }

    /// <summary>Past the per-message budget a tool step keeps its name and status only.</summary>
    private static RunnerToolCall WithinBudget(RunnerToolCall call, ref int budget)
    {
        var size = JsonBytes(call.ToJson());
        if (size > budget)
        {
            budget = 0;
            return call with
            {
                Truncated = call.Truncated || call.Input is not null || call.Output is not null || call.Error is not null,
                Input = null,
                Output = null,
                Error = null,
            };
        }
        budget -= size;
        return call;
    }

    internal static RunnerTranscriptMessage TranscriptMessage(EngineMessage message)
    {
        switch (message)
        {
            case EngineMessage.User user:
            {
                var trimmed = user.Text.Trim();
                var images = user.Files.Take(PartsLimit - 1).Select(file => (RunnerTranscriptPart)new RunnerTranscriptPart.Image(RunnerText.Prefix(file.Mime, 100),
                    file.Name is null ? null : RunnerText.Prefix(file.Name, 200), file.ByteCount)).ToList();
                if (trimmed.Length > 0) images.Add(new RunnerTranscriptPart.Text(RunnerText.Prefix(trimmed, TextLimit)));
                return new RunnerTranscriptMessage(RunnerText.Prefix(user.Id, 240), RunnerRole.User, user.Created > 0 ? Millis(user.Created) : null,
                    RunnerText.Prefix(trimmed, TextLimit), RunnerText.Count(trimmed) > TextLimit, [], null, images, null);
            }
            case EngineMessage.Assistant assistant:
            {
                var reply = assistant.Message;
                var text = ReplyText(reply);
                var tools = reply.Content.OfType<EngineContent.Tool>().Select(tool => tool.Call).ToList();
                var toolBudget = ToolBudgetBytes;
                var calls = new List<RunnerToolCall>();
                foreach (var call in tools.Take(ToolCallsLimit)) calls.Add(WithinBudget(ToolCall(call), ref toolBudget));
                var parts = new List<RunnerTranscriptPart>();
                var partBudget = ToolBudgetBytes;
                var prose = TextLimit;
                foreach (var content in reply.Content)
                {
                    if (parts.Count >= PartsLimit) break;
                    switch (content)
                    {
                        case EngineContent.Text value when value.Value.Trim().Length > 0:
                            var kept = RunnerText.Prefix(value.Value, Math.Max(0, Math.Min(TextLimit, prose)));
                            prose -= RunnerText.Count(kept);
                            parts.Add(new RunnerTranscriptPart.Text(kept));
                            break;
                        case EngineContent.Reasoning value when value.Value.Trim().Length > 0:
                            var thought = RunnerText.Prefix(value.Value, Math.Max(0, Math.Min(ReasoningLimit, prose)));
                            prose -= RunnerText.Count(thought);
                            parts.Add(new RunnerTranscriptPart.Reasoning(thought));
                            break;
                        case EngineContent.Tool tool:
                            parts.Add(new RunnerTranscriptPart.Tool(WithinBudget(ToolCall(tool.Call), ref partBudget), null));
                            break;
                    }
                }
                return new RunnerTranscriptMessage(RunnerText.Prefix(reply.Id, 240), RunnerRole.Assistant, Millis(reply.CreatedAt), RunnerText.Prefix(text, TextLimit),
                    RunnerText.Count(text) > TextLimit || tools.Count > ToolCallsLimit, calls, reply.Error is null ? null : Classify(reply.Error), parts, Millis(reply.CompletedAt));
            }
            default:
                return new RunnerTranscriptMessage(message.Id, RunnerRole.Assistant, null, "", false, [], null, null, null);
        }
    }

    // Latest step

    /// <summary>The last tool step of the current turn as a sentence ("Ran the tests", "Read plan.md"), or null.</summary>
    public static string? LatestStep(IReadOnlyList<EngineMessage> messages)
    {
        foreach (var message in messages.Reverse())
        {
            switch (message)
            {
                case EngineMessage.User:
                    return null;
                case EngineMessage.Assistant assistant:
                    foreach (var content in assistant.Message.Content.Reverse())
                        if (content is EngineContent.Tool tool && StepSentence(tool.Call) is { } sentence) return ClipStep(sentence);
                    break;
            }
        }
        return null;
    }

    internal static string? StepSentence(EngineToolCall call)
    {
        var tool = call.Name.Trim(' ', '\t');
        if (tool.Length == 0) return null;
        var input = call.Input ?? (call.RawInput is { } raw ? Json.Parse(raw) : null);
        string? Field(params string[] names)
        {
            foreach (var name in names)
                if (input.Str(name)?.Trim() is { Length: > 0 } value) return value;
            return null;
        }
        static string Capitalized(string text) => text.Length == 0 ? text : char.ToUpperInvariant(text[0]) + text[1..];
        switch (tool.ToLowerInvariant())
        {
            case "bash" or "shell":
                return Field("description") is { } description ? $"Ran {Capitalized(description)}" : "Ran a command";
            case "read" or "write" or "edit" or "multiedit" or "patch":
                var lower = tool.ToLowerInvariant();
                var verb = lower == "read" ? "Read" : lower == "write" ? "Wrote" : "Edited";
                return Field("filePath", "path", "file") is { } path ? $"{verb} {LastComponent(path)}" : $"{verb} a file";
            case "grep" or "glob":
                return Field("pattern", "query") is { } pattern ? $"Searched for \"{pattern}\"" : "Searched files";
            case "websearch" or "web_search":
                return Field("query") is { } query ? $"Searched web {query}" : "Searched the web";
            case "webfetch" or "fetch":
                if (Field("url") is not { } url) return "Opened a page";
                return $"Opened {(Uri.TryCreate(url, UriKind.Absolute, out var parsed) && parsed.Host.Length > 0 ? parsed.Host : url)}";
            case "task":
                if (Field("description") is not { } helper) return "Asked a helper";
                return $"Asked a helper to {char.ToLowerInvariant(helper[0])}{helper[1..]}";
            case "todowrite" or "todoread":
                return "Updated the plan";
            default:
                return $"Used {tool}";
        }
    }

    /// <summary>The file name of a path written with either slash.</summary>
    private static string LastComponent(string path)
    {
        var trimmed = path.TrimEnd('/', '\\');
        var cut = trimmed.LastIndexOfAny(['/', '\\']);
        return cut >= 0 ? trimmed[(cut + 1)..] : trimmed.Length == 0 ? path : trimmed;
    }

    private static string ClipStep(string text)
    {
        var line = string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return RunnerText.Count(line) > LatestStepLimit ? RunnerText.Prefix(line, LatestStepLimit - 1) + "…" : line;
    }

    // Pending requests

    private static readonly Dictionary<string, string> PermissionTitles = new()
    {
        ["bash"] = "Run a command", ["shell"] = "Run a command", ["edit"] = "Edit files", ["write"] = "Write files", ["read"] = "Read files",
        ["webfetch"] = "Fetch a web page", ["websearch"] = "Search the web", ["external_directory"] = "Use a folder outside the workspace",
        ["task"] = "Start a helper", ["doom_loop"] = "Keep repeating the same step",
    };

    private static string Words(string value)
    {
        var spaced = new StringBuilder();
        char? previous = null;
        foreach (var character in value)
        {
            if (previous is { } before && char.IsUpper(character) && (char.IsLower(before) || char.IsDigit(before))) spaced.Append(' ');
            spaced.Append(character is '_' or '-' or '.' ? ' ' : character);
            previous = character;
        }
        var trimmed = spaced.ToString().Trim(' ', '\t').ToLowerInvariant();
        return trimmed.Length == 0 ? "Use a tool" : char.ToUpperInvariant(trimmed[0]) + trimmed[1..];
    }

    /// <summary>A permission request as the phone shows it: what it asks in words, and the command when it runs one.</summary>
    public static RunnerPending Pending(PermissionRequest request)
    {
        var action = request.Action;
        var described = request.Metadata.Str("description")?.Trim() ?? "";
        var command = request.Metadata.Str("command")?.Trim();
        if (string.IsNullOrEmpty(command))
        {
            command = action is "bash" or "shell" ? request.Resources.FirstOrDefault()?.Trim() : null;
            if (command is { Length: 0 }) command = null;
        }
        var detail = described.Length == 0 ? string.Join(", ", request.Resources.Where(resource => resource != command)) : described;
        return new RunnerPending.Permission(RunnerText.Prefix(request.Id, 240), RunnerText.Prefix(PermissionTitles.GetValueOrDefault(action) ?? Words(action), 240),
            RunnerText.Prefix(detail, 2000), command is null ? null : RunnerText.Prefix(command, 2000));
    }

    /// <summary>A pending form and how each answer maps back to its field.</summary>
    public sealed record Form(RunnerPending Pending, ValueList<FormField> Fields, IReadOnlyDictionary<string, JsonNode> Preset, bool Answerable);

    /// <summary><see cref="Type"/> is <c>text</c>, <c>boolean</c>, <c>number</c> or <c>integer</c>.</summary>
    public sealed record FormField(string Key, string Type, bool Multiple, IReadOnlyDictionary<string, string> Values, double? Minimum, double? Maximum, ValueList<FormCondition> When);

    public sealed record FormCondition(string Key, bool Equal, JsonNode Value);

    /// <summary>
    /// An engine form as questions. Yes/no fields offer Yes and No, number fields take a typed number, hidden fields keep
    /// their default. A form with a link to open is shown but cannot be answered from the phone.
    /// </summary>
    public static Form? FormOf(JsonNode? row)
    {
        if (row.Str("id") is not { Length: > 0 } id || row.Get("fields") is not JsonArray { Count: > 0 } rawFields) return null;
        var requestId = RunnerText.Prefix(id, 240);
        var preset = new Dictionary<string, JsonNode>();
        var asked = new List<JsonNode?>();
        JsonNode? external = null;
        foreach (var field in rawFields)
        {
            if (field.Str("key") is not { } key || field.Str("type") is not { } type) return null;
            if (type == "external") external ??= field;
            else if (field.Get("hidden").AsBool() != true) asked.Add(field);
            else if (field.Get("default") is { } value && IsFormValue(value)) preset[key] = value.DeepClone();
        }
        if (external is not null || asked.Count == 0)
        {
            var title = external.Str("title") ?? row.Str("title") ?? "";
            var question = external is not null ? "This step opens a link, so it can't be answered from here." : "This step can't be answered from here.";
            return new Form(new RunnerPending.Question(requestId, [new RunnerQuestion(RunnerText.Prefix(title, 240), question, [], false, false)]), [],
                new Dictionary<string, JsonNode>(), false);
        }
        var fields = asked.Take(10).ToList();
        var questions = fields.Select(field =>
        {
            var type = field.Str("type") ?? "string";
            ValueList<RunnerQuestionOption> options = type == "boolean"
                ? [new RunnerQuestionOption("Yes"), new RunnerQuestionOption("No")]
                : WireJson.Items(field, "options").Take(50).Select(option => option.Str("label") is { Length: > 0 } label
                    ? new RunnerQuestionOption(RunnerText.Prefix(label, 240), RunnerText.Prefix(option.Str("description") ?? "", 1000)) : null)
                    .OfType<RunnerQuestionOption>().ToValueList();
            var custom = type == "boolean" ? false : type is "number" or "integer" ? true : field.Get("custom").AsBool() != false;
            return new RunnerQuestion(RunnerText.Prefix(field.Str("title") ?? "", 240), RunnerText.Prefix(field.Str("description") ?? field.Str("title") ?? "", 2000),
                options, type == "multiselect", custom);
        }).ToValueList();
        var mapped = fields.Select(field =>
        {
            var type = field.Str("type") ?? "string";
            var values = new Dictionary<string, string>();
            foreach (var option in WireJson.Items(field, "options"))
                if (option.Str("label") is { } label && option.Str("value") is { } value) values[label] = value;
            var conditions = WireJson.Items(field, "when").Select(condition =>
                condition.Str("key") is { } key && condition.Str("op") is { } op && condition.Get("value") is { } value
                    ? new FormCondition(key, op == "eq", value.DeepClone()) : null).OfType<FormCondition>().ToValueList();
            return new FormField(field.Str("key") ?? "", type is "boolean" or "number" or "integer" ? type : "text", type == "multiselect", values,
                field.Get("minimum").AsDouble(), field.Get("maximum").AsDouble(), conditions);
        }).ToValueList();
        return new Form(new RunnerPending.Question(requestId, questions), mapped, preset, true);
    }

    private static bool IsFormValue(JsonNode value) => value switch
    {
        JsonValue scalar when scalar.GetValueKind() is System.Text.Json.JsonValueKind.String or System.Text.Json.JsonValueKind.True or System.Text.Json.JsonValueKind.False => true,
        JsonValue number when number.GetValueKind() == System.Text.Json.JsonValueKind.Number => number.AsDouble() is { } d && double.IsFinite(d),
        JsonArray items => items.All(item => item.AsString() is not null),
        _ => false,
    };

    /// <summary>Why answers don't fit the live question (one answer per question, one choice unless it takes several, free text only where accepted), or null.</summary>
    public static string? AnswerRefusal(IReadOnlyList<RunnerQuestion> questions, IReadOnlyList<IReadOnlyList<string>> answers)
    {
        if (answers.Count != questions.Count)
            return $"Expected {questions.Count} answer{(questions.Count == 1 ? "" : "s")}, one per question, got {answers.Count}.";
        for (var index = 0; index < questions.Count; index++)
        {
            var question = questions[index];
            var answer = answers[index];
            if (answer.Count == 0) return $"Question {index + 1} needs an answer.";
            if (!question.Multiple && answer.Count > 1) return $"Question {index + 1} takes one answer.";
            var labels = question.Options.Select(option => option.Label).ToHashSet();
            if (answer.Any(item => !labels.Contains(item)) && !question.Custom) return $"Question {index + 1} does not take that answer; choose one of its options.";
        }
        return null;
    }

    /// <summary>The engine's reply by field key, each value in the field's own type. Throws <c>invalid_answer</c> when a typed number does not fit its field.</summary>
    public static Dictionary<string, JsonNode> FormValues(Form form, IReadOnlyList<IReadOnlyList<string>> answers)
    {
        var values = form.Preset.ToDictionary(pair => pair.Key, pair => pair.Value.DeepClone());
        for (var index = 0; index < form.Fields.Count; index++)
        {
            var field = form.Fields[index];
            var applies = field.When.All(condition =>
            {
                if (!values.TryGetValue(condition.Key, out var value)) return false;
                var matches = value is JsonArray items
                    ? items.Any(item => item.AsString() == (condition.Value.AsString() ?? Json.Canonical(condition.Value)))
                    : JsonNode.DeepEquals(value, condition.Value);
                return condition.Equal ? matches : !matches;
            });
            if (!applies) continue;
            var given = index < answers.Count ? answers[index] : [];
            switch (field.Type)
            {
                case "boolean":
                    values[field.Key] = given.FirstOrDefault() == "Yes";
                    break;
                case "number" or "integer":
                    if (given.FirstOrDefault()?.Trim() is not { } text || !double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) || !double.IsFinite(number))
                        throw new RunnerFailure("invalid_answer", $"Question {index + 1} takes a number.");
                    if (field.Type == "integer" && Math.Round(number) != number) throw new RunnerFailure("invalid_answer", $"Question {index + 1} takes a whole number.");
                    if (field.Minimum is { } minimum && number < minimum)
                        throw new RunnerFailure("invalid_answer", $"Question {index + 1} must be at least {minimum.ToString(CultureInfo.InvariantCulture)}.");
                    if (field.Maximum is { } maximum && number > maximum)
                        throw new RunnerFailure("invalid_answer", $"Question {index + 1} must be at most {maximum.ToString(CultureInfo.InvariantCulture)}.");
                    values[field.Key] = Math.Round(number) == number && Math.Abs(number) < 9e15 ? JsonValue.Create((long)number) : JsonValue.Create(number);
                    break;
                default:
                    var chosen = given.Select(label => field.Values.GetValueOrDefault(label) ?? label).ToList();
                    values[field.Key] = field.Multiple ? WireJson.Strings(chosen) : JsonValue.Create(chosen.FirstOrDefault() ?? "");
                    break;
            }
        }
        return values;
    }
}
