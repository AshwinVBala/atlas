using System.Text.Json.Nodes;
using SeyaliCore.Http;
using SeyaliCore.Remote;
using static SeyaliCore.Remote.WireJson;

namespace SeyaliCore.Engine;

// What the engine picked up for a project from other coding agents (`docs/seyali-agent-imported-setup.md`), ported
// from the Mac app's `ImportedSetup.swift`: `GET /api/experimental/config/imported` and
// `PUT /api/experimental/config/imported/mcp/:id`.

/// <summary>The coding agents whose setup the engine picks up for a project.</summary>
public enum ImportedTool
{
    ClaudeCode,
    Codex,
    Cursor,
    Copilot,
    VSCode,
    Windsurf,
}

public enum ImportedScope
{
    Project,
    User,
}

public static class ImportedText
{
    public static readonly IReadOnlyList<ImportedTool> AllTools = Enum.GetValues<ImportedTool>();

    public static string Label(this ImportedTool tool) => tool switch
    {
        ImportedTool.ClaudeCode => "Claude Code",
        ImportedTool.Codex => "Codex",
        ImportedTool.Cursor => "Cursor",
        ImportedTool.Copilot => "GitHub Copilot",
        ImportedTool.VSCode => "VS Code",
        _ => "Windsurf",
    };

    public static ImportedTool? Tool(string? raw) => raw switch
    {
        "claude-code" => ImportedTool.ClaudeCode,
        "codex" => ImportedTool.Codex,
        "cursor" => ImportedTool.Cursor,
        "copilot" => ImportedTool.Copilot,
        "vscode" => ImportedTool.VSCode,
        "windsurf" => ImportedTool.Windsurf,
        _ => null,
    };

    internal static ImportedTool RequiredTool(JsonNode? node, string type) => Tool(node.Str("tool")) ?? throw Missing(type, "tool");

    internal static ImportedScope Scope(JsonNode? node) => node.Str("scope") == "user" ? ImportedScope.User : ImportedScope.Project;

    /// <summary>"Claude Code", "Claude Code and Cursor", "Claude Code, Cursor and Codex".</summary>
    public static string List(IReadOnlyList<string> names) => names.Count switch
    {
        0 => "",
        1 => names[0],
        2 => $"{names[0]} and {names[1]}",
        _ => string.Join(", ", names.Take(names.Count - 1)) + " and " + names[^1],
    };

    internal static string Count(int value, string noun) => value == 1 ? $"1 {noun}" : $"{value} {noun}s";

    internal static string CapitalizedFirst(string text) => text.Length == 0 ? text : char.ToUpperInvariant(text[0]) + text[1..];
}

public enum ImportedInstructionKind
{
    Always,
    Glob,
    OnRequest,
}

public enum ImportedInstructionStatus
{
    Active,
    Listed,
    Duplicate,
    Skipped,
}

/// <summary>An instruction file: <c>always</c> goes with every message, <c>glob</c> when the agent opens a matching file, <c>on-request</c> when the agent decides it fits.</summary>
public sealed record ImportedInstruction(string Path, ImportedTool Tool, ImportedScope Scope, ImportedInstructionKind Kind, ImportedInstructionStatus Status,
    string? Description = null, ValueList<string>? Globs = null, string? ImportedBy = null, string? Reason = null)
{
    public static ImportedInstruction FromJson(JsonNode? node)
    {
        const string type = nameof(ImportedInstruction);
        var kind = node.Str("kind") switch
        {
            "always" => ImportedInstructionKind.Always,
            "glob" => ImportedInstructionKind.Glob,
            "on-request" => ImportedInstructionKind.OnRequest,
            _ => throw Missing(type, "kind"),
        };
        var status = node.Str("status") switch
        {
            "active" => ImportedInstructionStatus.Active,
            "listed" => ImportedInstructionStatus.Listed,
            "duplicate" => ImportedInstructionStatus.Duplicate,
            "skipped" => ImportedInstructionStatus.Skipped,
            _ => throw Missing(type, "status"),
        };
        return new ImportedInstruction(Str(node, "path", type), ImportedText.RequiredTool(node, type), ImportedText.Scope(node), kind, status, node.Str("description"),
            node.Get("globs") is JsonArray ? StringList(node, "globs") : null, node.Str("importedBy"), node.Str("reason"));
    }
}

