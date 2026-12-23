using System.Globalization;

namespace SeyaliCore.Engine;

/// <summary>
/// The agent's answer to one message: the steps it took and the reply it wrote. Steps are reasoning, tool calls and
/// the text written between them; the reply is the text after the last step. A finished turn folds its steps into
/// one "Worked for 3.2s" line.
/// </summary>
public sealed class AgentTurn
{
    public IReadOnlyList<TranscriptMessage> Messages { get; }
    public IReadOnlyList<TranscriptPart> Steps { get; }
    public IReadOnlyList<TranscriptPart> Reply { get; }
    public IReadOnlyList<string> Errors { get; }
    public bool Streaming { get; }
    /// <summary>Milliseconds since 1970.</summary>
    public double? Started { get; }
    public double? Finished { get; }
    public EngineModelRef? Model { get; }

    public AgentTurn(IReadOnlyList<TranscriptMessage> messages)
    {
        Messages = messages;
        var parts = messages.SelectMany(message => message.Parts.Select(part => new TranscriptPart($"{message.Id}-{part.Id}", part.Kind))).ToList();
        var lastStep = parts.FindLastIndex(part => part.Kind is not PartKind.Text);
        if (lastStep >= 0)
        {
            Steps = parts.Take(lastStep + 1).Where(part => !IsEmpty(part)).ToList();
            Reply = parts.Skip(lastStep + 1).Where(part => !IsEmpty(part)).ToList();
        }
        else
        {
            Steps = [];
            Reply = parts.Where(part => !IsEmpty(part)).ToList();
        }
        Errors = messages.Select(message => message.Error).OfType<string>().ToList();
        Streaming = messages.Any(message => message.Streaming);
        var created = messages.Select(message => message.Created).OfType<double>().ToList();
        var completed = messages.Select(message => message.Completed).OfType<double>().ToList();
        Started = created.Count > 0 ? created.Min() : null;
        Finished = completed.Count > 0 ? completed.Max() : null;
        Model = messages.LastOrDefault(message => message.Model is not null)?.Model;
    }

    /// <summary>Seconds from the first step to the last, when both are known.</summary>
    public double? Duration => Started is { } started && Finished is { } finished && finished >= started ? (finished - started) / 1000 : null;

    /// <summary>The reply as plain text, for the copy button.</summary>
    public string ReplyText => string.Join("\n\n", Reply.Select(part => part.Kind).OfType<PartKind.Text>().Select(text => text.Value));

    /// <summary>The number of tool calls, for "Worked for 12s, 3 steps".</summary>
    public int ToolCount => Steps.Count(part => part.Kind is PartKind.Tool);

    /// <summary>"Worked for 1m 19s · 12 steps", the folded line of a finished turn (T1).</summary>
    public string Summary
    {
        get
        {
            var worked = Duration is { } duration ? "Worked for " + ChatTurn.FormatDuration(duration) : "Worked";
            var count = ToolCount;
            return count == 0 ? worked : worked + " · " + (count == 1 ? "1 step" : $"{count} steps");
        }
    }

    public static bool IsEmpty(TranscriptPart part) => part.Kind switch
    {
        PartKind.Text text => string.IsNullOrWhiteSpace(text.Value),
        PartKind.Reasoning reasoning => string.IsNullOrWhiteSpace(reasoning.Value),
        _ => false,
    };
}

public enum ChatTurnKind
{
    User,
    Notice,
    Agent,
}

/// <summary>One row of the conversation: the person's message, a notice, or the agent's turn.</summary>
public sealed class ChatTurn
{
    public string Id { get; }
    public ChatTurnKind Kind { get; }
    public TranscriptMessage? Message { get; }
    public AgentTurn? Agent { get; }
    /// <summary>Changes when anything in the row changes, so a list can redraw only what moved.</summary>
    public string Version { get; }

