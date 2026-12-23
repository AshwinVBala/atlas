using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

/// <summary>The phone side, against answers recorded from the real console (<c>controller-*.json</c>, shared with the Mac app). The live tests use this client as the phone.</summary>
public sealed class ControllerTests
{
    private const string Mac = "mac-3f2a9c1e-5b7d-4e0a-9c11-2b8e6f40d7a1";
    private const string Launch = "srf_YRCLdpWzM0HGU79pIyitOymG8PtxMYhl";
    private static readonly Uri Console = new("https://seyali-admin.internal.paraframes.org");

    private static ControllerClient Client(IHttpTransport transport) => new(Console, "sey_phone", transport);

    // Wire

    [Fact]
    public void DecodesTheSessionList()
    {
        var list = ControllerSessionList.FromJson(Fixture.Json("controller-sessions.json"));
        Assert.Equal("all", list.Ceiling);
        Assert.Equal(["Dev's MacBook Pro", "Dev's PC"], list.Computers.Select(computer => computer.Label));
        var pc = list.Computers[1];
        Assert.Equal(ControllerPlatform.Windows, pc.PlatformKind);
        Assert.False(pc.Online);
        Assert.False(pc.TakesTasks);
        Assert.NotNull(pc.LastSeen);
        Assert.Equal(ControllerPlatform.Mac, list.Computers[0].PlatformKind);
        Assert.Equal(["Launch docs", "Website"], list.Computers[0].Workspaces.Select(folder => folder.Name));
        Assert.True(list.Computers[0].TakesTasks);
        Assert.Equal([
            "Summarize the changelog: Error", "Broken links: Starting", "Pick a tone for the homepage: Has a question", "Draft the launch email: Needs approval",
            "Quarterly numbers: Idle",
        ], list.Sessions.Select(session => $"{session.DisplayTitle}: {session.Status.Label()}"));
        var starting = list.Sessions[1];
        Assert.StartsWith("command:", starting.Key);
        Assert.Null(starting.SessionRef);
        Assert.False(starting.IsReachable);
        Assert.Equal("The model provider is unavailable.", list.Sessions[0].Error?.Message);
        var approval = list.Sessions[3];
        Assert.Equal(Launch, approval.SessionRef);
        Assert.True(approval.IsReachable);
        Assert.Equal("Run a command", approval.Pending?.Line);
        Assert.Equal(new ControllerPermission("per_1", "Run a command", "In Launch docs", "npm test"), approval.Permission);
        Assert.NotNull(approval.Updated);
        var question = Assert.IsType<ControllerPending.Question>(list.Sessions[2].PendingDetail);
        Assert.Equal("Which tone should the homepage use?", list.Sessions[2].Pending?.Line);
        Assert.Equal("q_1", question.RequestId);
        Assert.Equal(["Formal", "Friendly"], question.Questions[0].Options.Select(option => option.Label));
        Assert.True(question.Questions[0].Custom);
        var local = list.Sessions[4];
        Assert.Equal(["local", "attachable"], [local.Origin, local.Reach]);
        Assert.False(local.IsReachable);
    }

    [Fact]
    public void DecodesAComputersFoldersAndModels()
    {
        var detail = ControllerComputerDetail.FromJson(Fixture.Json("controller-computer.json"));
        Assert.Equal(Mac, detail.Computer.ComputerId);
        Assert.Equal("Launch docs", detail.DefaultFolder?.Name);
        Assert.Equal(new ControllerModelRef("lpr_seyali", "qwen-coder"), detail.DefaultFolder?.DefaultModel);
        Assert.Null(detail.Workspaces[1].DefaultModel);
        Assert.Equal(["Qwen Coder", "GPT-5"], detail.Workspaces[1].Models.Select(model => model.Name));
    }