public sealed record ImportedSkill(string Name, ImportedTool Tool, ImportedScope Scope, string Path, bool Active, string? Reason = null)
{
    public static ImportedSkill FromJson(JsonNode? node)
    {
        const string type = nameof(ImportedSkill);
        return new ImportedSkill(Str(node, "name", type), ImportedText.RequiredTool(node, type), ImportedText.Scope(node), Str(node, "path", type),
            Str(node, "status", type) == "active", node.Str("reason"));
    }
}

public sealed record ImportedCommand(string Name, ImportedTool Tool, ImportedScope Scope, string Path, bool Active, string? Reason = null)
{
    public static ImportedCommand FromJson(JsonNode? node)
    {
        const string type = nameof(ImportedCommand);
        return new ImportedCommand(Str(node, "name", type), ImportedText.RequiredTool(node, type), ImportedText.Scope(node), Str(node, "path", type),
            Str(node, "status", type) == "active", node.Str("reason"));
    }
}

public enum ImportedServerStatus
{
    On,
    Off,
    Blocked,
    Unavailable,
}

/// <summary>
/// An MCP server found in another agent's config. It runs only after the person turns it on for the project, and only
/// when the organization allows it.
/// </summary>
public sealed record ImportedServer(string Id, string Name, ValueList<ImportedTool> Tools, ImportedScope Scope, string Path, bool Remote, string Summary,
    ValueList<string> Variables, ImportedServerStatus Status, bool Decided, string? Reason = null)
{
    /// <summary>Waiting for the person's yes or no.</summary>
    public bool IsNew => Status == ImportedServerStatus.Off && !Decided;
    /// <summary>The person can turn it on or off.</summary>
    public bool CanToggle => Status is ImportedServerStatus.On or ImportedServerStatus.Off;
    /// <summary>A readable name: <c>github</c> becomes "GitHub", <c>postgres-local</c> becomes "Postgres Local".</summary>
    public string DisplayName => DisplayNameOf(Name);

    private static readonly Dictionary<string, string> KnownNames = new()
    {
        ["github"] = "GitHub", ["gitlab"] = "GitLab", ["postgres"] = "Postgres", ["postgresql"] = "PostgreSQL", ["sqlite"] = "SQLite",
        ["mysql"] = "MySQL", ["mongodb"] = "MongoDB", ["jira"] = "Jira", ["linear"] = "Linear", ["slack"] = "Slack", ["notion"] = "Notion",
        ["sentry"] = "Sentry", ["figma"] = "Figma", ["aws"] = "AWS", ["gcp"] = "GCP", ["playwright"] = "Playwright", ["puppeteer"] = "Puppeteer",
    };

    public static string DisplayNameOf(string name)
    {
        if (KnownNames.TryGetValue(name.ToLowerInvariant(), out var known)) return known;
        var words = name.Split(['-', '_', ' ', '.'], StringSplitOptions.RemoveEmptyEntries);
        if (words.Length == 0) return name;
        return string.Join(' ', words.Select(word =>
        {
            var lower = word.ToLowerInvariant();
            return KnownNames.TryGetValue(lower, out var match) ? match : ImportedText.CapitalizedFirst(lower);
        }));
    }

    public static ImportedServer FromJson(JsonNode? node)
    {
        const string type = nameof(ImportedServer);
        var status = node.Str("status") switch
        {
            "on" => ImportedServerStatus.On,
            "off" => ImportedServerStatus.Off,
            "blocked" => ImportedServerStatus.Blocked,
            "unavailable" => ImportedServerStatus.Unavailable,
            _ => throw Missing(type, "status"),
        };
        return new ImportedServer(Str(node, "id", type), Str(node, "name", type),
            Items(node, "tools").Select(tool => ImportedText.Tool(tool.AsString())).OfType<ImportedTool>().ToValueList(), ImportedText.Scope(node), Str(node, "path", type),
            node.Str("transport") == "remote", node.Str("summary") ?? "", StringList(node, "variables"), status, node.Get("decided").AsBool() ?? false, node.Str("reason"));
    }
}

