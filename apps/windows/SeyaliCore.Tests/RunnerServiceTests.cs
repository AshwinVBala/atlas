using System.Text;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

/// <summary>
/// One poll of the connection loop against the console's recorded answers: the token request, the work list, reports of
/// the PC's folders and sessions, claims and acknowledgements, token refresh and refusals.
/// </summary>
public sealed class RunnerServiceTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "runner-service-" + Guid.NewGuid().ToString("N"));
    private readonly string docs;
    private readonly FakeRunnerEngine engine;
    private readonly PatternTransport http = new();
    private readonly List<RunnerServiceStatus> statuses = [];
    private RunnerAccess? choice = RunnerAccess.All;

    /// <summary>When the fixtures were recorded, half an hour before <c>runner-token.json</c> expires, so the recorded token stays valid however much later the tests run.</summary>
    private const long RecordedAt = 1_797_975_011_833 - 30 * 60_000;

    public RunnerServiceTests()
    {
        docs = WorkspacePath.Normalize(Path.Combine(root, "Launch docs"));
        Directory.CreateDirectory(docs);
        engine = new FakeRunnerEngine([new RunnerFolder(docs, true)]);
        http.RouteFixture("POST /api/den/v1/session-runners/token", "runner-token.json");
        http.RouteFixture("GET /api/den/v1/automation-runner/work", "runner-work-empty.json");
        http.RouteFixture("PUT /api/den/v1/session-runners/sessions", "runner-sessions.json");
        http.RouteFixture("PUT /api/den/v1/automation-runner/inventory", "runner-inventory.json");
        http.Route("GET /api/den/v1/remote-session-requests/pending", 200, """{"items":[]}""");
        http.RouteFixture("POST /api/den/v1/remote-session-commands/*/complete", "runner-complete.json");
        http.RouteFixture("POST /api/den/v1/remote-session-commands/*/session", "runner-report.json");
        http.RouteFixture("POST /api/den/v1/remote-session-requests/*/complete", "runner-request-complete.json");
    }

    public void Dispose() => Directory.Delete(root, recursive: true);

    private RunnerService Service(List<string>? runnerIds = null) => new(new RunnerSettings
    {
        Console = new Uri("https://seyali-admin.internal.paraframes.org"), PersonalKey = "sey_member", RunnerId = "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1",
        AppVersion = "1.0.0", Label = () => "Dev's PC", Choice = () => choice, JournalRoot = null,
    }, engine, http, clock: () => RecordedAt, onStatus: status =>
    {
        lock (statuses) statuses.Add(status);
    }, onRunnerIdChange: id => runnerIds?.Add(id));

    private RunnerServiceStatus? LastStatus
    {
        get
        {
            lock (statuses) return statuses.LastOrDefault();
        }
    }

    /// <summary>The recorded create claim, pointed at this test's folder.</summary>
    private (int, byte[]) CreateClaim() => (200, Encoding.UTF8.GetBytes(Fixture.Text("runner-claim-create.json")
        .Replace("ws_5b1e0c7d2a9f4e3b8c6d1a2f", RunnerWorkspaceId.Make(docs), StringComparison.Ordinal)
        .Replace("\"expiresAt\": 1797972011851", "\"expiresAt\": 9000000000000", StringComparison.Ordinal)));

    private static T Body<T>(HttpRequest request, Func<System.Text.Json.Nodes.JsonNode, T> read) => read(request.BodyJson!);

    [Fact]
    public async Task APollMintsATokenDescribesThePcAndRunsTheAnnouncedCommand()
    {
        http.RouteFixture("GET /api/den/v1/automation-runner/work", "runner-work.json");
        http.Route("POST /api/den/v1/remote-session-commands/*/claim", _ => CreateClaim());
        var service = Service();
        await service.PollOnceAsync();

        var token = http.Requests("POST /api/den/v1/session-runners/token")[0];
        Assert.Equal("Bearer sey_member", token.Header("Authorization"));
        Assert.Equal(new RunnerRegistration("mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1", "1.0.0"), Body(token, RunnerRegistration.FromJson));
        Assert.StartsWith("Bearer eyJ", http.Requests("GET /api/den/v1/automation-runner/work")[0].Header("Authorization"));

        var report = Body(http.Requests("PUT /api/den/v1/session-runners/sessions")[0], RunnerSessionReport.FromJson);
        Assert.Equal(RunnerAccess.All, report.Access);
        Assert.True(report.Chosen);
        var inventory = Body(http.Requests("PUT /api/den/v1/automation-runner/inventory")[0], RunnerInventory.FromJson);
        Assert.Equal("Dev's PC", inventory.Computer.Label);
        Assert.Equal("win32", inventory.Computer.Platform);
        Assert.Equal(["Launch docs"], inventory.Workspaces.Select(workspace => workspace.Name));

        Assert.Equal(["msg_rsc4c27753f81ae3d02d7bb3edea43377fc"], engine.Prompts.Select(prompt => prompt.MessageID));
        Assert.Equal(["ses_rsc4c27753f81ae3d02d7bb3edea43377fc"], engine.Started);
        var complete = http.Requests("POST /api/den/v1/remote-session-commands/*/complete")[0];
        Assert.Equal<RunnerCompletion>(new RunnerCompletion.Delivered(new RunnerReceipt("ses_rsc4c27753f81ae3d02d7bb3edea43377fc", RunnerWorkspaceId.Make(docs))),
            Body(complete, RunnerCompletion.FromJson));
        Assert.NotEmpty(http.Requests("POST /api/den/v1/remote-session-commands/*/session"));
        Assert.Equal(RunnerConnection.Connected, LastStatus?.Connection);
        Assert.NotNull(LastStatus?.LastConnectedAt);
        Assert.Equal(RunnerAccess.All, LastStatus?.Access);

        // A second poll reuses the token, does not report unchanged folders again, lists the new session, and a repeated
        // work item does not start it twice.
        await service.PollOnceAsync();
        Assert.Single(http.Requests("POST /api/den/v1/session-runners/token"));
        Assert.Single(http.Requests("PUT /api/den/v1/automation-runner/inventory"));
        var listed = Body(http.Requests("PUT /api/den/v1/session-runners/sessions")[^1], RunnerSessionReport.FromJson);
        Assert.Equal(["ses_rsc4c27753f81ae3d02d7bb3edea43377fc"], listed.Sessions.Select(session => session.SessionId));
        Assert.Single(engine.Prompts);
        Assert.Single(http.Requests("POST /api/den/v1/remote-session-commands/*/complete"));
    }

    [Fact]
    public async Task AnUnauthorizedRunnerTokenIsMintedAgainOnce()
    {
        var refused = false;
        http.Route("GET /api/den/v1/automation-runner/work", _ =>
        {
            if (refused) return (200, Fixture.Data("runner-work-empty.json"));
            refused = true;
            return (401, Fixture.Data("runner-unauthorized.json"));
        });
        await Service().PollOnceAsync();
        Assert.Equal(2, http.Requests("POST /api/den/v1/session-runners/token").Count);
    }

    [Fact]
    public async Task AnIdentityConflictTakesANewRunnerId()
    {
        var conflicted = false;
        http.Route("POST /api/den/v1/session-runners/token", _ =>
        {
            if (conflicted) return (200, Fixture.Data("runner-token.json"));
            conflicted = true;
            return (409, Fixture.Data("runner-token-conflict.json"));
        });
        var ids = new List<string>();
        await Service(ids).PollOnceAsync();
        var minted = http.Requests("POST /api/den/v1/session-runners/token").Select(request => Body(request, RunnerRegistration.FromJson)).ToList();
        Assert.Equal(2, minted.Count);
        Assert.NotEqual(minted[0].RunnerId, minted[1].RunnerId);
        Assert.StartsWith("win-", minted[1].RunnerId);
        Assert.Equal([minted[1].RunnerId], ids);
    }

    [Fact]
    public async Task ADisconnectedComputerStopsUntilTheMemberSignsInAgain()
    {
        http.Route("GET /api/den/v1/automation-runner/work", 403, """{"error":"computer_disconnected","message":"Disconnected by your organization"}""");
        var service = Service();
        await Assert.ThrowsAnyAsync<Exception>(() => service.PollOnceAsync());
        Assert.Equal(RunnerConnection.Disconnected, LastStatus?.Connection);
        await Assert.ThrowsAnyAsync<Exception>(() => service.PollOnceAsync());
        Assert.Single(http.Requests("GET /api/den/v1/automation-runner/work"));
    }

    [Fact]
    public async Task WithAccessOffTheReportIsEmptyAndCommandsAreRefusedWithoutTouchingTheEngine()
    {
        choice = RunnerAccess.Off;
        engine.Add(new RunnerEngineSession { Id = "ses_local", Title = "Local", Directory = docs, Updated = 1 });
        http.RouteFixture("GET /api/den/v1/automation-runner/work", "runner-work.json");
        http.Route("POST /api/den/v1/remote-session-commands/*/claim", _ => CreateClaim());
        await Service().PollOnceAsync();
        var report = Body(http.Requests("PUT /api/den/v1/session-runners/sessions")[0], RunnerSessionReport.FromJson);
        Assert.Equal(RunnerAccess.Off, report.Access);
        Assert.Empty(report.Sessions);
        Assert.Equal("remote_access_off", Body(http.Requests("POST /api/den/v1/remote-session-commands/*/complete")[0], RunnerCompletion.FromJson).Error?.Code);
        Assert.Empty(engine.Created);
        Assert.Empty(engine.Prompts);
    }

    [Fact]
    public async Task SessionsStartedOnThePcAreListedOnlyWhileAllSessionsAreAllowed()
    {
        engine.Add(new RunnerEngineSession { Id = "ses_local", Title = "Quarterly numbers", Directory = docs, Updated = 1_766_400_000_000 });
        choice = RunnerAccess.Created;
        var service = Service();
        await service.PollOnceAsync();
        var report = Body(http.Requests("PUT /api/den/v1/session-runners/sessions")[^1], RunnerSessionReport.FromJson);
        Assert.Equal(RunnerAccess.Created, report.Access);
        Assert.Empty(report.Sessions);

        choice = RunnerAccess.All;
        service.ChoiceChanged();
        await service.PollOnceAsync();
        report = Body(http.Requests("PUT /api/den/v1/session-runners/sessions")[^1], RunnerSessionReport.FromJson);
        Assert.Equal(RunnerAccess.All, report.Access);
        Assert.Equal(["ses_local"], report.Sessions.Select(session => session.SessionId));
        Assert.Equal(RunnerWorkspaceId.Make(docs), report.Sessions[0].WorkspaceId);
    }

    [Fact]
    public async Task AfterTheConsoleWasUnreachableThePcSendsWhatItKnowsAgain()
    {
        var service = Service();
        await service.PollOnceAsync();
        await service.PollOnceAsync();
        Assert.Single(http.Requests("PUT /api/den/v1/session-runners/sessions"));
        Assert.Single(http.Requests("PUT /api/den/v1/automation-runner/inventory"));

        // The console restarts: its proxy answers 502, and it comes back without what it kept in memory.
        http.Route("GET /api/den/v1/automation-runner/work", 502, "");
        var error = await Assert.ThrowsAnyAsync<Exception>(() => service.PollOnceAsync());
        Assert.Equal(ConsoleTransient.Reconnecting, error.Message);
        http.RouteFixture("GET /api/den/v1/automation-runner/work", "runner-work-empty.json");
        await service.PollOnceAsync();
        Assert.Equal(2, http.Requests("PUT /api/den/v1/session-runners/sessions").Count);
        Assert.Equal(2, http.Requests("PUT /api/den/v1/automation-runner/inventory").Count);
    }

    [Fact]
    public async Task RequestsArePickedUpFromThePendingList()
    {
        http.RouteFixture("GET /api/den/v1/automation-runner/work", "runner-work.json");
        http.Route("POST /api/den/v1/remote-session-commands/*/claim", _ => CreateClaim());
        var service = Service();
        await service.PollOnceAsync();
        http.Route("GET /api/den/v1/automation-runner/work", 200,
            """{"items":[{"kind":"remote_session_request","requestId":"rsr_820770c1b9d779aeb9d9cbb79475e6bf"}],"sessionAccess":{"ceiling":"all","optIn":false}}""");
        http.RouteFixture("GET /api/den/v1/remote-session-requests/pending", "runner-pending.json");
        http.Route("POST /api/den/v1/remote-session-requests/*/claim", _ => (200, Encoding.UTF8.GetBytes(Fixture.Text("runner-claim-send.json")
            .Replace("ses_new1", "ses_rsc4c27753f81ae3d02d7bb3edea43377fc", StringComparison.Ordinal)
            .Replace("ws_5b1e0c7d2a9f4e3b8c6d1a2f", RunnerWorkspaceId.Make(docs), StringComparison.Ordinal)
            .Replace("\"expiresAt\": 1797971531900", "\"expiresAt\": 9000000000000", StringComparison.Ordinal))));
        await service.PollOnceAsync();
        Assert.Equal(["Draft the launch email", "Add a short PS"], engine.Prompts.Select(prompt => prompt.Text));
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Send("msg_k3j2h1", false)),
            Body(http.Requests("POST /api/den/v1/remote-session-requests/*/complete")[0], RunnerRequestCompletion.FromJson));
    }

    [Fact]
    public async Task ARetiredCommandLeavesNoFastRequestPollBehind()
    {
        // The desktop runner's fix (`inActiveRemoteUse`), ported: the fast loop decides again after reconciling, so a
        // command the console retires during that reconcile causes no further poll of the pending list. The baseline is
        // taken when the retiring report is answered, as the desktop test does.
        http.RouteFixture("GET /api/den/v1/automation-runner/work", "runner-work.json");
        http.Route("POST /api/den/v1/remote-session-commands/*/claim", _ => CreateClaim());
        var service = new RunnerService(new RunnerSettings
        {
            Console = new Uri("https://seyali-admin.internal.paraframes.org"), PersonalKey = "sey_member", RunnerId = "win-1", AppVersion = "1.0.0",
            Label = () => "Dev's PC", Choice = () => RunnerAccess.All,
        }, engine, http, new SilentEvents(), () => RecordedAt, timings: new RunnerTimings
        {
            PollInterval = TimeSpan.FromHours(1), FastInterval = TimeSpan.FromMilliseconds(20), ActiveWindow = 0,
        });
        await service.PollOnceAsync();
        Assert.True(await service.Core!.NeedsFastPollAsync(), "the new session is running, so the fast loop follows it");

        // The agent answers; reporting that is refused because the console retired the command meanwhile.
        const string session = "ses_rsc4c27753f81ae3d02d7bb3edea43377fc";
        engine.MessageRows[session].Add(EngineFixture.Message("""{"id":"msg_reply","type":"assistant","content":[{"type":"text","text":"Here is a draft"}],"time":{"created":6,"completed":7}}"""));
        // The minute poll cannot get through, so only the fast loop follows the session.
        http.Route("GET /api/den/v1/automation-runner/work", 502, "");
        int? pendingAtRetirement = null;
        http.Route("POST /api/den/v1/remote-session-commands/*/session", _ =>
        {
            pendingAtRetirement ??= http.Requests("GET /api/den/v1/remote-session-requests/pending").Count;
            return (409, Fixture.Data("runner-report-retired.json"));
        });
        service.Start();
        try
        {
            await AsyncPump.Until("the retirement", () => pendingAtRetirement is not null && service.Core!.InspectAsync().Result.Commands[0].Retirement is not null);
            await Task.Delay(200);
            Assert.Equal(pendingAtRetirement, http.Requests("GET /api/den/v1/remote-session-requests/pending").Count);
            Assert.False(await service.Core!.NeedsFastPollAsync());
        }
        finally
        {
            service.Stop();
        }
    }

    private sealed class SilentEvents : IRunnerEventSource
    {
        public async IAsyncEnumerable<SseMessage> Messages(HttpRequest request, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancellationToken)
        {
            await Task.Delay(Timeout.Infinite, cancellationToken).ContinueWith(_ => { }, TaskScheduler.Default);
            yield break;
        }
    }
}