    [Fact]
    public void DecodesCommandViewsTranscriptsAndRequests()
    {
        var queued = ControllerCommand.FromJson(Fixture.Json("controller-create.json"));
        Assert.Equal(["create", "queued"], [queued.Kind, queued.State]);
        Assert.Null(queued.SessionRef);
        Assert.False(queued.IsDelivered);
        var started = ControllerCommand.FromJson(Fixture.Json("controller-command-started.json"));
        Assert.True(started.IsDelivered);
        Assert.Equal(Launch, started.SessionRef);
        var attach = ControllerCommand.FromJson(Fixture.Json("controller-attach.json"));
        Assert.Equal(["attach", "queued", "ses_local1"], [attach.Kind, attach.State, attach.SessionId]);

        var tail = ControllerTail.FromJson(Fixture.Json("controller-tail.json"));
        Assert.Equal(Launch, tail.SessionRef);
        var page = tail.Tail!;
        Assert.Equal("waiting", page.Status);
        Assert.Equal("c_3", page.NextCursor);
        Assert.Equal("per_1", page.Pending?.RequestId);
        Assert.Equal(["user", "assistant", "assistant"], page.Messages.Select(message => message.Role));
        var reply = page.Messages[1];
        Assert.Equal("The notes are in notes.md.", Assert.IsType<ControllerPart.Reasoning>(reply.Parts![0]).Value);
        var call = Assert.IsType<ControllerPart.Tool>(reply.Parts[1]).Call;
        Assert.Equal(["read", "completed", "notes.md"], [call.Name, call.Status, call.Title]);

        var read = ControllerRequestResult.FromJson(Fixture.Json("controller-read.json"));
        Assert.Equal(["done", "read"], [read.State, read.Action]);
        Assert.Equal(3, read.Page?.Messages.Count);
        Assert.Null(read.Failure);
        var answered = ControllerRequestResult.FromJson(Fixture.Json("controller-answer.json"));
        Assert.Equal(["answered", "per_1"], [answered.State, answered.AnsweredRequestId]);
        Assert.False(answered.AlreadyAnswered);
        Assert.Null(answered.Page);
        Assert.Equal(["sent", "msg_k3j2h1"], [ControllerRequestResult.FromJson(Fixture.Json("controller-send.json")).State, ControllerRequestResult.FromJson(Fixture.Json("controller-send.json")).MessageId]);
        Assert.True(ControllerRequestResult.FromJson(Fixture.Json("controller-stop.json")).Stopped);
        var pending = ControllerRequestResult.FromJson(Fixture.Json("controller-request-pending.json"));
        Assert.True(pending.IsPending);
        Assert.StartsWith("rsr_", pending.RequestId);
        var failed = ControllerRequestResult.FromJson(Fixture.Json("controller-request-failed.json"));
        Assert.Equal("ambiguous_send", failed.Failure?.Code);
        Assert.False(failed.Failure?.Retryable);
        Assert.StartsWith("The computer couldn't confirm", failed.Failure?.Message);
    }

    [Fact]
    public void DecodesPushDevices()
    {
        var device = ControllerPushDevice.FromJson(Fixture.Json("controller-device.json").Get("device"));
        Assert.Equal(["ios", "production", "cdcdcdcd"], [device.Platform, device.Environment, device.TokenSuffix]);
        Assert.True(device.Enabled);
        Assert.False(ControllerPushDevice.FromJson(Fixture.Json("controller-device-muted.json").Get("device")).Enabled);
        Assert.Equal(2, WireJson.Items(Fixture.Json("controller-devices.json"), "devices").Count());
    }

    [Fact]
    public void ParsesTheRecordedEventStream()
    {
        var events = new SseParser().Feed(Fixture.Data("controller-stream.sse")).Select(ControllerStreamEvent.Parse).ToList();
        var first = Assert.IsType<ControllerStreamEvent.Snapshot>(events[0]);
        Assert.Equal(2, first.List.Computers.Count);
        var state = new ControllerState();
        foreach (var item in events) state.Apply(item);
        Assert.True(state.Loaded);
        Assert.Equal("Draft the launch email", state.Session(Launch)?.DisplayTitle);
        Assert.DoesNotContain(events.OfType<ControllerStreamEvent.Session>(), item => item.Tail is not null);
        Assert.Contains(events.OfType<ControllerStreamEvent.Request>(), item => item.Value.Action == "answer" && item.Value.State == "answered");
        Assert.Contains(events.OfType<ControllerStreamEvent.Command>(), item => item.Value.State == "started");
        Assert.Equal<ControllerStreamEvent>(new ControllerStreamEvent.Other("later"), ControllerStreamEvent.Parse(new SseMessage("{}", "later")));
        Assert.Throws<SeyaliException>(() => ControllerStreamEvent.Parse(new SseMessage("{\"nope\":1}", "session")));
    }

