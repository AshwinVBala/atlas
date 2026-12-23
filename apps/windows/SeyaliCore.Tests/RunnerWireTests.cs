using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

/// <summary>
/// The runner's wire shapes against answers recorded from the real console (<c>runner-*.json</c>, shared with the Mac
/// app), and the bodies it sends against the contract in <c>apps/seyali-admin/docs/remote-sessions.md</c>.
/// </summary>
public sealed class RunnerWireTests
{
    [Fact]
    public void RegistrationBodyIsTheWindowsRunnersRegistration()
    {
        var body = new RunnerRegistration("win-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1", "1.0.0").ToJson();
        Assert.Equal("win-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1", body.Str("runnerId"));
        Assert.Equal(1, body.Get("protocolVersion").AsInt());
        JsonAssert.Same("""["desktop"]""", body.Get("supportedExecutionTargets"));
        JsonAssert.Same("""["remote_session_v1","remote_session_control_v1","remote_session_recovery_v1","remote_session_answer_v1","remote_session_access_v1","remote_session_choice_v1","remote_session_only_v1"]""",
            body.Get("capabilities"));
        Assert.Equal("win32", body.Str("platform"));
        Assert.Equal("1.0.0", body.Str("appVersion"));
        Assert.Equal(1, body.Get("concurrency").AsInt());
        Assert.Equal(7, body.AsObject().Count);
        var id = RunnerRegistration.NewRunnerId();
        Assert.StartsWith("win-", id);
        Assert.InRange(id.Length, 8, 240);
    }

    [Fact]
    public void TokenAndItsClaims()
    {
        var grant = RunnerTokenGrant.FromJson(Fixture.Json("runner-token.json"));
        Assert.Equal("/v1/automation-runners/events", grant.EventsPath);
        Assert.True(grant.ExpiresAt > 1_700_000_000_000);
        var claims = RunnerTokenClaims.Read(grant.Token);
        Assert.NotNull(claims);
        Assert.Equal("mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1", claims.R);
        Assert.Equal("org_seyali", claims.O);
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den", claims.A);
        Assert.Contains("remote_session_access_v1", claims.C!);
        Assert.NotNull(claims.M);
    }

    [Fact]
    public void WorkListAndPolicy()
    {
        var work = RunnerWork.FromJson(Fixture.Json("runner-work.json"));
        Assert.Single(work.Items);
        Assert.True(work.Items[0].IsCommand);
        Assert.Equal(new RunnerAccessPolicy(RunnerAccess.All, false), work.SessionAccess);
        Assert.Empty(RunnerWork.FromJson(Fixture.Json("runner-work-empty.json")).Items);
        var pending = WireJson.Items(Fixture.Json("runner-pending.json"), "items").Select(RunnerWorkItem.FromJson).ToList();
        Assert.True(pending[0]!.IsRequest);
        var unknown = RunnerWork.FromJson(JsonNode.Parse("""{"items":[{"runId":"run_1","executionTarget":"desktop","kind":"x"}],"sessionAccess":{"ceiling":"everything"}}""")!);
        Assert.False(unknown.Items[0].IsCommand || unknown.Items[0].IsRequest);
        Assert.Equal(RunnerAccess.Off, unknown.SessionAccess?.Ceiling);
    }

    [Fact]
    public void EffectiveAccessIsTheNarrowerOfChoiceAndCeiling()
    {
        var all = new RunnerAccessPolicy(RunnerAccess.All, false);
        var created = new RunnerAccessPolicy(RunnerAccess.Created, false);
        var optIn = new RunnerAccessPolicy(RunnerAccess.All, true);
        Assert.Equal(RunnerAccess.All, RunnerAccessPolicy.Effective(RunnerAccess.All, all));
        Assert.Equal(RunnerAccess.Created, RunnerAccessPolicy.Effective(RunnerAccess.All, created));
        Assert.Equal(RunnerAccess.Created, RunnerAccessPolicy.Effective(null, all));
        Assert.Equal(RunnerAccess.Off, RunnerAccessPolicy.Effective(null, optIn));
        Assert.Equal(RunnerAccess.Off, RunnerAccessPolicy.Effective(RunnerAccess.Off, all));
        Assert.Equal(RunnerAccess.Created, RunnerAccessPolicy.Effective(RunnerAccess.All, null));
        Assert.Equal(RunnerAccess.Created, RunnerAccessPolicy.Effective(RunnerAccess.All, all, accessCapable: false));
    }

