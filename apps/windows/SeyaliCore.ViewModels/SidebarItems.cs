using SeyaliCore.Engine;

namespace SeyaliCore.ViewModels;

/// <summary>One row of the sidebar's workspace list: a folder, one of its sessions, or the note under an empty folder. Top-level types, so XAML templates can name them.</summary>
public abstract record SidebarItem(string Key);

/// <summary>A folder: its colored dot, name and chevron. A folder no longer on disk stays listed, dimmed, with Locate and Remove (P4).</summary>
public sealed record SidebarWorkspace(string Path, string Name, uint Color, bool IsActive, bool IsExpanded, bool IsMissing) : SidebarItem("w:" + Path)
{
    public string Help => IsMissing ? $"{Path} is no longer there. Locate it or remove it from the sidebar." : Path;
}

public sealed record SidebarSession(EngineSession Value, string WorkspacePath, bool IsSelected, string Age, bool IsBusy, bool InCloud, bool NeedsApproval,
    string? CloudLabel = null) : SidebarItem("s:" + Value.Id)
{
    public string Title => Value.DisplayTitle;

    public string Help => NeedsApproval ? $"{Title}: waiting for your approval" : InCloud ? $"{Title}: {(CloudLabel ?? "Running in the cloud").ToLowerInvariant()}" : Title;
}

public sealed record SidebarEmpty(string WorkspacePath) : SidebarItem("e:" + WorkspacePath);

/// <summary>"Add a folder", when there is none.</summary>
public sealed record SidebarAddFolder() : SidebarItem("add");
