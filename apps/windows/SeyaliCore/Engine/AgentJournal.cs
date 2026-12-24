using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using SeyaliCore.Http;
using static SeyaliCore.Remote.WireJson;

namespace SeyaliCore.Engine;

// The agent's journal (`.seyali/journal/YYYY-MM.md`, written by the engine), ported from the Mac app's
// `AgentJournal.swift`: the engine's `/api/experimental/journal` routes, the "While you were away" catch-up, the
// Journal view's days, and merging a month's file when a cloud handoff comes back.

/// <summary>What a journal entry records.</summary>
public enum AgentJournalType
{
    Decision,
    DeadEnd,
    Assumption,
    Question,
    Verification,
}

public static class AgentJournalText
{
    public static readonly IReadOnlyList<AgentJournalType> AllTypes = Enum.GetValues<AgentJournalType>();

    public static string Label(this AgentJournalType type) => type switch
    {
        AgentJournalType.Decision => "Decision",
        AgentJournalType.DeadEnd => "Dead end",
        AgentJournalType.Assumption => "Assumption",
        AgentJournalType.Question => "Open question",
        _ => "Verification",
    };

    /// <summary>The plural for a filter.</summary>
    public static string FilterLabel(this AgentJournalType type) => type switch
    {
        AgentJournalType.Decision => "Decisions",
        AgentJournalType.DeadEnd => "Dead ends",
        AgentJournalType.Assumption => "Assumptions",
        AgentJournalType.Question => "Questions",
        _ => "Checks",
    };

    public static string Wire(this AgentJournalType type) => type switch
    {
        AgentJournalType.Decision => "decision",
        AgentJournalType.DeadEnd => "dead-end",
        AgentJournalType.Assumption => "assumption",
        AgentJournalType.Question => "question",
        _ => "verification",
    };

    public static AgentJournalType? Type(string? raw) => raw switch
    {
        "decision" => AgentJournalType.Decision,
        "dead-end" => AgentJournalType.DeadEnd,
        "assumption" => AgentJournalType.Assumption,
        "question" => AgentJournalType.Question,
        "verification" => AgentJournalType.Verification,
        _ => null,
    };
}

/// <summary>A check the engine captured from the shell tool's own result.</summary>
public sealed record AgentJournalProof(string Command, int? Exit, string Excerpt, string? Call = null)
{
    public bool Passed => Exit == 0;

    internal static AgentJournalProof? FromJson(JsonNode? node) => node is null ? null
        : new(Str(node, "command", nameof(AgentJournalProof)), node.Get("exit").AsInt(), node.Str("excerpt") ?? "", node.Str("call"));
}

public sealed record AgentJournalEntry(string Id, string Time, AgentJournalType Type, string Title)
{
    public string Body { get; init; } = "";
    public ValueList<string> Refs { get; init; } = [];
    public string? Session { get; init; }
    public AgentJournalProof? Proof { get; init; }
    public bool? Resolved { get; init; }
    public string File { get; init; } = ".seyali/journal/";

    public DateTimeOffset? Date => DateTimeOffset.TryParse(Time, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date) ? date : null;

    /// <summary>An open question nobody has answered yet.</summary>
    public bool IsOpenQuestion => Type == AgentJournalType.Question && Resolved != true;

    public static AgentJournalEntry FromJson(JsonNode? node) =>
        new(Str(node, "id", nameof(AgentJournalEntry)), Str(node, "time", nameof(AgentJournalEntry)),
            AgentJournalText.Type(node.Str("type")) ?? throw Missing(nameof(AgentJournalEntry), "type"), node.Str("title") ?? "")
        {
            Body = node.Str("body") ?? "",
            Refs = Items(node, "refs").Select(item => item?.GetValue<string>()).OfType<string>().ToValueList(),
            Session = node.Str("session"),
            Proof = AgentJournalProof.FromJson(node.Get("proof")),
            Resolved = node.Get("resolved").AsBool(),
            File = node.Str("file") ?? ".seyali/journal/",
        };
}

public sealed record AgentJournalSettings(bool Enabled = true, bool Git = false, bool Blocked = false)
{
    public static AgentJournalSettings FromJson(JsonNode? node) =>
        new(node.Get("enabled").AsBool() ?? true, node.Get("git").AsBool() ?? false, node.Get("blocked").AsBool() ?? false);
}

