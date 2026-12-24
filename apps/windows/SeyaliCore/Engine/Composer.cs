using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using SeyaliCore.Http;

namespace SeyaliCore.Engine;

// The composer's `/` and `@` menus, ported from the Mac app's `SeyaliCore/Composer`: what the engine offers, fuzzy
// ranking, tokens and their mention ranges, the menu as the person types, and the prompt the engine receives. Offsets
// count UTF-16 code units, as .NET strings, the Mac's NSTextView and the engine (JavaScript) do.

/// <summary>A command the engine runs for <c>/name</c> (<c>GET /api/command</c>), including the ones it imports from other agents.</summary>
public sealed record EngineCommandInfo(string Name, string? Description = null);

/// <summary>A skill the engine can load into a message (<c>GET /api/skill</c>).</summary>
public sealed record EngineSkillInfo(string Id, string Name, string? Description = null, IReadOnlyList<string>? Models = null, string Path = "")
{
    /// <summary>Skills built into the engine that the model may load but the <c>/</c> menu leaves out: <c>opencode</c> answers questions about the engine itself, which people using Seyali Agent never ask for by name.</summary>
    public static readonly IReadOnlySet<string> MenuHidden = new HashSet<string>(StringComparer.Ordinal) { "opencode" };

    /// <summary>Shown in the <c>/</c> menu: every skill except the engine's own ones in <see cref="MenuHidden"/>.</summary>
    public bool IsInMenu => !(Path.StartsWith("skill://", StringComparison.Ordinal) && MenuHidden.Contains(Id));

    /// <summary>The engine's own rule: offered to every model without <c>models</c>, otherwise only to a model an entry names as <c>provider/model</c> or by its bare ID, and never while no model is chosen.</summary>
    public bool IsOfferedTo(EngineModelRef? model)
    {
        if (Models is not { Count: > 0 } models) return true;
        if (model is null) return false;
        return models.Any(entry => entry == $"{model.ProviderID}/{model.Id}" || entry == model.Id);
    }
}

/// <summary>An agent the engine knows (<c>GET /api/agent</c>). Subagents that are not hidden can be mentioned with <c>@id</c>.</summary>
public sealed record EngineAgentInfo(string Id, string Name, string? Description = null, string Mode = "subagent", bool Hidden = false)
{
    public bool IsMentionable => !Hidden && Mode != "primary";
}

/// <summary>Another folder or repository the project points the agent at (<c>GET /api/reference</c>), mentioned with <c>@name</c>.</summary>
public sealed record EngineReferenceInfo(string Name, string Path, string? Description = null, bool Hidden = false);

/// <summary>One answer of <c>GET /api/fs/find</c>: a path relative to the folder, ending in <c>/</c> for a folder.</summary>
public sealed record EngineFileEntry(string Path, bool IsDirectory);

/// <summary>Something the app itself does for <c>/name</c>, such as starting a new session. Never shadows an engine command.</summary>
public sealed record ComposerAction(string Name, string Description);

/// <summary>What the <c>/</c> and <c>@</c> menus offer for one folder, read from the engine the session runs on.</summary>
public sealed class ComposerCatalog
{
    public ComposerCatalog(IReadOnlyList<EngineCommandInfo>? commands = null, IReadOnlyList<EngineSkillInfo>? skills = null, IReadOnlyList<EngineAgentInfo>? agents = null,
        IReadOnlyList<EngineReferenceInfo>? references = null, ImportedSetupSummary? imported = null, IReadOnlyList<ComposerAction>? actions = null)
    {
        Commands = commands ?? [];
        Skills = skills ?? [];
        Agents = agents ?? [];
        References = (references ?? []).Where(reference => !reference.Hidden).ToList();
        foreach (var command in imported?.Commands ?? []) if (command.Active) commandSources[command.Name] = command.Tool;
        foreach (var skill in imported?.Skills ?? []) if (skill.Active) skillSources[skill.Name] = skill.Tool;
        CommandNames = Commands.Select(command => command.Name).ToHashSet();
        Actions = (actions ?? []).Where(action => !CommandNames.Contains(action.Name)).ToList();
    }

    private readonly Dictionary<string, ImportedTool> commandSources = [];
    private readonly Dictionary<string, ImportedTool> skillSources = [];

    public static ComposerCatalog Empty { get; } = new();

    public IReadOnlyList<EngineCommandInfo> Commands { get; }
    public IReadOnlyList<EngineSkillInfo> Skills { get; }
    public IReadOnlyList<EngineAgentInfo> Agents { get; }
    public IReadOnlyList<EngineReferenceInfo> References { get; }
    public IReadOnlyList<ComposerAction> Actions { get; }
    public IReadOnlySet<string> CommandNames { get; }

    /// <summary>"from Claude Code" for a command another agent brought.</summary>
    public string? SourceOfCommand(string name) => commandSources.TryGetValue(name, out var tool) ? $"from {tool.Label()}" : null;

