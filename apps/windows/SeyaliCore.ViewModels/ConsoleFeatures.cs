using System.Collections.ObjectModel;
using System.Globalization;
using System.Text.Json.Nodes;
using CommunityToolkit.Mvvm.ComponentModel;
using SeyaliCore.Artifacts;
using SeyaliCore.Console;
using SeyaliCore.Http;

namespace SeyaliCore.ViewModels;

/// <summary>The organization's artifacts and the one open in the window. Ported from the Mac app's <c>ArtifactsModel</c>.</summary>
public sealed partial class ArtifactsViewModel(AppViewModel app) : ObservableObject
{
    [ObservableProperty] public partial IReadOnlyList<ConsoleArtifact> Items { get; private set; } = [];
    [ObservableProperty] public partial bool Loading { get; private set; }
    [ObservableProperty] public partial string? Error { get; set; }
    [ObservableProperty] public partial string? SelectedID { get; set; }
    [ObservableProperty] public partial string? OpenedID { get; private set; }
    /// <summary>The page for WebView2: the artifact in a sandboxed frame and the relay script.</summary>
    [ObservableProperty] public partial string? OpenedHtml { get; private set; }
    [ObservableProperty] public partial bool Opening { get; private set; }
    [ObservableProperty] public partial string? OpenError { get; set; }
    public ArtifactHost? OpenedHost { get; private set; }

    public ConsoleArtifact? Selected => Items.FirstOrDefault(item => item.Id == SelectedID);
    public bool IsEmpty => !Loading && Error is null && Items.Count == 0;

    public void Reset()
    {
        Items = [];
        SelectedID = null;
        Close();
    }

    public async Task RefreshAsync()
    {
        if (app.Console is not { } console) return;
        Loading = true;
        try
        {
            Items = await console.ArtifactsAsync();
            Error = null;
        }
        catch (Exception error)
        {
            Error = error.Message;
        }
        finally
        {
            Loading = false;
            OnPropertyChanged(nameof(IsEmpty));
        }
    }

    public async Task OpenAsync(ConsoleArtifact artifact)
    {
        if (app.Console is not { } console || OpenedID == artifact.Id) return;
        Close();
        SelectedID = artifact.Id;
        Opening = true;
        var host = new ArtifactHost(console.ArtifactServer(artifact.ConnectionId));
        try
        {
            var html = await host.OpenAsync(artifact);
            if (SelectedID != artifact.Id) return;
            OpenedHost = host;
            OpenedHtml = ArtifactHost.ShellHtml(html, artifact.Title);
            OpenedID = artifact.Id;
        }
        catch (Exception error)
        {
            OpenError = error.Message;
        }
        finally
        {
            Opening = false;
        }
    }

    /// <summary>
    /// One message from the page's relay: <c>{ticket, message}</c>. Returns the relay's answer <c>{ticket, reply}</c> or
    /// <c>{ticket, error}</c>. <paramref name="confirm"/> asks the person before a tool that is not read-only runs.
    /// </summary>
    public async Task<string> RelayAsync(string text, JsonNode hostContext, Func<string, Task<bool>> confirm)
    {
        var envelope = Json.Parse(text);
        var ticket = envelope.Get("ticket")?.DeepClone();
        var answer = new JsonObject { ["ticket"] = ticket };
        if (OpenedHost is not { } host || Json.Parse(envelope.Str("message") ?? "") is not { } message)
        {
            answer["error"] = new ArtifactHostException(-32000, "This artifact is closed.").JsonText;
            return answer.ToJsonString();
        }
        var method = message.Str("method") ?? "";
        var isNotification = message.Get("id") is null;
        try
        {
            if (isNotification)
            {
                var deliveries = method == "ui/notifications/initialized" ? host.MessagesAfterInitialized() : [];
                answer["reply"] = new JsonArray(deliveries.ToArray()).ToJsonString();
            }
            else
            {
                var result = await host.AnswerAsync(method, message.Get("params"), hostContext, confirm);
                answer["reply"] = result.ToJsonString();
            }
        }
        catch (ArtifactHostException error)
        {
            answer["error"] = error.JsonText;
        }
        catch (Exception error)
        {
            answer["error"] = new ArtifactHostException(-32000, error.Message).JsonText;
        }
        return answer.ToJsonString();
    }

