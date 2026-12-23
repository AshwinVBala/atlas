using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;
using SeyaliCore.Http;
using SeyaliCore.Platform;
using SeyaliCore.Remote;
using SeyaliCore.ViewModels;

namespace SeyaliCore.Tests;

/// <summary>Remote access, cloud handoff and imported setup as the app drives them: the view models against a scripted console and engine.</summary>
public sealed class RemoteViewModelTests : IDisposable
{
    private static readonly Uri ConsoleUrl = new("https://seyali-admin.internal.paraframes.org");
    private readonly string root = TestEnvironment.TemporaryRoot();
    private readonly RoutedTransport engine = new();
    private readonly PatternTransport console = new();
    private readonly string folder;

    public RemoteViewModelTests()
    {
        folder = WorkspacePath.Normalize(Directory.CreateDirectory(Path.Combine(root, "launch")).FullName);
        var session = new JsonObject
        {
            ["id"] = HandoffFixtures.SessionId, ["title"] = "Launch", ["location"] = new JsonObject { ["directory"] = folder },
            ["time"] = new JsonObject { ["created"] = 1, ["updated"] = 1 },
        };
        engine.On("GET", "/api/session", new JsonObject { ["data"] = new JsonArray(session) }.ToJsonString());
        engine.On("GET", "/api/model", "{\"data\":[]}");
        engine.On("GET", "/api/command", "{\"data\":[]}");
        engine.On("GET", $"/api/session/{HandoffFixtures.SessionId}", new JsonObject { ["data"] = session.DeepClone() }.ToJsonString());
        var export = Fixture.Json("handoff-session-export.json");
        export["info"]!["location"] = new JsonObject { ["directory"] = folder };
        engine.On("GET", $"/api/experimental/session/{HandoffFixtures.SessionId}/export", new JsonObject { ["data"] = export }.ToJsonString());
        engine.On("GET", "/api/experimental/config/imported", Fixture.Text("engine-imported-setup.json").Replace("/Users/dev/Projects/demo", folder, StringComparison.Ordinal));
        engine.On("PUT", "/api/experimental/config/imported/mcp/e3688607616c7072",
            """{"id":"e3688607616c7072","name":"echo","tools":["claude-code"],"scope":"project","path":".mcp.json","transport":"local","summary":"node echo.cjs","variables":[],"status":"on","decided":true}""");

        console.RouteFixture("POST /api/den/v1/session-runners/token", "runner-token.json");
        console.RouteFixture("GET /api/den/v1/automation-runner/work", "runner-work-empty.json");
        console.RouteFixture("PUT /api/den/v1/session-runners/sessions", "runner-sessions.json");
        console.RouteFixture("PUT /api/den/v1/automation-runner/inventory", "runner-inventory.json");
        console.Route("GET /api/den/v1/remote-session-requests/pending", 200, """{"items":[]}""");
        console.RouteFixture("GET /api/den/v1/handoff/settings", "handoff-settings.json");
        console.RouteFixture("PUT /api/den/v1/handoff/status", "handoff-status.json");
        console.Route("POST /api/den/v1/handoff/checkpoints", _ => (201, HandoffFixtures.Begin([])));
        console.RouteFixture("POST /api/den/v1/handoff/checkpoints/*/commit", "handoff-commit.json");
        console.RouteFixture("PUT /api/den/v1/handoff/blobs/*", "handoff-upload.json", 201);
        console.RouteFixture("POST /api/den/v1/handoff/leave", "handoff-leave.json");
        console.Route("GET /api/den/v1/handoff/returns", 200, """{"items":[]}""");
    }

    public void Dispose() => Directory.Delete(root, recursive: true);

    private sealed class SilentEvents : IRunnerEventSource
    {
        public async IAsyncEnumerable<SseMessage> Messages(HttpRequest request, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken)
        {
            await Task.Delay(Timeout.Infinite, cancellationToken).ContinueWith(_ => { }, TaskScheduler.Default);
            yield break;
        }
    }