    /// <summary>"from Claude Code" for a skill another agent brought, "Built in" for one inside the engine.</summary>
    public string? SourceOf(EngineSkillInfo skill)
    {
        if (skillSources.TryGetValue(skill.Name, out var tool) || skillSources.TryGetValue(skill.Id, out tool)) return $"from {tool.Label()}";
        return skill.Path.StartsWith("skill://", StringComparison.Ordinal) ? "Built in" : null;
    }

    /// <summary>The command a draft starts with (<c>/review the login</c>), so the composer can say what it does while the person adds the arguments.</summary>
    public EngineCommandInfo? CommandStarting(ComposerDraft draft)
    {
        var text = draft.Text;
        if (!text.StartsWith('/') || draft.TokenAt(0) is not null) return null;
        var name = new string(text.Skip(1).TakeWhile(c => !char.IsWhiteSpace(c)).ToArray());
        if (name.Length == 0 || text.Length <= name.Length + 1) return null;
        return Commands.FirstOrDefault(command => command.Name == name);
    }

    public static EngineCommandInfo CommandFromJson(JsonNode? node) => new(node.Str("name") ?? "", node.Str("description"));

    public static EngineSkillInfo SkillFromJson(JsonNode? node) => new(node.Str("id") ?? "", node.Str("name") ?? node.Str("id") ?? "", node.Str("description"),
        node.Get("models") is JsonArray models ? models.Select(item => item.AsString()).OfType<string>().ToList() : null, node.Str("path") ?? "");

    public static EngineAgentInfo AgentFromJson(JsonNode? node) => new(node.Str("id") ?? "", node.Str("name") ?? "", node.Str("description"), node.Str("mode") ?? "subagent",
        node.Get("hidden").AsBool() ?? false);

    public static EngineReferenceInfo ReferenceFromJson(JsonNode? node) => new(node.Str("name") ?? "", node.Str("path") ?? "", node.Str("description"), node.Get("hidden").AsBool() ?? false);

    public static EngineFileEntry FileFromJson(JsonNode? node) => new(node.Str("path") ?? "", node.Str("type") == "directory");
}

/// <summary>Fuzzy matching for the menus: every letter of the query appears in the candidate in order, ignoring case. Higher is better: the whole name, then its start, then the start of a word, then letters that run together, and a shorter candidate first.</summary>
public static class FuzzyMatch
{
    public static int? Score(string query, string candidate)
    {
        var needle = query.ToLowerInvariant();
        var hay = candidate.ToLowerInvariant();
        if (needle.Length == 0) return 0;
        if (needle.Length > hay.Length) return null;
        var length = Math.Min(hay.Length, 200);
        if (needle == hay) return 10_000;
        if (hay.StartsWith(needle, StringComparison.Ordinal)) return 8_000 - length;
        var start = hay.IndexOf(needle, StringComparison.Ordinal);
        if (start >= 0) return (IsBoundary(hay, start) ? 6_000 : 4_000) - start - length;
        var score = 1_000;
        var index = 0;
        var previous = -2;
        foreach (var letter in needle)
        {
            var found = hay.IndexOf(letter, index);
            if (found < 0) return null;
            if (found == previous + 1) score += 15;
            if (IsBoundary(hay, found)) score += 25;
            score -= found - index;
            previous = found;
            index = found + 1;
        }
        return score - length;
    }

    /// <summary>The better of matching a file's name and its whole path, so <c>auth</c> finds <c>src/auth.ts</c> first.</summary>
    public static int? ScorePath(string query, string path)
    {
        var trimmed = path.EndsWith('/') ? path[..^1] : path;
        var name = trimmed.Split('/')[^1];
        var whole = Score(query, path);
        var baseName = Score(query, name) is { } value ? value + 500 : (int?)null;
        return (whole, baseName) switch
        {
            ({ } a, { } b) => Math.Max(a, b),
            ({ } a, null) => a,
            (null, { } b) => b,
            _ => null,
        };
    }

    private static bool IsBoundary(string hay, int index) => index == 0 || hay[index - 1] is '/' or '-' or '_' or '.' or ' ' or ':';
}

/// <summary>What a token in the draft stands for.</summary>
public enum ComposerTokenKind
{
    File,
    Folder,
    Agent,
    Skill,
    Reference,
}

/// <summary>
/// Something picked from a menu that sits in the draft as visible text, such as <c>@src/auth.ts</c>, <c>@explore</c> or
/// <c>/brand-voice</c>, and goes to the engine as an attachment whose mention is that text. <see cref="Value"/> is the
/// path relative to the folder (file, folder), the agent's name, the skill's ID or the reference's name;
/// <see cref="Path"/> is a reference's absolute path.
/// </summary>
public sealed record ComposerToken(int Id, ComposerTokenKind Kind, string Value, int Start, string Text, string? Path = null)
{
    public int End => Start + Text.Length;
}

