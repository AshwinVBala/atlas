using System.Text;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

/// <summary>
/// The durable side: journal before acting, acknowledgements that are repeated but never redone, replay after a crash,
/// the owner's access choice, receipts, stop guards, answer replay and progress reporting. Ported from the Mac app's
/// <c>RunnerCoreTests</c>.
/// </summary>
public sealed class RunnerCoreTests
{
    private readonly FakeAdapter adapter = new();
    private readonly FakeCoreTransport transport = new();
    private RunnerMemoryJournal store = new();
    private readonly FakeClock clock = new();
    private readonly AccessBox access = new(RunnerAccess.Created);

    private RunnerCore Core(FakeAdapter? with = null) =>
        new(with ?? adapter, store, transport, () => access.Value, () => clock.Now, operationTimeout: 5, tailInterval: 0);

    private RunnerCommand Create(string id = "rsc_one", string? prompt = "Draft the launch email", long expiresIn = 600_000) =>
        new(id, RunnerCommandKind.Create, "Draft", prompt, null, clock.Now + expiresIn, "ws_docs");

    private RunnerRequest Request(string id, RunnerCall call, string command = "rsc_one", string session = "ses_rscone") =>
        new(id, command, session, "ws_docs", clock.Now + 120_000, call);

    private static RunnerCall Send(string prompt, string? messageId) => new RunnerCall.Send(new RunnerSendInput(prompt, messageId, null));

    private RunnerCommand Attach(string id, long? expiresAt = null) =>
        new(id, RunnerCommandKind.Attach, "Local", null, null, expiresAt ?? clock.Now + 1000, "ws_docs", "ses_local");

    private static async Task<string> FailureCode(Func<Task> body)
    {
        var failure = await Assert.ThrowsAsync<RunnerFailure>(body);
        return failure.Code;
    }

    [Fact]
    public async Task CreateJournalsSendsTheFirstPromptUnderItsStableIdAndAcknowledgesOnce()
    {
        var core = Core();
        var completion = await core.AcceptAsync(Create());
        Assert.Equal<RunnerCompletion>(new RunnerCompletion.Delivered(new RunnerReceipt("ses_rscone", "ws_docs")), completion);
        Assert.Equal(["create rsc_one", "observe", "send ses_rscone msg_rscone"], adapter.Calls);
        Assert.Equal(["rsc_one"], transport.Completes.Select(item => item.Id));
        var entry = store.Journal.Commands[0];
        Assert.Equal(RunnerPhase.Delivered, entry.Phase);
        Assert.True(entry.CompletionAcknowledged);
        Assert.Equal("msg_rscone", entry.Turn?.MessageId);
        Assert.Equal("msg_rscone", entry.LastMessageId);

        // The console answers a repeated claim with the same assignment: nothing happens twice.
        Assert.Equal(completion, await core.AcceptAsync(Create()));
        Assert.Equal(3, adapter.Calls.Count);
        Assert.Single(transport.Completes);
    }

