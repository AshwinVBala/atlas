using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

/// <summary>
/// Cloud handoff against the console's recorded answers (<c>handoff-*.json</c>, shared with the Mac app): the file set
/// and its limits, checkpoints, deltas and uploads, quitting, the three-way apply and bringing a session back, plus the
/// Windows path rules.
/// </summary>
public sealed class HandoffTests
{
    private static string Sha(string text) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));

    private static HandoffChange Write(string path, string text, string? basis, int mode = 0b110_100_100) =>
        new(path, HandoffChangeAction.Write, HandoffKind.File, Sha(text), Encoding.UTF8.GetByteCount(text), mode,
            Base: basis is null ? null : new HandoffChange.BaseEntry(HandoffKind.File, Sha(basis), null));

    private static HandoffChange Delete(string path, string basis) => new(path, HandoffChangeAction.Delete, Base: new HandoffChange.BaseEntry(HandoffKind.File, Sha(basis), null));

    private static Func<string, byte[]> Blobs(params string[] texts)
    {
        var table = new Dictionary<string, byte[]>();
        foreach (var text in texts) table.TryAdd(Sha(text), Encoding.UTF8.GetBytes(text));
        return hash => table.TryGetValue(hash, out var data) ? data : throw HandoffFailure.Corrupt($"no blob {hash}");
    }

    private static HandoffCheckpointer Checkpointer(IHttpTransport transport, HandoffStore store, FakeHandoffEngine engine) =>
        new(HandoffFixtures.Client(transport), engine, store, null, () => 1_797_969_600_000);

    private static HandoffCheckpointInput Input(TemporaryFolder folder, HandoffSessionStatus status = HandoffSessionStatus.Running) =>
        new(HandoffFixtures.WorkspaceId, HandoffFixtures.SessionId, folder.Path, "launch", status, 1_797_969_541_000);

    private static FakeHandoffEngine Engine() => new(new Dictionary<string, byte[]> { [HandoffFixtures.SessionId] = Fixture.Data("handoff-session-export.json") });

    // The file set

    [Fact]
    public void OtherFoldersSkipTheDefaultIgnoresGitAndNeverFollowLinks()
    {
        using var folder = new TemporaryFolder();
        folder.Write("src/app.ts", "a");
        folder.Write("node_modules/left-pad/index.js", "b");
        folder.Write("lib/node_modules/x.js", "c");
        folder.Write("build/out.o", "d");
        folder.Write("docs/build", "a file named build stays");
        folder.Write(".DS_Store", "e");
        folder.Write("deep/.DS_Store", "e");
        folder.Write(".git/config", "f");
        folder.Write("vendor/.git/HEAD", "f");
        folder.Write("run.sh", "#!/bin/sh", 0b111_101_101);
        folder.Link("outside", "/etc");
        var scan = HandoffFileSet.Scan(folder.Path);
        Assert.False(scan.Git);
        Assert.Empty(scan.Ignores);
        Assert.Equal(["docs/build", "outside", "run.sh", "src/app.ts"], scan.Files.Select(file => file.Path));
        Assert.Equal("/etc", scan.Files.First(file => file.Path == "outside").LinkTarget);
        if (!OperatingSystem.IsWindows()) Assert.Equal(0b111_101_101, scan.Files.First(file => file.Path == "run.sh").Mode);
    }

    [Fact]
    public void GitFoldersListTrackedAndUntrackedFilesGitDoesNotIgnore()
    {
        var git = HandoffGit.Find();
        Assert.SkipWhen(git is null, "git is not installed");
        using var folder = new TemporaryFolder();
        git!.Run(["init", "-q"], folder.Path);
        folder.Write(".gitignore", "*.log\nsecret/\n");
        folder.Write("src/app.ts", "a");
        folder.Write("debug.log", "ignored");
        folder.Write("secret/key.pem", "ignored");
        folder.Write("node_modules/kept.js", "git does not ignore it, so it is kept");
        folder.Write(".git/info/exclude", "*.local\n# a comment\n");
        folder.Write("settings.local", "excluded");
        git.Run(["add", "src/app.ts"], folder.Path);
        File.Delete(folder.Full("src/app.ts"));
        folder.Write("src/new.ts", "b");
        var scan = HandoffFileSet.Scan(folder.Path, git: git);
        Assert.True(scan.Git);
        Assert.Equal([".gitignore", "node_modules/kept.js", "src/new.ts"], scan.Files.Select(file => file.Path));
        Assert.Contains("*.local", scan.Ignores);
        Assert.DoesNotContain("# a comment", scan.Ignores);
    }

    [Fact]
    public void WithoutGitAGitFolderIsWalkedWithTheDefaultIgnores()
    {
        using var folder = new TemporaryFolder();
        folder.Write(".git/HEAD", "ref: refs/heads/main\n");
        folder.Write("src/app.ts", "a");
        folder.Write("node_modules/x.js", "b");
        var scan = HandoffFileSet.Scan(folder.Path, git: new HandoffGit(Path.Combine(folder.Path, "no-such-git")));
        Assert.False(scan.Git);
        Assert.Equal(["src/app.ts"], scan.Files.Select(file => file.Path));
    }

    [Fact]
    public void FilesAreHashedExactlyAsTheyAreOnDiskLineEndingsIncluded()
    {
        using var folder = new TemporaryFolder();
        folder.Write("unix.txt", "one\ntwo\n");
        folder.Write("windows.txt", "one\r\ntwo\r\n");
        Assert.Equal(Sha("one\ntwo\n"), HandoffCheckpointer.HashFile(folder.Full("unix.txt")).Sha256);
        Assert.Equal(Sha("one\r\ntwo\r\n"), HandoffCheckpointer.HashFile(folder.Full("windows.txt")).Sha256);
        Assert.NotEqual(Sha("one\ntwo\n"), Sha("one\r\ntwo\r\n"));
    }

    [Fact]
    public void SizeCapsFailWithASentenceBeforeAnythingIsSent()
    {
        HandoffScannedFile[] files = [new("video.mov", null, 5_000_000, 420, 0), new("a.txt", null, 10, 420, 0)];
        var big = Assert.Throws<HandoffFailure>(() => HandoffFileSet.CheckLimits(files, 10, new HandoffLimits(4_000_000, 1_048_576, 10, 1_000)));
        Assert.Equal("A file is over the 1.0 MB limit for one file: video.mov. Ignore them in .gitignore or move them out of the folder.", big.Message);
        var folderCap = Assert.Throws<HandoffFailure>(() => HandoffFileSet.CheckLimits(files, 10, new HandoffLimits(4_000_000, 10_000_000, 10, 1_000)));
        Assert.StartsWith("This folder has 4.8 MB to save; the limit is 3.8 MB.", folderCap.Message);
        Assert.Throws<HandoffFailure>(() => HandoffFileSet.CheckLimits(files, 10, new HandoffLimits(40_000_000, 10_000_000, 1, 1_000)));
        Assert.Throws<HandoffFailure>(() => HandoffFileSet.CheckLimits(files, 2_000, new HandoffLimits(MaxSessionBytes: 1_000)));
        HandoffFileSet.CheckLimits(files, 10, new HandoffLimits());
    }

    [Fact]
    public void NamesTheConsoleWouldRefuseStopTheScan()
    {
        if (!OperatingSystem.IsWindows())
        {
            using var folder = new TemporaryFolder();
            folder.Write("back\\slash.txt", "x");
            var error = Assert.Throws<HandoffFailure>(() => HandoffFileSet.Scan(folder.Path));
            Assert.Contains("back\\slash.txt", error.Message);
        }
        Assert.False(HandoffFileSet.IsSafeRelativePath("../etc/passwd"));
        Assert.False(HandoffFileSet.IsSafeRelativePath("/etc/passwd"));
        Assert.False(HandoffFileSet.IsSafeRelativePath("a//b"));
        Assert.False(HandoffFileSet.IsSafeRelativePath("a/./b"));
        Assert.False(HandoffFileSet.IsSafeRelativePath(new string('x', 256)));
        Assert.False(HandoffFileSet.IsSafeRelativePath(@"src\app.ts"));
        Assert.True(HandoffFileSet.IsSafeRelativePath("src/app.ts"));
    }

    [Fact]
    public void WindowsNamesTheCloudMaySendAreRecognized()
    {
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("CON"));
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("docs/aux.txt"));
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("lpt1"));
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("Com9.log"));
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("notes."));
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("trailing /a.txt"));
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("what?.md"));
        Assert.NotNull(HandoffFileSet.WindowsNameProblem("a:b.txt"));
        Assert.Null(HandoffFileSet.WindowsNameProblem("console.log"));
        Assert.Null(HandoffFileSet.WindowsNameProblem("src/con-fig.ts"));
        Assert.Null(HandoffFileSet.WindowsNameProblem(".env"));
    }

    // Checkpoints

    [Fact]
    public async Task TheFirstCheckpointIsFullAndUploadsOnlyWhatTheConsoleLacks()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        var export = Fixture.Data("handoff-session-export.json");
        var begun = HandoffBeginAnswer.FromJson(Fixture.Json("handoff-begin.json"));
        var lacking = begun.Missing.Take(2).ToList();
        var transport = new FakeTransport();
        transport.Enqueue(HandoffFixtures.Begin(lacking), 201);
        transport.Enqueue(Fixture.Data("handoff-upload.json"), 201);
        transport.Enqueue(Fixture.Data("handoff-upload.json"), 201);
        transport.Enqueue(Fixture.Data("handoff-commit.json"));
        var store = new HandoffStore(null);
        var outcome = await Checkpointer(transport, store, Engine()).CheckpointAsync(Input(folder), HandoffFixtures.Settings());
        var sorted = lacking.Order(StringComparer.Ordinal).ToList();
        Assert.Equal(["POST /api/den/v1/handoff/checkpoints", $"PUT /api/den/v1/handoff/blobs/{sorted[0]}", $"PUT /api/den/v1/handoff/blobs/{sorted[1]}",
            $"POST /api/den/v1/handoff/checkpoints/{begun.CheckpointId}/commit"], transport.Calls);
        var body = transport.Recorded[0].BodyJson!;
        Assert.True(body.AsObject().ContainsKey("baseCheckpointId") && body["baseCheckpointId"] is null);
        Assert.False(body.Get("git").AsBool());
        Assert.Equal("running", body.Str("sessionStatus"));
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(export)), body.Get("session").Str("sha256"));
        var files = body.Get("files")!.AsArray();
        Assert.Equal(["current", "notes.md", "scripts/run.sh", "src/app.ts"], files.Select(file => file.Str("path")));
        JsonAssert.Same("""{"path":"current","kind":"symlink","target":"src/app.ts"}""", files[0]);
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(493, files[2].Get("mode").AsInt());
            Assert.Equal(begun.Missing.ToHashSet(), files.Select(file => file.Str("sha256")).OfType<string>().Append(Convert.ToHexStringLower(SHA256.HashData(export))).ToHashSet());
        }
        foreach (var request in transport.Recorded.Skip(1).Take(2))
        {
            Assert.Equal("application/octet-stream", request.Header("Content-Type"));
            Assert.Equal(request.Url.AbsolutePath.Split('/')[^1], Convert.ToHexStringLower(SHA256.HashData(request.Body!)));
        }
        var saved = Assert.IsType<HandoffCheckpointOutcome.Saved>(outcome);
        Assert.Equal(2, saved.Uploaded);
        Assert.Equal(begun.CheckpointId, saved.Committed.CheckpointId);
        Assert.Equal(4, store.CommittedFor(HandoffFixtures.WorkspaceId, HandoffFixtures.SessionId)?.Entries.Count);
    }

    [Fact]
    public async Task LaterCheckpointsSendADeltaAndNothingWhenNothingChanged()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        var store = new HandoffStore(null);
        var transport = new FakeTransport();
        transport.Enqueue(HandoffFixtures.Begin([]), 201);
        transport.Enqueue(Fixture.Data("handoff-commit.json"));
        var saver = Checkpointer(transport, store, Engine());
        await saver.CheckpointAsync(Input(folder), HandoffFixtures.Settings());
        Assert.IsType<HandoffCheckpointOutcome.Unchanged>(await saver.CheckpointAsync(Input(folder), HandoffFixtures.Settings()));
        Assert.Equal(2, transport.Recorded.Count);

        folder.Write("src/app.ts", "export const version = 3\n");
        File.Delete(folder.Full("notes.md"));
        transport.Enqueue(HandoffFixtures.Begin([]), 201);
        transport.Enqueue(Fixture.Data("handoff-commit.json"));
        await saver.CheckpointAsync(Input(folder), HandoffFixtures.Settings());
        var delta = transport.Recorded[2].BodyJson!;
        Assert.Equal(HandoffCommitAnswer.FromJson(Fixture.Json("handoff-commit.json")).CheckpointId, delta.Str("baseCheckpointId"));
        Assert.Equal(["src/app.ts"], delta.Get("files")!.AsArray().Select(file => file.Str("path")));
        JsonAssert.Same("""["notes.md"]""", delta.Get("deleted"));
    }

    [Fact]
    public async Task UnchangedFilesAreNotHashedAgain()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        var store = new HandoffStore(null);
        var transport = new FakeTransport();
        for (var index = 0; index < 2; index++)
        {
            transport.Enqueue(HandoffFixtures.Begin([]), 201);
            transport.Enqueue(Fixture.Data("handoff-commit.json"));
        }
        var saver = Checkpointer(transport, store, Engine());
        await saver.CheckpointAsync(Input(folder), HandoffFixtures.Settings());
        var cached = store.Hashes(folder.Path);
        Assert.Equal(3, cached.Count);
        cached["notes.md"] = cached["notes.md"] with { Sha256 = new string('0', 64) };
        store.SaveHashes(cached, folder.Path);
        folder.Write("src/app.ts", "export const version = 4\n");
        await saver.CheckpointAsync(Input(folder), HandoffFixtures.Settings());
        var delta = transport.Recorded.Last(request => request.Url.AbsolutePath.EndsWith("/checkpoints", StringComparison.Ordinal)).BodyJson!;
        var paths = delta.Get("files")!.AsArray().Select(file => file.Str("path")).ToList();
        Assert.Contains("notes.md", paths);
        Assert.Contains("src/app.ts", paths);
    }

    [Fact]
    public async Task ABaseTheConsoleNoLongerHasFallsBackToAFullManifest()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        var store = new HandoffStore(null);
        store.SetCommitted(new HandoffStore.Committed("hof_old", "chk_old", "x", 1, 1, 1, false, [], []), HandoffFixtures.WorkspaceId, HandoffFixtures.SessionId);
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("handoff-error-base-mismatch.json"), 409);
        transport.Enqueue(HandoffFixtures.Begin([]), 201);
        transport.Enqueue(Fixture.Data("handoff-error-blobs-missing.json"), 409);
        for (var index = 0; index < 4; index++) transport.Enqueue(Fixture.Data("handoff-upload.json"), 201);
        transport.Enqueue(Fixture.Data("handoff-commit.json"));
        await Checkpointer(transport, store, Engine()).CheckpointAsync(Input(folder), HandoffFixtures.Settings());
        var requests = transport.Recorded;
        Assert.Equal("chk_old", requests[0].BodyJson.Str("baseCheckpointId"));
        Assert.Null(requests[1].BodyJson.Get("baseCheckpointId"));
        Assert.Equal(4, requests[1].BodyJson.Get("files")!.AsArray().Count);
        Assert.Equal(4, requests.Count(request => request.Method == "PUT"));
        Assert.EndsWith("/commit", requests[^1].Url.AbsolutePath);
    }

    [Fact]
    public async Task QuittingSavesALastCheckpointThenAsksTheConsoleToMoveNow()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("handoff-begin.json"), 201);
        for (var index = 0; index < 4; index++) transport.Enqueue(Fixture.Data("handoff-upload.json"), 201);
        transport.Enqueue(Fixture.Data("handoff-commit.json"));
        transport.Enqueue(Fixture.Data("handoff-leave.json"));
        var console = HandoffFixtures.Client(transport);
        var saver = new HandoffCheckpointer(console, Engine(), new HandoffStore(null), null);
        var result = await HandoffQuit.LeaveAsync([Input(folder)], saver, console, HandoffFixtures.Settings(), TimeSpan.FromSeconds(8));
        Assert.False(result.TimedOut);
        Assert.Equal([HandoffFixtures.SessionId], result.Saved);
        Assert.Equal([HandoffFixtures.SessionId], result.Moving);
        var leave = transport.Recorded[^1];
        Assert.Equal("/api/den/v1/handoff/leave", leave.Url.AbsolutePath);
        JsonAssert.Same($$"""{"sessions":[{"workspaceId":"{{HandoffFixtures.WorkspaceId}}","sessionId":"{{HandoffFixtures.SessionId}}","lastStepAt":1797969541000}]}""", leave.BodyJson);
    }

    [Fact]
    public async Task QuittingNeverWaitsPastItsDeadline()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        var console = new HandoffConsole(HandoffFixtures.Console, new HandoffFixedToken("t"), new HangingTransport());
        var saver = new HandoffCheckpointer(console, Engine(), new HandoffStore(null), null);
        var started = DateTimeOffset.UtcNow;
        var result = await HandoffQuit.LeaveAsync([Input(folder)], saver, console, HandoffFixtures.Settings(), TimeSpan.FromSeconds(1.5));
        Assert.True(DateTimeOffset.UtcNow - started < TimeSpan.FromSeconds(3));
        Assert.True(result.TimedOut);
        Assert.Null(result.Answer);
    }

    private sealed class HangingTransport : IHttpTransport
    {
        public async Task<HttpReply> SendAsync(HttpRequest request, CancellationToken cancellationToken = default)
        {
            await Task.Delay(TimeSpan.FromSeconds(30), cancellationToken);
            throw SeyaliException.InvalidResponse("late");
        }
    }

    // The console

    [Fact]
    public void SettingsAndRecordedAnswersDecode()
    {
        var off = HandoffSettings.FromJson(Fixture.Json("handoff-settings-off.json"));
        Assert.True(off.OrganizationEnabled);
        Assert.False(off.ComputerEnabled);
        Assert.False(off.SavesCheckpoints);
        var on = HandoffFixtures.Settings();
        Assert.True(on.SavesCheckpoints);
        Assert.Equal(104_857_600, on.Limits.MaxFileBytes);
        Assert.Equal(100_000, on.Limits.MaxFiles);
        Assert.Equal(120_000, on.OfflineMoveMs);
        Assert.Equal(HandoffFileSet.DefaultIgnores, on.DefaultIgnores);

        Assert.Equal("local", Fixture.Json("handoff-status.json").Get("handoff").Str("state"));
        Assert.Equal(4, HandoffBeginAnswer.FromJson(Fixture.Json("handoff-begin.json")).Missing.Count);
        var committed = HandoffCommitAnswer.FromJson(Fixture.Json("handoff-commit.json"));
        Assert.Equal(HandoffState.Checkpointed, committed.Handoff.State);
        Assert.Equal(4, committed.Handoff.Checkpoint?.Files);
        var leave = HandoffLeaveAnswer.FromJson(Fixture.Json("handoff-leave.json"));
        Assert.Equal([true, false], leave.Items.Select(item => item.Moving));
        Assert.Equal("no_checkpoint", leave.Items[1].Reason?.Code);
        Assert.Null(leave.Items[1].Handoff);
        var returns = HandoffRecord.ListFromJson(Fixture.Json("handoff-returns.json"));
        Assert.Equal(HandoffState.Returning, returns[0].State);
        Assert.True(returns[0].State.InCloud());
        Assert.True(returns[0].ReturnReady);
        Assert.NotNull(returns[0].PackagePath);
        var package = HandoffReturnPackage.FromJson(Fixture.Json("handoff-return.json"));
        Assert.True(package.Resume);
        Assert.Equal(["README.md", "notes.md", "out.txt", "src/app.ts"], package.Changes.Select(change => change.Path));
        Assert.Equal(HandoffChangeAction.Delete, package.Changes[1].Action);
        Assert.Null(package.Changes[0].Base);
        Assert.Equal(HandoffKind.File, package.Changes[3].Base?.Kind);
        Assert.Equal(HandoffState.Returned, HandoffRecord.FromJson(Fixture.Json("handoff-ack.json").Get("handoff"))?.State);
    }

    [Fact]
    public async Task RequestsCarryTheRunnerTokenAndExactPaths()
    {
        var transport = new FakeTransport();
        foreach (var name in new[] { "settings", "status", "returns", "ack", "discard" }) transport.Enqueue(Fixture.Data($"handoff-{name}.json"));
        var console = HandoffFixtures.Client(transport);
        await console.SetEnabledAsync(true);
        Assert.Equal(HandoffState.Local, (await console.ReportAsync(new HandoffStatusReport("ws_1", "ses_1", "launch", HandoffSessionStatus.Running, null)))?.State);
        await console.ReturnsAsync(50_000);
        await console.AcknowledgeAsync("hof_1", 2);
        Assert.False(await console.DiscardAsync("ws_1", "ses_1"));
        Assert.Equal(["PUT /api/den/v1/handoff/settings", "PUT /api/den/v1/handoff/status", "GET /api/den/v1/handoff/returns",
            "POST /api/den/v1/handoff/sessions/hof_1/ack", "POST /api/den/v1/handoff/discard"], transport.Calls);
        Assert.All(transport.Recorded, request => Assert.Equal("Bearer runner-token", request.Header("Authorization")));
        Assert.True(transport.Recorded[1].BodyJson!.AsObject().ContainsKey("lastStepAt") && transport.Recorded[1].BodyJson!["lastStepAt"] is null);
        Assert.Equal("?waitMs=20000", transport.Recorded[2].Url.Query);
        JsonAssert.Same("""{"applied":true,"conflicts":2}""", transport.Recorded[3].BodyJson);
    }

    [Fact]
    public async Task ErrorsKeepTheConsoleCodeMessageAndDetails()
    {
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("handoff-error-file-too-large.json"), 413);
        var request = new HandoffBeginRequest("ws", "ses", "f", HandoffSessionStatus.Running, 1, null, false, [], new HandoffBlobRef(new string('a', 64), 2), [], []);
        var error = await Assert.ThrowsAsync<RunnerHttpException>(() => HandoffFixtures.Client(transport).BeginAsync(request));
        Assert.Equal("file_too_large", error.Code);
        Assert.Contains("video.mov", error.Message);
        Assert.Equal("video.mov", error.Details.Get("files")!.AsArray()[0].Str("path"));
    }

    private sealed class RotatingTokens : IHandoffTokenSource
    {
        public List<string> Issued { get; } = ["old", "new"];
        public List<string> Rejected { get; } = [];
        public Task<string> RunnerTokenAsync() => Task.FromResult(Issued.FirstOrDefault() ?? "none");

        public void TokenRejected(string token)
        {
            Rejected.Add(token);
            Issued.RemoveAt(0);
        }
    }

    [Fact]
    public async Task A401MintsANewTokenOnceAndPlainHttpIsRefusedOffThisPc()
    {
        var tokens = new RotatingTokens();
        var transport = new FakeTransport();
        transport.Enqueue("""{"error":"invalid_token","message":"expired"}""", 401);
        transport.Enqueue(Fixture.Data("handoff-settings.json"));
        await new HandoffConsole(HandoffFixtures.Console, tokens, transport).SettingsAsync();
        Assert.Equal(["old"], tokens.Rejected);
        Assert.Equal("Bearer new", transport.Recorded[^1].Header("Authorization"));
        Assert.Throws<SeyaliException>(() => new HandoffConsole(new Uri("http://console.example.org"), new HandoffFixedToken("t")));
        _ = new HandoffConsole(new Uri("http://127.0.0.1:8799"), new HandoffFixedToken("t"));
    }

    [Fact]
    public async Task DownloadsAreCheckedAgainstTheirHash()
    {
        var (hash, data) = HandoffFixtures.Blobs().First();
        var transport = new FakeTransport();
        transport.Enqueue(data, headers: new Dictionary<string, string> { ["Content-Type"] = "application/octet-stream" });
        transport.Enqueue(Encoding.UTF8.GetBytes("tampered"));
        var console = HandoffFixtures.Client(transport);
        Assert.Equal(data, await console.DownloadAsync(hash));
        Assert.Equal("application/octet-stream", transport.Recorded[0].Header("Accept"));
        var error = await Assert.ThrowsAsync<HandoffFailure>(() => console.DownloadAsync(hash));
        Assert.Equal(HandoffFailureKind.Corrupt, error.Kind);
    }

    [Fact]
    public void ThePhoneSeesTheCloudButCannotStartTasksThere()
    {
        var list = ControllerSessionList.FromJson(Fixture.Json("handoff-phone-sessions.json"));
        var cloud = list.Computers.First(computer => computer.Label == "Cloud");
        Assert.True(cloud.IsCloud);
        Assert.Null(cloud.Platform);
        Assert.Equal(ControllerPlatform.Cloud, cloud.PlatformKind);
        Assert.True(cloud.Online);
        Assert.False(cloud.TakesTasks);
        var mac = list.Computers.First(computer => !computer.IsCloud);
        Assert.Equal("computer", mac.Kind);
        Assert.Equal(ControllerPlatform.Mac, mac.PlatformKind);
        Assert.Equal(cloud.ComputerId, list.Sessions[0].ComputerId);
    }

    [Fact]
    public void TheSessionExportIsSerializedTheMacWay()
    {
        var bytes = HandoffExport.Serialize(JsonNode.Parse("""{"messages":[],"info":{"id":"ses_1","location":{"directory":"C:\\Users\\dev\\a/b"},"title":"Café"}}""")!);
        Assert.Equal("""{"info":{"id":"ses_1","location":{"directory":"C:\\Users\\dev\\a/b"},"title":"Café"},"messages":[]}""", Encoding.UTF8.GetString(bytes));
        Assert.Equal(("ses_1", true), HandoffExport.Info(bytes));
        Assert.Equal(("ses_2", false), HandoffExport.Info(Encoding.UTF8.GetBytes("""{"info":{"id":"ses_2","parentID":"ses_1"}}""")));
    }

    // Three-way apply

    [Fact]
    public void UntouchedFilesTakeTheCloudsChangeAndBothChangedKeepsThePcsVersion()
    {
        using var folder = new TemporaryFolder();
        folder.Write("src/app.ts", "v1");
        folder.Write("README.md", "pc readme");
        folder.Write("Makefile", "pc make");
        folder.Write("same.txt", "cloud and pc agree");
        var result = new HandoffApplier(folder.Path).Apply([
            Write("src/app.ts", "v2", "v1"), Write("new/deep/out.txt", "hi", null), Write("README.md", "cloud readme", "original readme"),
            Write("Makefile", "cloud make", "original make"), Write("same.txt", "cloud and pc agree", "old"), Write("scripts/run.sh", "#!/bin/sh", null, 0b111_101_101),
        ], Blobs("v2", "hi", "cloud readme", "cloud make", "cloud and pc agree", "#!/bin/sh"));
        Assert.Equal("v2", folder.Read("src/app.ts"));
        Assert.Equal("hi", folder.Read("new/deep/out.txt"));
        Assert.Equal("pc readme", folder.Read("README.md"));
        Assert.Equal("cloud readme", folder.Read("README.cloud.md"));
        Assert.Equal("cloud make", folder.Read("Makefile.cloud"));
        if (!OperatingSystem.IsWindows()) Assert.Equal(0b111_101_101, folder.Mode("scripts/run.sh"));
        Assert.Equal(new HashSet<string> { "src/app.ts", "new/deep/out.txt", "scripts/run.sh" }, result.Applied.ToHashSet());
        Assert.Equal(["same.txt"], result.Unchanged);
        Assert.Equal([new HandoffConflict("README.md", "README.cloud.md"), new HandoffConflict("Makefile", "Makefile.cloud")], result.Conflicts);
        Assert.Empty(Directory.EnumerateFiles(folder.Path, "*.tmp", SearchOption.AllDirectories));
    }

    [Fact]
    public void CloudCopiesAreNumberedAroundTakenNamesAndReusedOnRetry()
    {
        using var folder = new TemporaryFolder();
        folder.Write("app.ts", "pc");
        folder.Write("app.cloud.ts", "someone else's file");
        HandoffChange[] change = [Write("app.ts", "cloud", "base")];
        var applier = new HandoffApplier(folder.Path);
        Assert.Equal([new HandoffConflict("app.ts", "app.cloud-2.ts")], applier.Apply(change, Blobs("cloud")).Conflicts);
        Assert.Equal("someone else's file", folder.Read("app.cloud.ts"));
        Assert.Equal("cloud", folder.Read("app.cloud-2.ts"));
        Assert.Equal([new HandoffConflict("app.ts", "app.cloud-2.ts")], applier.Apply(change, Blobs("cloud")).Conflicts);
        Assert.False(folder.Exists("app.cloud-3.ts"));
        Assert.Equal("src/app.cloud.ts", HandoffApplier.CloudName("src/app.ts"));
        Assert.Equal("Makefile.cloud", HandoffApplier.CloudName("Makefile"));
        Assert.Equal(".env.cloud", HandoffApplier.CloudName(".env"));
        Assert.Equal("a.tar.cloud-3.gz", HandoffApplier.CloudName("a.tar.gz", 3));
    }

    [Fact]
    public void DeletesHappenOnlyWhenThePcsFileStillMatchesTheCheckpoint()
    {
        using var folder = new TemporaryFolder();
        folder.Write("old.txt", "base");
        folder.Write("edited.txt", "the PC edited it");
        var result = new HandoffApplier(folder.Path).Apply([Delete("old.txt", "base"), Delete("edited.txt", "base"), Delete("gone.txt", "base")], Blobs());
        Assert.False(folder.Exists("old.txt"));
        Assert.Equal("the PC edited it", folder.Read("edited.txt"));
        Assert.Equal(["old.txt"], result.Applied);
        Assert.Equal(["gone.txt"], result.Unchanged);
        Assert.Equal([new HandoffConflict("edited.txt", null)], result.Conflicts);
    }

    [Fact]
    public void PathsAndLinksOutsideTheFolderAreRefusedBeforeAnythingChanges()
    {
        using var folder = new TemporaryFolder();
        using var outside = new TemporaryFolder();
        folder.Write("a.txt", "base");
        var applier = new HandoffApplier(folder.Path);
        foreach (var path in new[] { "../escape.txt", "/etc/passwd", "a/../../b", "a//b", @"a\..\..\b" })
        {
            var error = Assert.Throws<HandoffFailure>(() => applier.Apply([Write("a.txt", "new", "base"), Write(path, "x", null)], Blobs("new", "x")));
            Assert.Equal(HandoffFailureKind.UnsafePath, error.Kind);
        }
        Assert.Equal("base", folder.Read("a.txt"));
        Assert.Throws<HandoffFailure>(() => applier.Apply([new HandoffChange("docs/link", HandoffChangeAction.Write, HandoffKind.Symlink, Size: 0, Mode: 511, Target: "../../etc")], Blobs()));
        Assert.Throws<HandoffFailure>(() => applier.Apply([new HandoffChange("docs/link", HandoffChangeAction.Write, HandoffKind.Symlink, Size: 0, Mode: 511, Target: @"C:\Windows")], Blobs()));
        if (OperatingSystem.IsWindows()) return;
        applier.Apply([new HandoffChange("docs/link", HandoffChangeAction.Write, HandoffKind.Symlink, Size: 0, Mode: 511, Target: "../a.txt")], Blobs());
        Assert.Equal("../a.txt", new FileInfo(folder.Full("docs/link")).LinkTarget);

        folder.Link("escape", outside.Path);
        var through = applier.Apply([Write("escape/planted.txt", "x", null)], Blobs("x"));
        Assert.False(outside.Exists("planted.txt"));
        Assert.Equal([new HandoffConflict("escape/planted.txt", null)], through.Conflicts);
    }

    [Fact]
    public void AModeChangeAloneIsApplied()
    {
        if (OperatingSystem.IsWindows()) return;
        using var folder = new TemporaryFolder();
        folder.Write("run.sh", "echo");
        var result = new HandoffApplier(folder.Path).Apply([Write("run.sh", "echo", "echo", 0b111_101_101)], Blobs("echo"));
        Assert.Equal(0b111_101_101, folder.Mode("run.sh"));
        Assert.Equal(["run.sh"], result.Unchanged);
    }

    [Fact]
    public void OnWindowsNamesItCannotHoldAreReportedNotWritten()
    {
        using var folder = new TemporaryFolder();
        var result = new HandoffApplier(folder.Path, PathStyle.Windows).Apply([Write("ok.txt", "fine", null), Write("docs/aux.txt", "x", null), Write("notes.", "y", null)],
            Blobs("fine", "x", "y"));
        Assert.Equal(["ok.txt"], result.Applied);
        Assert.Equal(["docs/aux.txt", "notes."], result.Conflicts.Select(conflict => conflict.Path));
        Assert.All(result.Conflicts, conflict => Assert.Null(conflict.CloudCopy));
        Assert.All(result.Conflicts, conflict => Assert.Contains("Windows", conflict.Reason));
        Assert.False(folder.Exists("docs/aux.txt"));
    }

    [Fact]
    public void TwoCloudPathsThatDifferOnlyInCaseMeetTheSameFileOnWindows()
    {
        Assert.SkipUnless(OperatingSystem.IsWindows(), "Needs a file system that ignores letter case");
        using var folder = new TemporaryFolder();
        var result = new HandoffApplier(folder.Path).Apply([Write("README.md", "upper", null), Write("readme.md", "lower", null)], Blobs("upper", "lower"));
        Assert.Equal(["README.md"], result.Applied);
        Assert.Equal("readme.md", result.Conflicts.Single().Path);
        Assert.NotNull(result.Conflicts.Single().CloudCopy);
        Assert.Equal("upper", folder.Read("README.md"));
    }

    [Fact]
    public void CrlfFilesAreWrittenByteForByte()
    {
        using var folder = new TemporaryFolder();
        folder.Write("notes.txt", "one\r\ntwo\r\n");
        new HandoffApplier(folder.Path).Apply([Write("notes.txt", "one\r\ntwo\r\nthree\r\n", "one\r\ntwo\r\n")], Blobs("one\r\ntwo\r\nthree\r\n"));
        Assert.Equal(Encoding.UTF8.GetBytes("one\r\ntwo\r\nthree\r\n"), File.ReadAllBytes(folder.Full("notes.txt")));
    }

    // Bringing a session back

    [Fact]
    public async Task TheRecordedPackageIsAppliedTheSessionReplacedResumedAndAcknowledged()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        folder.Write("README.md", "The PC wrote its own readme\n");
        var package = HandoffReturnPackage.FromJson(Fixture.Json("handoff-return.json"));
        var blobs = HandoffFixtures.Blobs();
        var pcExport = Fixture.Data("handoff-session-export.json");
        var engine = new FakeHandoffEngine(new Dictionary<string, byte[]> { [HandoffFixtures.SessionId] = pcExport });
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("handoff-return.json"));
        var writes = package.Changes.Where(change => change.Action == HandoffChangeAction.Write).Select(change => change.Sha256!).Distinct().Order(StringComparer.Ordinal).ToList();
        foreach (var hash in writes.Append(package.Session.Sha256)) transport.Enqueue(blobs[hash]);
        transport.Enqueue(Fixture.Data("handoff-ack.json"));
        var store = new HandoffStore(null);
        store.SetCommitted(new HandoffStore.Committed(package.HandoffId, "chk", "x", 1, 1, 1, false, [], []), package.WorkspaceId, package.SessionId);
        using var scratch = new TemporaryFolder();
        var outcome = await new HandoffReturner(HandoffFixtures.Client(transport), engine, store, scratch.Path).BringBackAsync(package.HandoffId, folder.Path);

        Assert.Equal("hi\n", folder.Read("out.txt"));
        Assert.Equal("export const version = 2\n", folder.Read("src/app.ts"));
        Assert.False(folder.Exists("notes.md"));
        Assert.Equal("The PC wrote its own readme\n", folder.Read("README.md"));
        Assert.Equal("Cloud readme\n", folder.Read("README.cloud.md"));
        Assert.Equal(3, outcome.Changed);
        Assert.Equal([new HandoffConflict("README.md", "README.cloud.md")], outcome.Conflicts);
        Assert.True(outcome.Resumed);
        Assert.Equal([$"export {package.SessionId}", $"delete {package.SessionId}", "import", $"prompt {package.SessionId}"], engine.Calls);
        Assert.Equal(folder.Path, engine.Imported[0].Directory);
        Assert.Equal(blobs[package.Session.Sha256], engine.Session(package.SessionId));
        Assert.Equal(pcExport, store.KeptExports.Values.First());
        var prompt = engine.Prompts[0];
        Assert.StartsWith("Continue where you left off.", prompt.Text);
        Assert.EndsWith(" Files both changed: README.cloud.md.", prompt.Text);
        var ack = transport.Recorded[^1];
        Assert.Equal($"/api/den/v1/handoff/sessions/{package.HandoffId}/ack", ack.Url.AbsolutePath);
        JsonAssert.Same("""{"applied":true,"conflicts":1}""", ack.BodyJson);
        Assert.Null(store.CommittedFor(package.WorkspaceId, package.SessionId));
        Assert.Equal(new HandoffStore.ReturnProgress(), store.Progress(package.HandoffId));
    }

    [Fact]
    public async Task AFailureMidwayKeepsThePcsWorkAcknowledgesNothingAndARetryGoesOn()
    {
        using var folder = HandoffFixtures.CheckpointFolder();
        var package = HandoffReturnPackage.FromJson(Fixture.Json("handoff-return.json"));
        var blobs = HandoffFixtures.Blobs();
        var pcExport = Fixture.Data("handoff-session-export.json");
        var engine = new FakeHandoffEngine(new Dictionary<string, byte[]> { [HandoffFixtures.SessionId] = pcExport }) { FailImports = 1 };
        var transport = new FakeTransport();
        transport.Enqueue(Fixture.Data("handoff-return.json"));
        var writes = package.Changes.Where(change => change.Action == HandoffChangeAction.Write).Select(change => change.Sha256!).Distinct().Order(StringComparer.Ordinal).ToList();
        foreach (var hash in writes.Append(package.Session.Sha256)) transport.Enqueue(blobs[hash]);
        var store = new HandoffStore(null);
        using var scratch = new TemporaryFolder();
        var returner = new HandoffReturner(HandoffFixtures.Client(transport), engine, store, scratch.Path);
        var error = await Assert.ThrowsAsync<HandoffFailure>(() => returner.BringBackAsync(package.HandoffId, folder.Path));
        Assert.Contains("This PC's copy was kept.", error.Message);
        Assert.Equal(pcExport, engine.Session(package.SessionId));
        Assert.DoesNotContain(transport.Recorded, request => request.Url.AbsolutePath.EndsWith("/ack", StringComparison.Ordinal));
        Assert.True(store.Progress(package.HandoffId).FilesApplied);
        Assert.Equal("hi\n", folder.Read("out.txt"));

        transport.Enqueue(Fixture.Data("handoff-return.json"));
        transport.Enqueue(Fixture.Data("handoff-ack.json"));
        var outcome = await returner.BringBackAsync(package.HandoffId, folder.Path);
        Assert.Equal(4, outcome.Changed);
        Assert.Equal(blobs[package.Session.Sha256], engine.Session(package.SessionId));
        Assert.Single(engine.Prompts);
        Assert.Equal(writes.Count + 1, transport.Recorded.Count(request => request.Url.AbsolutePath.Contains("/blobs/", StringComparison.Ordinal)));
    }

    [Fact]
    public void TheStoreKeepsHashesCommitsAndProgressOnDisk()
    {
        using var root = new TemporaryFolder();
        var store = new HandoffStore(root.Path);
        store.SaveHashes(new Dictionary<string, HandoffStore.CachedHash> { ["a.txt"] = new(3, 99, 0, 420, Sha("abc")) }, @"C:\Users\dev\docs");
        store.SetCommitted(new HandoffStore.Committed("hof", "chk", "sha", 1, 2, 3, true, ["*.local"], [new HandoffEntry.File("a.txt", Sha("abc"), 3, 420), new HandoffEntry.Symlink("l", "a.txt")]), "ws", "ses");
        store.SetProgress(new HandoffStore.ReturnProgress { FilesApplied = true, Conflicts = [new HandoffConflict("a", "a.cloud")], Changed = 2 }, "hof");
        var reloaded = new HandoffStore(root.Path);
        Assert.Equal(Sha("abc"), reloaded.Hashes(@"C:\Users\dev\docs")["a.txt"].Sha256);
        Assert.Equal(store.CommittedFor("ws", "ses"), reloaded.CommittedFor("ws", "ses"));
        Assert.Equal(store.Progress("hof"), reloaded.Progress("hof"));
        var kept = reloaded.KeepExport([1, 2, 3], "ses_1");
        Assert.True(File.Exists(kept));
    }
}