/// <summary>One change to the draft's text: <see cref="Removed"/> code units at <see cref="Location"/> replaced by <see cref="Inserted"/>.</summary>
public sealed record ComposerEdit(int Location, int Removed, string Inserted)
{
    public int CaretAfter => Location + Inserted.Length;
}

/// <summary>The body of <c>POST /api/session/:id/prompt</c> and, with a name, of <c>/command</c> (<c>PromptInput.Prompt</c>).</summary>
public sealed record EnginePrompt(string Text)
{
    public List<EnginePromptFile> Files { get; init; } = [];
    public List<EnginePromptAgent> Agents { get; init; } = [];
    public List<EnginePromptSkill> Skills { get; init; } = [];

    public bool Equals(EnginePrompt? other) => other is not null && Text == other.Text && Files.SequenceEqual(other.Files) && Agents.SequenceEqual(other.Agents) && Skills.SequenceEqual(other.Skills);

    public override int GetHashCode() => HashCode.Combine(Text, Files.Count, Agents.Count, Skills.Count);

    /// <summary>The JSON body; empty lists are left out.</summary>
    public JsonObject ToJson()
    {
        var body = new JsonObject { ["text"] = Text };
        if (Files.Count > 0) body["files"] = new JsonArray(Files.Select(file => (JsonNode)file.ToJson()).ToArray());
        if (Agents.Count > 0) body["agents"] = new JsonArray(Agents.Select(agent => (JsonNode)WithMention(new JsonObject { ["name"] = agent.Name }, agent.Mention)).ToArray());
        if (Skills.Count > 0) body["skills"] = new JsonArray(Skills.Select(skill => (JsonNode)WithMention(new JsonObject { ["id"] = skill.Id }, skill.Mention)).ToArray());
        return body;
    }

    internal static JsonObject WithMention(JsonObject node, EnginePromptMention? mention)
    {
        if (mention is not null) node["mention"] = new JsonObject { ["start"] = mention.Start, ["end"] = mention.End, ["text"] = mention.Text };
        return node;
    }
}

/// <summary>Where an attachment is named in the prompt text (<c>Prompt.Mention</c>): UTF-16 offsets.</summary>
public sealed record EnginePromptMention([property: JsonPropertyName("start")] int Start, [property: JsonPropertyName("end")] int End, [property: JsonPropertyName("text")] string Text);

/// <summary>An agent mentioned as <c>@name</c> (<c>Prompt.AgentAttachment</c>): a hint for the model to hand work to it.</summary>
public sealed record EnginePromptAgent(string Name, EnginePromptMention? Mention = null);

/// <summary>A skill to load with the message (<c>PromptInput.SkillAttachment</c>); the engine adds its instructions.</summary>
public sealed record EnginePromptSkill(string Id, EnginePromptMention? Mention = null);

/// <summary>What a sent draft becomes: a message, or a command the engine knows with its arguments.</summary>
public sealed record ComposerSubmission(EnginePrompt Prompt, string? Command = null)
{
    public bool IsCommand => Command is not null;
}

/// <summary>
/// The composer's text and the tokens in it. Tokens before an edit stay put, tokens after it move with the text, and a
/// token an edit cuts into is dropped, so every token always covers exactly its own text.
/// </summary>
public sealed class ComposerDraft
{
    private readonly List<ComposerToken> tokens = [];
    private int nextID = 1;

    public ComposerDraft(string text = "")
    {
        Text = text;
    }

    public string Text { get; private set; }
    public IReadOnlyList<ComposerToken> Tokens => tokens;
    public bool IsBlank => string.IsNullOrWhiteSpace(Text);

    public ComposerDraft Copy()
    {
        var copy = new ComposerDraft(Text) { nextID = nextID };
        copy.tokens.AddRange(tokens);
        return copy;
    }

    /// <summary>The text box changed to <paramref name="text"/>. Returns the edit, or null when nothing changed.</summary>
    public ComposerEdit? SetText(string text)
    {
        if (text == Text) return null;
        var edit = Difference(Text, text);
        Text = text;
        var delta = edit.Inserted.Length - edit.Removed;
        var removedEnd = edit.Location + edit.Removed;
        for (var i = tokens.Count - 1; i >= 0; i--)
        {
            var token = tokens[i];
            if (token.End <= edit.Location) continue;
            if (token.Start >= removedEnd) tokens[i] = token with { Start = token.Start + delta };
            else tokens.RemoveAt(i);
        }
        tokens.RemoveAll(token => token.End > Text.Length || Text.Substring(token.Start, token.Text.Length) != token.Text);
        return edit;
    }

    public void Clear()
    {
        Text = "";
        tokens.Clear();
    }