    private async Task<(AppEnvironment Env, ChatViewModel Chat, RemoteAccessViewModel Remote, HandoffViewModel Handoff, ImportedSetupViewModel Imports)> MakeAsync()
    {
        var env = TestEnvironment.Make(root) with { Dispatcher = new ContextDispatcher(SynchronizationContext.Current!), ComputerName = "DEV-PC" };
        var controller = new EngineController(env.Launcher, env.Dispatcher);
        controller.Connect(new EngineClient(new Uri("http://127.0.0.1:41000"), "pw", engine), "test");
        var chat = new ChatViewModel(env, controller);
        chat.Attach(() => [ImageAttachmentsTests.Option("qwen-coder", false, isDefault: true)]);
        await chat.AddFolderAsync(folder);
        var remote = new RemoteAccessViewModel(env, controller, chat, () => chat.ModelOptions)
        {
            RunnerTransport = () => console, Events = new SilentEvents(), Timings = new RunnerTimings { PollInterval = TimeSpan.FromHours(1) },
        };
        var handoff = new HandoffViewModel(env, controller, chat, remote) { Transport = () => console };
        return (env, chat, remote, handoff, new ImportedSetupViewModel(controller));
    }

    private static EngineEvent Event(string type) => new("e", type, new JsonObject { ["sessionID"] = HandoffFixtures.SessionId });

    [Fact]
    public void ThePcConnectsReportsItsFoldersAndKeepsTheOwnersChoice() => AsyncPump.Run(async _ =>
    {
        var (env, _, remote, _, _) = await MakeAsync();
        try
        {
            Assert.Equal("Connects once the agent is running.", remote.ConnectionText);
            remote.SignedIn(ConsoleUrl, "sey_member", "org_seyali");
            Assert.NotNull(remote.Service);
            Assert.NotNull(remote.Tokens);
            await AsyncPump.Until("the first poll", () => remote.Status.Connection == RunnerConnection.Connected);
            Assert.Equal(RunnerAccess.Created, remote.ShownChoice);
            Assert.StartsWith("Connected, checked", remote.ConnectionText);
            Assert.NotNull(env.Settings.RemoteLastConnected);
            var inventory = RunnerInventory.FromJson(console.Requests("PUT /api/den/v1/automation-runner/inventory")[0].BodyJson);
            Assert.Equal("DEV-PC", inventory.Computer.Label);
            Assert.Equal(["launch"], inventory.Workspaces.Select(workspace => workspace.Name));
            Assert.StartsWith("win-", RunnerRegistration.FromJson(console.Requests("POST /api/den/v1/session-runners/token")[0].BodyJson).RunnerId);

            remote.Choose(RunnerAccess.All);
            Assert.Equal("all", env.Settings.RemoteAccess(ConsoleUrl, "org_seyali"));
            Assert.Equal(RunnerAccess.All, remote.Choice);
            await AsyncPump.Until("the new choice", () => console.Requests("PUT /api/den/v1/session-runners/sessions")
                .Any(request => request.BodyJson.Str("access") == "all"));
            Assert.True(remote.Allowed(RunnerAccess.All));
            Assert.Equal("Your organization allows only sessions started on iPhone.", RemoteAccessText.Limit(RunnerAccess.Created));
            Assert.Equal("Your iPhone can start sessions here and open the ones you started on this PC.", RemoteAccessText.Explanation(RunnerAccess.All));

            remote.SignedOut();
            Assert.Null(remote.Service);
            Assert.Null(remote.Choice);
        }
        finally
        {
            remote.Shutdown();
        }
    });