    [Fact]
    public void ClaimedCommands()
    {
        var create = RunnerCommand.FromJson(Fixture.Json("runner-claim-create.json").Get("assignment"));
        Assert.Equal(RunnerCommandKind.Create, create.Kind);
        Assert.Equal("Draft the launch email", create.Prompt);
        Assert.Equal(new RunnerModel("lpr_seyali", "qwen-coder"), create.Model);
        Assert.Equal("ws_5b1e0c7d2a9f4e3b8c6d1a2f", create.WorkspaceId);
        Assert.Null(create.SessionId);
        var attach = RunnerCommand.FromJson(Fixture.Json("runner-claim-attach.json").Get("assignment"));
        Assert.Equal(RunnerCommandKind.Attach, attach.Kind);
        Assert.Equal("ses_local1", attach.SessionId);
        Assert.Null(attach.Prompt);
        // The journal keeps commands as they were claimed.
        Assert.Equal(create, RunnerCommand.FromJson(create.ToJson()));
    }

    [Fact]
    public void ClaimedRequestsOfEveryKind()
    {
        static RunnerRequest Claim(string name) => RunnerRequest.FromJson(Fixture.Json($"runner-claim-{name}.json").Get("assignment"));
        Assert.Equal(new RunnerCall.Answer(new RunnerAnswer.Permission("per_1", "once")), Claim("answer").Call);
        Assert.Equal(new RunnerCall.Answer(new RunnerAnswer.Question("frm_2", [["Friendly"]])), Claim("question").Call);
        Assert.Equal(new RunnerCall.Answer(new RunnerAnswer.Dismiss("frm_1")), Claim("dismiss").Call);
        Assert.Equal(new RunnerCall.Send(new RunnerSendInput("Add a short PS", "msg_k3j2h1", null)), Claim("send").Call);
        Assert.Equal(new RunnerCall.Read(new RunnerReadInput("end", null, 30)), Claim("read").Call);
        Assert.Equal(new RunnerCall.Stop(null), Claim("stop").Call);
        var send = Claim("send");
        Assert.Equal("ses_new1", send.SessionId);
        Assert.Equal(send, RunnerRequest.FromJson(send.ToJson()));
    }

    [Fact]
    public void ErrorAnswersKeepTheirCodes()
    {
        var stale = RunnerHttpException.From(409, Fixture.Data("runner-report-stale.json"));
        Assert.Equal("command_session_stale", stale.Code);
        Assert.Equal(1_766_400_005_000, stale.LastObservedAt);
        Assert.Equal("command_session_retired", RunnerHttpException.From(409, Fixture.Data("runner-report-retired.json")).Code);
        Assert.Equal("command_not_found", RunnerHttpException.From(404, Fixture.Data("runner-report-not-found.json")).Code);
        Assert.Equal("command_not_found", RunnerHttpException.From(404, Fixture.Data("runner-claim-not-found.json")).Code);
        Assert.Equal("command_completed", RunnerHttpException.From(409, Fixture.Data("runner-claim-completed.json")).Code);
        Assert.Equal("request_completed", RunnerHttpException.From(409, Fixture.Data("runner-claim-request-completed.json")).Code);
        Assert.Equal("automation_runner_identity_conflict", RunnerHttpException.From(409, Fixture.Data("runner-token-conflict.json")).Code);
        Assert.Equal("invalid_token", RunnerHttpException.From(401, Fixture.Data("runner-unauthorized.json")).Code);
    }