    /// <summary>The range Backspace (<paramref name="forward"/> false) or Delete should remove so a token goes as a whole, or null to leave the key to the text box.</summary>
    public (int Start, int Length)? DeletionRange(int selectionStart, int selectionLength, bool forward)
    {
        var selectionEnd = selectionStart + selectionLength;
        if (selectionLength == 0)
        {
            var caret = selectionStart;
            var hit = tokens.FirstOrDefault(token => forward ? caret >= token.Start && caret < token.End : caret > token.Start && caret <= token.End);
            return hit is null ? null : (hit.Start, hit.Text.Length);
        }
        var touched = tokens.Where(token => token.Start < selectionEnd && token.End > selectionStart).ToList();
        if (touched.Count == 0) return null;
        var lower = Math.Min(selectionStart, touched.Min(token => token.Start));
        var upper = Math.Max(selectionEnd, touched.Max(token => token.End));
        return lower == selectionStart && upper == selectionEnd ? null : (lower, upper - lower);
    }

    public ComposerToken? TokenAt(int offset) => tokens.FirstOrDefault(token => token.Start <= offset && offset < token.End);

    /// <summary>Replaces <paramref name="length"/> code units at <paramref name="start"/> with <paramref name="text"/> and returns the caret after it.</summary>
    public int Replace(int start, int length, string text)
    {
        start = Math.Clamp(start, 0, Text.Length);
        length = Math.Clamp(length, 0, Text.Length - start);
        SetText(Text[..start] + text + Text[(start + length)..]);
        return start + text.Length;
    }

    /// <summary>Replaces a range with a token and a space after it (unless whitespace already follows), and returns the caret after that space.</summary>
    public int InsertToken(ComposerTokenKind kind, string value, string tokenText, int start, int length, string? path = null)
    {
        start = Math.Clamp(start, 0, Text.Length);
        var end = Math.Clamp(start + length, start, Text.Length);
        var followedBySpace = end < Text.Length && char.IsWhiteSpace(Text[end]);
        var caret = Replace(start, end - start, followedBySpace ? tokenText : tokenText + " ");
        tokens.RemoveAll(token => token.Start < start + tokenText.Length && token.End > start);
        tokens.Add(new ComposerToken(nextID++, kind, value, start, tokenText, path));
        tokens.Sort((a, b) => a.Start.CompareTo(b.Start));
        return followedBySpace ? caret + 1 : caret;
    }

    /// <summary>
    /// The message for the engine: the trimmed text and an attachment for every token, its mention measured in that
    /// text. A draft that starts with <c>/name</c> for a command in <paramref name="known"/> (typed, not a skill token)
    /// runs the command with the rest as its arguments.
    /// </summary>
    public ComposerSubmission Submission(IReadOnlySet<string> known, string directory)
    {
        var start = 0;
        while (start < Text.Length && char.IsWhiteSpace(Text[start])) start++;
        var end = Text.Length;
        while (end > start && char.IsWhiteSpace(Text[end - 1])) end--;
        if (start < end && Text[start] == '/' && tokens.All(token => token.Start != start))
        {
            var nameEnd = start + 1;
            while (nameEnd < end && !char.IsWhiteSpace(Text[nameEnd])) nameEnd++;
            var name = Text[(start + 1)..nameEnd];
            if (name.Length > 0 && known.Contains(name))
            {
                var argumentStart = nameEnd;
                while (argumentStart < end && char.IsWhiteSpace(Text[argumentStart])) argumentStart++;
                return new ComposerSubmission(Prompt(argumentStart, end, directory), name);
            }
        }
        return new ComposerSubmission(Prompt(start, end, directory));
    }

    private EnginePrompt Prompt(int start, int end, string directory)
    {
        var prompt = new EnginePrompt(Text[start..end]);
        foreach (var token in tokens.Where(token => token.Start >= start && token.End <= end))
        {
            var mention = new EnginePromptMention(token.Start - start, token.End - start, token.Text);
            switch (token.Kind)
            {
                case ComposerTokenKind.File:
                    prompt.Files.Add(new EnginePromptFile(FileUri(directory, token.Value, false), token.Value, mention));
                    break;
                case ComposerTokenKind.Folder:
                    var folder = token.Value.TrimEnd('/');
                    prompt.Files.Add(new EnginePromptFile(FileUri(directory, folder, true), folder, mention));
                    break;
                case ComposerTokenKind.Reference:
                    prompt.Files.Add(new EnginePromptFile(FileUri(token.Path ?? "", true), token.Value, mention));
                    break;
                case ComposerTokenKind.Agent:
                    prompt.Agents.Add(new EnginePromptAgent(token.Value, mention));
                    break;
                case ComposerTokenKind.Skill:
                    prompt.Skills.Add(new EnginePromptSkill(token.Value, mention));
                    break;
            }
        }
        return prompt;
    }

