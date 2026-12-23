using System.Text.Json.Nodes;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

/// <summary>Console commands as engine actions: folders, idempotent creation and sends, the session states the phone sees, transcript pages, pending requests and answers.</summary>
public sealed class RunnerEngineAdapterTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "runner-adapter-" + Guid.NewGuid().ToString("N"));
    private readonly string docs;
    private readonly FakeRunnerEngine engine;
    private readonly RunnerEngineAdapter adapter;

    public RunnerEngineAdapterTests()
    {
        docs = WorkspacePath.Normalize(Path.Combine(root, "Launch docs"));
        Directory.CreateDirectory(docs);
        engine = new FakeRunnerEngine([new RunnerFolder(docs, true)]);
        adapter = new RunnerEngineAdapter(engine, new RunnerFolderBook(null), "owner-1", () => 1_766_400_000_000);
    }

    public void Dispose() => Directory.Delete(root, recursive: true);

    private string DocsId => RunnerWorkspaceId.Make(docs);

    private static RunnerCommand Command(string? workspace, string id = "rsc_1", RunnerModel? model = null) =>
        new(id, RunnerCommandKind.Create, "Draft the launch email", "Draft the launch email", model, long.MaxValue, workspace);

    private static async Task<RunnerFailure> Refused(string code, Func<Task> body)
    {
        var failure = await Assert.ThrowsAsync<RunnerFailure>(body);
        Assert.Equal(code, failure.Code);
        return failure;
    }

    private static RunnerEngineSession Session(string id, string? directory, string title = "Test", double updated = 1, string? parent = null, bool busy = false, EngineModelRef? model = null) =>
        new() { Id = id, Title = title, Directory = directory, Updated = updated, ParentID = parent, Busy = busy, Model = model };

    [Fact]
    public async Task CreateStartsASessionWithTheCommandsIdInTheFolderAndShowsItInTheSidebar()
    {
        var receipt = await adapter.CreateAsync(Command(DocsId, model: new RunnerModel("lpr_seyali", "qwen-coder")), default);
        Assert.Equal(new RunnerReceipt("ses_rsc1", DocsId), receipt);
        var created = engine.Created[0];
        Assert.Equal(docs, created.Directory);
        Assert.Equal(new EngineModelRef("paraframes", "qwen-coder"), created.Model);
        Assert.Equal("rsc_1", created.Metadata.Str("seyaliRemoteCommand"));
        Assert.Equal(["ses_rsc1"], engine.Started);

        // A replay gets the same session back; a session with that id from someone else is never taken over.
        Assert.Equal(receipt, await adapter.CreateAsync(Command(DocsId), default));
        var stranger = new RunnerEngineAdapter(engine, new RunnerFolderBook(null), "owner-2");
        await Refused("session_conflict", () => stranger.CreateAsync(Command(DocsId), default));
    }

    [Fact]
    public async Task CreateWithoutAFolderUsesTheActiveOne()
    {
        Assert.Equal(DocsId, (await adapter.CreateAsync(Command(null), default)).WorkspaceId);
        engine.FolderList = [new RunnerFolder(docs, false)];
        await Refused("workspace_unavailable", () => adapter.CreateAsync(Command(null, "rsc_2"), default));
    }

    [Fact]
    public async Task AFolderThatLeftTheSidebarIsAddedBackOnlyWhenItIsStillOnDisk()
    {
        var other = WorkspacePath.Normalize(Path.Combine(root, "Payments"));
        Directory.CreateDirectory(other);
        engine.FolderList = [new RunnerFolder(docs, true), new RunnerFolder(other, false)];
        await adapter.InventoryAsync("PC", "1.0");
        engine.FolderList = [new RunnerFolder(docs, true)];
        var receipt = await adapter.CreateAsync(Command(RunnerWorkspaceId.Make(other)), default);
        Assert.Equal(RunnerWorkspaceId.Make(other), receipt.WorkspaceId);
        Assert.Equal([other], engine.Included);

        Directory.Delete(other);
        engine.FolderList = [new RunnerFolder(docs, true)];
        var failure = await Refused("workspace_unavailable", () => adapter.CreateAsync(Command(RunnerWorkspaceId.Make(other), "rsc_3"), default));
        Assert.Equal("The folder Payments is no longer on this PC.", failure.Message);
        Assert.Equal([other], engine.Included);
        await Refused("workspace_unavailable", () => adapter.CreateAsync(Command("ws_unknown", "rsc_4"), default));
    }

    [Fact]
    public async Task AttachOnlyConfirmsASessionInThatFolder()
    {
        engine.Add(Session("ses_local", Path.Combine(docs, "notes"), "Quarterly numbers"));
        engine.Add(Session("ses_elsewhere", "/tmp", "Other"));
        RunnerCommand Attach(string session) => new("rsc_a", RunnerCommandKind.Attach, "x", null, null, long.MaxValue, DocsId, session);
        Assert.Equal(new RunnerReceipt("ses_local", DocsId), await adapter.AttachAsync(Attach("ses_local"), default));
        await Refused("session_unavailable", () => adapter.AttachAsync(Attach("ses_elsewhere"), default));
        await Refused("session_unavailable", () => adapter.AttachAsync(Attach("ses_missing"), default));
        Assert.Empty(engine.Prompts);
    }

    [Fact]
    public async Task AttachFindsASessionWhoseFolderTheEngineNamesThroughALink()
    {
        if (OperatingSystem.IsWindows()) return;
        var link = Path.Combine(root, "link");
        File.CreateSymbolicLink(link, root);
        engine.Add(Session("ses_linked", link + "/Launch docs/", "Typed on the PC"));
        var attach = new RunnerCommand("rsc_l", RunnerCommandKind.Attach, "x", null, null, long.MaxValue, DocsId, "ses_linked");
        Assert.Equal(new RunnerReceipt("ses_linked", DocsId), await adapter.AttachAsync(attach, default));
    }

    [Fact]
    public void WindowsSessionFoldersMatchWhateverTheirCase()
    {
        Assert.True(RunnerEngineAdapter.Inside(@"c:\users\dev\launch docs\notes", @"C:\Users\Dev\Launch docs"));
        Assert.True(RunnerEngineAdapter.Inside("C:/Users/Dev/Launch docs", @"C:\Users\Dev\Launch docs"));
        Assert.False(RunnerEngineAdapter.Inside(@"C:\Users\Dev\Launch docs2", @"C:\Users\Dev\Launch docs"));
        Assert.False(RunnerEngineAdapter.Inside(@"D:\Users\Dev\Launch docs", @"C:\Users\Dev\Launch docs"));
    }

    [Fact]
    public async Task SendUsesTheStableIdAndNeverSendsItTwice()
    {
        var receipt = await adapter.CreateAsync(Command(DocsId), default);
        Assert.Equal(new RunnerSendResult("msg_ps", false), await adapter.SendAsync(receipt, "Add a PS", "msg_ps", new RunnerModel("lpr_seyali", "gpt-5"), default));
        Assert.Equal(["msg_ps"], engine.Prompts.Select(prompt => prompt.MessageID));
        Assert.Equal([new EngineModelRef("paraframes", "gpt-5")], engine.Switched);
        Assert.True((await adapter.SendAsync(receipt, "Add a PS", "msg_ps", null, default)).AlreadyPresent);
        Assert.Single(engine.Prompts);
    }

    [Fact]
    public async Task ObservationMapsTheEngineToTheDocsStates()
    {
        var receipt = new RunnerReceipt("ses_1", DocsId);
        engine.Add(Session("ses_1", docs, model: new EngineModelRef("paraframes", "mock-model")));
        engine.MessageRows["ses_1"] = EngineFixture.Messages();

        var observed = await adapter.ObserveAsync(receipt, default);
        Assert.Equal(RunnerStatus.Idle, observed.Progress.Status);
        Assert.Equal("Hello **world**.\n\n```swift\nlet x = 1\n```", observed.Progress.FinalText);
        Assert.Equal(new RunnerModel("lpr_seyali", "mock-model"), observed.Progress.Model);
        Assert.Equal(3, observed.Progress.MessageCount);
        Assert.Equal("msg_29ed07bf5001RXfD1mZNIDdTcU", observed.LastUserMessageId);
        Assert.True(observed.RepliedAfterLastUser);
        Assert.Null(observed.Progress.LatestStep);

        engine.Running = ["ses_1"];
        observed = await adapter.ObserveAsync(receipt, default);
        Assert.Equal(RunnerStatus.Running, observed.Progress.Status);
        Assert.Equal("Ran Print a greeting", observed.Progress.LatestStep);
        Assert.Null(observed.Progress.FinalText);

        engine.PermissionRows["ses_1"] = EngineFixture.Permissions().Select(request => request with { SessionID = "ses_1" }).ToList();
        observed = await adapter.ObserveAsync(receipt, default);
        Assert.Equal(RunnerStatus.Waiting, observed.Progress.Status);
        Assert.Equal(RunnerWaitingFor.Permission, observed.Progress.WaitingFor);
        Assert.Equal<RunnerPending?>(new RunnerPending.Permission("per_29ed0e808001fjd5K1AFmXVRTW", "Run a command", "", "echo hello-from-tool"), observed.Progress.Pending);

        engine.Running = [];
        engine.MessageRows["ses_1"].Add(EngineFixture.Message("""{"id":"msg_idle2","type":"idle","outcome":"failed","error":{"type":"ProviderAuthError","message":"401 Unauthorized"},"time":{"created":2}}"""));
        observed = await adapter.ObserveAsync(receipt, default);
        Assert.Equal(RunnerStatus.Error, observed.Progress.Status);
        Assert.Equal("provider_auth_failed", observed.Progress.Error?.Code);

        observed = await adapter.ObserveAsync(new RunnerReceipt("ses_gone", DocsId), default);
        Assert.Equal("session_not_found", observed.Progress.Error?.Code);
    }

    [Fact]
    public async Task TranscriptPagesFollowCursorsAndStayWithinLimits()
    {
        var receipt = new RunnerReceipt("ses_1", DocsId);
        engine.Add(Session("ses_1", docs));
        engine.MessageRows["ses_1"] = EngineFixture.Messages();
        var newest = await adapter.ReadAsync(receipt, new RunnerReadInput("end", null, 2), default);
        Assert.Equal([RunnerRole.Assistant, RunnerRole.Assistant], newest.Messages.Select(message => message.Role));
        Assert.Equal(3, newest.MessageCount);
        Assert.Equal("full", newest.HistoryScope);
        Assert.Equal("Test", newest.Title);
        var older = await adapter.ReadAsync(receipt, new RunnerReadInput("end", newest.NextCursor, 2), default);
        Assert.Equal(["please use a tool"], older.Messages.Select(message => message.Text));
        Assert.Null(older.NextCursor);
        var tool = newest.Messages[0].ToolCalls[0];
        Assert.Equal("bash", tool.Name);
        Assert.Equal("completed", tool.Status);
        Assert.Contains("hello-from-tool", tool.Output);
        Assert.Equal(3, newest.Messages[0].Parts?.Count);
        await Refused("invalid_cursor", () => adapter.ReadAsync(receipt, new RunnerReadInput("start", "msg_nope", 5), default));

        var page = RunnerTranscript.Page([EngineFixture.Message(new JsonObject { ["id"] = "msg_u", ["type"] = "user", ["text"] = new string('a', 30_000), ["time"] = new JsonObject { ["created"] = 1 } }.ToJsonString())],
            new RunnerReadInput(), null, false, null, null, true);
        Assert.Equal(20_000, page.Messages[0].Text.Length);
        Assert.True(page.Messages[0].Truncated);
    }

    [Fact]
    public async Task AnswersAreCheckedAgainstTheLiveRequest()
    {
        var receipt = new RunnerReceipt("ses_1", DocsId);
        engine.Add(Session("ses_1", docs));
        engine.PermissionRows["ses_1"] = [new PermissionRequest { Id = "per_1", SessionID = "ses_1", Action = "edit", Resources = ["src/a.ts"], Save = ["src/*"] }];
        var form = JsonNode.Parse("""
            {"id":"frm_1","sessionID":"ses_1","fields":[
              {"key":"tone","type":"string","title":"Tone","description":"Which tone?","options":[{"value":"formal","label":"Formal"},{"value":"friendly","label":"Friendly"}],"custom":false},
              {"key":"ps","type":"boolean","title":"Add a PS?"},
              {"key":"count","type":"integer","title":"How many drafts?","minimum":1,"maximum":3},
              {"key":"lang","type":"string","hidden":true,"default":"en"}]}
            """);
        engine.FormRows["ses_1"] = [form];

        var read = await adapter.ReadAsync(receipt, new RunnerReadInput(), default);
        Assert.Equal(2, read.PendingItems?.Count);
        await Refused("invalid_answer", () => adapter.AnswerAsync(receipt, new RunnerAnswer.Permission("per_1", "always"), default));
        await Refused("invalid_answer", () => adapter.AnswerAsync(receipt, new RunnerAnswer.Dismiss("per_1"), default));
        await adapter.AnswerAsync(receipt, new RunnerAnswer.Permission("per_1", "once"), default);
        Assert.Equal([PermissionDecision.Once], engine.PermissionReplies.Select(reply => reply.Decision));
        await Refused("stale_request", () => adapter.AnswerAsync(receipt, new RunnerAnswer.Permission("per_gone", "reject"), default));
        await Refused("invalid_answer", () => adapter.AnswerAsync(receipt, new RunnerAnswer.Question("frm_1", [["Casual"], ["Yes"], ["2"]]), default));
        await Refused("invalid_answer", () => adapter.AnswerAsync(receipt, new RunnerAnswer.Question("frm_1", [["Formal"], ["Yes"], ["9"]]), default));

        await adapter.AnswerAsync(receipt, new RunnerAnswer.Question("frm_1", [["Friendly"], ["No"], ["2"]]), default);
        JsonAssert.Same("""{"tone":"friendly","ps":false,"count":2,"lang":"en"}""", new JsonObject(engine.FormReplies[0].Values.Select(pair => KeyValuePair.Create(pair.Key, (JsonNode?)pair.Value.DeepClone()))));
        await adapter.AnswerAsync(receipt, new RunnerAnswer.Dismiss("frm_1"), default);
        Assert.Equal(["frm_1"], engine.Cancelled);
        var question = RunnerTranscript.FormOf(form);
        var questions = Assert.IsType<RunnerPending.Question>(question!.Pending).Questions;
        Assert.Equal(["Tone", "Add a PS?", "How many drafts?"], questions.Select(item => item.Header));
        Assert.Equal(["Yes", "No"], questions[1].Options.Select(option => option.Label));
        Assert.False(questions[0].Custom);
    }

    [Fact]
    public async Task StopOnlyStopsTheTurnItWasPinnedTo()
    {
        var receipt = await adapter.CreateAsync(Command(DocsId), default);
        await adapter.SendAsync(receipt, "First", "msg_a", null, default);
        Assert.Equal(new RunnerStopResult(false, "different_turn"), await adapter.StopAsync(receipt, "msg_other", default));
        Assert.Equal(0, engine.Interrupts);
        engine.Running = [receipt.SessionId];
        Assert.Equal(new RunnerStopResult(true, null), await adapter.StopAsync(receipt, "msg_a", default));
        Assert.Equal(1, engine.Interrupts);
    }

    [Fact]
    public async Task InventoryAndSessionListTellTheConsoleNamesNotPaths()
    {
        engine.Options = [new ModelOption(new EngineModelRef("paraframes", "qwen-coder"), new AutomationModelRef("lpr_seyali", "qwen-coder"), "Qwen Coder", true)];
        engine.FolderList.Add(new RunnerFolder(Path.Combine(root, "gone"), false));
        var inventory = await adapter.InventoryAsync("Dev's PC", "1.0.0");
        Assert.Equal(new RunnerInventory.ComputerInfo("Dev's PC", "win32", "1.0.0"), inventory.Computer);
        Assert.Equal<RunnerInventory.Workspace>([new RunnerInventory.Workspace(DocsId, "Launch docs", true, "v2", new RunnerModel("lpr_seyali", "qwen-coder"),
            [new RunnerInventory.Model("lpr_seyali", "qwen-coder", "Qwen Coder")])], inventory.Workspaces);
        Assert.DoesNotContain(root, inventory.ToJson().ToJsonString());

        engine.Add(Session("ses_old", docs, "Old", 1_000));
        engine.Add(Session("ses_new", docs, "New", 2_000, busy: true));
        engine.Add(Session("ses_child", docs, "Helper", 3_000, parent: "ses_new"));
        Assert.Equal<RunnerSessionReport.Session>([
            new RunnerSessionReport.Session(DocsId, "ses_new", "New", "v2", 2_000, true),
            new RunnerSessionReport.Session(DocsId, "ses_old", "Old", "v2", 1_000, false),
        ], await adapter.SessionListAsync());
    }

    [Fact]
    public async Task TheEngineCallsTheRunnerAddsCarryTheIdsThatMakeThemReplayable()
    {
        var transport = new FakeTransport();
        var client = new EngineClient(new Uri("http://127.0.0.1:4096"), "pw", transport);
        transport.Enqueue(Fixture.Data("engine-session.json"));
        await client.RunnerCreateSessionAsync("/Users/dev/docs", "ses_rsc1", "Draft", new EngineModelRef("paraframes", "qwen-coder"), new JsonObject { ["seyaliRemoteCommand"] = "rsc_1" });
        transport.Enqueue("""{"data":{"id":"msg_ps","type":"user"}}""");
        await client.RunnerPromptAsync("ses_rsc1", "msg_ps", "Add a PS");
        transport.Enqueue("""{"data":{"ses_rsc1":{"type":"running"}}}""");
        var active = await client.RunnerActiveSessionsAsync();
        transport.Enqueue("""{"data":[{"id":"frm_1","fields":[]}]}""");
        var forms = await client.RunnerFormsAsync("ses_rsc1");
        transport.Enqueue("{}");
        await client.RunnerReplyFormAsync("ses_rsc1", "frm_1", new Dictionary<string, JsonNode> { ["tone"] = "friendly" });
        transport.Enqueue("", 204);
        await client.RunnerCancelFormAsync("ses_rsc1", "frm_1");

        var requests = transport.Recorded;
        Assert.Equal(["POST /api/session", "POST /api/session/ses_rsc1/prompt", "GET /api/session/active", "GET /api/session/ses_rsc1/form",
            "POST /api/session/ses_rsc1/form/frm_1/reply", "DELETE /api/session/ses_rsc1/form/frm_1"], transport.Calls);
        var create = requests[0].BodyJson;
        Assert.Equal("ses_rsc1", create.Str("id"));
        Assert.Equal("/Users/dev/docs", create.Get("location").Str("directory"));
        Assert.Equal("rsc_1", create.Get("metadata").Str("seyaliRemoteCommand"));
        JsonAssert.Same("""{"id":"msg_ps","text":"Add a PS"}""", requests[1].BodyJson);
        JsonAssert.Same("""{"answer":{"tone":"friendly"}}""", requests[4].BodyJson);
        Assert.Equal(client.Authorization, requests[0].Header("Authorization"));
        Assert.Equal(["ses_rsc1"], active);
        Assert.Single(forms);
    }

    [Fact]
    public void EngineSessionsDecodeWithTheirFolderAndMetadata()
    {
        var session = RunnerEngineSession.FromJson(Fixture.Json("engine-session.json").Get("data"));
        Assert.Equal("/Users/dev/Projects/demo", session.Directory);
        Assert.Equal("Test", session.Title);
        Assert.False(session.Busy);
        Assert.Equal(1_797_960_793_018, session.Updated);
    }

    [Fact]
    public void LatestStepNamesFilesFromWindowsPaths()
    {
        var call = new EngineToolCall("call_1", "read", "completed", JsonNode.Parse("""{"filePath":"C:\\Users\\dev\\docs\\plan.md"}"""), null, [], null);
        Assert.Equal("Read plan.md", RunnerTranscript.StepSentence(call));
    }
}
