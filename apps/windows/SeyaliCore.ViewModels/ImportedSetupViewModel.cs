using CommunityToolkit.Mvvm.ComponentModel;
using SeyaliCore.Engine;
using SeyaliCore.Http;

namespace SeyaliCore.ViewModels;

/// <summary>
/// What the folder already has for Claude Code, Codex, Cursor and GitHub Copilot, as the engine found it, and the
/// person's answer about the tools (MCP servers) it found. The engine remembers each answer per project. Ported from
/// the Mac app's <c>ImportedSetupModel</c>.
/// </summary>
public sealed partial class ImportedSetupViewModel(EngineController engine) : ObservableObject
{
    private (string Folder, int Generation)? loaded;
    private readonly HashSet<string> changing = [];
    private readonly Dictionary<string, bool> promptChoices = [];

    [ObservableProperty, NotifyPropertyChangedFor(nameof(NewServers), nameof(Sources))] public partial ImportedSetupSummary? Summary { get; private set; }
    [ObservableProperty] public partial string? Problem { get; set; }
    /// <summary>Goes up when a switch changes or a change is on its way, so views redraw.</summary>
    [ObservableProperty] public partial int Revision { get; private set; }

    /// <summary>Called after the person's answer, so the chat reloads the commands the engine offers.</summary>
    public event Action? Changed;

    public IReadOnlyList<ImportedServer> NewServers => Summary?.NewServers ?? [];
    public IReadOnlyList<ImportedSource> Sources => Summary?.Sources ?? [];

    /// <summary>True while this server's change is on its way to the engine.</summary>
    public bool IsChanging(string serverId) => changing.Contains(serverId);

    /// <summary>The question for the chat, while tools wait for an answer in <paramref name="folder"/>.</summary>
    public string? Prompt(string? folder) => Summary is { } summary && summary.Directory == folder ? summary.ServerPrompt : null;

    public void Reset()
    {
        Summary = null;
        loaded = null;
        Problem = null;
        promptChoices.Clear();
        Revision++;
    }

    /// <summary>Reads the folder's imported setup once per folder and engine start; <paramref name="force"/> reads it again.</summary>
    public async Task RefreshAsync(string? folder, bool force = false)
    {
        if (folder is null || engine.Client is not { } client) return;
        if (!force && loaded is { } last && last.Folder == folder && last.Generation == engine.Generation) return;
        try
        {
            var found = await client.ImportedSetupAsync(folder);
            Summary = found;
            loaded = (folder, engine.Generation);
            Problem = null;
        }
        catch (Exception error)
        {
            Problem = $"Seyali could not check this folder's setup from other agents: {error.Message}";
        }
    }

    /// <summary>The per-tool switch in the prompt. A tool the person did not touch is on.</summary>
    public bool Choice(ImportedServer server) => promptChoices.GetValueOrDefault(server.Id, true);

    public void SetChoice(ImportedServer server, bool on)
    {
        promptChoices[server.Id] = on;
        Revision++;
    }

    /// <summary>True when at least one switch in the prompt is on.</summary>
    public bool CanTurnOn => NewServers.Any(Choice);

    /// <summary>Answers the prompt: the switched-on tools turn on, the rest stay off, and the engine remembers both.</summary>
    public async Task AnswerPromptAsync(bool turnOn)
    {
        if (Summary is not { } summary) return;
        foreach (var server in summary.NewServers.ToList()) await SetAsync(server, turnOn && Choice(server), refresh: false);
        promptChoices.Clear();
        await RefreshAsync(summary.Directory, force: true);
        Changed?.Invoke();
    }

    public async Task SetAsync(ImportedServer server, bool enabled)
    {
        await SetAsync(server, enabled, refresh: true);
        Changed?.Invoke();
    }

    private async Task SetAsync(ImportedServer server, bool enabled, bool refresh)
    {
        if (engine.Client is not { } client || Summary?.Directory is not { } folder) return;
        changing.Add(server.Id);
        Revision++;
        try
        {
            var updated = await client.SetImportedServerAsync(folder, server.Id, enabled);
            if (Summary is { } summary)
                Summary = summary with { Servers = summary.Servers.Select(item => item.Id == server.Id ? updated : item).ToValueList() };
        }
        catch (Exception error)
        {
            Problem = $"{server.DisplayName} was not turned {(enabled ? "on" : "off")}: {error.Message}";
        }
        finally
        {
            changing.Remove(server.Id);
            Revision++;
        }
        if (refresh) await RefreshAsync(folder, force: true);
    }
}

/// <summary>Plain wording for imported items, kept apart from the views so the strings stay in one place.</summary>
public static class ImportedSetupText
{
    /// <summary>What turning a tool on does, in one line (P9).</summary>
    public static string Risk(ImportedServer server)
    {
        var source = ImportedText.List(server.Tools.Select(tool => tool.Label()).ToList());
        return server.Remote ? $"From {source}. Connects to {Host(server.Summary)}." : $"From {source}. Runs a program on this PC with your access.";
    }

    public static string ServerDetail(ImportedServer server) => server.Status switch
    {
        ImportedServerStatus.On => $"On for this folder. {Risk(server)}",
        _ => server.Reason ?? Risk(server),
    };

    public static string Host(string address) => Uri.TryCreate(address, UriKind.Absolute, out var url) && url.Host.Length > 0 ? url.Host : address;

    /// <summary>A file inside the folder by its relative path, else its full path with the home folder shortened.</summary>
    public static string File(string path, string directory, string? home = null)
    {
        foreach (var separator in new[] { '/', '\\' })
        {
            var prefix = directory.TrimEnd('/', '\\') + separator;
            if (path.StartsWith(prefix, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)) return path[prefix.Length..];
        }
        home ??= Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return home.Length > 0 && path.StartsWith(home, StringComparison.OrdinalIgnoreCase) ? "~" + path[home.Length..] : path;
    }

    public static string InstructionDetail(ImportedInstruction item)
    {
        if (item.Reason is { } reason) return reason;
        var parts = new List<string> { item.Tool.Label() };
        if (item.Description is { } description) parts.Add(description);
        if (item.Globs is { Count: > 0 } globs) parts.Add($"For {string.Join(", ", globs)}");
        if (item.ImportedBy is { } importedBy) parts.Add($"Imported by {WorkspacePath.DisplayName(importedBy)}");
        return string.Join(". ", parts);
    }

    public static string InstructionState(ImportedInstruction item) => (item.Status, item.Kind) switch
    {
        (ImportedInstructionStatus.Active, ImportedInstructionKind.Glob) => "With matching files",
        (ImportedInstructionStatus.Active, _) => "In use",
        (ImportedInstructionStatus.Listed, _) => "When needed",
        (ImportedInstructionStatus.Duplicate, _) => "Already loaded",
        _ => "Not used",
    };
}
