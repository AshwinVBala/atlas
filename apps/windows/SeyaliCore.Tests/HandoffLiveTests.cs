using System.Text;
using SeyaliCore.Console;
using SeyaliCore.Engine;
using SeyaliCore.Handoff;
using SeyaliCore.Http;
using SeyaliCore.Remote;

namespace SeyaliCore.Tests;

/// <summary>
/// Cloud handoff end to end: a real console with its cloud engine, a real "PC" engine and a scripted model, started by
/// <c>apps/windows/Scripts/handoff-live.mts</c>, whose printed variables (<c>SEYALI_TEST_HANDOFF=1</c> and the console and
/// engine ones) this test reads. Skipped otherwise. A task starts on the PC, is saved after its first step, moves on
/// quit, changes files in the cloud while the phone follows it, and comes back: files applied with one conflict, the
/// session replaced and continued, the cloud copy deleted. Ported from the Mac app's <c>HandoffLiveTests</c>.
/// </summary>
public sealed class HandoffLiveTests
{
    private static string? Variable(string name) => Environment.GetEnvironmentVariable(name) is { Length: > 0 } value ? value : null;

    private static async Task<T> Eventually<T>(string what, Func<Task<T?>> probe, int seconds = 60)
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < deadline)
        {
            var value = await probe();
            if (value is not null && !EqualityComparer<T>.Default.Equals(value, default)) return value;
            await Task.Delay(300);
        }
        Assert.Fail($"Timed out waiting for {what}");
        throw new InvalidOperationException();
    }

    private static async Task<string> MintAsync(Uri console, string key, string runnerId) =>
        (await new RunnerConsole(console).MintAsync(key, new RunnerRegistration(runnerId, "1.0.0"))).Token;

    [Fact]
    public async Task ATaskMovesOnQuitContinuesInTheCloudAndComesBack()
    {
        Assert.SkipUnless(Variable("SEYALI_TEST_HANDOFF") == "1", "Run apps/windows/Scripts/handoff-live.mts and set the variables it prints");
        var console = new Uri(Variable("SEYALI_TEST_CONSOLE_URL")!);
        var key = Variable("SEYALI_TEST_CONSOLE_KEY")!;
        var engine = new EngineClient(new Uri(Variable("SEYALI_TEST_ENGINE_URL")!), Variable("SEYALI_TEST_ENGINE_PASSWORD")!);
        var directory = Variable("SEYALI_TEST_DIRECTORY")!;
        var folder = WorkspacePath.Normalize(Path.Combine(directory, "launch-" + Guid.NewGuid().ToString("N")[..6]));
        Directory.CreateDirectory(Path.Combine(folder, "src"));
        File.WriteAllText(Path.Combine(folder, "src", "app.ts"), "export const version = 1\n");
        File.WriteAllText(Path.Combine(folder, "README.md"), "readme\n");
        var workspaceId = RunnerWorkspaceId.Make(folder);
        var runnerId = RunnerRegistration.NewRunnerId();
        var store = new HandoffStore(Path.Combine(directory, "store-" + runnerId));
        var phone = new ControllerClient(console, key, new HttpClientTransport(new HttpClient()));

        // The PC: handoff on, a task that finishes one step and is in the middle of the next.
        var pcConsole = new HandoffConsole(console, new HandoffFixedToken(await MintAsync(console, key, runnerId)));
        var settings = await pcConsole.SetEnabledAsync(true);
        Assert.True(settings.SavesCheckpoints);
        var model = await Eventually("the engine's models", async () => (await engine.ModelsAsync(folder)).FirstOrDefault(item => item.ProviderID == ModelCatalog.EngineProviderID));
        var session = await engine.CreateSessionAsync(folder, "Update the files", model.Ref);
        await engine.PromptAsync(session.Id, "Update the files");
        var stepAt = await Eventually("the PC's first step", async () =>
        {
            var export = Json.Parse(await engine.ExportSessionAsync(session.Id));
            var done = (export.Get("messages") as System.Text.Json.Nodes.JsonArray ?? []).Any(message => message.Str("type") == "assistant" && message.Get("time").Get("completed") is not null);
            return done && File.Exists(Path.Combine(folder, "step1.txt")) ? (long?)DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() : null;
        });
        Assert.True(await engine.IsRunningAsync(session.Id), "the PC is in the middle of its second step");
        var input = new HandoffCheckpointInput(workspaceId, session.Id, folder, "launch", HandoffSessionStatus.Running, stepAt!.Value);
        var status = await pcConsole.ReportAsync(new HandoffStatusReport(workspaceId, session.Id, "launch", HandoffSessionStatus.Running, stepAt));
        Assert.Equal(HandoffState.Local, status?.State);
        var checkpointer = new HandoffCheckpointer(pcConsole, engine, store, HandoffGit.Find());
        var first = Assert.IsType<HandoffCheckpointOutcome.Saved>(await checkpointer.CheckpointAsync(input, settings));
        Assert.Equal(4, first.Uploaded);
        Assert.Equal(new HashSet<string> { "README.md", "src/app.ts", "step1.txt" }, first.Committed.Entries.Select(entry => entry.Path).ToHashSet());

        // Quit: a last checkpoint (nothing changed, so nothing is sent) and the request to move now.
        var quit = await HandoffQuit.LeaveAsync([input], checkpointer, pcConsole, settings, TimeSpan.FromSeconds(8));
        Assert.False(quit.TimedOut);
        Assert.Equal([session.Id], quit.Moving);
        await engine.InterruptAsync(session.Id);
        File.WriteAllText(Path.Combine(folder, "README.md"), "the PC's own readme\n");

        // The cloud continues and the phone sees it under Cloud.
        var cloudRef = await Eventually("the cloud to change the files", async () =>
        {
            var listed = await phone.SessionsAsync();
            var cloud = listed.Computers.FirstOrDefault(computer => computer.IsCloud)?.ComputerId;
            var reference = listed.Sessions.FirstOrDefault(item => item.ComputerId == cloud && item.SessionId == session.Id)?.SessionRef;
            if (cloud is null || reference is null) return null;
            var read = await phone.SettledAsync(() => phone.ReadAsync(new ControllerTarget.SessionRef(reference), waitMs: 5_000));
            return read.Page?.Messages.Any(message => message.ToolCalls.Any(call => call.Input?.Contains("printf 'cloud", StringComparison.Ordinal) == true)) == true ? reference : null;
        }, 120);
        Assert.False(string.IsNullOrEmpty(cloudRef));

        // The PC opens again: a new runner token for the same PC brings the session back.
        var reopened = new HandoffConsole(console, new HandoffFixedToken(await MintAsync(console, key, runnerId)));
        var ready = await Eventually("the return package", async () => (await reopened.ReturnsAsync(20_000)).FirstOrDefault(item => item.SessionId == session.Id && item.ReturnReady), 90);
        var package = await reopened.ReturnPackageAsync(ready.HandoffId);
        Assert.True(package.Resume, "the cloud was mid-task when it paused");
        var outcome = await new HandoffReturner(reopened, engine, store).BringBackAsync(ready.HandoffId, folder);
        Assert.Equal([new HandoffConflict("README.md", "README.cloud.md")], outcome.Conflicts);
        Assert.Equal(2, outcome.Changed);
        Assert.True(outcome.Resumed);
        Assert.Equal("cloud\n", File.ReadAllText(Path.Combine(folder, "out.txt")));
        Assert.Equal("export const version = 2\n", File.ReadAllText(Path.Combine(folder, "src", "app.ts")));
        Assert.Equal("the PC's own readme\n", File.ReadAllText(Path.Combine(folder, "README.md")));
        Assert.Equal("cloud readme\n", File.ReadAllText(Path.Combine(folder, "README.cloud.md")));

        // The PC's session is the cloud's, and it continues here.
        var text = await Eventually("the PC to continue", async () =>
        {
            var exported = Encoding.UTF8.GetString(await engine.ExportSessionAsync(session.Id));
            return exported.Contains("Back on the PC, all done.", StringComparison.Ordinal) ? exported : null;
        });
        Assert.Contains("printf 'cloud", text);
        Assert.Contains("Files both changed: README.cloud.md.", text);

        // The console deleted the cloud copy, and the Cloud left the phone.
        var after = (await reopened.SessionsAsync()).FirstOrDefault(item => item.HandoffId == ready.HandoffId);
        Assert.Equal(HandoffState.Returned, after?.State);
        Assert.Null(after?.Checkpoint);
        var gone = await Assert.ThrowsAsync<RunnerHttpException>(() => reopened.DownloadAsync(package.Session.Sha256));
        Assert.Equal(404, gone.Status);
        Assert.DoesNotContain((await phone.SessionsAsync()).Computers, computer => computer.IsCloud);
    }
}