    public void Close()
    {
        OpenedID = null;
        OpenedHtml = null;
        OpenedHost = null;
        OpenError = null;
    }
}

/// <summary>The organization's cloud Automations, the open one's runs and the open run's receipt. Ported from the Mac app's <c>AutomationsModel</c>.</summary>
public sealed partial class AutomationsViewModel(AppViewModel app) : ObservableObject
{
    [ObservableProperty] public partial IReadOnlyList<AutomationDetail> Items { get; private set; } = [];
    [ObservableProperty] public partial bool Loading { get; private set; }
    [ObservableProperty] public partial string? Error { get; set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Selected))] public partial string? SelectedID { get; set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(HasUnfinishedRun))] public partial IReadOnlyList<AutomationRun> Runs { get; private set; } = [];
    [ObservableProperty] public partial string? SelectedRunID { get; set; }
    [ObservableProperty] public partial AutomationRunReceipt? Receipt { get; private set; }
    [ObservableProperty] public partial bool Working { get; private set; }
    [ObservableProperty] public partial bool Creating { get; set; }

    public AutomationDetail? Selected => Items.FirstOrDefault(item => item.Id == SelectedID);
    public bool IsEmpty => !Loading && Error is null && Items.Count == 0;
    /// <summary>Cloud Automations are on for this organization, unless the console says otherwise.</summary>
    public bool CloudEnabled => app.DesktopConfig?.CloudAutomationsEnabled != false;

    /// <summary>A run the worker has not finished yet.</summary>
    public bool HasUnfinishedRun => Runs.Any(run => run.Status is "queued" or "claimed" or "running");

    public void Reset()
    {
        Items = [];
        Runs = [];
        Receipt = null;
        SelectedID = null;
        SelectedRunID = null;
        Error = null;
        Creating = false;
    }

    public async Task RefreshAsync()
    {
        if (app.Console is not { } console) return;
        Loading = true;
        try
        {
            Items = await console.AutomationsAsync();
            Error = null;
            if (SelectedID is not null) await LoadRunsAsync();
        }
        catch (Exception error)
        {
            Error = error.Message;
        }
        finally
        {
            Loading = false;
            OnPropertyChanged(nameof(IsEmpty));
            OnPropertyChanged(nameof(Selected));
        }
    }

    public async Task SelectAsync(string? id)
    {
        SelectedID = id;
        SelectedRunID = null;
        Receipt = null;
        Runs = [];
        Creating = false;
        await LoadRunsAsync();
    }

    public async Task LoadRunsAsync()
    {
        if (app.Console is not { } console || SelectedID is not { } id)
        {
            Runs = [];
            return;
        }
        try
        {
            var loaded = await console.RunsAsync(id);
            if (SelectedID != id) return;
            Runs = loaded;
            if (Receipt is { } shown && loaded.FirstOrDefault(run => run.Id == shown.Run.Id) is { } current && current.Status != shown.Run.Status)
                await LoadReceiptAsync();
        }
        catch (Exception error)
        {
            Error = error.Message;
        }
    }

    /// <summary>While the open Automation has an unfinished run, reloads its runs every few seconds, and the open run's receipt.</summary>
    public async Task FollowUnfinishedRunsAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(3), token);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            if (SelectedID is null || !HasUnfinishedRun) continue;
            await LoadRunsAsync();
            if (SelectedRunID is not null) await LoadReceiptAsync();
            if (!HasUnfinishedRun) await RefreshAsync();
        }
    }

    public async Task OpenRunAsync(string? runID)
    {
        SelectedRunID = runID;
        await LoadReceiptAsync();
    }

    public async Task LoadReceiptAsync()
    {
        if (app.Console is not { } console || SelectedRunID is not { } id)
        {
            Receipt = null;
            return;
        }
        try
        {
            var loaded = await console.ReceiptAsync(id);
            if (SelectedRunID == id) Receipt = loaded;
        }
        catch (Exception error)
        {
            Error = error.Message;
        }
    }

    public async Task<bool> CreateAsync(NewCloudAutomation draft)
    {
        if (app.Console is not { } console) return false;
        Working = true;
        try
        {
            var created = await console.CreateCloudAutomationAsync(draft);
            Items = [created, .. Items];
            SelectedID = created.Id;
            Creating = false;
            Error = null;
            await LoadRunsAsync();
            return true;
        }
        catch (Exception error)
        {
            Error = error.Message;
            return false;
        }
        finally
        {
            Working = false;
        }
    }

    public async Task RunNowAsync()
    {
        if (app.Console is not { } console || SelectedID is not { } id) return;
        await PerformAsync(async () =>
        {
            var run = await console.RunNowAsync(id);
            Runs = [run, .. Runs];
            SelectedRunID = run.Id;
        });
        await RefreshAsync();
    }

    public async Task SetActiveAsync(bool active)
    {
        if (app.Console is not { } console || SelectedID is not { } id) return;
        await PerformAsync(async () =>
        {
            var updated = await console.SetActiveAsync(id, active);
            Items = Items.Select(item => item.Id == id ? updated : item).ToList();
            OnPropertyChanged(nameof(Selected));
        });
    }

    public async Task ArchiveAsync()
    {
        if (app.Console is not { } console || SelectedID is not { } id) return;
        await PerformAsync(async () =>
        {
            await console.ArchiveAsync(id);
            Items = Items.Where(item => item.Id != id).ToList();
            SelectedID = null;
            Runs = [];
        });
    }

    public async Task CancelRunAsync()
    {
        if (app.Console is not { } console || SelectedRunID is not { } id) return;
        await PerformAsync(async () =>
        {
            var run = await console.CancelAsync(id);
            Runs = Runs.Select(item => item.Id == id ? run : item).ToList();
        });
        await LoadReceiptAsync();
    }

    private async Task PerformAsync(Func<Task> work)
    {
        Working = true;
        try
        {
            await work();
            Error = null;
        }
        catch (Exception error)
        {
            Error = error.Message;
        }
        finally
        {
            Working = false;
        }
    }

    /// <summary>"Succeeded", "Running" and so on, for a run's state chip.</summary>
    public static string StatusLabel(string status) => status switch
    {
        "queued" => "Queued",
        "claimed" or "running" => "Running",
        "succeeded" => "Succeeded",
        "failed" => "Failed",
        "cancelled" => "Cancelled",
        "skipped" => "Skipped",
        _ => status,
    };

    public static string StateLabel(string state) => state switch
    {
        "active" => "On",
        "inactive" => "Paused",
        "needs_attention" => "Needs attention",
        "archived" => "Archived",
        _ => state,
    };
}