    /// <summary>A <c>file://</c> URL for <paramref name="relative"/> inside <paramref name="directory"/> on the machine the engine runs on: <c>C:\Users\dev</c> becomes <c>file:///C:/Users/dev/...</c>.</summary>
    public static string FileUri(string directory, string relative, bool isDirectory)
    {
        var separator = directory.Contains('\\') && !directory.Contains('/') ? '\\' : '/';
        var root = directory;
        while (root.Length > 1 && (root.EndsWith('/') || root.EndsWith('\\'))) root = root[..^1];
        var rest = string.Join(separator, relative.Split('/', StringSplitOptions.RemoveEmptyEntries));
        var joined = root.EndsWith(separator) ? root + rest : root + separator + rest;
        return FileUri(joined, isDirectory);
    }

    public static string FileUri(string absolute, bool isDirectory)
    {
        var path = absolute.Replace('\\', '/');
        if (!path.StartsWith('/')) path = "/" + path;
        if (isDirectory && !path.EndsWith('/')) path += "/";
        var builder = new StringBuilder("file://");
        foreach (var b in Encoding.UTF8.GetBytes(path))
        {
            var c = (char)b;
            if (c is >= 'a' and <= 'z' or >= 'A' and <= 'Z' or >= '0' and <= '9' or '-' or '.' or '_' or '~' or '/' or ':') builder.Append(c);
            else builder.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
        }
        return builder.ToString();
    }

    /// <summary>The single replacement that turns <paramref name="old"/> into <paramref name="updated"/>, never splitting a surrogate pair.</summary>
    public static ComposerEdit Difference(string old, string updated)
    {
        var shortest = Math.Min(old.Length, updated.Length);
        var prefix = 0;
        while (prefix < shortest && old[prefix] == updated[prefix]) prefix++;
        if (prefix > 0 && char.IsHighSurrogate(old[prefix - 1]) && prefix < shortest) prefix--;
        var suffix = 0;
        while (suffix < shortest - prefix && old[old.Length - 1 - suffix] == updated[updated.Length - 1 - suffix]) suffix++;
        if (suffix > 0 && char.IsLowSurrogate(old[old.Length - suffix]) && suffix < shortest - prefix) suffix--;
        return new ComposerEdit(prefix, old.Length - suffix - prefix, updated[prefix..(updated.Length - suffix)]);
    }
}

/// <summary>What a row of the menus stands for.</summary>
public enum ComposerSuggestionKind
{
    Command,
    Skill,
    Action,
    Agent,
    Reference,
    File,
    Folder,
}

/// <summary>One row of the <c>/</c> or <c>@</c> menu.</summary>
public sealed record ComposerSuggestion(ComposerSuggestionKind Kind, string Name, string Title, string? Detail = null, string? Source = null, string? Path = null)
{
    public string Id => $"{Kind}:{Name}";

    /// <summary>What Narrator reads for the row, e.g. "Command review, Review the changes for bugs, from Claude Code".</summary>
    public string AccessibilityLabel
    {
        get
        {
            var noun = Kind switch
            {
                ComposerSuggestionKind.Command => "Command",
                ComposerSuggestionKind.Skill => "Skill",
                ComposerSuggestionKind.Action => "Action",
                ComposerSuggestionKind.Agent => "Agent",
                ComposerSuggestionKind.Reference => "Reference",
                ComposerSuggestionKind.File => "File",
                _ => "Folder",
            };
            return string.Join(", ", new[] { $"{noun} {Name}", Detail, Source }.Where(part => !string.IsNullOrEmpty(part)));
        }
    }

    /// <summary>The token it puts in the draft, or null for a command or action, which are not tokens.</summary>
    public (ComposerTokenKind Kind, string Text)? Token => Kind switch
    {
        ComposerSuggestionKind.Skill => (ComposerTokenKind.Skill, "/" + Name),
        ComposerSuggestionKind.Agent => (ComposerTokenKind.Agent, "@" + Name),
        ComposerSuggestionKind.Reference => (ComposerTokenKind.Reference, "@" + Name),
        ComposerSuggestionKind.File => (ComposerTokenKind.File, "@" + Name),
        ComposerSuggestionKind.Folder => (ComposerTokenKind.Folder, "@" + Name),
        _ => null,
    };
}

/// <summary>Builds and ranks the rows of the menus.</summary>
public static class ComposerSuggestions
{
    /// <summary>At most this many rows, and files asked of the engine.</summary>
    public const int Limit = 50;

    /// <summary>The composer's empty-field prompt, the same in every app.</summary>
    public const string Placeholder = "Describe your task, / for commands, @ for files";

    /// <summary>The <c>/</c> menu: commands, then skills the chosen model is offered, then the app's own actions, best match first.</summary>
    public static List<ComposerSuggestion> Commands(string query, ComposerCatalog catalog, EngineModelRef? model)
    {
        var rows = new List<(ComposerSuggestion Row, int Score, int Order)>();
        var order = 0;
        void Add(ComposerSuggestion row)
        {
            if (FuzzyMatch.Score(query, row.Name) is { } score) rows.Add((row, score, order));
            order++;
        }
        foreach (var command in catalog.Commands)
            Add(new ComposerSuggestion(ComposerSuggestionKind.Command, command.Name, "/" + command.Name, OneLine(command.Description), catalog.SourceOfCommand(command.Name)));
        foreach (var skill in catalog.Skills.Where(skill => skill.IsInMenu && skill.IsOfferedTo(model) && !catalog.CommandNames.Contains(skill.Id)))
            Add(new ComposerSuggestion(ComposerSuggestionKind.Skill, skill.Id, "/" + skill.Id, OneLine(skill.Description), catalog.SourceOf(skill)));
        foreach (var action in catalog.Actions)
            Add(new ComposerSuggestion(ComposerSuggestionKind.Action, action.Name, "/" + action.Name, action.Description));
        return Ranked(rows, query);
    }