    // Client

    [Fact]
    public async Task ListsSessionsWithThePhonesKey()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("controller-sessions.json"));
        var list = await Client(transport).SessionsAsync();
        Assert.Equal(5, list.Sessions.Count);
        var request = transport.Recorded[0];
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den/v1/sessions", request.Url.ToString());
        Assert.Equal("GET", request.Method);
        Assert.Equal("Bearer sey_phone", request.Header("Authorization"));
        Assert.Equal("SeyaliAgent-ios", request.Header("User-Agent"));
    }

    [Fact]
    public async Task CreatesATaskWithFolderAndModel()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("controller-create.json"));
        var command = await Client(transport).CreateAsync(new ControllerNewTask("mac-1", "ws_docs", "Draft the launch email", Model: new ControllerModelRef("lpr_seyali", "qwen-coder")), 60_000);
        Assert.Equal("queued", command.State);
        Assert.Equal("/api/den/v1/remote-sessions/create", transport.Recorded[0].Url.AbsolutePath);
        JsonAssert.Same("""{"computerId":"mac-1","workspaceId":"ws_docs","prompt":"Draft the launch email","title":null,"model":{"providerId":"lpr_seyali","modelId":"qwen-coder","variant":null},"waitMs":20000}""",
            transport.Recorded[0].BodyJson);
    }

    [Fact]
    public async Task SessionRequestsNameTheSessionAndWait()
    {
        var transport = new FakeTransport();
        foreach (var name in new[] { "read", "send", "stop", "answer", "answer", "answer" }) transport.Enqueue(Fixture.Data($"controller-{name}.json"));
        var phone = Client(transport);
        var reference = new ControllerTarget.SessionRef(Launch);
        Assert.Equal(3, (await phone.ReadAsync(reference, "c_3", 500)).Page?.Messages.Count);
        await phone.SendAsync(reference, "Add a short PS", "msg_k3j2h1");
        await phone.StopAsync(new ControllerTarget.Command("rsc_1"));
        await phone.AnswerAsync(reference, new ControllerAnswer.Permission("per_1", ControllerDecision.Once));
        await phone.AnswerAsync(reference, new ControllerAnswer.Question("q_1", [["Friendly"]]));
        await phone.AnswerAsync(reference, new ControllerAnswer.Dismiss("q_1"));
        Assert.Equal(["/api/den/v1/remote-sessions/read", "/api/den/v1/remote-sessions/send", "/api/den/v1/remote-sessions/stop", "/api/den/v1/remote-sessions/answer",
            "/api/den/v1/remote-sessions/answer", "/api/den/v1/remote-sessions/answer"], transport.Recorded.Select(request => request.Url.AbsolutePath));
        var bodies = transport.Recorded.Select(request => request.BodyJson).ToList();
        JsonAssert.Same($$"""{"sessionRef":"{{Launch}}","from":"end","cursor":"c_3","limit":100,"waitMs":10000}""", bodies[0]);
        JsonAssert.Same($$"""{"sessionRef":"{{Launch}}","prompt":"Add a short PS","messageId":"msg_k3j2h1","model":null,"waitMs":10000}""", bodies[1]);
        JsonAssert.Same("""{"commandId":"rsc_1","messageId":null,"waitMs":10000}""", bodies[2]);
        JsonAssert.Same($$"""{"sessionRef":"{{Launch}}","kind":"permission","requestId":"per_1","decision":"once","waitMs":10000}""", bodies[3]);
        JsonAssert.Same("""[["Friendly"]]""", bodies[4].Get("answers"));
        Assert.Equal("dismiss", bodies[5].Str("kind"));
    }

    [Fact]
    public async Task SettlesAPendingRequestByPolling()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("controller-request-pending.json"));
        transport.Enqueue(Fixture.Data("controller-answer.json"));
        var phone = Client(transport);
        var pending = await phone.AnswerAsync(new ControllerTarget.SessionRef(Launch), new ControllerAnswer.Permission("per_1", ControllerDecision.Reject), 0);
        Assert.True(pending.IsPending);
        Assert.Equal("answered", (await phone.SettleAsync(pending)).State);
        var poll = transport.Recorded[^1].Url;
        Assert.Equal("/api/den/v1/remote-sessions/requests/" + pending.RequestId, poll.AbsolutePath);
        Assert.Equal("?waitMs=20000", poll.Query);
    }

    [Fact]
    public async Task ErrorsCarryTheConsolesCodeAndMessage()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("controller-error-offline.json"), 409);
        transport.Enqueue(Fixture.Data("controller-error-always.json"), 400);
        transport.Enqueue(Fixture.Data("controller-error-unknown-session.json"), 404);
        transport.Enqueue("""{"error":"invalid_token","message":"Sign in to Seyali again"}""", 401);
        var phone = Client(transport);
        var offline = await Assert.ThrowsAsync<ControllerError>(() => phone.CreateAsync(new ControllerNewTask("pc", null, "Anything")));
        Assert.True(offline.Same(new ControllerError(409, "desktop_offline", "This computer is offline. Open Seyali Agent on it, or try again when it's back.", true)));
        var always = await Assert.ThrowsAsync<ControllerError>(() => phone.AnswerAsync(new ControllerTarget.SessionRef(Launch), new ControllerAnswer.Permission("per_1", ControllerDecision.Once)));
        Assert.Equal("always_not_supported", always.Code);
        Assert.False(always.Retryable);
        var unknown = await Assert.ThrowsAsync<ControllerError>(() => phone.TailAsync("srf_nothing"));
        Assert.Equal(["unknown_session", "There's no such session."], [unknown.Code, unknown.Message]);
        var signedOut = await Assert.ThrowsAsync<SeyaliException>(() => phone.SessionsAsync());
        Assert.Equal(SeyaliErrorKind.SignedOut, signedOut.Kind);
    }

    [Fact]
    public async Task RegistersMutesAndRemovesAPhone()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("controller-device.json"), 201);
        transport.Enqueue(Fixture.Data("controller-device-muted.json"));
        transport.Enqueue([], 204);
        var phone = Client(transport);
        var device = await phone.RegisterDeviceAsync(new ControllerDeviceRegistration("cd", "sandbox", "Dev's iPhone", true));
        Assert.False((await phone.SetDeviceAsync(device.Id, false)).Enabled);
        await phone.RemoveDeviceAsync(device.Id);
        Assert.Equal(["POST", "PATCH", "DELETE"], transport.Recorded.Select(request => request.Method));
        JsonAssert.Same("""{"token":"cd","platform":"ios","environment":"sandbox","name":"Dev's iPhone","enabled":true}""", transport.Recorded[0].BodyJson);
        Assert.Equal("/api/den/v1/push/devices/" + device.Id, transport.Recorded[1].Url.AbsolutePath);
        JsonAssert.Same("""{"enabled":false}""", transport.Recorded[1].BodyJson);
    }

    [Fact]
    public void TheStreamRequestAsksForEventsOfOneSessionAndIdsFitTheConsolesPattern()
    {
        var request = new ControllerClient(Console, "sey_phone").StreamRequest(Launch);
        Assert.Equal("https://seyali-admin.internal.paraframes.org/api/den/v1/remote-sessions/stream?sessionRef=" + Launch, request.Url.ToString());
        Assert.Equal("text/event-stream", request.Header("Accept"));
        Assert.Throws<SeyaliException>(() => new ControllerClient(Console, "").StreamRequest());
        var ids = Enumerable.Range(0, 20).Select(_ => ControllerClient.NewMessageId()).ToList();
        Assert.Equal(20, ids.Distinct().Count());
        Assert.All(ids, id => Assert.Matches("^msg_[A-Za-z0-9]{24}$", id));
    }

    private static ControllerSession LocalSession(string? sessionId = "ses_local1") => ControllerSession.FromJson(new JsonObject
    {
        ["key"] = Launch, ["sessionRef"] = Launch, ["computerId"] = "mac-1", ["title"] = "Quarterly numbers", ["origin"] = "local", ["reach"] = "attachable", ["state"] = "idle",
        ["workspaceId"] = "ws_docs", ["sessionId"] = sessionId,
    });

    private static string AttachCommand(string state, string? error = null)
    {
        var failure = error is null ? "null" : $$"""{"code":"session_unavailable","message":"{{error}}","retryable":false}""";
        return $$"""{"target":"desktop","commandId":"rsc_1","kind":"attach","state":"{{state}}","computerId":"mac-1","workspaceId":"ws_docs","sessionId":"ses_local1","sessionRef":"{{Launch}}","expiresAt":null,"error":{{failure}}}""";
    }

    [Fact]
    public async Task OpeningASessionStartedOnTheComputerWaitsForItOrShowsItsRefusal()
    {
        var transport = new FakeTransport();
        transport.Enqueue(AttachCommand("queued"));
        transport.Enqueue(AttachCommand("queued"));
        transport.Enqueue(AttachCommand("attached"));
        var seen = new List<ControllerAttachState>();
        var result = await Client(transport).OpenAsync(LocalSession(), update: state =>
        {
            seen.Add(state);
            return Task.CompletedTask;
        });
        Assert.Equal<ControllerAttachState>(new ControllerAttachState.Opened(Launch), result);
        Assert.Equal<ControllerAttachState>([new ControllerAttachState.Opening(), new ControllerAttachState.Waiting()], seen);
        JsonAssert.Same("""{"computerId":"mac-1","workspaceId":"ws_docs","sessionId":"ses_local1","waitMs":15000}""", transport.Recorded[0].BodyJson);
        Assert.Equal("?waitMs=20000", transport.Recorded[^1].Url.Query);

        var refusing = new FakeTransport();
        refusing.Enqueue(AttachCommand("queued"));
        refusing.Enqueue(AttachCommand("failed", "That session is not in this folder on this computer."));
        Assert.Equal("That session is not in this folder on this computer.", (await Client(refusing).OpenAsync(LocalSession())).Failure);

        var empty = new FakeTransport();
        Assert.NotNull((await Client(empty).OpenAsync(LocalSession(sessionId: null))).Failure);
        Assert.Empty(empty.Recorded);
    }

    // The phone's state

    [Fact]
    public void GroupsSessionsByComputerAndAStartedSessionTakesOverItsStartingRow()
    {
        var state = new ControllerState(ControllerSessionList.FromJson(Fixture.Json("controller-sessions.json")));
        Assert.Equal(["Dev's MacBook Pro", "Dev's PC"], state.Groups.Select(group => group.Computer.Label));
        Assert.Equal(5, state.Groups[0].Sessions.Count);
        Assert.Equal(2, state.WaitingCount);
        Assert.Equal(["Dev's MacBook Pro"], state.ComputersTakingTasks.Select(computer => computer.Label));

        var starting = state.Sessions.First(session => session.Key.StartsWith("command:", StringComparison.Ordinal));
        var started = ControllerSession.FromJson(JsonNode.Parse($$"""
            {"key":"srf_started","sessionRef":"srf_started","computerId":"{{starting.ComputerId}}","title":"Broken links","origin":"remote",
             "reach":"reachable","commandId":"{{starting.CommandId}}","state":"running","latestStep":"Read index.html","updatedAt":"2026-12-22T21:00:00.000Z"}
            """));
        state.Apply(new ControllerStreamEvent.Session(started, null));
        Assert.DoesNotContain(state.Sessions, session => session.Key == starting.Key);
        Assert.Equal("srf_started", state.Session(starting.Key)?.Key);
        Assert.Equal("srf_started", state.Groups[0].Sessions[0].Key);
        Assert.Equal(5, state.Sessions.Count);

        var pc = state.Computers[^1] with { Online = true };
        state.Apply(new ControllerStreamEvent.Computer(pc));
        Assert.Equal(2, state.ComputersTakingTasks.Count);
        state.Apply(new ControllerStreamEvent.Snapshot(new ControllerSessionList([], [])));
        Assert.Empty(state.Groups);
    }

    [Fact]
    public void TheConversationMergesPagesAndKeepsFollowUpsUntilTheTranscriptHasThem()
    {
        var conversation = new ControllerConversation();
        conversation.ApplyNewest(ControllerTail.FromJson(Fixture.Json("controller-tail.json")).Tail!);
        Assert.Equal("c_3", conversation.OlderCursor);
        var turns = ChatTurn.Turns(conversation.Transcript);
        Assert.Equal(2, turns.Count);
        Assert.Equal("Draft the launch email\nKeep it short", turns[0].Message?.Text);
        Assert.Equal(["Read notes.md", "Running npm test"], turns[1].Agent!.Steps.Select(part => part.Kind).OfType<PartKind.Tool>()
            .Select(tool => tool.Activity.Sentence.Verb + " " + tool.Activity.Sentence.Detail));

        var fresh = new ControllerConversation();
        fresh.ApplyNewest(new ControllerReadResult { Status = "idle", Messages = [new ControllerMessage { Id = "u1", Role = "user", Text = "Hi", CreatedAt = 1_000 }] });
        fresh.Queue("msg_abc", "Add a PS", 100_000);
        fresh.Queue("msg_def", "And a title", 100_500);
        fresh.Fail("msg_def", "desktop_offline");
        Assert.Equal(["u1", "msg_abc"], fresh.Transcript.Select(message => message.Id));
        fresh.ApplyNewest(new ControllerReadResult
        {
            Status = "running",
            Messages = [new ControllerMessage { Id = "u1", Role = "user", Text = "Hi", CreatedAt = 1_000 }, new ControllerMessage { Id = "engine_id", Role = "user", Text = "Add a PS ", CreatedAt = 101_000 }],
        });
        Assert.Equal(["msg_def"], fresh.Outbox.Select(outgoing => outgoing.Id));
        Assert.Equal(["u1", "engine_id"], fresh.Transcript.Select(message => message.Id));
    }

    [Fact]
    public void ToolInputIsReadAsArgumentsOrAsTheToolsMainArgument()
    {
        var shell = ControllerConversation.Activity(ControllerToolCall.FromJson(JsonNode.Parse("""{"id":"1","name":"bash","status":"running","input":"ls -la"}""")));
        Assert.Equal(new ToolSentence("Running", "ls -la", true), shell.Sentence);
        var titled = ControllerConversation.Activity(ControllerToolCall.FromJson(JsonNode.Parse("""{"id":"3","name":"read","status":"completed","title":"notes.md","input":null}""")));
        Assert.Equal("notes.md", titled.Sentence.Detail);
    }

    [Fact]
    public async Task TheFeedReconnectsWithBackoffAndStopsWhenSignedOut()
    {
        var list = ControllerSessionList.FromJson(Fixture.Json("controller-sessions.json"));
        var attempt = 0;
        var statuses = new List<ControllerFeedStatus>();
        var sleeps = new List<double>();
        var events = new List<ControllerStreamEvent>();
        async IAsyncEnumerable<ControllerStreamEvent> Connect([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken token)
        {
            var current = attempt++;
            await Task.Yield();
            if (current is 0 or 1) throw new ControllerError(502, "http_502", "Bad gateway");
            if (current == 2)
            {
                yield return new ControllerStreamEvent.Snapshot(list);
                yield break;
            }
            throw SeyaliException.SignedOut();
        }
        await ControllerFeed.RunAsync(Connect, item =>
        {
            events.Add(item);
            return Task.CompletedTask;
        }, status =>
        {
            statuses.Add(status);
            return Task.CompletedTask;
        }, (seconds, _) =>
        {
            sleeps.Add(seconds);
            return Task.CompletedTask;
        });
        Assert.Equal<ControllerFeedStatus>([
            new ControllerFeedStatus.Connecting(), new ControllerFeedStatus.Retrying(1, "Bad gateway"),
            new ControllerFeedStatus.Connecting(), new ControllerFeedStatus.Retrying(2, "Bad gateway"),
            new ControllerFeedStatus.Connecting(), new ControllerFeedStatus.Live(), new ControllerFeedStatus.Retrying(1, "The connection to the console ended."),
            new ControllerFeedStatus.Connecting(), new ControllerFeedStatus.SignedOut(),
        ], statuses);
        Assert.Equal([1, 2, 1], sleeps);
        Assert.Single(events);
    }

    // The console restarting

    private sealed class Clock
    {
        private DateTimeOffset value = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);
        public List<double> Sleeps { get; } = [];
        public DateTimeOffset Now => value;

        public void Advance(double seconds, bool sleeping = false)
        {
            value = value.AddSeconds(seconds);
            if (sleeping) Sleeps.Add(seconds);
        }

        public ConsoleRetry Retry => new()
        {
            Sleep = (delay, _) =>
            {
                Advance(delay.TotalSeconds, sleeping: true);
                return Task.CompletedTask;
            },
            Now = () => Now,
        };
    }

    [Fact]
    public async Task ThePhoneWaitsOutARestartingConsoleAndSaysItIsReconnecting()
    {
        var clock = new Clock();
        var transport = new FakeTransport();
        transport.Enqueue([], 502);
        transport.Enqueue([], 503);
        transport.Enqueue(Fixture.Data("controller-read.json"));
        var waiting = new List<bool>();
        var phone = new ControllerClient(Console, "sey_phone", transport, retry: clock.Retry, reconnecting: value =>
        {
            waiting.Add(value);
            return Task.CompletedTask;
        });
        Assert.NotNull((await phone.ReadAsync(new ControllerTarget.SessionRef(Launch))).Page);
        Assert.Equal(3, transport.Recorded.Count);
        Assert.Equal([0.5, 1], clock.Sleeps);
        Assert.Equal([true, false], waiting);
    }

    [Fact]
    public async Task ThePhoneGivesUpAfterAboutThirtySecondsWithAPlainSentenceAndANewTaskIsSentOnce()
    {
        var clock = new Clock();
        var transport = new FakeTransport();
        for (var index = 0; index < 20; index++) transport.Enqueue(Encoding.UTF8.GetBytes("<html>Bad Gateway</html>"), 502);
        var error = await Assert.ThrowsAsync<ControllerError>(() => new ControllerClient(Console, "sey_phone", transport, retry: clock.Retry).SessionsAsync());
        Assert.Equal(ControllerError.ConsoleUnavailable, error.Code);
        Assert.Equal("The console is restarting. Try again in a moment.", error.Message);
        Assert.True(error.Retryable);
        Assert.InRange(clock.Sleeps.Sum(), 20.000001, 30);

        var creating = new FakeTransport();
        creating.Enqueue([], 502);
        var refused = await Assert.ThrowsAsync<ControllerError>(() => new ControllerClient(Console, "sey_phone", creating, retry: clock.Retry)
            .CreateAsync(new ControllerNewTask("mac-1", null, "Scan the network")));
        Assert.Equal(ControllerError.ConsoleUnavailable, refused.Code);
        Assert.Single(creating.Recorded);
    }

    [Fact]
    public void AProxyErrorNeverReachesThePersonAsARawStatus()
    {
        Assert.Equal(ConsoleTransient.Reconnecting, RunnerHttpException.From(502, []).Message);
        Assert.True(RunnerHttpException.From(504, []).IsTransient);
        Assert.Equal(ConsoleTransient.Message, SeyaliException.FromResponse(503, Encoding.UTF8.GetBytes("upstream unavailable")).Message);
        Assert.False(ConsoleTransient.IsTransient(new RunnerHttpException(409, "desktop_offline", "Offline")));
        Assert.True(ConsoleTransient.IsTransient(new RunnerHttpException(502, null, "")));
    }

    [Fact]
    public async Task AnUnansweredRequestStopsWaitingAtTheDeadline()
    {
        var clock = new Clock();
        var waits = new List<int>();
        var body = Fixture.Data("controller-request-pending.json");
        var transport = new RoutedTransport();
        IHttpTransport pendingForever = new DelegateTransport(request =>
        {
            var wait = request.BodyJson.Get("waitMs").AsInt()
                ?? (int.TryParse(System.Web.HttpUtility.ParseQueryString(request.Url.Query)["waitMs"], out var query) ? query : 0);
            waits.Add(wait);
            clock.Advance(wait / 1000.0);
            return new HttpReply(200, body, new Dictionary<string, string>());
        });
        var phone = new ControllerClient(Console, "sey_phone", pendingForever, retry: clock.Retry);
        var started = clock.Now;
        var result = await phone.SettledAsync(() => phone.ReadAsync(new ControllerTarget.SessionRef(Launch)));
        Assert.True(result.IsPending);
        Assert.True(clock.Now - started <= ControllerClient.AnswerDeadline);
        Assert.Equal([10_000, 15_000], waits);
        Assert.Equal("Dev's PC didn't answer. Is Seyali Agent open on it?", ControllerClient.NoAnswer("Dev's PC"));
        Assert.Equal("The computer didn't answer. Is Seyali Agent open on it?", ControllerClient.NoAnswer(null));
        _ = transport;
    }

    private sealed class DelegateTransport(Func<HttpRequest, HttpReply> answer) : IHttpTransport
    {
        public Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default) => Task.FromResult(answer(request));
    }
}