public enum ScheduleKind
{
    Once,
    Daily,
    Weekly,
}

/// <summary>The form for a new cloud Automation: name, instructions, schedule and time, time zone and model.</summary>
public sealed partial class AutomationDraftViewModel : ObservableObject
{
    public AutomationDraftViewModel(IReadOnlyList<ModelOption> models, DateTimeOffset now, string? timeZone = null)
    {
        Models = models;
        RunAt = now.AddHours(1);
        TimeZone = timeZone ?? TimeZoneLookup.LocalIanaName();
        ModelID = (models.FirstOrDefault(option => option.IsDefault) ?? models.FirstOrDefault())?.Id;
        this.now = now;
    }

    private readonly DateTimeOffset now;
    public IReadOnlyList<ModelOption> Models { get; }

    [ObservableProperty, NotifyPropertyChangedFor(nameof(Problem), nameof(CanCreate))] public partial string Name { get; set; } = "";
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Problem), nameof(CanCreate))] public partial string Instructions { get; set; } = "";
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Problem), nameof(CanCreate), nameof(ShowsDays))] public partial ScheduleKind Kind { get; set; } = ScheduleKind.Daily;
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Problem), nameof(CanCreate))] public partial TimeSpan Time { get; set; } = new(9, 0, 0);
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Problem), nameof(CanCreate))] public partial DateTimeOffset RunAt { get; set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Problem), nameof(CanCreate))] public partial string TimeZone { get; set; }
    [ObservableProperty, NotifyPropertyChangedFor(nameof(Problem), nameof(CanCreate))] public partial string? ModelID { get; set; }

    /// <summary>Weekdays, 0 for Sunday. Monday to Friday by default.</summary>
    public ObservableCollection<int> Days { get; } = [1, 2, 3, 4, 5];

    public bool ShowsDays => Kind == ScheduleKind.Weekly;

    public void ToggleDay(int day)
    {
        if (!Days.Remove(day)) Days.Add(day);
        OnPropertyChanged(nameof(Problem));
        OnPropertyChanged(nameof(CanCreate));
    }

    public static IReadOnlyList<string> DayNames { get; } = CultureInfo.CurrentCulture.DateTimeFormat.ShortestDayNames;

    public NewCloudAutomation? Draft
    {
        get
        {
            if (Models.FirstOrDefault(option => option.Id == ModelID) is not { } option) return null;
            AutomationSchedule schedule = Kind switch
            {
                ScheduleKind.Once => new AutomationSchedule.Once(TimeZone, RunAt.ToUnixTimeMilliseconds()),
                ScheduleKind.Daily => new AutomationSchedule.Daily(TimeZone, Time.Hours, Time.Minutes),
                _ => new AutomationSchedule.Weekly(TimeZone, Days.Order().ToList(), Time.Hours, Time.Minutes),
            };
            return new NewCloudAutomation(Name.Trim(), Instructions.Trim(), schedule, option.AutomationRef);
        }
    }

    /// <summary>The first thing to fix, once the person has started typing.</summary>
    public string? Problem
    {
        get
        {
            if (Name.Length == 0 && Instructions.Length == 0) return null;
            if (Draft is not { } draft) return Models.Count == 0 ? "Your organization has not given you a model yet." : "Pick a model.";
            return draft.Problems(now).FirstOrDefault();
        }
    }

    public bool CanCreate => Draft is { } draft && draft.Problems(now).Count == 0;
}

