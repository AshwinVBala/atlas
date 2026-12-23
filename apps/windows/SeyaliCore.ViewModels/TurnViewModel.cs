using System.Globalization;
using CommunityToolkit.Mvvm.ComponentModel;
using SeyaliCore.Engine;

namespace SeyaliCore.ViewModels;

/// <summary>One row of the conversation, ready to bind: the person's bubble, a notice, or the agent's turn (T1).</summary>
public sealed partial class TurnViewModel : ObservableObject
{
    public TurnViewModel(ChatTurn turn, bool running, Func<EngineModelRef?, string?> modelLabel) => Update(turn, running, modelLabel);

    public string Id { get; private set; } = "";
    public string Version { get; private set; } = "";
    public ChatTurnKind Kind { get; private set; }
    public bool IsUser => Kind == ChatTurnKind.User;
    public bool IsNotice => Kind == ChatTurnKind.Notice;
    public bool IsAgent => Kind == ChatTurnKind.Agent;

    [ObservableProperty] public partial string Text { get; private set; } = "";
    [ObservableProperty] public partial IReadOnlyList<TranscriptAttachment> Attachments { get; private set; } = [];
    [ObservableProperty] public partial IReadOnlyList<StepViewModel> Steps { get; private set; } = [];
    [ObservableProperty] public partial IReadOnlyList<Markdown.Block> ReplyBlocks { get; private set; } = [];
    [ObservableProperty] public partial IReadOnlyList<string> Errors { get; private set; } = [];
    /// <summary>True while the agent works on this turn: its steps show as a rail; once done they fold into <see cref="Summary"/>.</summary>
    [ObservableProperty] public partial bool Live { get; private set; }
    [ObservableProperty] public partial bool ShowWorking { get; private set; }
    [ObservableProperty] public partial string Summary { get; private set; } = "";
    [ObservableProperty] public partial string ReplyText { get; private set; } = "";
    [ObservableProperty] public partial bool ShowFooter { get; private set; }
    [ObservableProperty] public partial string? FinishedTime { get; private set; }
    [ObservableProperty] public partial string? ModelName { get; private set; }
    [ObservableProperty] public partial bool StepsExpanded { get; set; }

    public void Update(ChatTurn turn, bool running, Func<EngineModelRef?, string?> modelLabel)
    {
        Id = turn.Id;
        Version = turn.Version + (running ? ":live" : "");
        Kind = turn.Kind;
        switch (turn.Kind)
        {
            case ChatTurnKind.User or ChatTurnKind.Notice when turn.Message is { } message:
                Text = message.Text;
                Attachments = message.Attachments;
                Steps = message.Parts.Where(part => part.Kind is PartKind.Tool).Select(part => new StepViewModel(part)).ToList();
                break;
            case ChatTurnKind.Agent when turn.Agent is { } agent:
                var live = running || agent.Streaming;
                Live = live;
                Steps = agent.Steps.Select(part => new StepViewModel(part)).ToList();
                ShowWorking = live && agent.Steps.Count == 0 && agent.Reply.Count == 0;
                ReplyBlocks = Markdown.Blocks(agent.ReplyText);
                ReplyText = agent.ReplyText;
                var name = modelLabel(agent.Model);
                Errors = agent.Errors.Select(error => name is null ? error : $"{name}: {error}").ToList();
                Summary = agent.Summary;
                ShowFooter = !live && agent.ReplyText.Length > 0;
                FinishedTime = (agent.Finished ?? agent.Started) is { } time
                    ? DateTimeOffset.FromUnixTimeMilliseconds((long)time).ToLocalTime().ToString("t", CultureInfo.CurrentCulture)
                    : null;
                ModelName = name;
                break;
        }
    }
}

/// <summary>One step of a turn: a tool call as a sentence, a thought, or text the agent wrote between steps.</summary>
public sealed partial class StepViewModel : ObservableObject
{
    public StepViewModel(TranscriptPart part)
    {
        Id = part.Id;
        switch (part.Kind)
        {
            case PartKind.Tool tool:
                Activity = tool.Activity;
                var sentence = tool.Activity.Sentence;
                Verb = sentence.Verb;
                Detail = sentence.Detail;
                DetailIsCode = sentence.IsCode;
                IsBusy = tool.Activity.Status is ToolStatus.Preparing or ToolStatus.Running;
                Icon = IconFor(tool.Activity.Name);
                TechnicalInput = tool.Activity.Input is { } input ? Http.Json.Canonical(input, pretty: true) : tool.Activity.RawInput;
                TechnicalOutput = tool.Activity.Output.Length > 20_000 ? tool.Activity.Output[..20_000] : tool.Activity.Output;
                TechnicalError = tool.Activity.Error;
                break;
            case PartKind.Reasoning reasoning:
                IsThought = true;
                Verb = "Thought";
                Text = reasoning.Value;
                break;
            case PartKind.Text text:
                IsNote = true;
                Text = text.Value;
                break;
        }
    }

    public string Id { get; }
    public ToolActivity? Activity { get; }
    public bool IsTool => Activity is not null;
    public bool IsThought { get; }
    public bool IsNote { get; }
    public string Verb { get; } = "";
    public string Detail { get; } = "";
    public bool DetailIsCode { get; }
    public bool IsBusy { get; }
    public bool Failed => Activity?.Status == ToolStatus.Failed;
    public string Icon { get; } = "";
    public string Text { get; } = "";
    public string TechnicalInput { get; } = "";
    public string TechnicalOutput { get; } = "";
    public string? TechnicalError { get; }
    [ObservableProperty] public partial bool ShowDetails { get; set; }

    /// <summary>Segoe Fluent Icons glyphs for the step's leading slot.</summary>
    public static string IconFor(string name) => name.ToLowerInvariant() switch
    {
        "shell" or "bash" => "\uE756",
        "read" => "\uE8A5",
        "write" or "edit" or "multiedit" or "patch" or "apply_patch" => "\uE70F",
        "glob" or "grep" or "search" or "codesearch" or "websearch" => "\uE721",
        "list" or "ls" => "\uE8B7",
        "webfetch" or "fetch" => "\uE774",
        "todowrite" or "todoread" => "\uE9D5",
        _ => "\uE90F",
    };
}