public sealed record AgentJournalList(ValueList<AgentJournalEntry> Entries, AgentJournalSettings Settings)
{
    public static AgentJournalList FromJson(JsonNode node) =>
        new(Items(node, "entries").Select(AgentJournalEntry.FromJson).ToValueList(), AgentJournalSettings.FromJson(node.Get("settings")));
}

/// <summary>The fields of an entry the person can change; null leaves a field as it is.</summary>
public sealed record AgentJournalUpdate(string? Title = null, string? Body = null, AgentJournalType? Type = null, bool? Resolved = null)
{
    internal JsonObject ToJson()
    {
        var json = new JsonObject();
        json.Optional("title", Value(Title));
        json.Optional("body", Value(Body));
        json.Optional("type", Value(Type?.Wire()));
        json.Optional("resolved", Value(Resolved));
        return json;
    }
}

public sealed partial class EngineClient
{
    private static Dictionary<string, string> Where(string directory) => new() { ["location[directory]"] = directory };

    /// <summary>The project's journal entries, newest first, with its settings. <paramref name="since"/> keeps entries written after a time, for the catch-up; <paramref name="session"/> keeps one session's.</summary>
    public async Task<AgentJournalList> JournalAsync(string directory, DateTimeOffset? since = null, string? session = null, AgentJournalType? type = null, int? limit = null, CancellationToken cancellationToken = default)
    {
        var query = Where(directory);
        if (since is { } time) query["since"] = time.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        if (session is not null) query["session"] = session;
        if (type is { } kind) query["type"] = kind.Wire();
        if (limit is { } count) query["limit"] = count.ToString(CultureInfo.InvariantCulture);
        return AgentJournalList.FromJson(await transport.JsonNodeAsync(Request("GET", "/api/experimental/journal", query), cancellationToken).ConfigureAwait(false));
    }

    /// <summary>Entries matching every word of <paramref name="text"/>, best matches first.</summary>
    public async Task<AgentJournalList> SearchJournalAsync(string directory, string text, CancellationToken cancellationToken = default)
    {
        var query = Where(directory);
        query["query"] = text;
        return AgentJournalList.FromJson(await transport.JsonNodeAsync(Request("GET", "/api/experimental/journal/search", query), cancellationToken).ConfigureAwait(false));
    }

    /// <summary>Edits an entry in place. The engine hides secret values before saving.</summary>
    public async Task<AgentJournalEntry> UpdateJournalEntryAsync(string directory, string id, AgentJournalUpdate update, CancellationToken cancellationToken = default) =>
        AgentJournalEntry.FromJson(await transport.JsonNodeAsync(Request("PATCH", $"/api/experimental/journal/entry/{RequestBuilder.Segment(id)}", Where(directory), update.ToJson()), cancellationToken).ConfigureAwait(false));

    public async Task<AgentJournalSettings> JournalSettingsAsync(string directory, CancellationToken cancellationToken = default) =>
        AgentJournalSettings.FromJson(await transport.JsonNodeAsync(Request("GET", "/api/experimental/journal/settings", Where(directory)), cancellationToken).ConfigureAwait(false));

    /// <summary>Turns the journal on or off for the project, or includes it in git. Null leaves a setting as it is.</summary>
    public async Task<AgentJournalSettings> SetJournalSettingsAsync(string directory, bool? enabled = null, bool? git = null, CancellationToken cancellationToken = default)
    {
        var body = new JsonObject();
        body.Optional("enabled", Value(enabled));
        body.Optional("git", Value(git));
        return AgentJournalSettings.FromJson(await transport.JsonNodeAsync(Request("PUT", "/api/experimental/journal/settings", Where(directory), body), cancellationToken).ConfigureAwait(false));
    }
}

/// <summary>The "While you were away" card: what the agent did, decided and needs, from the entries written since the person last looked.</summary>
public sealed record AgentJournalCatchUp(ValueList<AgentJournalCatchUp.Line> Did, ValueList<AgentJournalCatchUp.Line> Decided, ValueList<AgentJournalCatchUp.Line> Needs, DateTimeOffset Since, int Count)
{
    public sealed record Line(string Id, string Text, string? Detail = null, bool? Passed = null);