    /// <summary>The <c>@</c> menu: agents and references that match, then the files and folders the engine found, in its order among equally good matches.</summary>
    public static List<ComposerSuggestion> Mentions(string query, ComposerCatalog catalog, IReadOnlyList<EngineFileEntry> files)
    {
        var named = new List<(ComposerSuggestion Row, int Score, int Order)>();
        var order = 0;
        foreach (var agent in catalog.Agents)
        {
            if (agent.IsMentionable && FuzzyMatch.Score(query, agent.Id) is { } score)
                named.Add((new ComposerSuggestion(ComposerSuggestionKind.Agent, agent.Id, "@" + agent.Id, OneLine(agent.Description), "Agent"), score, order));
            order++;
        }
        foreach (var reference in catalog.References)
        {
            if (FuzzyMatch.Score(query, reference.Name) is { } score)
                named.Add((new ComposerSuggestion(ComposerSuggestionKind.Reference, reference.Name, "@" + reference.Name, OneLine(reference.Description) ?? reference.Path, "Reference", reference.Path), score, order));
            order++;
        }
        var found = new List<(ComposerSuggestion Row, int Score, int Order)>();
        var seen = new HashSet<string>();
        for (var index = 0; index < files.Count; index++)
        {
            var entry = files[index];
            if (!seen.Add(entry.Path) || FuzzyMatch.ScorePath(query, entry.Path) is not { } score) continue;
            var trimmed = entry.IsDirectory ? entry.Path.TrimEnd('/') : entry.Path;
            var slash = trimmed.LastIndexOf('/');
            var parent = slash > 0 ? trimmed[..slash] : null;
            var name = entry.IsDirectory ? trimmed + "/" : trimmed;
            found.Add((new ComposerSuggestion(entry.IsDirectory ? ComposerSuggestionKind.Folder : ComposerSuggestionKind.File, name, name, parent), score, index));
        }
        return Ranked(named, query).Concat(Ranked(found, query)).Take(Limit).ToList();
    }

    private static List<ComposerSuggestion> Ranked(List<(ComposerSuggestion Row, int Score, int Order)> rows, string query)
    {
        var sorted = query.Length == 0 ? rows.OrderBy(row => row.Order) : rows.OrderByDescending(row => row.Score).ThenBy(row => row.Order);
        return sorted.Take(Limit).Select(row => row.Row).ToList();
    }

    private static string? OneLine(string? text)
    {
        var line = text?.Split('\n', '\r').FirstOrDefault()?.Trim();
        return string.IsNullOrEmpty(line) ? null : line;
    }
}

/// <summary>What the menu was opened by.</summary>
public enum ComposerTrigger
{
    Command,
    Mention,
}

/// <summary>What choosing a row did: where the caret goes, and the app action to run, if it was one.</summary>
public sealed record ComposerChoice(int Caret, string? Action = null);

/// <summary>
/// The <c>/</c> and <c>@</c> menu as the person types. It opens only when the person types the trigger: <c>/</c> as the
/// first character, or <c>@</c> at the start or after a space or an opening bracket or quote. Pasted text never opens
/// it. It stays open while the caret stays in the word after the trigger, and closes on a space, Esc, a choice, or
/// when the caret leaves.
/// </summary>
public sealed class ComposerMenu
{
    public ComposerTrigger? Trigger { get; private set; }
    /// <summary>Where the trigger character is.</summary>
    public int Anchor { get; private set; }
    public string Query { get; private set; } = "";
    public IReadOnlyList<ComposerSuggestion> Items { get; private set; } = [];
    public int Highlighted { get; private set; }
    /// <summary>True while files are still being looked for.</summary>
    public bool Searching { get; private set; }
    public bool IsOpen => Trigger is not null;
    public ComposerSuggestion? Selection => Highlighted >= 0 && Highlighted < Items.Count ? Items[Highlighted] : null;

    /// <summary>"Searching…" while files are still on their way, else "No matches", when there are no rows.</summary>
    public string? EmptyText => IsOpen && Items.Count == 0 ? Searching ? "Searching…" : "No matches" : null;