/// <summary>The member's use of models over 30 days, and their spending limits.</summary>
public sealed partial class UsageViewModel(AppViewModel app) : ObservableObject
{
    [ObservableProperty] public partial ConsoleUsage? Usage { get; private set; }
    [ObservableProperty] public partial ConsoleUsageLimits? Limits { get; private set; }
    [ObservableProperty] public partial bool Loading { get; private set; }
    [ObservableProperty] public partial string? Error { get; set; }

    public string TotalTokens => Usage is { } usage ? usage.Usage.TotalTokens.ToString("N0", CultureInfo.CurrentCulture) : "";
    public string TotalCost => Usage is { } usage ? Money.FormatMicroUsd(usage.Usage.TotalCostMicroUsd) : "";
    public string Requests => Usage is { } usage ? usage.Usage.RequestCount.ToString("N0", CultureInfo.CurrentCulture) : "";

    public void Reset()
    {
        Usage = null;
        Limits = null;
        Error = null;
    }

    public async Task RefreshAsync()
    {
        if (app.Console is not { } console) return;
        Loading = true;
        try
        {
            var usage = console.UsageAsync(30);
            var limits = console.UsageLimitsAsync();
            Usage = await usage;
            Limits = await limits;
            Error = null;
        }
        catch (Exception error)
        {
            Error = error.Message;
        }
        finally
        {
            Loading = false;
            OnPropertyChanged(nameof(TotalTokens));
            OnPropertyChanged(nameof(TotalCost));
            OnPropertyChanged(nameof(Requests));
        }
    }
}