/// <summary>A deny rule or ignore pattern from another agent. Only rules that take access away are imported.</summary>
public sealed record ImportedRule(ImportedTool Tool, string Path, string Rule, bool Active, ValueList<string> Denies, string? Reason = null)
{
    public static ImportedRule FromJson(JsonNode? node)
    {
        const string type = nameof(ImportedRule);
        return new ImportedRule(ImportedText.RequiredTool(node, type), Str(node, "path", type), Str(node, "rule", type), Str(node, "status", type) == "active",
            StringList(node, "denies"), node.Str("reason"));
    }
}

/// <summary>Everything the engine found for one project folder (<c>GET /api/experimental/config/imported</c>).</summary>
public sealed record ImportedSetupSummary(string Directory)
{
    public ValueList<ImportedInstruction> Instructions { get; init; } = [];
    public ValueList<ImportedSkill> Skills { get; init; } = [];
    public ValueList<ImportedCommand> Commands { get; init; } = [];
    public ValueList<ImportedServer> Servers { get; init; } = [];
    public ValueList<ImportedRule> Permissions { get; init; } = [];

    public bool IsEmpty => Instructions.Count == 0 && Skills.Count == 0 && Commands.Count == 0 && Servers.Count == 0 && Permissions.Count == 0;

    /// <summary>Servers waiting for the person's yes or no, in the engine's order.</summary>
    public List<ImportedServer> NewServers => Servers.Where(server => server.IsNew).ToList();

    /// <summary>The question to ask about <see cref="NewServers"/>, e.g. "Found 3 tools from Claude Code and Cursor: GitHub, Postgres, Linear. Turn them on?". Null when nothing waits.</summary>
    public string? ServerPrompt
    {
        get
        {
            var waiting = NewServers;
            if (waiting.Count == 0) return null;
            var sources = new List<ImportedTool>();
            foreach (var tool in waiting.SelectMany(server => server.Tools))
                if (!sources.Contains(tool)) sources.Add(tool);
            var noun = waiting.Count == 1 ? "1 tool" : $"{waiting.Count} tools";
            var pronoun = waiting.Count == 1 ? "it" : "them";
            return $"Found {noun} from {ImportedText.List(sources.Select(tool => tool.Label()).ToList())}: {string.Join(", ", waiting.Select(server => server.DisplayName))}. Turn {pronoun} on?";
        }
    }

    /// <summary>What was found per agent, for the "Imported from" list: one entry per agent that had anything.</summary>
    public List<ImportedSource> Sources => ImportedText.AllTools.Select(tool =>
    {
        var source = new ImportedSource(tool, Instructions.Where(item => item.Tool == tool).ToValueList(), Skills.Where(item => item.Tool == tool).ToValueList(),
            Commands.Where(item => item.Tool == tool).ToValueList(), Servers.Where(item => item.Tools.FirstOrDefault() == tool && item.Tools.Count > 0).ToValueList(),
            Permissions.Where(item => item.Tool == tool).ToValueList());
        return source.IsEmpty ? null : source;
    }).OfType<ImportedSource>().ToList();

    public static ImportedSetupSummary FromJson(JsonNode node) => new(Str(node, "directory", nameof(ImportedSetupSummary)))
    {
        Instructions = Items(node, "instructions").Select(ImportedInstruction.FromJson).ToValueList(),
        Skills = Items(node, "skills").Select(ImportedSkill.FromJson).ToValueList(),
        Commands = Items(node, "commands").Select(ImportedCommand.FromJson).ToValueList(),
        Servers = Items(node, "servers").Select(ImportedServer.FromJson).ToValueList(),
        Permissions = Items(node, "permissions").Select(ImportedRule.FromJson).ToValueList(),
    };
}