    [Fact]
    public void CompletionBodies()
    {
        JsonAssert.Same("""{"status":"delivered","sessionId":"ses_new1","workspaceId":"ws_7d1c"}""",
            new RunnerCompletion.Delivered(new RunnerReceipt("ses_new1", "ws_7d1c")).ToJson());
        JsonAssert.Same("""{"status":"failed","error":{"code":"workspace_unavailable","message":"The folder Docs is no longer on this PC."}}""",
            new RunnerCompletion.Failed(new RunnerError("workspace_unavailable", "The folder Docs is no longer on this PC.")).ToJson());
        Assert.Equal(60, new RunnerError(new string('x', 80), " ").Code.Length);
        Assert.NotEmpty(new RunnerError("x", " ").Message);
    }

    [Fact]
    public void ProgressBodySendsNullsTheConsoleRequiresAndLeavesOutTheRest()
    {
        var progress = new RunnerProgress
        {
            Status = RunnerStatus.Waiting, WaitingFor = RunnerWaitingFor.Permission, Engine = "v2", Model = new RunnerModel("lpr_seyali", "qwen-coder"),
            MessageCount = 14, LatestStep = "Ran the tests", Pending = new RunnerPending.Permission("per_1", "Run a command", "", "npm test"), ObservedAt = 1_766_400_005_000,
        };
        var tail = new RunnerReadResult { Title = "Launch email", Status = RunnerStatus.Waiting, WaitingFor = RunnerWaitingFor.Permission, MessageCount = 2, From = "end", Messages = [] };
        var body = new RunnerProgressReport(progress, tail).ToJson().AsObject();
        Assert.Equal("waiting", body.Str("status"));
        Assert.Equal("permission", body.Str("waitingFor"));
        Assert.False(body.ContainsKey("finalText"), "finalText is optional, never null");
        Assert.True(body.ContainsKey("error") && body["error"] is null);
        Assert.Equal("npm test", body.Get("pending").Str("command"));
        Assert.Equal(14, body.Get("tail").Get("messageCount").AsInt());
        Assert.True(body["tail"]!.AsObject().ContainsKey("nextCursor") && body["tail"]!["nextCursor"] is null);
        var idle = new RunnerProgressReport(new RunnerProgress { Status = RunnerStatus.Idle, FinalText = "Done", ObservedAt = 1 }, null).ToJson().AsObject();
        Assert.Equal("Done", idle.Str("finalText"));
        Assert.False(idle.ContainsKey("tail"));
        Assert.False(idle.ContainsKey("engine"));
        Assert.True(idle.ContainsKey("waitingFor") && idle["waitingFor"] is null);
    }

    [Fact]
    public void RequestCompletionBodies()
    {
        JsonAssert.Same("""{"status":"done","outcome":{"action":"answer","result":{"requestId":"per_1","alreadyAnswered":false}}}""",
            new RunnerRequestCompletion.Done(new RunnerOutcome.Answer("per_1", false)).ToJson());
        JsonAssert.Same("""{"status":"done","outcome":{"action":"stop","result":{"stopped":false,"reason":"different_turn"}}}""",
            new RunnerRequestCompletion.Done(new RunnerOutcome.Stop(false, "different_turn")).ToJson());
        JsonAssert.Same("""{"status":"done","outcome":{"action":"send","result":{"messageId":"msg_k3j2h1","alreadyPresent":true}}}""",
            new RunnerRequestCompletion.Done(new RunnerOutcome.Send("msg_k3j2h1", true)).ToJson());
        JsonAssert.Same("""{"status":"failed","error":{"code":"stale_request","message":"Gone."}}""",
            new RunnerRequestCompletion.Failed(new RunnerError("stale_request", "Gone.")).ToJson());
        var read = new RunnerRequestCompletion.Done(new RunnerOutcome.Read(new RunnerReadResult { Status = RunnerStatus.Idle, MessageCount = 0, From = "end", Messages = [] }));
        var result = read.ToJson().Get("outcome").Get("result")!.AsObject();
        Assert.True(result.ContainsKey("title") && result["title"] is null);
        Assert.True(result.ContainsKey("lastError") && result["lastError"] is null);
        Assert.Equal<RunnerRequestCompletion>(read, RunnerRequestCompletion.FromJson(read.ToJson()));
    }