    [Fact]
    public async Task AChangedCommandUnderTheSameIdIsRefused()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        Assert.Equal("command_conflict", await FailureCode(() => core.AcceptAsync(Create(prompt: "Something else"))));
    }

    [Fact]
    public async Task ALostAcknowledgementIsResentNotRedone()
    {
        transport.FailCompletes = true;
        var core = Core();
        await Assert.ThrowsAnyAsync<Exception>(() => core.AcceptAsync(Create()));
        Assert.False(store.Journal.Commands[0].CompletionAcknowledged);
        transport.FailCompletes = false;
        await core.ReconcileAsync();
        Assert.Equal(["rsc_one"], transport.Completes.Select(item => item.Id));
        Assert.Single(adapter.Calls, call => call.StartsWith("create", StringComparison.Ordinal));
        Assert.Single(adapter.Calls, call => call.StartsWith("send", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ARestartNeverRunsACommandOrRequestTwice()
    {
        await Core().AcceptAsync(Create());
        await Core().ExecuteAsync(Request("rsr_send", Send("Add a PS", "msg_ps")));
        var restarted = new FakeAdapter();
        var after = Core(restarted);
        await after.AcceptAsync(Create());
        await after.ExecuteAsync(Request("rsr_send", Send("Add a PS", "msg_ps")));
        Assert.DoesNotContain(restarted.Calls, call => call.StartsWith("create", StringComparison.Ordinal) || call.StartsWith("send", StringComparison.Ordinal));
        Assert.Single(transport.Completes);
        Assert.Single(transport.RequestCompletes);
    }

    /// <summary>A command whose session was created and whose first prompt's send intent was saved, as a crash leaves it.</summary>
    private RunnerCommandEntry InterruptedEntry() => new()
    {
        Command = Create(), CreationReplayable = true, SendReplayable = true, IntendedSessionId = "ses_rscone", Phase = RunnerPhase.Created,
        Receipt = new RunnerReceipt("ses_rscone", "ws_docs"), PromptMessageId = "msg_rscone", Turn = new RunnerTurn("msg_rscone", 0, false), LastMessageId = "msg_rscone",
    };

    [Fact]
    public async Task ACrashAfterTheSendIntentReplaysTheSameMessageId()
    {
        var entry = InterruptedEntry();
        store = new RunnerMemoryJournal(new RunnerJournal([entry], []));
        await Core().ReconcileAsync();
        Assert.Equal("send ses_rscone msg_rscone", adapter.Calls[0]);
        Assert.DoesNotContain(adapter.Calls, call => call.StartsWith("create", StringComparison.Ordinal));
        Assert.Equal(RunnerPhase.Delivered, store.Journal.Commands[0].Phase);

        // A runner that cannot replay a send reports it as ambiguous instead of sending again.
        store = new RunnerMemoryJournal(new RunnerJournal([entry with { SendReplayable = false }], []));
        var careful = new FakeAdapter { ReplayableSend = false };
        await Core(careful).ReconcileAsync();
        Assert.Empty(careful.Calls);
        Assert.Equal("ambiguous_send", store.Journal.Commands[0].Completion?.Error?.Code);
        Assert.Equal("ambiguous_send", transport.Completes[^1].Body.Error?.Code);
    }

    [Fact]
    public async Task AnInterruptedCreationThatCannotBeReplayedIsAmbiguous()
    {
        var entry = InterruptedEntry() with { Phase = RunnerPhase.Prepared, Receipt = null, Turn = null, CreationReplayable = false };
        store = new RunnerMemoryJournal(new RunnerJournal([entry], []));
        await Core().ReconcileAsync();
        Assert.Empty(adapter.Calls);
        Assert.Equal("ambiguous_creation", transport.Completes[0].Body.Error?.Code);

        // With a replayable creation the same session id is asked for again.
        store = new RunnerMemoryJournal(new RunnerJournal([entry with { CreationReplayable = true }], []));
        var replaying = new FakeAdapter();
        await Core(replaying).ReconcileAsync();
        Assert.Equal("create rsc_one", replaying.Calls[0]);
        Assert.Equal(RunnerPhase.Delivered, store.Journal.Commands[0].Phase);
    }

    [Fact]
    public async Task AnExpiredCommandIsNeverStarted()
    {
        var completion = await Core().AcceptAsync(Create(expiresIn: -1));
        Assert.Equal("expired", completion.Error?.Code);
        Assert.Empty(adapter.Calls);
    }

    [Fact]
    public async Task WithAccessOffNothingReachesTheEngine()
    {
        access.Value = RunnerAccess.Off;
        var core = Core();
        Assert.Equal("remote_access_off", (await core.AcceptAsync(Create())).Error?.Code);
        Assert.Equal("remote_access_off", (await core.AcceptAsync(Attach("rsc_att"))).Error?.Code);
        Assert.Equal("remote_access_off", (await core.ExecuteAsync(Request("rsr_read", new RunnerCall.Read(new RunnerReadInput())))).Error?.Code);
        await core.ReconcileAsync();
        Assert.Empty(adapter.Calls);
        Assert.Empty(transport.Reports);
    }

    [Fact]
    public async Task AttachNeedsAllSessionsAndTheNewestAttachHoldsTheSession()
    {
        var core = Core();
        Assert.Equal("session_access_denied", (await core.AcceptAsync(Attach("rsc_a0"))).Error?.Code);
        Assert.Empty(adapter.Calls);
        access.Value = RunnerAccess.All;
        Assert.Equal<RunnerCompletion>(new RunnerCompletion.Delivered(new RunnerReceipt("ses_local", "ws_docs")), await core.AcceptAsync(Attach("rsc_a1")));
        Assert.Equal(["attach ses_local"], adapter.Calls);
        await core.AcceptAsync(Attach("rsc_a2"));
        Assert.Equal(["rsc_a2"], store.Journal.Commands.Where(entry => entry.Phase == RunnerPhase.Delivered).Select(entry => entry.CommandId));

        // Narrowing access to sessions a phone started closes attached sessions at once.
        access.Value = RunnerAccess.Created;
        var read = await core.ExecuteAsync(Request("rsr_r", new RunnerCall.Read(new RunnerReadInput()), "rsc_a2", "ses_local"));
        Assert.Equal("session_access_denied", read.Error?.Code);
        Assert.DoesNotContain("read", adapter.Calls);
    }

    [Fact]
    public async Task RequestsOnlyReachSessionsThisPcDelivered()
    {
        var completion = await Core().ExecuteAsync(Request("rsr_x", new RunnerCall.Read(new RunnerReadInput()), "rsc_unknown"));
        Assert.Equal("unknown_receipt", completion.Error?.Code);
        Assert.Empty(adapter.Calls);
        Assert.Equal(["rsr_x"], transport.RequestCompletes.Select(item => item.Id));
    }

    [Fact]
    public async Task SendsAreIdempotentByMessageId()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Send("msg_ps", false)), await core.ExecuteAsync(Request("rsr_1", Send("Add a PS", "msg_ps"))));
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Send("msg_ps", true)), await core.ExecuteAsync(Request("rsr_2", Send("Add a PS", "msg_ps"))));
        Assert.Equal("message_conflict", (await core.ExecuteAsync(Request("rsr_3", Send("Different", "msg_ps")))).Error?.Code);
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Send("msg_rsr4x", false)), await core.ExecuteAsync(Request("rsr_4-x", Send("No id", null))));
        Assert.Equal(["send ses_rscone msg_rscone", "send ses_rscone msg_ps", "send ses_rscone msg_rsr4x"], adapter.Calls.Where(call => call.StartsWith("send", StringComparison.Ordinal)));
        Assert.Equal("msg_rsr4x", store.Journal.Commands[0].LastMessageId);
    }

    [Fact]
    public async Task AnswersAreGivenOnceAndAReplayAfterACrashReportsAlreadyAnswered()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        var answer = new RunnerCall.Answer(new RunnerAnswer.Permission("per_1", "once"));
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Answer("per_1", false)), await core.ExecuteAsync(Request("rsr_a", answer)));
        Assert.Equal<RunnerAnswer>([new RunnerAnswer.Permission("per_1", "once")], adapter.Answers);
        // A second request for the same open request does not answer it again.
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Answer("per_1", true)), await core.ExecuteAsync(Request("rsr_b", answer)));
        Assert.Single(adapter.Answers);

        // The reply was dispatched, then the app crashed: the request is gone from the engine.
        var journal = store.Journal;
        store = new RunnerMemoryJournal(journal with
        {
            Requests =
            [
                .. journal.Requests,
                new RunnerRequestEntry { Request = Request("rsr_c", new RunnerCall.Answer(new RunnerAnswer.Permission("per_2", "reject"))), SendReplayable = true, MessageId = "per_2" },
            ],
        });
        var replaying = new FakeAdapter { AnswerError = new RunnerFailure("stale_request", "No longer pending.") };
        await Core(replaying).ReconcileAsync();
        Assert.Equal<RunnerRequestCompletion?>(new RunnerRequestCompletion.Done(new RunnerOutcome.Answer("per_2", true)), store.Journal.Requests[^1].Completion);
    }

    [Fact]
    public async Task AnAnswerThatNoLongerFitsIsRefusedWithTheAdaptersReason()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        adapter.AnswerError = new RunnerFailure("stale_request", "That request was already answered on the computer.");
        var completion = await core.ExecuteAsync(Request("rsr_a", new RunnerCall.Answer(new RunnerAnswer.Permission("per_9", "once"))));
        Assert.Equal(new RunnerError("stale_request", "That request was already answered on the computer."), completion.Error);
    }

    [Fact]
    public async Task StopIsPinnedToTheLastMessageThisPcSent()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Stop(true, null)), await core.ExecuteAsync(Request("rsr_s", new RunnerCall.Stop(null))));
        Assert.Equal("stop msg_rscone", adapter.Calls[^1]);
        adapter.StopResult = new RunnerStopResult(false, "different_turn");
        Assert.Equal<RunnerRequestCompletion>(new RunnerRequestCompletion.Done(new RunnerOutcome.Stop(false, "different_turn")),
            await core.ExecuteAsync(Request("rsr_t", new RunnerCall.Stop("msg_local"))));
        Assert.Equal("stop msg_local", adapter.Calls[^1]);
    }

    [Fact]
    public async Task ProgressIsReportedWithATailOnceAndAgainWhenItChanges()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Running, MessageCount = 1, ObservedAt = clock.Now });
        await core.ReconcileAsync();
        Assert.Equal([RunnerStatus.Running], transport.Reports.Select(report => report.Report.Progress.Status));
        Assert.NotNull(transport.Reports[0].Report.Tail);

        adapter.Observation = new RunnerObservation(new RunnerProgress
        {
            Status = RunnerStatus.Waiting, WaitingFor = RunnerWaitingFor.Permission, MessageCount = 2,
            Pending = new RunnerPending.Permission("per_1", "Run a command", "", "ls"), ObservedAt = clock.Now,
        }, "msg_rscone", true);
        await core.ReconcileAsync();
        Assert.Equal(RunnerWaitingFor.Permission, transport.Reports[^1].Report.Progress.WaitingFor);

        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Idle, FinalText = "Here is a draft", MessageCount = 3, ObservedAt = clock.Now },
            "msg_rscone", true);
        await core.ReconcileAsync();
        await core.ReconcileAsync();
        var observed = transport.Reports.Select(report => report.Report.Progress.ObservedAt).ToList();
        Assert.Equal("Here is a draft", transport.Reports[^1].Report.Progress.FinalText);
        Assert.Equal(observed.Order(), observed);
        Assert.Equal(observed.Count, observed.Distinct().Count());
        Assert.Single(transport.Reports, report => report.Report.Progress.Status == RunnerStatus.Idle);
    }

    [Fact]
    public async Task AFreshTurnIsReportedRunningUntilItShowsUp()
    {
        var core = Core();
        // The engine still shows the previous turn's answer, and the new message has not appeared.
        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Idle, FinalText = "Old answer", MessageCount = 0, ObservedAt = clock.Now });
        await core.AcceptAsync(Create());
        await core.ReconcileAsync();
        Assert.Equal(RunnerStatus.Running, transport.Reports[^1].Report.Progress.Status);
        Assert.Null(transport.Reports[^1].Report.Progress.FinalText);
        // Two new messages: the reply to this turn.
        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Idle, FinalText = "New answer", MessageCount = 2, ObservedAt = clock.Now });
        await core.ReconcileAsync();
        Assert.Equal(RunnerStatus.Idle, transport.Reports[^1].Report.Progress.Status);
        Assert.Equal("New answer", transport.Reports[^1].Report.Progress.FinalText);
    }

    [Fact]
    public async Task RetiredAndUnknownCommandsStopReportingAndStaleReportsMoveTheClockForward()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        transport.Rejection = new RunnerReportRejection("command_session_stale", clock.Now + 50_000);
        await core.ReconcileAsync();
        Assert.Equal(clock.Now + 50_000, store.Journal.Commands[0].LastObservedAt);
        transport.Rejection = null;
        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Running, MessageCount = 5, ObservedAt = clock.Now });
        await core.ReconcileAsync();
        Assert.True(transport.Reports[^1].Report.Progress.ObservedAt > clock.Now + 50_000);

        transport.Rejection = new RunnerReportRejection("command_session_retired", null);
        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Idle, MessageCount = 6, ObservedAt = clock.Now });
        await core.ReconcileAsync();
        Assert.Equal("command_session_retired", store.Journal.Commands[0].Retirement);
        var observed = adapter.Calls.Count(call => call == "observe");
        transport.Rejection = null;
        await core.ReconcileAsync();
        Assert.Equal(observed, adapter.Calls.Count(call => call == "observe"));
        // Requests for it are refused too; the session itself stays on the PC.
        Assert.Equal("command_session_retired", (await core.ExecuteAsync(Request("rsr_r", new RunnerCall.Read(new RunnerReadInput())))).Error?.Code);
    }

    [Fact]
    public async Task FastPollingLastsWhileASessionIsActive()
    {
        var core = Core();
        await core.AcceptAsync(Create());
        Assert.True(await core.NeedsFastPollAsync());
        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Idle, FinalText = "Done", MessageCount = 2, ObservedAt = clock.Now }, "msg_rscone", true);
        await core.ReconcileAsync();
        Assert.False(await core.NeedsFastPollAsync());
    }

    [Fact]
    public async Task AJournalThatCannotBeReadFailsClosed()
    {
        var directory = Path.Combine(Path.GetTempPath(), "runner-journal-" + Guid.NewGuid().ToString("N"));
        try
        {
            var file = new RunnerFileJournal(directory);
            Directory.CreateDirectory(directory);
            File.WriteAllText(file.FilePath, "not json");
            var core = new RunnerCore(adapter, file, transport, () => RunnerAccess.All);
            await Assert.ThrowsAnyAsync<Exception>(() => core.AcceptAsync(Create()));
            Assert.Equal("not json", File.ReadAllText(file.FilePath));
            Assert.Empty(adapter.Calls);
        }
        finally
        {
            Directory.Delete(directory, recursive: true);
        }
    }

    [Fact]
    public async Task TheFileJournalIsPrivateSurvivesARestartAndHasTheMacFormat()
    {
        var root = Path.Combine(Path.GetTempPath(), "runner-root-" + Guid.NewGuid().ToString("N"));
        try
        {
            var key = RunnerPartition.Key("https://console", "org_seyali", "mem_1", "win-1");
            Assert.NotEqual(key, RunnerPartition.Key("https://console", "org_seyali", "mem_2", "win-1"));
            var file = new RunnerFileJournal(Path.Combine(root, key));
            await new RunnerCore(adapter, file, transport, () => RunnerAccess.Created, () => clock.Now).AcceptAsync(Create());
            if (!OperatingSystem.IsWindows())
            {
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file.FilePath));
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(file.Directory));
            }
            var reloaded = new RunnerFileJournal(Path.Combine(root, key)).Load();
            Assert.Equal(RunnerPhase.Delivered, reloaded.Commands[0].Phase);
            var text = File.ReadAllText(file.FilePath);
            Assert.DoesNotContain("Bearer", text);
            // The Mac's encoding: sorted keys, enum raw values, absent optionals left out, no temporary files left.
            Assert.StartsWith("""{"commands":[{"command":{"commandId":"rsc_one","expiresAt":""", text);
            Assert.Contains("\"kind\":\"remote_session_create\"", text);
            Assert.Contains("\"phase\":\"delivered\"", text);
            Assert.DoesNotContain("\"retirement\"", text);
            Assert.EndsWith("\"requests\":[],\"version\":1}", text);
            Assert.Equal(["journal.json"], Directory.GetFiles(file.Directory).Select(Path.GetFileName));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task AJournalWrittenByTheMacAppLoads()
    {
        // The shape the Mac's Codable writes for a delivered command and an answered request.
        var mac = """
        {"commands":[{"command":{"commandId":"rsc_1","expiresAt":1797972011851,"kind":"remote_session_create","model":{"modelId":"qwen-coder","providerId":"lpr_seyali"},"prompt":"Draft","title":"Draft","workspaceId":"ws_1"},
          "completion":{"sessionId":"ses_rsc1","status":"delivered","workspaceId":"ws_1"},"completionAcknowledged":true,"creationReplayable":true,"intendedSessionId":"ses_rsc1",
          "lastMessageId":"msg_rsc1","lastObservedAt":1766400000001,"phase":"delivered","promptMessageId":"msg_rsc1","receipt":{"sessionId":"ses_rsc1","workspaceId":"ws_1"},
          "reportedProgress":{"error":null,"latestStep":null,"model":null,"observedAt":1766400000001,"pending":null,"status":"idle","waitingFor":null,"finalText":"Done","messageCount":2},
          "sendReplayable":true,"turn":{"baselineMessageCount":0,"messageId":"msg_rsc1","seenActive":true}}],
         "requests":[{"completion":{"outcome":{"action":"answer","result":{"alreadyAnswered":false,"requestId":"per_1"}},"status":"done"},"completionAcknowledged":true,"messageId":"per_1",
          "request":{"action":"answer","commandId":"rsc_1","engine":null,"expiresAt":1797972011851,"input":{"decision":"once","kind":"permission","requestId":"per_1"},"kind":"remote_session_request","requestId":"rsr_1","sessionId":"ses_rsc1","workspaceId":"ws_1"},
          "sendReplayable":true}],"version":1}
        """;
        var directory = Path.Combine(Path.GetTempPath(), "runner-mac-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(directory);
            var file = new RunnerFileJournal(directory);
            File.WriteAllText(file.FilePath, mac);
            var journal = file.Load();
            Assert.Equal("Done", journal.Commands[0].ReportedProgress?.FinalText);
            Assert.Equal(new RunnerTurn("msg_rsc1", 0, true), journal.Commands[0].Turn);
            Assert.Equal<RunnerRequestCompletion?>(new RunnerRequestCompletion.Done(new RunnerOutcome.Answer("per_1", false)), journal.Requests[0].Completion);
            file.Save(journal);
            Assert.Equal(journal, file.Load());
            await Task.CompletedTask;
        }
        finally
        {
            Directory.Delete(directory, recursive: true);
        }
    }

    [Fact]
    public async Task PruningKeepsUnfinishedWork()
    {
        var core = Core();
        for (var index = 0; index < 4; index++) await core.AcceptAsync(Create($"rsc_{index}", null, 1));
        clock.Now += 10;
        var journal = store.Journal;
        var commands = journal.Commands.ToList();
        commands[0] = commands[0] with { ReportedProgress = new RunnerProgress { Status = RunnerStatus.Idle, ObservedAt = 1 } };
        commands[1] = commands[1] with { ReportedProgress = new RunnerProgress { Status = RunnerStatus.Idle, ObservedAt = 1 } };
        commands[2] = commands[2] with { CompletionAcknowledged = false };
        store = new RunnerMemoryJournal(journal with { Commands = commands });
        var pruned = await Core().PruneAsync(0, 0);
        Assert.Equal(["rsc_2", "rsc_3"], pruned.Commands.Select(entry => entry.CommandId));
    }

    [Fact]
    public async Task AfterAResyncEveryHeldSessionIsReportedAgainAndOneTheConsoleForgotIsRetired()
    {
        access.Value = RunnerAccess.All;
        adapter.Observation = new RunnerObservation(new RunnerProgress { Status = RunnerStatus.Idle, MessageCount = 2, ObservedAt = 1 });
        var core = Core();
        await core.AcceptAsync(new RunnerCommand("rsc_one", RunnerCommandKind.Create, "Scan", "Scan the network", null, clock.Now + 600_000, "ws_docs"));
        await core.ReconcileAsync();
        var first = transport.Reports.Count;
        Assert.True(first > 0);
        await core.ReconcileAsync();
        Assert.Equal(first, transport.Reports.Count);

        await core.ResyncAsync();
        await core.ReconcileAsync();
        Assert.Equal(first + 1, transport.Reports.Count);

        await core.ResyncAsync();
        transport.Rejection = new RunnerReportRejection("command_not_found", null);
        await core.ReconcileAsync();
        Assert.Equal("command_not_found", store.Journal.Commands[0].Retirement);
        var reopened = await core.AcceptAsync(new RunnerCommand("rsc_two", RunnerCommandKind.Attach, "Scan", null, null, clock.Now + 600_000, "ws_docs", "ses_rscone"));
        Assert.Equal<RunnerCompletion>(new RunnerCompletion.Delivered(new RunnerReceipt("ses_rscone", "ws_docs")), reopened);
    }

    [Fact]
    public async Task ASlowEngineTimesOutAsUncertainAndNothingIsSentTwice()
    {
        var slow = new SlowAdapter();
        var core = new RunnerCore(slow, store, transport, () => RunnerAccess.Created, () => clock.Now, operationTimeout: 0.2, tailInterval: 0);
        await Assert.ThrowsAsync<RunnerFailure>(() => core.AcceptAsync(Create()));
        Assert.Equal(RunnerPhase.Prepared, store.Journal.Commands[0].Phase);
        Assert.Empty(transport.Completes);
        await Task.CompletedTask;
    }

    private sealed class SlowAdapter : IRunnerAdapter
    {
        public bool ReplayableCreation => true;
        public bool ReplayableSend => true;
        public async Task<RunnerReceipt> CreateAsync(RunnerCommand command, CancellationToken cancellationToken)
        {
            await Task.Delay(TimeSpan.FromSeconds(30), cancellationToken);
            return new RunnerReceipt("ses", "ws");
        }

        public Task<RunnerReceipt> AttachAsync(RunnerCommand command, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task<RunnerSendResult> SendAsync(RunnerReceipt receipt, string prompt, string messageId, RunnerModel? model, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task<RunnerReadResult> ReadAsync(RunnerReceipt receipt, RunnerReadInput input, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task<RunnerReadResult> ReadTailAsync(RunnerReceipt receipt, int limit, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task<RunnerStopResult> StopAsync(RunnerReceipt receipt, string messageId, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task<RunnerObservation> ObserveAsync(RunnerReceipt receipt, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task AnswerAsync(RunnerReceipt receipt, RunnerAnswer answer, CancellationToken cancellationToken) => throw new NotSupportedException();
    }
}