/// <summary>What one agent contributed to a project.</summary>
public sealed record ImportedSource(ImportedTool Tool, ValueList<ImportedInstruction> Instructions, ValueList<ImportedSkill> Skills, ValueList<ImportedCommand> Commands,
    ValueList<ImportedServer> Servers, ValueList<ImportedRule> Rules)
{
    public string Id => Tool.ToString();
    public string Label => Tool.Label();
    internal bool IsEmpty => Instructions.Count == 0 && Skills.Count == 0 && Commands.Count == 0 && Servers.Count == 0 && Rules.Count == 0;

    /// <summary>One line per kind of thing found, in plain words, such as "2 instruction files in use, 1 read when needed".</summary>
    public List<ImportedLine> Lines
    {
        get
        {
            var lines = new List<ImportedLine>();
            var used = Instructions.Count(item => item.Status == ImportedInstructionStatus.Active);
            var listed = Instructions.Count(item => item.Status == ImportedInstructionStatus.Listed);
            var unused = Instructions.Count(item => item.Status is ImportedInstructionStatus.Duplicate or ImportedInstructionStatus.Skipped);
            if (used + listed + unused > 0)
            {
                var parts = new List<string>();
                if (used > 0) parts.Add($"{ImportedText.Count(used, "instruction file")} in use");
                if (listed > 0) parts.Add($"{listed} read when needed");
                if (unused > 0) parts.Add($"{unused} not used");
                lines.Add(new ImportedLine("Instructions", string.Join(", ", parts), used + listed > 0));
            }
            if (Skills.Count > 0)
            {
                var active = Skills.Count(skill => skill.Active);
                var blocked = Skills.Count - active;
                lines.Add(new ImportedLine("Skills", blocked > 0 ? $"{active} in use, {blocked} turned off" : $"{active} in use", active > 0));
            }
            if (Commands.Count > 0)
            {
                var active = Commands.Where(command => command.Active).ToList();
                var names = string.Join(", ", active.Take(4).Select(command => "/" + command.Name));
                var more = active.Count > 4 ? $" and {active.Count - 4} more" : "";
                lines.Add(new ImportedLine("Commands", active.Count == 0 ? "None in use" : names + more, active.Count > 0));
            }
            if (Servers.Count > 0)
            {
                var on = Servers.Count(server => server.Status == ImportedServerStatus.On);
                var off = Servers.Count(server => server.Status == ImportedServerStatus.Off);
                var blocked = Servers.Count(server => server.Status == ImportedServerStatus.Blocked);
                var unavailable = Servers.Count(server => server.Status == ImportedServerStatus.Unavailable);
                var parts = new List<string>();
                if (on > 0) parts.Add($"{on} on");
                if (off > 0) parts.Add($"{off} off");
                if (blocked > 0) parts.Add($"{blocked} blocked by your organization");
                if (unavailable > 0) parts.Add($"{unavailable} can't run here");
                lines.Add(new ImportedLine(ImportedText.CapitalizedFirst(ImportedText.Count(Servers.Count, "tool")), string.Join(", ", parts), on > 0));
            }
            if (Rules.Count > 0)
            {
                var active = Rules.Count(rule => rule.Active);
                lines.Add(new ImportedLine("File limits", $"{ImportedText.Count(active, "rule")} keeping files away from the agent", active > 0));
            }
            return lines;
        }
    }
}

public sealed record ImportedLine(string Title, string Detail, bool Active);

public sealed partial class EngineClient
{
    /// <summary>What the engine picked up from Claude Code, Codex, Cursor and GitHub Copilot for the project at <paramref name="directory"/>.</summary>
    public async Task<ImportedSetupSummary> ImportedSetupAsync(string directory, CancellationToken cancellationToken = default) =>
        ImportedSetupSummary.FromJson(await transport.JsonNodeAsync(Request("GET", "/api/experimental/config/imported",
            new Dictionary<string, string> { ["location[directory]"] = directory }), cancellationToken).ConfigureAwait(false));

    /// <summary>Turns an imported MCP server on or off for the project at <paramref name="directory"/>. Returns the server as it now stands; the organization's policy can still keep it blocked.</summary>
    public async Task<ImportedServer> SetImportedServerAsync(string directory, string id, bool enabled, CancellationToken cancellationToken = default) =>
        ImportedServer.FromJson(await transport.JsonNodeAsync(Request("PUT", $"/api/experimental/config/imported/mcp/{RequestBuilder.Segment(id)}",
            new Dictionary<string, string> { ["location[directory]"] = directory }, new JsonObject { ["enabled"] = enabled }), cancellationToken).ConfigureAwait(false));
}