    [Fact]
    public void SessionReportAndInventoryBodies()
    {
        JsonAssert.Same("""{"access":"all","chosen":true,"sessions":[{"workspaceId":"ws_7d1c","sessionId":"ses_local1","title":"Quarterly numbers","engine":"v2","updatedAt":1766400000000,"working":false}]}""",
            new RunnerSessionReport(RunnerAccess.All, true, [new RunnerSessionReport.Session("ws_7d1c", "ses_local1", "Quarterly numbers", "v2", 1_766_400_000_000, false)]).ToJson());
        var inventory = new RunnerInventory(new RunnerInventory.ComputerInfo("Dev's PC", "win32", "1.0.0"),
            [new RunnerInventory.Workspace("ws_7d1c", "Launch docs", true, "v2", null, [])]).ToJson();
        var workspace = inventory.Get("workspaces")!.AsArray()[0]!.AsObject();
        Assert.True(workspace.ContainsKey("defaultModel") && workspace["defaultModel"] is null, "defaultModel is null, not missing");
        Assert.Equal(new RunnerAccessPolicy(RunnerAccess.All, false), RunnerAccessPolicy.FromJson(Fixture.Json("runner-sessions.json").Get("sessionAccess")));
    }

    [Fact]
    public void WorkAnnouncementOnTheEventStream()
    {
        var messages = new SseParser().Feed(Fixture.Text("runner-events.sse"));
        Assert.Equal(["remote_session_work_available"], messages.Select(message => message.Event));
    }

    [Fact]
    public void ConsoleRequestsGoUnderApiDenWithTheRunnerToken()
    {
        var console = new RunnerConsole(new Uri("https://seyali-admin.internal.paraframes.org"), new FakeTransport());
        var request = console.EventsRequest("tok");
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den/v1/automation-runners/events", request.Url.ToString());
        Assert.Equal("1", request.Header("x-openwork-remote-session-push"));
        Assert.Equal("Bearer tok", request.Header("Authorization"));
        Assert.Throws<SeyaliException>(() => new RunnerConsole(new Uri("http://seyali-admin.internal.paraframes.org")));
        _ = new RunnerConsole(new Uri("http://127.0.0.1:8787"));
    }

    [Fact]
    public void HashesAndIds()
    {
        Assert.Equal("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", RunnerSha256.Hex([]));
        Assert.Equal("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", RunnerSha256.Hex(Encoding.UTF8.GetBytes("abc")));
        Assert.Equal("msg_rsc4b0dab", RunnerCore.StableMessageId("rsc_4b0d-ab"));
        Assert.Equal("ses_rsc4b0d", RunnerCore.SessionIdForCommand("rsc_4b0d"));
        Assert.Equal(RunnerWorkspaceId.Make("/Users/dev/Docs"), RunnerWorkspaceId.Make("/Users/dev/Docs"));
        Assert.NotEqual(RunnerWorkspaceId.Make("/Users/dev/Docs"), RunnerWorkspaceId.Make("/Users/dev/Other"));
        Assert.DoesNotContain("Docs", RunnerWorkspaceId.Make("/Users/dev/Docs"));
    }

    [Fact]
    public void WindowsFoldersHaveOneIdWhateverTheirCaseOrSlashes()
    {
        var id = RunnerWorkspaceId.Make(@"C:\Users\Dev\Launch docs");
        Assert.Equal(id, RunnerWorkspaceId.Make(@"c:\users\dev\launch DOCS"));
        Assert.Equal(id, RunnerWorkspaceId.Make("C:/Users/Dev/Launch docs/"));
        Assert.Equal(RunnerWorkspaceId.Make(@"\\server\share\Docs"), RunnerWorkspaceId.Make(@"\\SERVER\Share\docs"));
        Assert.NotEqual(RunnerWorkspaceId.Make("/home/dev/Docs"), RunnerWorkspaceId.Make("/home/dev/docs"));
        Assert.NotEqual(id, RunnerWorkspaceId.Make(@"D:\Users\Dev\Launch docs"));
    }
}