    /// <summary>Follows the draft after a change to its text (<paramref name="edit"/>) or a caret move (null). True when the menu opened or its query changed, so the rows need building again.</summary>
    public bool Update(ComposerDraft draft, int caret, ComposerEdit? edit)
    {
        if (Trigger is { } trigger)
        {
            if (QueryAt(draft, trigger, Anchor, caret) is { } query)
            {
                if (query == Query) return false;
                Query = query;
                return true;
            }
            Close();
            return false;
        }
        if (edit is null || edit.Inserted is not ("/" or "@") || caret != edit.CaretAfter) return false;
        var kind = edit.Inserted == "/" ? ComposerTrigger.Command : ComposerTrigger.Mention;
        if (QueryAt(draft, kind, edit.Location, caret) is not { } opened) return false;
        Trigger = kind;
        Anchor = edit.Location;
        Query = opened;
        Items = [];
        Highlighted = 0;
        Searching = kind == ComposerTrigger.Mention;
        return true;
    }

    /// <summary>New rows for the current query. The highlight stays on the same row when it is still there.</summary>
    public void Show(IReadOnlyList<ComposerSuggestion> rows, bool searching)
    {
        var kept = Selection?.Id;
        Items = rows;
        Searching = searching;
        var index = kept is null ? -1 : rows.ToList().FindIndex(row => row.Id == kept);
        Highlighted = Math.Max(index, 0);
    }

    /// <summary>Up (-1) and Down (+1), wrapping around.</summary>
    public void Move(int delta)
    {
        if (Items.Count == 0) return;
        Highlighted = ((Highlighted + delta) % Items.Count + Items.Count) % Items.Count;
    }

    public void Highlight(string id)
    {
        var index = Items.ToList().FindIndex(row => row.Id == id);
        if (index >= 0) Highlighted = index;
    }

    public void Close()
    {
        Trigger = null;
        Query = "";
        Items = [];
        Highlighted = 0;
        Searching = false;
    }

    /// <summary>Puts the choice in the draft in place of the trigger and query, and closes the menu. A command becomes the text <c>/name </c>; an app action removes the typed text and is returned to run; anything else becomes a token.</summary>
    public ComposerChoice Choose(ComposerSuggestion suggestion, ComposerDraft draft)
    {
        var start = Anchor;
        var length = 1 + Query.Length;
        Close();
        switch (suggestion.Kind)
        {
            case ComposerSuggestionKind.Command:
                var end = start + length;
                var followed = end < draft.Text.Length && char.IsWhiteSpace(draft.Text[end]);
                var caret = draft.Replace(start, length, "/" + suggestion.Name + (followed ? "" : " "));
                return new ComposerChoice(followed ? caret + 1 : caret);
            case ComposerSuggestionKind.Action:
                return new ComposerChoice(draft.Replace(start, length, ""), suggestion.Name);
            default:
                if (suggestion.Token is not { } token) return new ComposerChoice(start);
                return new ComposerChoice(draft.InsertToken(token.Kind, suggestion.Name, token.Text, start, length, suggestion.Path));
        }
    }

    private static string? QueryAt(ComposerDraft draft, ComposerTrigger trigger, int anchor, int caret)
    {
        var text = draft.Text;
        if (anchor < 0 || anchor >= text.Length || caret <= anchor || caret > text.Length) return null;
        if (trigger == ComposerTrigger.Command)
        {
            if (anchor != 0 || text[0] != '/') return null;
        }
        else
        {
            if (text[anchor] != '@') return null;
            if (anchor > 0 && !char.IsWhiteSpace(text[anchor - 1]) && text[anchor - 1] is not ('(' or '[' or '{' or '"' or '\'')) return null;
        }
        if (draft.TokenAt(anchor) is not null) return null;
        var typed = text[(anchor + 1)..caret];
        if (typed.Any(char.IsWhiteSpace)) return null;
        if (draft.Tokens.Any(token => token.Start > anchor && token.Start < caret)) return null;
        return typed;
    }
}

/// <summary>
/// Runs only the newest of a burst of searches, such as the file search behind the <c>@</c> menu while the person
/// types: each call waits a moment first, a newer call cancels the one before, and an answer that arrives after a newer
/// call started is dropped. Call it from one thread (the UI thread); answers come back on the caller's context.
/// </summary>
public sealed class LatestSearch<T> : IDisposable
{
    private readonly TimeSpan delay;
    private CancellationTokenSource? current;
    private int generation;

    public LatestSearch(TimeSpan? delay = null)
    {
        this.delay = delay ?? TimeSpan.FromMilliseconds(100);
    }

    public async Task RunAsync(Func<CancellationToken, Task<T>> work, Action<T?, Exception?> deliver)
    {
        var mine = ++generation;
        current?.Cancel();
        current?.Dispose();
        current = new CancellationTokenSource();
        var token = current.Token;
        try
        {
            if (delay > TimeSpan.Zero) await Task.Delay(delay, token);
            var value = await work(token);
            if (mine == generation && !token.IsCancellationRequested) deliver(value, null);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception error)
        {
            if (mine == generation && !token.IsCancellationRequested) deliver(default, error);
        }
    }