    public bool IsEmpty => Count == 0;

    /// <summary>One sentence for a notification or a collapsed card.</summary>
    public string Headline
    {
        get
        {
            var parts = new List<string>();
            if (Did.Count > 0) parts.Add(Counted(Did.Count, "check or attempt", "checks and attempts"));
            if (Decided.Count > 0) parts.Add(Counted(Decided.Count, "decision", "decisions"));
            if (Needs.Count > 0) parts.Add(Counted(Needs.Count, "question for you", "questions for you"));
            return parts.Count == 0 ? "No journal entries." : string.Join(", ", parts);
        }
    }

    private static string Counted(int count, string one, string many) => $"{count} {(count == 1 ? one : many)}";

    /// <summary>Entries written after <paramref name="since"/>; <paramref name="session"/>, when given, keeps only that session's. Each section keeps its newest <paramref name="limit"/> lines, oldest first; open questions are never cut.</summary>
    public static AgentJournalCatchUp Build(IEnumerable<AgentJournalEntry> entries, DateTimeOffset since, string? session = null, int limit = 4)
    {
        var recent = entries.Where(entry => entry.Date is { } date && date > since && (session is null || entry.Session == session))
            .OrderBy(entry => entry.Date).ThenBy(entry => entry.Id, StringComparer.Ordinal).ToList();
        var did = recent.Where(entry => entry.Type is AgentJournalType.Verification or AgentJournalType.DeadEnd).Select(LineOf).ToList();
        var decided = recent.Where(entry => entry.Type is AgentJournalType.Decision or AgentJournalType.Assumption).Select(LineOf).ToList();
        var needs = recent.Where(entry => entry.IsOpenQuestion).Select(LineOf).ToList();
        return new(did.TakeLast(limit).ToValueList(), decided.TakeLast(limit).ToValueList(), needs.ToValueList(), since, did.Count + decided.Count + needs.Count);
    }

    private static Line LineOf(AgentJournalEntry entry)
    {
        switch (entry.Type)
        {
            case AgentJournalType.Verification when entry.Proof is { } proof:
                var outcome = proof.Exit is { } exit ? exit == 0 ? "passed" : $"failed (exit {exit})" : "ended without an exit code";
                var excerpt = proof.Excerpt.Split('\n').FirstOrDefault(line => line.Length > 0);
                return new(entry.Id, $"{entry.Title}: `{proof.Command}` {outcome}", excerpt, proof.Exit == 0);
            case AgentJournalType.DeadEnd:
                return new(entry.Id, $"Tried and dropped: {entry.Title}", FirstSentence(entry.Body));
            case AgentJournalType.Assumption:
                return new(entry.Id, $"Assumed: {entry.Title}", FirstSentence(entry.Body));
            default:
                return new(entry.Id, entry.Title, entry.Type == AgentJournalType.Verification ? null : FirstSentence(entry.Body));
        }
    }

    internal static string? FirstSentence(string text)
    {
        var trimmed = text.Trim();
        if (trimmed.Length == 0) return null;
        var line = trimmed.Split('\n')[0];
        var end = line.IndexOf(". ", StringComparison.Ordinal);
        if (end >= 0) return line[..end] + ".";
        return line.Length > 160 ? line[..157] + "..." : line;
    }
}

/// <summary>A day of the Journal view: entries of one local day, newest first.</summary>
public sealed record AgentJournalDay(string Key, DateTime Date, ValueList<AgentJournalEntry> Entries);

public static class AgentJournalTimeline
{
    /// <summary>Entries grouped by local day in <paramref name="zone"/>, newest first, after the type filter and search.</summary>
    public static List<AgentJournalDay> Days(IEnumerable<AgentJournalEntry> entries, IReadOnlySet<AgentJournalType>? types = null, string search = "", TimeZoneInfo? zone = null)
    {
        zone ??= TimeZoneInfo.Local;
        var terms = search.ToLowerInvariant().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        return entries
            .Where(entry => types is null || types.Contains(entry.Type))
            .Where(entry =>
            {
                if (terms.Length == 0) return true;
                var text = string.Join(' ', new[] { entry.Title, entry.Body, entry.Type.Label(), entry.Proof?.Command ?? "" }.Concat(entry.Refs)).ToLowerInvariant();
                return terms.All(text.Contains);
            })
            .Where(entry => entry.Date is not null)
            .GroupBy(entry => TimeZoneInfo.ConvertTime(entry.Date!.Value, zone).Date)
            .Select(group => new AgentJournalDay(group.Key.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), group.Key,
                group.OrderByDescending(entry => entry.Date).ToValueList()))
            .OrderByDescending(day => day.Key, StringComparer.Ordinal)
            .ToList();
    }
}