    [Fact]
    public void AWorkingSessionIsReportedCheckpointedAfterEachStepAndMovedWhenTheAppQuits() => AsyncPump.Run(async _ =>
    {
        var (_, chat, remote, handoff, _) = await MakeAsync();
        try
        {
            remote.SignedIn(ConsoleUrl, "sey_member", "org_seyali");
            handoff.SignedIn(ConsoleUrl, "org_seyali", "mem_1");
            await handoff.RefreshSettingsAsync();
            Assert.True(handoff.IsEnabled);
            Assert.Equal("Up to 100.0 MB a file and 2.0 GB a folder, files git ignores left out.", handoff.LimitsText);

            chat.Handle(Event("session.execution.started"));
            await AsyncPump.Until("the status report", () => console.Requests("PUT /api/den/v1/handoff/status").Count > 0);
            var status = console.Requests("PUT /api/den/v1/handoff/status")[0].BodyJson;
            Assert.Equal(RunnerWorkspaceId.Make(folder), status.Str("workspaceId"));
            Assert.Equal("launch", status.Str("folderName"));
            Assert.Equal("running", status.Str("status"));

            chat.Handle(Event("session.step.ended"));
            await AsyncPump.Until("the checkpoint", () => handoff.Saved.ContainsKey(HandoffFixtures.SessionId), state: () => string.Join(",", handoff.Problems.Values));
            var begin = console.Requests("POST /api/den/v1/handoff/checkpoints")[0].BodyJson;
            Assert.Equal(HandoffFixtures.SessionId, begin.Str("sessionId"));
            Assert.Equal("running", begin.Str("sessionStatus"));
            Assert.NotNull(begin.Get("stepAt").AsLong());

            Assert.True(handoff.ShouldMoveOnQuit);
            await handoff.MoveForQuitAsync();
            var leave = console.Requests("POST /api/den/v1/handoff/leave");
            Assert.Single(leave);
            Assert.Equal(HandoffFixtures.SessionId, leave[0].BodyJson.Get("sessions")!.AsArray()[0].Str("sessionId"));
            Assert.Equal([HandoffFixtures.SessionId], handoff.LastQuit?.Moving);
            Assert.Null(handoff.LeavingCount);
        }
        finally
        {
            remote.Shutdown();
            handoff.SignedOut();
        }
    });

    [Fact]
    public void ASessionTheConsoleHoldsInTheCloudIsLockedHereAndLabeled() => AsyncPump.Run(async _ =>
    {
        var (_, chat, remote, handoff, _) = await MakeAsync();
        try
        {
            remote.SignedIn(ConsoleUrl, "sey_member", "org_seyali");
            handoff.SignedIn(ConsoleUrl, "org_seyali", "mem_1");
            var record = Fixture.Json("handoff-returns.json");
            foreach (var item in record["items"]!.AsArray())
            {
                item!["sessionId"] = HandoffFixtures.SessionId;
                item["workspaceId"] = "ws_not_listed";
                item["state"] = "cloud";
                item["returnReady"] = false;
            }
            console.Route("GET /api/den/v1/handoff/returns", 200, record.ToJsonString());
            await handoff.CheckReturnsAsync(0);
            Assert.IsType<HandoffPlace.Cloud>(handoff.Places[HandoffFixtures.SessionId]);
            Assert.Equal("Running in the cloud", handoff.Label(HandoffFixtures.SessionId));
            Assert.Contains(chat.SidebarItems, item => item is SidebarSession { InCloud: true, CloudLabel: "Running in the cloud" });
            await chat.SelectAsync(HandoffFixtures.SessionId);
            Assert.True(chat.SelectedHeldInCloud);
            Assert.False(chat.CanSend);
            Assert.StartsWith("It continued while this PC was away.", handoff.Detail(HandoffFixtures.SessionId));
        }
        finally
        {
            remote.Shutdown();
            handoff.SignedOut();
        }
    });

    [Fact]
    public void ToolsFoundInTheFolderWaitForAnAnswerAndOnlyTheChosenOnesTurnOn() => AsyncPump.Run(async _ =>
    {
        var (_, chat, _, _, imports) = await MakeAsync();
        var changed = 0;
        imports.Changed += () => changed++;
        await imports.RefreshAsync(folder);
        Assert.Equal("Found 1 tool from Claude Code: Echo. Turn it on?", imports.Prompt(folder));
        Assert.Null(imports.Prompt(Path.Combine(root, "elsewhere")));
        Assert.True(imports.CanTurnOn);
        imports.SetChoice(imports.NewServers[0], false);
        Assert.False(imports.CanTurnOn);
        imports.SetChoice(imports.NewServers[0], true);
        await imports.AnswerPromptAsync(turnOn: true);
        var put = engine.Requests.Single(request => request.Method == "PUT");
        JsonAssert.Same("""{"enabled":true}""", put.BodyJson);
        Assert.Equal(folder, System.Web.HttpUtility.ParseQueryString(put.Url.Query)["location[directory]"]);
        Assert.Equal(1, changed);
        Assert.Equal(2, imports.Sources.Count);
        Assert.Null(chat.Notice);
    });
}