    /// <summary>Drops whatever is waiting or in flight.</summary>
    public void Cancel()
    {
        generation++;
        current?.Cancel();
    }

    public void Dispose()
    {
        current?.Cancel();
        current?.Dispose();
    }
}

public sealed partial class EngineClient
{
    /// <summary>The commands the engine offers in <paramref name="directory"/>, with their descriptions.</summary>
    public async Task<List<EngineCommandInfo>> CommandListAsync(string directory, CancellationToken cancellationToken = default) =>
        (await LocatedAsync("/api/command", directory, null, cancellationToken).ConfigureAwait(false)).Select(ComposerCatalog.CommandFromJson).Where(command => command.Name.Length > 0).ToList();

    public async Task<List<EngineSkillInfo>> SkillsAsync(string directory, CancellationToken cancellationToken = default) =>
        (await LocatedAsync("/api/skill", directory, null, cancellationToken).ConfigureAwait(false)).Select(ComposerCatalog.SkillFromJson).Where(skill => skill.Id.Length > 0).ToList();

    public async Task<List<EngineAgentInfo>> AgentsAsync(string directory, CancellationToken cancellationToken = default) =>
        (await LocatedAsync("/api/agent", directory, null, cancellationToken).ConfigureAwait(false)).Select(ComposerCatalog.AgentFromJson).Where(agent => agent.Id.Length > 0).ToList();

    public async Task<List<EngineReferenceInfo>> ReferencesAsync(string directory, CancellationToken cancellationToken = default) =>
        (await LocatedAsync("/api/reference", directory, null, cancellationToken).ConfigureAwait(false)).Select(ComposerCatalog.ReferenceFromJson).Where(reference => reference.Name.Length > 0).ToList();

    /// <summary>Files and folders in <paramref name="directory"/> that match <paramref name="query"/>, best first. The engine's own <c>/</c> entry for the folder itself is left out.</summary>
    public async Task<List<EngineFileEntry>> FindFilesAsync(string directory, string query, int limit = ComposerSuggestions.Limit, CancellationToken cancellationToken = default) =>
        (await LocatedAsync("/api/fs/find", directory, new Dictionary<string, string> { ["query"] = query, ["limit"] = limit.ToString(CultureInfo.InvariantCulture) }, cancellationToken).ConfigureAwait(false))
            .Select(ComposerCatalog.FileFromJson).Where(entry => entry.Path is not ("/" or "")).ToList();

    /// <summary>Everything the menus need for <paramref name="directory"/>. Lists that fail come back empty, so one missing route never hides the others.</summary>
    public async Task<ComposerCatalog> ComposerCatalogAsync(string directory, IReadOnlyList<ComposerAction>? actions = null, CancellationToken cancellationToken = default)
    {
        static async Task<TResult?> Try<TResult>(Task<TResult> task) where TResult : class
        {
            try
            {
                return await task.ConfigureAwait(false);
            }
            catch (Exception) when (!task.IsCanceled)
            {
                return null;
            }
        }
        var commands = Try(CommandListAsync(directory, cancellationToken));
        var skills = Try(SkillsAsync(directory, cancellationToken));
        var agents = Try(AgentsAsync(directory, cancellationToken));
        var references = Try(ReferencesAsync(directory, cancellationToken));
        var imported = Try(ImportedSetupAsync(directory, cancellationToken));
        return new ComposerCatalog(await commands.ConfigureAwait(false), await skills.ConfigureAwait(false), await agents.ConfigureAwait(false),
            await references.ConfigureAwait(false), await imported.ConfigureAwait(false), actions);
    }

    /// <summary>Queues a message with the files, agents and skills its text mentions (<c>@src/auth.ts</c>, <c>@explore</c>).</summary>
    public Task PromptAsync(string sessionID, EnginePrompt prompt, CancellationToken cancellationToken = default) =>
        transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/prompt", body: prompt.ToJson()), cancellationToken);

    /// <summary>Runs a command whose arguments mention files, agents or skills; the mentions are measured in the arguments.</summary>
    public Task RunCommandAsync(string sessionID, string name, EnginePrompt arguments, CancellationToken cancellationToken = default)
    {
        var body = arguments.ToJson();
        body["name"] = name;
        return transport.CheckedAsync(Request("POST", $"/api/session/{RequestBuilder.Segment(sessionID)}/command", body: body), cancellationToken);
    }

    private async Task<List<JsonNode?>> LocatedAsync(string path, string directory, Dictionary<string, string>? extra, CancellationToken cancellationToken)
    {
        var query = new Dictionary<string, string> { ["location[directory]"] = directory };
        foreach (var (key, value) in extra ?? []) query[key] = value;
        var answer = await transport.JsonNodeAsync(Request("GET", path, query), cancellationToken).ConfigureAwait(false);
        return (answer.Get("data").AsArrayOrNull() ?? []).ToList();
    }
}