/// <summary>The journal's Markdown files, as far as a cloud return needs them: each entry starts with a <c>&lt;!-- journal {...} --&gt;</c> line naming its id and time.</summary>
public static partial class AgentJournalFile
{
    public const string Directory = ".seyali/journal";

    [GeneratedRegex(@"^\d{4}-\d{2}\.md$")]
    private static partial Regex MonthName();

    /// <summary>True for a month's journal file such as <c>.seyali/journal/2026-12.md</c>.</summary>
    public static bool IsJournal(string path) =>
        path.StartsWith(Directory + "/", StringComparison.Ordinal) && MonthName().IsMatch(path[(Directory.Length + 1)..]);

    /// <summary>True for an ignore pattern that covers the journal folder, such as the engine's <c>/.seyali/journal/</c>.</summary>
    public static bool CoversJournal(string pattern) => pattern.Trim().Trim('/').TrimEnd('*').TrimEnd('/') == Directory;

    private sealed record Block(string Id, string Time, string Text);

    private static (string Preamble, List<Block> Blocks) Blocks(string text)
    {
        var lines = text.Replace("\r\n", "\n").Split('\n');
        var preamble = new List<string>();
        var blocks = new List<Block>();
        (string Id, string Time, List<string> Lines)? current = null;
        void Finish()
        {
            if (current is not { } open) return;
            var body = open.Lines;
            while (body.Count > 0 && body[^1].Trim().Length == 0) body.RemoveAt(body.Count - 1);
            blocks.Add(new Block(open.Id, open.Time, string.Join('\n', body)));
            current = null;
        }
        foreach (var line in lines)
        {
            if (Meta(line) is { } meta)
            {
                Finish();
                current = (meta.Id, meta.Time, new List<string> { line });
            }
            else if (current is { } open) open.Lines.Add(line);
            else preamble.Add(line);
        }
        Finish();
        while (preamble.Count > 0 && preamble[^1].Trim().Length == 0) preamble.RemoveAt(preamble.Count - 1);
        return (string.Join('\n', preamble), blocks);
    }

    private static (string Id, string Time)? Meta(string line)
    {
        var trimmed = line.Trim();
        if (!trimmed.StartsWith("<!-- journal {", StringComparison.Ordinal) || !trimmed.EndsWith("} -->", StringComparison.Ordinal)) return null;
        try
        {
            var json = JsonNode.Parse(trimmed["<!-- journal ".Length..^" -->".Length]);
            return json.Str("id") is { } id && json.Str("time") is { } time ? (id, time) : null;
        }
        catch (System.Text.Json.JsonException)
        {
            return null;
        }
    }

    /// <summary>Both versions of one month merged entry by entry: every entry of either side is kept in time order, and an entry both sides hold keeps <paramref name="primary"/>'s text. Null when either is not UTF-8 text.</summary>
    public static byte[]? Merge(byte[] primary, byte[] other)
    {
        string mine, theirs;
        try
        {
            var strict = new UTF8Encoding(false, true);
            mine = strict.GetString(primary);
            theirs = strict.GetString(other);
        }
        catch (DecoderFallbackException)
        {
            return null;
        }
        var left = Blocks(mine);
        var right = Blocks(theirs);
        var ids = left.Blocks.Select(block => block.Id).ToHashSet();
        var merged = left.Blocks.Concat(right.Blocks.Where(block => !ids.Contains(block.Id)))
            .OrderBy(block => block.Time, StringComparer.Ordinal).ThenBy(block => block.Id, StringComparer.Ordinal);
        var preamble = left.Preamble.Length == 0 ? right.Preamble : left.Preamble;
        var parts = (preamble.Length == 0 ? [] : new[] { preamble + "\n" }).Concat(merged.Select(block => block.Text + "\n"));
        return Encoding.UTF8.GetBytes(string.Join("\n", parts));
    }
}