    private ChatTurn(string id, ChatTurnKind kind, TranscriptMessage? message, AgentTurn? agent)
    {
        Id = id;
        Kind = kind;
        Message = message;
        Agent = agent;
        var messages = agent?.Messages ?? (message is null ? [] : [message]);
        Version = string.Join(",", messages.Select(item => $"{item.Id}:{item.Revision}:{item.Parts.Count}:{item.Streaming}"));
    }

    public static ChatTurn User(TranscriptMessage message) => new(message.Id, ChatTurnKind.User, message, null);
    public static ChatTurn Notice(TranscriptMessage message) => new(message.Id, ChatTurnKind.Notice, message, null);
    public static ChatTurn AgentTurnOf(IReadOnlyList<TranscriptMessage> messages) => new(messages[0].Id, ChatTurnKind.Agent, null, new AgentTurn(messages));

    /// <summary>
    /// Groups consecutive assistant messages (one per step) into one turn. A message that failed ends its turn, so a
    /// later attempt starts a new one and the error stays where it happened.
    /// </summary>
    public static List<ChatTurn> Turns(IEnumerable<TranscriptMessage> messages)
    {
        var turns = new List<ChatTurn>();
        var pending = new List<TranscriptMessage>();
        void Flush()
        {
            if (pending.Count == 0) return;
            turns.Add(AgentTurnOf(pending.ToList()));
            pending.Clear();
        }
        foreach (var message in messages)
        {
            switch (message.Role)
            {
                case MessageRole.Assistant:
                    pending.Add(message);
                    if (message.Error is not null) Flush();
                    break;
                case MessageRole.User:
                    Flush();
                    turns.Add(User(message));
                    break;
                case MessageRole.Notice:
                    Flush();
                    turns.Add(Notice(message));
                    break;
            }
        }
        Flush();
        return turns;
    }

    /// <summary><c>0.7s</c>, <c>12s</c>, <c>1m 19s</c>, <c>2h 5m</c>.</summary>
    public static string FormatDuration(double seconds)
    {
        if (seconds < 10) return Math.Max(0, seconds).ToString("0.0", CultureInfo.InvariantCulture) + "s";
        var whole = (int)Math.Round(seconds, MidpointRounding.AwayFromZero);
        if (whole < 60) return $"{whole}s";
        if (whole < 3600) return whole % 60 == 0 ? $"{whole / 60}m" : $"{whole / 60}m {whole % 60}s";
        var minutes = whole % 3600 / 60;
        return minutes == 0 ? $"{whole / 3600}h" : $"{whole / 3600}h {minutes}m";
    }

    /// <summary>How long ago, the way the sidebar shows it: <c>1s</c>, <c>5m</c>, <c>3h</c>, <c>2d</c>. Times are milliseconds since 1970.</summary>
    public static string RelativeAge(double time, double now)
    {
        var seconds = Math.Max(1, (int)Math.Round((now - time) / 1000, MidpointRounding.AwayFromZero));
        if (seconds < 60) return $"{seconds}s";
        var minutes = (int)Math.Round(seconds / 60.0, MidpointRounding.AwayFromZero);
        if (minutes < 60) return $"{minutes}m";
        var hours = (int)Math.Round(minutes / 60.0, MidpointRounding.AwayFromZero);
        if (hours < 24) return $"{hours}h";
        return $"{(int)Math.Round(hours / 24.0, MidpointRounding.AwayFromZero)}d";
    }
}

/// <summary>A <c>/name arguments</c> message for an engine command. Text that names no known command stays a message.</summary>
public sealed record SlashCommand(string Name, string Arguments)
{
    public static SlashCommand? Parse(string text, IReadOnlySet<string> known)
    {
        var trimmed = text.Trim();
        if (!trimmed.StartsWith('/')) return null;
        var body = trimmed[1..];
        var name = new string(body.TakeWhile(c => !char.IsWhiteSpace(c)).ToArray());
        if (name.Length == 0 || !known.Contains(name)) return null;
        return new SlashCommand(name, body[name.Length..].Trim());
    }
}
